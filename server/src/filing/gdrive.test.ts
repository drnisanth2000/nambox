import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  FolderIdCache,
  GDRIVE_READONLY_SCOPE,
  GDRIVE_REQUIRED_SCOPE,
  GDRIVE_TOKEN_SECRET_NAME,
  GDriveApiError,
  GDriveScopeError,
  HttpGDriveClient,
  assertAllowedDriveScope,
  assertDriveFileScopeOnly,
  buildDriveAuthUrl,
  createDrivePkceState,
  deleteGDriveToken,
  hasDriveReadonlyScope,
  loadGDriveToken,
  saveGDriveToken,
  verifyOAuthState,
  type GDriveSecretStore,
} from './gdrive.js';

function makeEncryptedMemorySecretStore(): {
  store: GDriveSecretStore;
  rawCiphertexts: Map<string, { nonce: Buffer; ciphertext: Buffer; authTag: Buffer }>;
} {
  const key = randomBytes(32);
  const rawCiphertexts = new Map<string, { nonce: Buffer; ciphertext: Buffer; authTag: Buffer }>();
  const store: GDriveSecretStore = {
    async put(tenantId, name, value) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(`${tenantId}|${name}`, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      rawCiphertexts.set(`${tenantId}:${name}`, { nonce, ciphertext, authTag: cipher.getAuthTag() });
    },
    async get(tenantId, name) {
      const row = rawCiphertexts.get(`${tenantId}:${name}`);
      if (!row) return null;
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(`${tenantId}|${name}`, 'utf8'));
      decipher.setAuthTag(row.authTag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
    },
    async remove(tenantId, name) {
      return rawCiphertexts.delete(`${tenantId}:${name}`);
    },
  };
  return { store, rawCiphertexts };
}

