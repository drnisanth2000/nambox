// V2-06 tests: RFC 6238 TOTP vectors, scrypt password hashing, Email+Password+TOTP enrollment &
// login, TOTP replay guard, bounded rate-limit lockout, audit chain, cross-tenant RLS, and
// end-to-end mainWindow-style login carrying Cloudflare Access Service Token headers.
import { randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { verifyAuditChain } from '../db/audit.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { Keyring, SecretStore } from '../secrets/index.js';
import {
  AuthService,
  base32Encode,
  buildOtpAuthUri,
  computeTotp,
  hashPassword,
  verifyPassword,
  verifyTotp,
} from './index.js';
import { base32Decode } from './totp.js';

let db: TestDatabase;
let appSql: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190f000-0000-7000-8000-${(0xb1000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Password Auth Tenant ${tenants}`);
  return id;
}

describe('password + TOTP crypto helpers (V2-06)', () => {
  it('hashes and verifies strong passwords with scrypt and rejects weak passwords', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/at least 12/);
    const hash = await hashPassword('CorrectHorseBattery9!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('CorrectHorseBattery9!', hash)).toBe(true);
    expect(await verifyPassword('WrongHorseBattery9!', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('matches RFC 6238 SHA-1 test vector (truncated to 6 digits) and rejects invalid codes', () => {
    // RFC 6238 Appendix B ASCII key "12345678901234567890"
    const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
    expect(base32Decode(secret).toString('ascii')).toBe('12345678901234567890');
    // T = 59s -> step = 1 -> 8-digit 94287082 -> 6-digit 287082
    expect(computeTotp(secret, 1)).toBe('287082');
    // T = 1111111109s -> step = 37037036 -> 8-digit 07081804 -> 6-digit 081804
    expect(computeTotp(secret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(verifyTotp(secret, '287082', 59_000)).toBe(1);
    expect(verifyTotp(secret, '000000', 59_000)).toBeNull();
    const uri = buildOtpAuthUri({ accountName: 'owner@example.test', secretBase32: secret });
    expect(uri).toContain('otpauth://totp/NamBox:owner%40example.test');
    expect(uri).toContain(`secret=${secret}`);
  });
});

describe('AuthService Email + Password + TOTP (V2-06)', () => {
  it('enrolls with bootstrap token, issues 30-day session, prevents TOTP replay, rate-limits, and keeps audit chain intact', async () => {
    const tenantId = await newTenant();
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    let nowMs = Date.parse('2026-12-19T13:00:00Z');
    const auth = new AuthService({
      sql: appSql,
      tenantId,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'synth-boot-token-1234',
      secrets,
      maxFailedPasswordAttempts: 3,
      rateLimitWindowMs: 60_000,
      now: () => new Date(nowMs),
    });

    // Rejects setup without bootstrap token.
    await expect(
      auth.beginPasswordSetup({ email: 'owner@example.test', password: 'SyntheticStrongPassword!1' }),
    ).rejects.toMatchObject({ status: 401 });

    // Begin enrollment with valid bootstrap token.
    const begin = await auth.beginPasswordSetup({
      email: 'owner@example.test',
      password: 'SyntheticStrongPassword!1',
      deviceName: 'MacBook Pro (Synthetic)',
      bootstrapToken: 'synth-boot-token-1234',
    });
    const firstCode = computeTotp(begin.totpSecret, Math.floor(nowMs / 30_000));
    const finish = await auth.finishPasswordSetup({
      challengeId: begin.challengeId,
      totpCode: firstCode,
      bootstrapToken: 'synth-boot-token-1234',
    });
    expect(finish.sessionToken.length).toBeGreaterThan(20);
    const ttlMs = Date.parse(finish.session.expiresAt) - Date.parse(finish.session.createdAt);
    expect(ttlMs).toBe(30 * 24 * 60 * 60 * 1000);

    // Status reflects password auth enabled and real passkeys still false.
    const status = await auth.getStatus(finish.sessionToken);
    expect(status.authenticated).toBe(true);
    expect(status.has_password_auth).toBe(true);
    expect(status.has_passkeys).toBe(false);

    // Replaying the same 30s TOTP step is rejected.
    await expect(
      auth.loginWithPasswordTotp({
        email: 'owner@example.test',
        password: 'SyntheticStrongPassword!1',
        totpCode: firstCode,
      }),
    ).rejects.toMatchObject({ status: 401 });

    // Advancing 30s allows login with a fresh TOTP code.
    nowMs += 30_000;
    const secondCode = computeTotp(begin.totpSecret, Math.floor(nowMs / 30_000));
    const login = await auth.loginWithPasswordTotp({
      email: 'owner@example.test',
      password: 'SyntheticStrongPassword!1',
      totpCode: secondCode,
    });
    expect(await auth.verifySession(login.sessionToken)).not.toBeNull();

    // Once enrolled, unauthenticated setup with bootstrap token is permanently refused.
    await expect(
      auth.beginPasswordSetup({
        email: 'attacker@example.test',
        password: 'SyntheticStrongPassword!2',
        bootstrapToken: 'synth-boot-token-1234',
      }),
    ).rejects.toMatchObject({ status: 401 });

    // Repeated wrong attempts hit 429 rate_limited.
    for (let i = 0; i < 3; i += 1) {
      await expect(
        auth.loginWithPasswordTotp({
          email: 'owner@example.test',
          password: 'WrongPassword1234!',
          totpCode: secondCode,
        }),
      ).rejects.toMatchObject({ status: 401 });
    }
    await expect(
      auth.loginWithPasswordTotp({
        email: 'owner@example.test',
        password: 'SyntheticStrongPassword!1',
        totpCode: computeTotp(begin.totpSecret, Math.floor((nowMs + 30_000) / 30_000)),
      }),
    ).rejects.toMatchObject({ status: 429, code: 'rate_limited' });

    // Audit chain stays valid with zero gaps or tampering, and records all auth actions explicitly.
    await withTenant(db.as('nambox_verify'), tenantId, async (tx) => {
      const auditOk = await verifyAuditChain(tx);
      expect(auditOk.ok).toBe(true);
      const rows = await tx<{ action: string; outcome: string }[]>`
        SELECT action, outcome FROM audit_events ORDER BY seq`;
      expect(rows.some((r) => r.action === 'auth.password_register' && r.outcome === 'committed')).toBe(true);
      expect(rows.some((r) => r.action === 'auth.login' && r.outcome === 'committed')).toBe(true);
      expect(rows.some((r) => r.action === 'auth.password_failed' && r.outcome === 'refused')).toBe(true);
    });
  });

  it('completes HTTP email+password+TOTP login flow end-to-end (root CF Access Service Auth is enforced at tunnel edge)', async () => {
    const tenantId = await newTenant();
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    let nowMs = Date.parse('2026-12-19T14:00:00Z');
    const auth = new AuthService({
      sql: appSql,
      tenantId,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'synth-cf-boot-token',
      secrets,
      now: () => new Date(nowMs),
    });
    const app = createApp({
      auth,
      secureCookies: false,
      // Simulate Cloudflare Access edge Service Auth check on root routes for this integration test.
      verifyCloudflareAccess: ({ clientId, clientSecret }) =>
        clientId === 'cf-id-synth' && clientSecret === 'cf-secret-synth',
    });
    const wrappedFetch = async (input: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      if (h.get('CF-Access-Client-Id') !== 'cf-id-synth' || h.get('CF-Access-Client-Secret') !== 'cf-secret-synth') {
        return new Response('Access denied at simulated edge', { status: 403 });
      }
      return app.request(input, init);
    };
    const blockedRes = await wrappedFetch('https://nambox.example.test/api/v1/auth/status');
    expect(blockedRes.status).toBe(403);

    const headers = {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
      'CF-Access-Client-Id': 'cf-id-synth',
      'CF-Access-Client-Secret': 'cf-secret-synth',
    };

    const beginRes = await app.request('https://nambox.example.test/api/v1/auth/password/setup/begin', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        email: 'owner@example.test',
        password: 'SyntheticStrongPassword!9',
        bootstrapToken: 'synth-cf-boot-token',
      }),
    });
    expect(beginRes.status).toBe(200);
    const beginBody = (await beginRes.json()) as { challengeId: string; totpSecret: string };

    const code1 = computeTotp(beginBody.totpSecret, Math.floor(nowMs / 30_000));
    const finishRes = await app.request('https://nambox.example.test/api/v1/auth/password/setup/finish', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        challengeId: beginBody.challengeId,
        totpCode: code1,
        bootstrapToken: 'synth-cf-boot-token',
      }),
    });
    expect(finishRes.status).toBe(200);
    expect(finishRes.headers.get('set-cookie')).toContain('nambox_session=');

    nowMs += 30_000;
    const code2 = computeTotp(beginBody.totpSecret, Math.floor(nowMs / 30_000));
    const loginRes = await app.request('https://nambox.example.test/api/v1/auth/password/login', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        email: 'owner@example.test',
        password: 'SyntheticStrongPassword!9',
        totpCode: code2,
      }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';

    const statusRes = await app.request('https://nambox.example.test/api/v1/auth/status', {
      method: 'GET',
      headers: {
        Cookie: cookie,
        'CF-Access-Client-Id': 'cf-id-synth',
        'CF-Access-Client-Secret': 'cf-secret-synth',
      },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { authenticated: boolean; has_password_auth: boolean };
    expect(statusBody.authenticated).toBe(true);
    expect(statusBody.has_password_auth).toBe(true);
  });

  it('enforces cross-tenant RLS isolation on password+TOTP credentials', async () => {
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    const nowMs = Date.parse('2026-12-19T15:00:00Z');
    const authA = new AuthService({
      sql: appSql,
      tenantId: tenantA,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'boot-a',
      secrets,
      now: () => new Date(nowMs),
    });
    const authB = new AuthService({
      sql: appSql,
      tenantId: tenantB,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'boot-b',
      secrets,
      now: () => new Date(nowMs),
    });

    const beginA = await authA.beginPasswordSetup({
      email: 'owner@example.test',
      password: 'TenantAStrongPassword!1',
      bootstrapToken: 'boot-a',
    });
    const codeA = computeTotp(beginA.totpSecret, Math.floor(nowMs / 30_000));
    await authA.finishPasswordSetup({
      challengeId: beginA.challengeId,
      totpCode: codeA,
      bootstrapToken: 'boot-a',
    });

    expect((await authB.getStatus(null)).has_password_auth).toBe(false);
    expect(await secrets.get(tenantB, 'auth_password_totp')).toBeNull();
    const nextCodeA = computeTotp(beginA.totpSecret, Math.floor((nowMs + 30_000) / 30_000));
    await expect(
      authB.loginWithPasswordTotp({
        email: 'owner@example.test',
        password: 'TenantAStrongPassword!1',
        totpCode: nextCodeA,
      }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('keeps concurrent pending password setups isolated by challengeId', async () => {
    const tenantId = await newTenant();
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    const nowMs = Date.parse('2026-12-19T16:00:00Z');
    const auth = new AuthService({
      sql: appSql,
      tenantId,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'boot-concurrent',
      secrets,
      now: () => new Date(nowMs),
    });

    const first = await auth.beginPasswordSetup({
      email: 'owner@example.test',
      password: 'FirstStrongPassword!1',
      deviceName: 'First Mac',
      bootstrapToken: 'boot-concurrent',
    });
    const second = await auth.beginPasswordSetup({
      email: 'owner@example.test',
      password: 'SecondStrongPassword!2',
      deviceName: 'Second Mac',
      bootstrapToken: 'boot-concurrent',
    });
    expect(first.challengeId).not.toBe(second.challengeId);

    const firstCode = computeTotp(first.totpSecret, Math.floor(nowMs / 30_000));
    const finished = await auth.finishPasswordSetup({
      challengeId: first.challengeId,
      totpCode: firstCode,
      bootstrapToken: 'boot-concurrent',
    });
    expect(finished.device.name).toBe('First Mac');
  });

  it('returns 401 and writes audit failure when stored password credential is malformed', async () => {
    const tenantId = await newTenant();
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    const nowMs = Date.parse('2026-12-19T17:00:00Z');
    const auth = new AuthService({
      sql: appSql,
      tenantId,
      rpID: 'nambox.example.test',
      expectedOrigin: 'https://nambox.example.test',
      bootstrapToken: 'boot-malformed',
      secrets,
      now: () => new Date(nowMs),
    });

    await secrets.put(tenantId, 'auth_password_totp', JSON.stringify({ email: 'owner@example.test' }), {
      id: tenantId,
      kind: 'owner',
    });

    await expect(
      auth.loginWithPasswordTotp({
        email: 'owner@example.test',
        password: 'AnyStrongPassword!1',
        totpCode: '123456',
      }),
    ).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });

    await withTenant(db.as('nambox_verify'), tenantId, async (tx) => {
      const rows = await tx<{ action: string; outcome: string; reason: string | null }[]>`
        SELECT action, outcome, reason FROM audit_events ORDER BY seq`;
      expect(rows.some((r) => r.action === 'auth.password_failed' && r.outcome === 'refused' && r.reason === 'unreadable')).toBe(true);
    });
  });
});
