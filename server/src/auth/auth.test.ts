// A5 acceptance:
// - no session -> 401 on every protected API route;
// - a revoked session / revoked device -> 401;
// - registers and signs in with a real simulated ECDSA P-256 WebAuthn authenticator against
//   @simplewebauthn/server and real Postgres under RLS;
// - once a passkey exists, unauthenticated registration is refused (401);
// - challenges are single-use (replay refused) and every auth event is audited.
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createApp } from '../app.js';
import { verifyAuditChain } from '../db/audit.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { SetupService } from '../setup/SetupService.js';
import { AuthService } from './AuthService.js';

let db: TestDatabase;
let appSql: Sql;
let tenants = 0;

const RP_ID = 'nambox.example.test';
const ORIGIN = `https://${RP_ID}`;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xa5000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Auth tenant ${tenants}`);
  return id;
}

// --- Minimal CBOR encoder for COSE EC2 public key + WebAuthn "none" attestationObject ---

function cborUint(major: number, n: number): Buffer {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 256) return Buffer.from([m | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = m | 25;
  b.writeUInt16BE(n, 1);
  return b;
}

function cborInt(n: number): Buffer {
  return n >= 0 ? cborUint(0, n) : cborUint(1, -1 - n);
}

function cborBytes(buf: Buffer): Buffer {
  return Buffer.concat([cborUint(2, buf.length), buf]);
}

function cborText(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([cborUint(3, b.length), b]);
}

function cborMap(entries: [Buffer, Buffer][]): Buffer {
  return Buffer.concat([cborUint(5, entries.length), ...entries.flat()]);
}

/** Real ECDSA P-256 simulated WebAuthn authenticator for cryptographic tests. */
class SimulatedAuthenticator {
  readonly credentialId: Buffer;
  readonly credentialIdB64Url: string;
  private readonly privateKey;
  private readonly x: Buffer;
  private readonly y: Buffer;
  private signCount = 0;

  constructor() {
    this.credentialId = randomBytes(32);
    this.credentialIdB64Url = this.credentialId.toString('base64url');
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.privateKey = pair.privateKey;
    const jwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    this.x = Buffer.from(jwk.x, 'base64url');
    this.y = Buffer.from(jwk.y, 'base64url');
  }

  register(challenge: string, rpId = RP_ID, origin = ORIGIN): RegistrationResponseJSON {
    this.signCount += 1;
    const rpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x45]); // UP | UV | AT
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.signCount, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(this.credentialId.length, 0);

    // COSE EC2 P-256 public key: { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }
    const cosePubKey = cborMap([
      [cborInt(1), cborInt(2)],
      [cborInt(3), cborInt(-7)],
      [cborInt(-1), cborInt(1)],
      [cborInt(-2), cborBytes(this.x)],
      [cborInt(-3), cborBytes(this.y)],
    ]);
    const authData = Buffer.concat([rpIdHash, flags, counter, aaguid, credIdLen, this.credentialId, cosePubKey]);
    const attestationObject = cborMap([
      [cborText('fmt'), cborText('none')],
      [cborText('attStmt'), cborMap([])],
      [cborText('authData'), cborBytes(authData)],
    ]);
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.create',
      challenge,
      origin,
      crossOrigin: false,
    }), 'utf8');

    return {
      id: this.credentialIdB64Url,
      rawId: this.credentialIdB64Url,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  authenticate(challenge: string, rpId = RP_ID, origin = ORIGIN): AuthenticationResponseJSON {
    this.signCount += 1;
    const rpIdHash = createHash('sha256').update(rpId, 'utf8').digest();
    const flags = Buffer.from([0x05]); // UP | UV
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.signCount, 0);
    const authenticatorData = Buffer.concat([rpIdHash, flags, counter]);
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin,
      crossOrigin: false,
    }), 'utf8');
    const clientDataHash = createHash('sha256').update(clientDataJSON).digest();
    const signer = createSign('sha256');
    signer.update(Buffer.concat([authenticatorData, clientDataHash]));
    const signature = signer.sign(this.privateKey);

    return {
      id: this.credentialIdB64Url,
      rawId: this.credentialIdB64Url,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: clientDataJSON.toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }
}

function extractCookiePair(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';', 1)[0] ?? '';
}

const JSON_POST_HEADERS = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

const BOOTSTRAP_TOKEN = 'synthetic-bootstrap-token-for-a5';

describe('A5: Passkey login & sessions', () => {
  it('returns 401 on every protected API route without a session, then allows access after simulated passkey registration and login', async () => {
    const tenant = await newTenant();
    const auth = new AuthService({
      sql: appSql,
      tenantId: tenant,
      rpID: RP_ID,
      expectedOrigin: ORIGIN,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });
    const records = new ServerApi({ sql: appSql, tenantId: tenant, clock: systemClock });
    const setup = new SetupService({ sql: appSql, tenantId: tenant, clock: systemClock });
    const webApp = createApp({ records, setup, auth });

    // 1. Every protected route must return 401 without a session.
    const protectedRequests: [string, RequestInit?][] = [
      ['/api/v1/account'],
      ['/api/v1/registry'],
      ['/api/v1/records/query', { method: 'POST', headers: JSON_POST_HEADERS, body: JSON.stringify({ kinds: ['mail'] }) }],
      ['/api/v1/proposals'],
      ['/api/v1/actions'],
      ['/api/v1/audit'],
      ['/api/v1/kill-switch'],
      ['/api/v1/setup'],
      ['/api/v1/devices'],
      ['/api/v1/auth/logout', { method: 'POST', headers: JSON_POST_HEADERS, body: '{}' }],
    ];
    for (const [path, init] of protectedRequests) {
      const res = await webApp.request(path, init);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'unauthenticated' });
    }

    // 2. Public auth status reports unauthenticated + no passkeys yet.
    const status0 = await webApp.request('/api/v1/auth/status');
    expect(status0.status).toBe(200);
    expect(await status0.json()).toEqual({
      authenticated: false,
      has_passkeys: false,
      has_password_auth: false,
      has_credentials: false,
      session: null,
    });

    // 2b. First-passkey bootstrap requires a valid setup token (CWE-862).
    const noTokenOpts = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: '{}',
    });
    expect(noTokenOpts.status).toBe(401);
    const wrongTokenOpts = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({ bootstrapToken: 'wrong-token' }),
    });
    expect(wrongTokenOpts.status).toBe(401);

    // 3. Register first passkey with simulated ECDSA P-256 authenticator + valid bootstrap token.
    const authenticator = new SimulatedAuthenticator();
    const regOptsRes = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({ bootstrapToken: BOOTSTRAP_TOKEN }),
    });
    expect(regOptsRes.status).toBe(200);
    const regOpts = await regOptsRes.json() as { challengeId: string; options: { challenge: string } };
    const attestation = authenticator.register(regOpts.options.challenge);

    // Missing bootstrap token on /register/verify is also rejected without burning enrollment.
    const badVerify = await webApp.request('/api/v1/auth/register/verify', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({
        challengeId: regOpts.challengeId,
        response: attestation,
        deviceName: 'Synthetic MacBook Touch ID',
      }),
    });
    expect(badVerify.status).toBe(401);

    const regVerifyRes = await webApp.request('/api/v1/auth/register/verify', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({
        challengeId: regOpts.challengeId,
        response: attestation,
        deviceName: 'Synthetic MacBook Touch ID',
        bootstrapToken: BOOTSTRAP_TOKEN,
      }),
    });
    expect(regVerifyRes.status).toBe(200);
    const setCookie = regVerifyRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Secure');
    const cookie1 = extractCookiePair(regVerifyRes);
    const regBody = await regVerifyRes.json() as { device: { id: string; name: string } };
    expect(regBody.device.name).toBe('Synthetic MacBook Touch ID');

    // Protected route now succeeds with the session cookie.
    const acctRes = await webApp.request('/api/v1/account', { headers: { cookie: cookie1 } });
    expect(acctRes.status).toBe(200);

    // 4. Once a passkey exists, unauthenticated registration is permanently blocked with 401 — even with the bootstrap token.
    const rogueReg = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({ bootstrapToken: BOOTSTRAP_TOKEN }),
    });
    expect(rogueReg.status).toBe(401);

    // 5. Sign in with the registered passkey and verify challenge single-use.
    const loginOptsRes = await webApp.request('/api/v1/auth/login/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: '{}',
    });
    expect(loginOptsRes.status).toBe(200);
    const loginOpts = await loginOptsRes.json() as { challengeId: string; options: { challenge: string } };
    const assertion = authenticator.authenticate(loginOpts.options.challenge);

    const loginVerifyRes = await webApp.request('/api/v1/auth/login/verify', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({ challengeId: loginOpts.challengeId, response: assertion }),
    });
    expect(loginVerifyRes.status).toBe(200);
    const cookie2 = extractCookiePair(loginVerifyRes);
    expect(cookie2).not.toBe(cookie1);

    // Replay of the same challenge must fail 401.
    const replayRes = await webApp.request('/api/v1/auth/login/verify', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: JSON.stringify({ challengeId: loginOpts.challengeId, response: assertion }),
    });
    expect(replayRes.status).toBe(401);

    // 6. Logout revokes cookie1 immediately -> 401, while cookie2 still works.
    const logoutRes = await webApp.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { ...JSON_POST_HEADERS, cookie: cookie1 },
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    expect((await webApp.request('/api/v1/account', { headers: { cookie: cookie1 } })).status).toBe(401);
    expect((await webApp.request('/api/v1/account', { headers: { cookie: cookie2 } })).status).toBe(200);

    // 7. Revoking the sole active passkey is refused (409 last_passkey) to prevent permanent lockout.
    const soleRevokeRes = await webApp.request(`/api/v1/devices/${regBody.device.id}/revoke`, {
      method: 'POST',
      headers: { ...JSON_POST_HEADERS, cookie: cookie2, 'idempotency-key': 'revoke-sole' },
      body: '{}',
    });
    expect(soleRevokeRes.status).toBe(409);
    expect(await soleRevokeRes.json()).toMatchObject({ code: 'invalid_params' });

    // Register a second backup passkey while authenticated, then revoke the first passkey -> 200.
    const backupAuth = new SimulatedAuthenticator();
    const reg2OptsRes = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: { ...JSON_POST_HEADERS, cookie: cookie2 },
      body: '{}',
    });
    expect(reg2OptsRes.status).toBe(200);
    const reg2Opts = await reg2OptsRes.json() as { challengeId: string; options: { challenge: string } };
    const reg2VerifyRes = await webApp.request('/api/v1/auth/register/verify', {
      method: 'POST',
      headers: { ...JSON_POST_HEADERS, cookie: cookie2 },
      body: JSON.stringify({
        challengeId: reg2Opts.challengeId,
        response: backupAuth.register(reg2Opts.options.challenge),
        deviceName: 'Backup Phone',
      }),
    });
    expect(reg2VerifyRes.status).toBe(200);
    const cookie3 = extractCookiePair(reg2VerifyRes);

    const revokeRes = await webApp.request(`/api/v1/devices/${regBody.device.id}/revoke`, {
      method: 'POST',
      headers: { ...JSON_POST_HEADERS, cookie: cookie2, 'idempotency-key': 'revoke-1' },
      body: '{}',
    });
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toMatchObject({ id: regBody.device.id, revoked_at: expect.any(String) });

    // Revoked device's session now gets 401 immediately, while the backup device's session still works.
    expect((await webApp.request('/api/v1/account', { headers: { cookie: cookie2 } })).status).toBe(401);
    expect((await webApp.request('/api/v1/account', { headers: { cookie: cookie3 } })).status).toBe(200);

    // 8. Unauthenticated registration remains permanently closed.
    const statusAfterRevoke = await webApp.request('/api/v1/auth/status');
    expect(await statusAfterRevoke.json()).toMatchObject({ authenticated: false, has_passkeys: true });
    const rebootstrapOpts = await webApp.request('/api/v1/auth/register/options', {
      method: 'POST',
      headers: JSON_POST_HEADERS,
      body: '{}',
    });
    expect(rebootstrapOpts.status).toBe(401);

    // Audit chain is intact and contains auth events.
    const chain = await withTenant(appSql, tenant, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });

  it('burns challenges on failed verification, rejects duplicate credential_id with 400, and validates constructor options', async () => {
    const tenant = await newTenant();
    const auth = new AuthService({
      sql: appSql,
      tenantId: tenant,
      rpID: RP_ID,
      expectedOrigin: ORIGIN,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });

    // Constructor validation
    expect(() => new AuthService({ sql: appSql, tenantId: tenant, rpID: RP_ID, expectedOrigin: ORIGIN, sessionTtlMs: 0 })).toThrow(RangeError);
    expect(() => new AuthService({ sql: appSql, tenantId: tenant, rpID: RP_ID, expectedOrigin: ORIGIN, challengeTtlMs: -1 })).toThrow(RangeError);
    expect(() => new AuthService({ sql: appSql, tenantId: tenant, rpID: RP_ID, expectedOrigin: [] })).toThrow(RangeError);

    // Unconfigured bootstrapToken fails closed (CWE-862).
    const unconfigured = new AuthService({ sql: appSql, tenantId: tenant, rpID: RP_ID, expectedOrigin: ORIGIN });
    await expect(unconfigured.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN }))
      .rejects.toMatchObject({ status: 401, code: 'unauthenticated' });

    // Register first passkey
    const authenticator = new SimulatedAuthenticator();
    const regOpts = await auth.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN });
    const reg = await auth.finishRegistration({
      challengeId: regOpts.challengeId,
      response: authenticator.register(regOpts.options.challenge),
      deviceName: 'Primary Key',
      rawSessionToken: null,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });

    // Re-registering the same credential_id while authenticated returns 400 (not 500)
    const dupOpts = await auth.beginRegistration({ rawSessionToken: reg.sessionToken });
    await expect(auth.finishRegistration({
      challengeId: dupOpts.challengeId,
      response: authenticator.register(dupOpts.options.challenge),
      deviceName: 'Duplicate Key',
      rawSessionToken: reg.sessionToken,
    })).rejects.toMatchObject({ status: 400, code: 'invalid_params' });

    // Failed login burns the challenge permanently so a subsequent valid assertion on the same challengeId fails
    const loginOpts = await auth.beginAuthentication();
    const badAssertion = authenticator.authenticate(loginOpts.options.challenge, RP_ID, 'https://wrong-origin.example.test');
    await expect(auth.finishAuthentication({
      challengeId: loginOpts.challengeId,
      response: badAssertion,
    })).rejects.toMatchObject({ status: 401 });

    const validAssertion = authenticator.authenticate(loginOpts.options.challenge);
    await expect(auth.finishAuthentication({
      challengeId: loginOpts.challengeId,
      response: validAssertion,
    })).rejects.toMatchObject({ status: 401 });
  });

  it('isolates passkeys and sessions across tenants under Postgres RLS and never stores raw session tokens', async () => {
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const authA = new AuthService({
      sql: appSql,
      tenantId: tenantA,
      rpID: RP_ID,
      expectedOrigin: ORIGIN,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });
    const authB = new AuthService({
      sql: appSql,
      tenantId: tenantB,
      rpID: RP_ID,
      expectedOrigin: ORIGIN,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });

    const authenticator = new SimulatedAuthenticator();
    const regOpts = await authA.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN });
    const reg = await authA.finishRegistration({
      challengeId: regOpts.challengeId,
      response: authenticator.register(regOpts.options.challenge),
      deviceName: 'Tenant A Key',
      rawSessionToken: null,
      bootstrapToken: BOOTSTRAP_TOKEN,
    });

    // Tenant A session is valid for Tenant A, invisible to Tenant B.
    expect(await authA.verifySession(reg.sessionToken)).not.toBeNull();
    expect(await authB.verifySession(reg.sessionToken)).toBeNull();
    expect(await authB.listDevices()).toEqual([]);

    // Raw session token never appears in auth_sessions table.
    const rows = await withTenant(appSql, tenantA, (tx) => tx<{ token_hash: string }[]>`
      SELECT token_hash FROM auth_sessions`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(reg.sessionToken);
    expect(rows[0]!.token_hash).toHaveLength(64); // SHA-256 hex
  });

  it('prunes expired/used challenges and caps pending challenges with 429 rate_limited', async () => {
    const tenant = await newTenant();
    let nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
    const auth = new AuthService({
      sql: appSql,
      tenantId: tenant,
      rpID: RP_ID,
      expectedOrigin: ORIGIN,
      bootstrapToken: BOOTSTRAP_TOKEN,
      challengeTtlMs: 60_000,
      maxPendingChallenges: 2,
      now: () => new Date(nowMs),
    });

    await auth.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN });
    await auth.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN });
    await expect(auth.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
    });

    // Advance past challenge TTL: expired rows are pruned and new challenges succeed.
    nowMs += 61_000;
    await auth.beginRegistration({ rawSessionToken: null, bootstrapToken: BOOTSTRAP_TOKEN });
    const remaining = await withTenant(appSql, tenant, (tx) => tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM auth_challenges`);
    expect(remaining[0]!.n).toBe(1);
  });
});