describe('Google Drive least-privilege OAuth & REST client (GB5, V2-10, V2-25, V2-29)', () => {
  it('enforces ONLY drive.file scope and rejects broader or extra scopes', () => {
    expect(assertDriveFileScopeOnly(GDRIVE_REQUIRED_SCOPE)).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(assertDriveFileScopeOnly(`  ${GDRIVE_REQUIRED_SCOPE}  `)).toBe(GDRIVE_REQUIRED_SCOPE);

    for (const bad of [
      '',
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/drive.metadata',
      `${GDRIVE_REQUIRED_SCOPE} https://www.googleapis.com/auth/drive.readonly`,
      `${GDRIVE_REQUIRED_SCOPE} email`,
    ]) {
      expect(() => assertDriveFileScopeOnly(bad), bad).toThrow(GDriveScopeError);
    }
  });

  it('generates PKCE S256 challenge/verifier and verifies CSRF state safely', () => {
    const pkce = createDrivePkceState();
    expect(pkce.codeChallengeMethod).toBe('S256');
    const expectedChallenge = createHash('sha256').update(pkce.codeVerifier).digest('base64url');
    expect(pkce.codeChallenge).toBe(expectedChallenge);
    expect(verifyOAuthState(pkce.state, pkce.state)).toBe(true);
    expect(verifyOAuthState(pkce.state, `${pkce.state}x`)).toBe(false);
    expect(verifyOAuthState(pkce.state, '')).toBe(false);

    const authUrl = new URL(
      buildDriveAuthUrl({
        clientId: 'synthetic-client.apps.example.test',
        redirectUri: 'https://nambox.example.test/oauth/callback',
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
      }),
    );
    expect(authUrl.searchParams.get('scope')).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBe(pkce.codeChallenge);
    expect(authUrl.searchParams.get('state')).toBe(pkce.state);

    expect(() =>
      buildDriveAuthUrl({
        clientId: 'synthetic-client',
        redirectUri: 'https://nambox.example.test/oauth/callback',
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
        scope: 'https://www.googleapis.com/auth/drive',
      }),
    ).toThrow(GDriveScopeError);
  });

  it('seals OAuth tokens encrypted in SecretStore under gdrive_oauth_token', async () => {
    const { store, rawCiphertexts } = makeEncryptedMemorySecretStore();
    const tenantId = '0190e000-0000-7000-8000-000000000001';
    const fakeToken = 'synthetic-access-token-value-not-real';

    await saveGDriveToken(
      store,
      tenantId,
      {
        access_token: fakeToken,
        refresh_token: 'synthetic-refresh-token',
        scope: GDRIVE_REQUIRED_SCOPE,
        root_folder_name: 'NamBox',
      },
      { id: null, kind: 'owner' },
    );

    const raw = rawCiphertexts.get(`${tenantId}:${GDRIVE_TOKEN_SECRET_NAME}`);
    expect(raw).toBeDefined();
    expect(raw!.ciphertext.toString('utf8')).not.toContain(fakeToken);

    const loaded = await loadGDriveToken(store, tenantId);
    expect(loaded?.access_token).toBe(fakeToken);
    expect(loaded?.scope).toBe(GDRIVE_REQUIRED_SCOPE);

    // Reject saving a broader scope token.
    await expect(
      saveGDriveToken(
        store,
        tenantId,
        { access_token: fakeToken, scope: 'https://www.googleapis.com/auth/drive.readonly' },
        { id: null, kind: 'owner' },
      ),
    ).rejects.toThrow(GDriveScopeError);

    expect(await deleteGDriveToken(store, tenantId, { id: null, kind: 'owner' })).toBe(true);
    expect(await loadGDriveToken(store, tenantId)).toBeNull();
  });

  it('enforces bounded TTL + capacity on FolderIdCache and clears deterministically', () => {
    let now = 1_000;
    const cache = new FolderIdCache({ ttlMs: 100, maxEntries: 2, now: () => now });
    cache.set('a', 'id-a');
    cache.set('b', 'id-b');
    expect(cache.get('a')).toBe('id-a');
    cache.set('c', 'id-c');
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBeNull(); // evicted oldest
    now += 101;
    expect(cache.get('b')).toBeNull(); // expired
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('uploads PDFs via Drive v3 multipart under NamBox root, flushes cache on 401, and wipes downloaded buffers', async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    let folderSeq = 0;
    let should401 = false;
    const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic-invoice\n', 'utf8');
    const expectedSha = createHash('sha256').update(pdfBytes).digest('hex');

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });
      if (should401) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.includes('/upload/drive/v3/files')) {
        return new Response(
          JSON.stringify({
            id: 'file-123',
            name: '2026-04-01 Horizon Invoice.pdf',
            sha256Checksum: expectedSha,
            size: String(pdfBytes.byteLength),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('alt=media')) {
        return new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
      }
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ files: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      folderSeq += 1;
      return new Response(JSON.stringify({ id: `folder-${folderSeq}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const onUnauthorized = vi.fn();
    const cache = new FolderIdCache();
    const client = new HttpGDriveClient({
      rootFolderName: 'NamBox',
      getAccessToken: async () => 'synthetic-token',
      fetchFn: fetchFn as unknown as typeof globalThis.fetch,
      onUnauthorized,
      cache,
    });

    // Reject Downloads/Desktop before hitting network.
    await expect(
      client.uploadPdf({
        folderPath: '~/Downloads/Bills',
        fileName: '2026-04-01 Evil Bill.pdf',
        bytes: pdfBytes,
      }),
    ).rejects.toThrow(/Downloads/);
    expect(calls).toHaveLength(0);

    const uploaded = await client.uploadPdf({
      folderPath: 'Clinic/FY2026-27/Tax & GST',
      fileName: '2026-04-01 Horizon Invoice.pdf',
      bytes: pdfBytes,
      sha256: expectedSha,
    });
    expect(uploaded).toMatchObject({
      fileId: 'file-123',
      folderPath: 'NamBox/Clinic/FY2026-27/Tax & GST',
      sha256: expectedSha,
      sizeBytes: pdfBytes.byteLength,
    });
    expect(cache.size).toBe(4); // NamBox, Clinic, FY2026-27, Tax & GST

    // Second call hits cache -> zero extra folder GET/POST calls!
    const callsBeforeSecond = calls.length;
    await client.ensureFolderPath('Clinic/FY2026-27/Tax & GST');
    expect(calls.length).toBe(callsBeforeSecond);

    // downloadPdf wipes buffer in finally.
    let capturedRef: Buffer | null = null;
    const digest = await client.downloadPdf('file-123', async (buf) => {
      capturedRef = buf;
      expect(buf.toString('utf8')).toContain('%PDF-1.4');
      return createHash('sha256').update(buf).digest('hex');
    });
    expect(digest).toBe(expectedSha);
    expect(capturedRef).not.toBeNull();
    expect(capturedRef!.every((b) => b === 0)).toBe(true);

    // 401 deterministically flushes folder cache and calls onUnauthorized.
    should401 = true;
    await expect(client.ensureFolderPath('Clinic/FY2026-27/General')).rejects.toBeInstanceOf(
      GDriveApiError,
    );
    expect(cache.size).toBe(0);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    // Root query scopes to 'root' in parents and attaches an AbortSignal timeout.
    const capturedInits: { url: string; hasSignal: boolean }[] = [];
    const dedupFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      capturedInits.push({ url, hasSignal: init?.signal instanceof AbortSignal });
      await new Promise((r) => setTimeout(r, 15));
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ files: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'dedup-root' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const dedupClient = new HttpGDriveClient({
      rootFolderName: 'NamBox',
      getAccessToken: async () => 'synthetic-token',
      fetchFn: dedupFetch as unknown as typeof globalThis.fetch,
      timeoutMs: 5_000,
    });
    const [a, b] = await Promise.all([
      dedupClient.ensureFolderPath('Clinic'),
      dedupClient.ensureFolderPath('Clinic'),
    ]);
    expect(a.folderId).toBe(b.folderId);
    const rootSearch = capturedInits.find((c) => c.url.includes('NamBox'));
    expect(rootSearch?.url).toContain('root');
    expect(capturedInits.every((c) => c.hasSignal)).toBe(true);
    // 2 folders (NamBox + Clinic) x (1 GET + 1 POST) = 4 total requests (deduplicated!).
    expect(dedupFetch).toHaveBeenCalledTimes(4);
  });

  it('supports explicit opt-in drive.readonly while preserving strict least-privilege defaults', async () => {
    const combined = `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`;
    const reversed = `${GDRIVE_READONLY_SCOPE}  ${GDRIVE_REQUIRED_SCOPE}`;

    expect(hasDriveReadonlyScope(GDRIVE_REQUIRED_SCOPE)).toBe(false);
    expect(hasDriveReadonlyScope(combined)).toBe(true);
    expect(hasDriveReadonlyScope(reversed)).toBe(true);
    expect(hasDriveReadonlyScope('')).toBe(false);

    // Default (allowReadonly false/omitted) stays strictly drive.file ONLY
    expect(assertAllowedDriveScope(GDRIVE_REQUIRED_SCOPE)).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(() => assertAllowedDriveScope(combined)).toThrow(GDriveScopeError);
    expect(() => assertAllowedDriveScope(combined, { allowReadonly: false })).toThrow(GDriveScopeError);

    // Opt-in (allowReadonly: true) accepts drive.file or { drive.file, drive.readonly } normalized
    expect(assertAllowedDriveScope(GDRIVE_REQUIRED_SCOPE, { allowReadonly: true })).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(assertAllowedDriveScope(combined, { allowReadonly: true })).toBe(combined);
    expect(assertAllowedDriveScope(reversed, { allowReadonly: true })).toBe(combined);

    // Still rejects empty, drive.readonly alone, broad drive write-all, metadata, or extras
    for (const bad of [
      '',
      GDRIVE_READONLY_SCOPE,
      'https://www.googleapis.com/auth/drive',
      `${GDRIVE_REQUIRED_SCOPE} https://www.googleapis.com/auth/drive`,
      `${GDRIVE_REQUIRED_SCOPE} https://www.googleapis.com/auth/drive.metadata`,
      `${combined} email`,
    ]) {
      expect(() => assertAllowedDriveScope(bad, { allowReadonly: true }), bad).toThrow(GDriveScopeError);
    }

    // buildDriveAuthUrl with allowReadonly: true vs false
    const pkce = createDrivePkceState();
    expect(() =>
      buildDriveAuthUrl({
        clientId: 'synthetic-client',
        redirectUri: 'https://nambox.example.test/oauth/callback',
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
        scope: combined,
      }),
    ).toThrow(GDriveScopeError);

    const optInUrl = new URL(
      buildDriveAuthUrl({
        clientId: 'synthetic-client',
        redirectUri: 'https://nambox.example.test/oauth/callback',
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
        scope: reversed,
        allowReadonly: true,
      }),
    );
    expect(optInUrl.searchParams.get('scope')).toBe(combined);

    // saveGDriveToken rejects drive.readonly by default, allows when allowReadonly: true
    const { store } = makeEncryptedMemorySecretStore();
    const tenantId = '0190e000-0000-7000-8000-000000000002';
    await expect(
      saveGDriveToken(
        store,
        tenantId,
        { access_token: 'synthetic-tok', scope: combined },
        { id: null, kind: 'owner' },
      ),
    ).rejects.toThrow(GDriveScopeError);

    await saveGDriveToken(
      store,
      tenantId,
      { access_token: 'synthetic-tok', scope: reversed },
      { id: null, kind: 'owner' },
      { allowReadonly: true },
    );

    // loadGDriveToken defaults allowReadonly=true so opted-in tokens load cleanly
    const loaded = await loadGDriveToken(store, tenantId);
    expect(loaded?.scope).toBe(combined);
    await expect(loadGDriveToken(store, tenantId, { allowReadonly: false })).rejects.toThrow(GDriveScopeError);
  });
});
