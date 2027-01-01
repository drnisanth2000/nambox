import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  GDRIVE_READONLY_SCOPE,
  GDRIVE_REQUIRED_SCOPE,
  GDriveApiError,
  loadGDriveToken,
  saveGDriveToken,
  type GDriveSecretStore,
} from './filing/index.js';
import { createGDriveAccessTokenGetter, parseAllowedHosts, startServer } from './server.js';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawGet(port: number, hostHeader: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Host: hostHeader } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('server entrypoint (F2)', () => {
  it('parses and normalizes comma-separated allowed hosts (stripping ports)', () => {
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts('  ')).toBeUndefined();
    expect(parseAllowedHosts('NamBox.example.test:443, localhost:3000, nambox.example.test')).toEqual([
      'nambox.example.test',
      'localhost',
    ]);
  });

  it('rejects invalid port numbers and fails closed in production without NAMBOX_ALLOWED_HOSTS', async () => {
    await expect(startServer({ PORT: '0' })).rejects.toThrow(/Invalid PORT/);
    await expect(startServer({ PORT: 'not-a-port' })).rejects.toThrow(/Invalid PORT/);
    await expect(startServer({ NODE_ENV: 'production', PORT: '3000' })).rejects.toThrow(
      /NAMBOX_ALLOWED_HOSTS must be set in production/,
    );
  });

  it('serves /health on loopback for Docker HEALTHCHECK, rejects disallowed Hosts with 421, and cleans up signal listeners on close', async () => {
    const port = await getFreePort();
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');

    const running = await startServer({
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      NAMBOX_ALLOWED_HOSTS: 'nambox.example.test',
    });
    try {
      expect(await rawGet(port, `127.0.0.1:${port}`, '/health')).toBe(200);
      expect(await rawGet(port, 'nambox.example.test', '/health')).toBe(200);
      expect(await rawGet(port, 'evil.example.test', '/health')).toBe(421);
    } finally {
      await running.close();
    }

    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
  });

  it('preserves existing drive.readonly scope on refresh after opt-out and fails closed with 401 on unexpected elevation', async () => {
    const storeMap = new Map<string, string>();
    const secrets: GDriveSecretStore = {
      async get(_t, name) {
        return storeMap.get(name) ?? null;
      },
      async put(_t, name, value) {
        storeMap.set(name, value);
      },
      async remove(_t, name) {
        return storeMap.delete(name);
      },
    };
    const tenantId = '0190e000-0000-7000-8000-000000000055';
    const combinedScope = `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`;
    const fixedNow = Date.parse('2026-12-31T12:00:00.000Z');
    const expiredAt = '2026-12-31T11:50:00.000Z';

    // Case 1: Opt-in toggled back to false BEFORE reconnect, existing token has drive.readonly -> refresh succeeds
    await saveGDriveToken(
      secrets,
      tenantId,
      {
        access_token: 'old-access-token',
        refresh_token: 'synthetic-refresh-token',
        scope: combinedScope,
        expires_at: expiredAt,
      },
      { kind: 'owner', id: tenantId },
      { allowReadonly: true },
    );

    const fetchPreserve = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: 'refreshed-access-token',
          expires_in: 3600,
          scope: combinedScope,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const getTokenPreserve = createGDriveAccessTokenGetter({
      secrets,
      tenantId,
      allowGDriveReadonly: async () => false,
      gdriveClientId: 'synthetic-client-id',
      gdriveClientSecret: 'synthetic-client-secret',
      fetchFn: fetchPreserve as unknown as typeof globalThis.fetch,
      now: () => fixedNow,
    });

    const refreshedTok = await getTokenPreserve();
    expect(refreshedTok).toBe('refreshed-access-token');
    const storedAfter = await loadGDriveToken(secrets, tenantId);
    expect(storedAfter?.access_token).toBe('refreshed-access-token');
    expect(storedAfter?.scope).toBe(combinedScope);

    // Case 2: Stored token is drive.file-only and opt-in is false, but refresh tries to elevate to drive.readonly -> 401
    await saveGDriveToken(
      secrets,
      tenantId,
      {
        access_token: 'file-only-access-token',
        refresh_token: 'synthetic-refresh-token',
        scope: GDRIVE_REQUIRED_SCOPE,
        expires_at: expiredAt,
      },
      { kind: 'owner', id: tenantId },
      { allowReadonly: false },
    );

    const fetchElevate = vi.fn(async () =>
      new Response(
        JSON.stringify({
          access_token: 'elevated-access-token',
          expires_in: 3600,
          scope: combinedScope,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const getTokenElevate = createGDriveAccessTokenGetter({
      secrets,
      tenantId,
      allowGDriveReadonly: async () => false,
      gdriveClientId: 'synthetic-client-id',
      gdriveClientSecret: 'synthetic-client-secret',
      fetchFn: fetchElevate as unknown as typeof globalThis.fetch,
      now: () => fixedNow,
    });

    await expect(getTokenElevate()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GDriveApiError
        && err.status === 401
        && /token scope changed/i.test(err.message),
    );

    // Case 3: File-only reconnect completes while a stale drive.readonly refresh is in flight -> never overwrites reconnect
    await saveGDriveToken(
      secrets,
      tenantId,
      {
        access_token: 'old-readonly-token',
        refresh_token: 'synthetic-refresh-token',
        scope: combinedScope,
        expires_at: expiredAt,
      },
      { kind: 'owner', id: tenantId },
      { allowReadonly: true },
    );

    const fetchDuringReconnect = vi.fn(async () => {
      // Simulate owner reconnecting with least-privilege drive.file while refresh is in flight
      await saveGDriveToken(
        secrets,
        tenantId,
        {
          access_token: 'fresh-file-only-token',
          refresh_token: 'new-refresh-token',
          scope: GDRIVE_REQUIRED_SCOPE,
          expires_at: '2026-12-31T13:00:00.000Z',
        },
        { kind: 'owner', id: tenantId },
        { allowReadonly: false },
      );
      return new Response(
        JSON.stringify({
          access_token: 'stale-readonly-refreshed-token',
          expires_in: 3600,
          scope: combinedScope,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const getTokenDuringReconnect = createGDriveAccessTokenGetter({
      secrets,
      tenantId,
      allowGDriveReadonly: async () => false,
      gdriveClientId: 'synthetic-client-id',
      gdriveClientSecret: 'synthetic-client-secret',
      fetchFn: fetchDuringReconnect as unknown as typeof globalThis.fetch,
      now: () => fixedNow,
    });

    const returned = await getTokenDuringReconnect();
    expect(returned).toBe('fresh-file-only-token');
    const storedAfterRace = await loadGDriveToken(secrets, tenantId);
    expect(storedAfterRace?.access_token).toBe('fresh-file-only-token');
    expect(storedAfterRace?.scope).toBe(GDRIVE_REQUIRED_SCOPE);
  });
});
