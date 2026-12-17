// A5: passkey login (WebAuthn via @simplewebauthn/server), opaque-token sessions, and device revocation.
// Every table is tenant-scoped under Postgres RLS (§11.5) and every state change writes to audit_events (§11.4).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Sql, TransactionSql } from 'postgres';
import type { Device } from '../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { appendAuditEvent } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_PENDING_CHALLENGES = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEVICE_NAME_LEN = 120;

export interface AuthServiceOptions {
  /** Postgres pool connected as nambox_app. */
  sql: Sql;
  tenantId: string;
  rpID: string;
  expectedOrigin: string | string[];
  rpName?: string;
  userName?: string;
  /**
   * One-time owner bootstrap secret (e.g. from NAMBOX_BOOTSTRAP_TOKEN) required to enroll the
   * first passkey when 0 passkeys exist. Fails closed if omitted or blank; permanently ignored
   * once any passkey is registered.
   */
  bootstrapToken?: string;
  sessionTtlMs?: number;
  challengeTtlMs?: number;
  /** Maximum active unexpired challenges per tenant before returning 429 rate_limited. Defaults to 32. */
  maxPendingChallenges?: number;
  now?: () => Date;
}

export interface AuthSession {
  id: string;
  passkeyId: string;
  deviceName: string;
  createdAt: string;
  expiresAt: string;
}

export interface AuthStatus {
  authenticated: boolean;
  has_passkeys: boolean;
  session: AuthSession | null;
}

interface PasskeyRow {
  id: string;
  credential_id: string;
  public_key: Buffer | Uint8Array;
  counter: number | string;
  transports: string[];
  device_name: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

interface SessionRow {
  id: string;
  passkey_id: string;
  device_name: string;
  created_at: Date;
  expires_at: Date;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  targetId?: string;
  value?: Device;
  error?: StoredError;
}

function sha256Hex(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function cleanDeviceName(raw: unknown): string {
  if (typeof raw !== 'string') return 'This device';
  const trimmed = raw.trim().replace(/[\r\n\t]+/g, ' ');
  if (!trimmed) return 'This device';
  return trimmed.slice(0, MAX_DEVICE_NAME_LEN);
}

export class AuthError extends Error {
  readonly status: 400 | 401 | 404 | 429;
  readonly code: 'unauthenticated' | 'invalid_params' | 'not_found' | 'rate_limited';

  constructor(
    status: 400 | 401 | 404 | 429,
    code: 'unauthenticated' | 'invalid_params' | 'not_found' | 'rate_limited',
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

function toDevice(row: PasskeyRow): Device {
  return {
    id: row.id,
    name: row.device_name,
    paired_at: row.created_at.toISOString(),
    last_seen_at: row.last_used_at ? row.last_used_at.toISOString() : null,
    revoked_at: row.revoked_at ? row.revoked_at.toISOString() : null,
  };
}

export class AuthService {
  private readonly rpName: string;
  private readonly userName: string;
  private readonly sessionTtlMs: number;
  private readonly challengeTtlMs: number;
  private readonly maxPendingChallenges: number;
  private readonly bootstrapTokenHash: Buffer | null;
  private readonly now: () => Date;

  constructor(private readonly o: AuthServiceOptions) {
    if (!o.rpID.trim()) throw new RangeError('rpID is required');
    const origins = Array.isArray(o.expectedOrigin) ? o.expectedOrigin : [o.expectedOrigin];
    if (origins.length === 0 || origins.some((orig) => typeof orig !== 'string' || !orig.trim())) {
      throw new RangeError('expectedOrigin must be a non-empty origin string or array of strings');
    }
    this.rpName = o.rpName ?? 'NamBox';
    this.userName = o.userName ?? 'owner';
    this.sessionTtlMs = o.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.challengeTtlMs = o.challengeTtlMs ?? DEFAULT_CHALLENGE_TTL_MS;
    this.maxPendingChallenges = o.maxPendingChallenges ?? DEFAULT_MAX_PENDING_CHALLENGES;
    const rawBootstrap = typeof o.bootstrapToken === 'string' ? o.bootstrapToken.trim() : '';
    this.bootstrapTokenHash = rawBootstrap
      ? createHash('sha256').update(rawBootstrap, 'utf8').digest()
      : null;
    // Do not retain the raw bootstrap secret on the options object.
    const { bootstrapToken: _omitted, ...safeOpts } = o;
    void _omitted;
    this.o = safeOpts;
    if (!Number.isFinite(this.sessionTtlMs) || this.sessionTtlMs < 1000) {
      throw new RangeError('sessionTtlMs must be a finite number of at least 1000 ms');
    }
    if (!Number.isFinite(this.challengeTtlMs) || this.challengeTtlMs <= 0) {
      throw new RangeError('challengeTtlMs must be a finite positive number');
    }
    if (!Number.isInteger(this.maxPendingChallenges) || this.maxPendingChallenges <= 0) {
      throw new RangeError('maxPendingChallenges must be a positive integer');
    }
    this.now = o.now ?? (() => new Date());
  }

  private _verifyBootstrapToken(provided: unknown): boolean {
    if (!this.bootstrapTokenHash || typeof provided !== 'string') return false;
    const trimmed = provided.trim();
    if (!trimmed) return false;
    const candidate = createHash('sha256').update(trimmed, 'utf8').digest();
    return timingSafeEqual(candidate, this.bootstrapTokenHash);
  }

  get sessionMaxAgeSeconds(): number {
    return Math.floor(this.sessionTtlMs / 1000);
  }

  /**
   * Returns whether any passkey has ever been registered for this tenant (closing first-passkey
   * bootstrap permanently even if all passkeys are later revoked) and whether the caller holds
   * a valid session.
   */
  async getStatus(rawToken: string | null): Promise<AuthStatus> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM auth_passkeys`;
      const hasPasskeys = (countRow?.n ?? 0) > 0;
      const session = rawToken ? await this._verifySessionTx(tx, rawToken) : null;
      return {
        authenticated: session !== null,
        has_passkeys: hasPasskeys,
        session,
      };
    });
  }

  /**
   * Starts passkey registration. During first-passkey bootstrap (0 passkeys ever registered),
   * requires a valid owner bootstrap token (fail-closed if none is configured). Once any passkey
   * exists (even if later revoked), the bootstrap token is ignored and an active authenticated
   * session verified inside the same transaction is required.
   */
  async beginRegistration(opts: {
    rawSessionToken?: string | null;
    callerSession?: AuthSession | null;
    bootstrapToken?: string | null;
  }): Promise<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
      const existing = await tx<{ credential_id: string; transports: string[] }[]>`
        SELECT credential_id, transports FROM auth_passkeys`;
      const verifiedSession = opts.rawSessionToken !== undefined
        ? (opts.rawSessionToken ? await this._verifySessionTx(tx, opts.rawSessionToken) : null)
        : (opts.callerSession ?? null);
      if (existing.length > 0) {
        if (!verifiedSession) {
          throw new AuthError(401, 'unauthenticated', 'Sign in with an existing passkey to register another device');
        }
      } else if (!this._verifyBootstrapToken(opts.bootstrapToken)) {
        throw new AuthError(401, 'unauthenticated', 'A valid one-time setup token is required to register the first passkey');
      }

      const options = await generateRegistrationOptions({
        rpName: this.rpName,
        rpID: this.o.rpID,
        userID: Buffer.from(this.o.tenantId, 'utf8'),
        userName: this.userName,
        userDisplayName: this.userName,
        attestationType: 'none',
        authenticatorSelection: {
          residentKey: 'required',
          userVerification: 'required',
        },
        excludeCredentials: existing.map((c) => ({
          id: c.credential_id,
          transports: c.transports as AuthenticatorTransport[],
        })),
      });

      const now = this.now();
      const challengeId = await this._insertChallengeTx(tx, 'register', options.challenge, now);
      return { challengeId, options };
    });
  }

  /**
   * Verifies the WebAuthn registration response, stores the passkey, and issues a new session.
   * Consumes the challenge in its own committed transaction before cryptographic verification
   * so failed attempts permanently burn the challenge.
   */
  async finishRegistration(opts: {
    challengeId: string;
    response: RegistrationResponseJSON;
    deviceName?: string;
    rawSessionToken?: string | null;
    callerSession?: AuthSession | null;
    bootstrapToken?: string | null;
  }): Promise<{ device: Device; session: AuthSession; sessionToken: string }> {
    if (!UUID.test(opts.challengeId)) {
      throw new AuthError(400, 'invalid_params', 'Invalid registration challenge');
    }
    const deviceName = cleanDeviceName(opts.deviceName);
    const now = this.now();

    // Commit challenge consumption in its own transaction before verification so a failed
    // verification never rolls back `used_at`.
    const expectedChallenge = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
      const [totalCount] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM auth_passkeys`;
      const verifiedSession = opts.rawSessionToken !== undefined
        ? (opts.rawSessionToken ? await this._verifySessionTx(tx, opts.rawSessionToken) : null)
        : (opts.callerSession ?? null);
      if ((totalCount?.n ?? 0) > 0) {
        if (!verifiedSession) {
          throw new AuthError(401, 'unauthenticated', 'Sign in with an existing passkey to register another device');
        }
      } else if (!this._verifyBootstrapToken(opts.bootstrapToken)) {
        throw new AuthError(401, 'unauthenticated', 'A valid one-time setup token is required to register the first passkey');
      }

      const [ch] = await tx<{ challenge: string }[]>`
        UPDATE auth_challenges
        SET used_at = ${now}
        WHERE id = ${opts.challengeId}
          AND kind = 'register'
          AND used_at IS NULL
          AND expires_at > ${now}
        RETURNING challenge`;
      if (!ch) {
        throw new AuthError(400, 'invalid_params', 'Registration challenge is missing, expired, or already used');
      }
      return ch.challenge;
    });

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: opts.response,
        expectedChallenge,
        expectedOrigin: this.o.expectedOrigin,
        expectedRPID: this.o.rpID,
        requireUserVerification: true,
      });
    } catch {
      throw new AuthError(400, 'invalid_params', 'Passkey registration could not be verified');
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw new AuthError(400, 'invalid_params', 'Passkey registration could not be verified');
    }

    const { credential } = verification.registrationInfo;
    const transports = Array.isArray(credential.transports) ? credential.transports : [];
    const passkeyId = uuidv7();

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
      const [totalCount] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM auth_passkeys`;
      const verifiedSession = opts.rawSessionToken !== undefined
        ? (opts.rawSessionToken ? await this._verifySessionTx(tx, opts.rawSessionToken, true) : null)
        : (opts.callerSession ?? null);
      if ((totalCount?.n ?? 0) > 0 && !verifiedSession) {
        throw new AuthError(401, 'unauthenticated', 'Sign in with an existing passkey to register another device');
      }

      const [dup] = await tx<{ id: string }[]>`
        SELECT id FROM auth_passkeys WHERE credential_id = ${credential.id}`;
      if (dup) {
        throw new AuthError(400, 'invalid_params', 'This passkey is already registered');
      }

      await tx`
        INSERT INTO auth_passkeys
          (id, tenant_id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at)
        VALUES
          (${passkeyId}, ${this.o.tenantId}, ${credential.id}, ${Buffer.from(credential.publicKey)},
           ${credential.counter}, ${JSON.stringify(transports)}::text::jsonb, ${deviceName}, ${now}, ${now})`;

      const { session, sessionToken } = await this._createSessionTx(tx, passkeyId, deviceName, now);
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: this.o.tenantId,
        actorKind: 'owner',
        action: 'auth.passkey_register',
        outcome: 'committed',
        detail: { contract: true, passkey_id: passkeyId, device_name: deviceName },
      });

      return {
        device: {
          id: passkeyId,
          name: deviceName,
          paired_at: now.toISOString(),
          last_seen_at: now.toISOString(),
          revoked_at: null,
        },
        session,
        sessionToken,
      };
    });
  }

  /** Starts passkey sign-in by issuing a single-use authentication challenge. */
  async beginAuthentication(): Promise<{ challengeId: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const passkeys = await tx<{ credential_id: string; transports: string[] }[]>`
        SELECT credential_id, transports FROM auth_passkeys WHERE revoked_at IS NULL`;
      if (passkeys.length === 0) {
        throw new AuthError(404, 'not_found', 'No passkeys are registered yet');
      }

      const options = await generateAuthenticationOptions({
        rpID: this.o.rpID,
        userVerification: 'required',
        allowCredentials: passkeys.map((c) => ({
          id: c.credential_id,
          transports: c.transports as AuthenticatorTransport[],
        })),
      });

      const now = this.now();
      const challengeId = await this._insertChallengeTx(tx, 'authenticate', options.challenge, now);
      return { challengeId, options };
    });
  }

  /**
   * Verifies a WebAuthn assertion and issues a new opaque-token session.
   * Burns the challenge in its own committed transaction before assertion verification.
   */
  async finishAuthentication(opts: {
    challengeId: string;
    response: AuthenticationResponseJSON;
  }): Promise<{ session: AuthSession; sessionToken: string }> {
    if (!UUID.test(opts.challengeId)) {
      throw new AuthError(400, 'invalid_params', 'Invalid sign-in challenge');
    }
    const now = this.now();

    const expectedChallenge = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [ch] = await tx<{ challenge: string }[]>`
        UPDATE auth_challenges
        SET used_at = ${now}
        WHERE id = ${opts.challengeId}
          AND kind = 'authenticate'
          AND used_at IS NULL
          AND expires_at > ${now}
        RETURNING challenge`;
      if (!ch) {
        throw new AuthError(401, 'unauthenticated', 'Sign-in challenge is missing, expired, or already used');
      }
      return ch.challenge;
    });

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const credentialId = typeof opts.response?.id === 'string' ? opts.response.id : '';
      const [passkey] = await tx<PasskeyRow[]>`
        SELECT id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at, revoked_at
        FROM auth_passkeys
        WHERE credential_id = ${credentialId} AND revoked_at IS NULL
        FOR UPDATE`;
      if (!passkey) {
        throw new AuthError(401, 'unauthenticated', 'Passkey is unknown or revoked');
      }

      let verification;
      try {
        verification = await verifyAuthenticationResponse({
          response: opts.response,
          expectedChallenge,
          expectedOrigin: this.o.expectedOrigin,
          expectedRPID: this.o.rpID,
          requireUserVerification: true,
          credential: {
            id: passkey.credential_id,
            publicKey: new Uint8Array(passkey.public_key),
            counter: Number(passkey.counter),
            transports: passkey.transports as AuthenticatorTransport[],
          },
        });
      } catch {
        throw new AuthError(401, 'unauthenticated', 'Passkey sign-in could not be verified');
      }
      if (!verification.verified) {
        throw new AuthError(401, 'unauthenticated', 'Passkey sign-in could not be verified');
      }

      const nextCounter = verification.authenticationInfo.newCounter;
      await tx`
        UPDATE auth_passkeys
        SET counter = ${nextCounter}, last_used_at = ${now}
        WHERE id = ${passkey.id}`;

      const { session, sessionToken } = await this._createSessionTx(tx, passkey.id, passkey.device_name, now);
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: this.o.tenantId,
        actorKind: 'owner',
        action: 'auth.login',
        outcome: 'committed',
        detail: { contract: true, passkey_id: passkey.id, session_id: session.id },
      });
      return { session, sessionToken };
    });
  }

  /** Verifies an opaque session token; returns null if missing, expired, or revoked (or its passkey is revoked). */
  async verifySession(rawToken: string | null): Promise<AuthSession | null> {
    if (!rawToken) return null;
    return withTenant(this.o.sql, this.o.tenantId, (tx) => this._verifySessionTx(tx, rawToken));
  }

  /** Revokes the caller's current session immediately. */
  async logout(rawToken: string | null): Promise<void> {
    if (!rawToken) return;
    const now = this.now();
    const tokenHash = sha256Hex(rawToken);
    await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [revoked] = await tx<{ id: string }[]>`
        UPDATE auth_sessions
        SET revoked_at = ${now}
        WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
        RETURNING id`;
      if (revoked) {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: this.o.tenantId,
          actorKind: 'owner',
          action: 'auth.logout',
          outcome: 'committed',
          detail: { contract: true, session_id: revoked.id },
        });
      }
    });
  }

  /** Lists all registered passkey devices for this tenant (active and revoked). */
  async listDevices(): Promise<Device[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<PasskeyRow[]>`
        SELECT id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at, revoked_at
        FROM auth_passkeys
        ORDER BY created_at DESC, id DESC`;
      return rows.map(toDevice);
    });
  }

  /**
   * Revokes a passkey device (and all sessions created by it).
   * Idempotent under `idempotencyKey`; revoking an already-revoked device with a new key throws 409.
   */
  async revokeDevice(id: string, idempotencyKey: string): Promise<Device> {
    checkIdempotencyKey(idempotencyKey);
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:${idempotencyKey}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: IdempotencyEnvelope }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${idempotencyKey}`;
      if (seen && (seen.response.method !== 'revokeDevice' || (seen.response.targetId !== undefined && seen.response.targetId !== id))) {
        throw keyReused();
      }
      if (seen) {
        return seen.ok
          ? { ok: true as const, value: seen.response.value! }
          : { ok: false as const, error: seen.response.error! };
      }

      try {
        if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'Device not found');
        const now = this.now();
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
        const [passkey] = await tx<PasskeyRow[]>`
          SELECT id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at, revoked_at
          FROM auth_passkeys
          WHERE id = ${id}
          FOR UPDATE`;
        if (!passkey) throw new ApiError(404, 'not_found', 'Device not found');
        if (passkey.revoked_at) {
          throw new ApiError(409, 'already_revoked', 'This device was already revoked');
        }
        const [activeCount] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM auth_passkeys WHERE revoked_at IS NULL`;
        if ((activeCount?.n ?? 0) <= 1) {
          throw new ApiError(
            409,
            'invalid_params',
            'Cannot revoke your only active passkey — register another device first',
          );
        }

        await tx`UPDATE auth_passkeys SET revoked_at = ${now} WHERE id = ${id}`;
        await tx`UPDATE auth_sessions SET revoked_at = ${now} WHERE passkey_id = ${id} AND revoked_at IS NULL`;
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: this.o.tenantId,
          actorKind: 'owner',
          action: 'auth.device_revoke',
          outcome: 'committed',
          detail: { contract: true, passkey_id: id, device_name: passkey.device_name },
        });

        const device = toDevice({ ...passkey, revoked_at: now });
        const envelope: IdempotencyEnvelope = { method: 'revokeDevice', targetId: id, value: device };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, true, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: true as const, value: device };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) {
          if (error[k] !== undefined) extra[k] = error[k];
        }
        const storedErr: StoredError = { status: error.status, code: error.code, message: error.message, extra };
        const envelope: IdempotencyEnvelope = { method: 'revokeDevice', targetId: id, error: storedErr };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, false, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: false as const, error: storedErr };
      }
    });

    if (outcome.ok) return outcome.value;
    throw new ApiError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  }

  private async _insertChallengeTx(
    tx: TransactionSql,
    kind: 'register' | 'authenticate',
    challenge: string,
    now: Date,
  ): Promise<string> {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_challenges:${kind}`}, 0))`;
    await tx`DELETE FROM auth_challenges WHERE expires_at <= ${now} OR used_at IS NOT NULL`;
    const [pending] = await tx<{ n: number }[]>`
      SELECT count(*)::int AS n
      FROM auth_challenges
      WHERE kind = ${kind} AND used_at IS NULL AND expires_at > ${now}`;
    if ((pending?.n ?? 0) >= this.maxPendingChallenges) {
      throw new AuthError(429, 'rate_limited', 'Too many pending sign-in challenges; try again shortly');
    }
    const challengeId = uuidv7();
    const expiresAt = new Date(now.getTime() + this.challengeTtlMs);
    await tx`
      INSERT INTO auth_challenges (id, tenant_id, kind, challenge, expires_at, created_at)
      VALUES (${challengeId}, ${this.o.tenantId}, ${kind}, ${challenge}, ${expiresAt}, ${now})`;
    return challengeId;
  }

  private async _createSessionTx(
    tx: TransactionSql,
    passkeyId: string,
    deviceName: string,
    now: Date,
  ): Promise<{ session: AuthSession; sessionToken: string }> {
    const sessionId = uuidv7();
    const sessionToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(sessionToken);
    const expiresAt = new Date(now.getTime() + this.sessionTtlMs);
    await tx`
      INSERT INTO auth_sessions
        (id, tenant_id, passkey_id, token_hash, device_name, created_at, last_seen_at, expires_at)
      VALUES
        (${sessionId}, ${this.o.tenantId}, ${passkeyId}, ${tokenHash}, ${deviceName}, ${now}, ${now}, ${expiresAt})`;
    return {
      session: {
        id: sessionId,
        passkeyId,
        deviceName,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      },
      sessionToken,
    };
  }

  private async _verifySessionTx(
    tx: TransactionSql,
    rawToken: string,
    lockForShare = false,
  ): Promise<AuthSession | null> {
    const now = this.now();
    const tokenHash = sha256Hex(rawToken);
    const [row] = lockForShare
      ? await tx<SessionRow[]>`
          SELECT s.id, s.passkey_id, s.device_name, s.created_at, s.expires_at
          FROM auth_sessions s
          JOIN auth_passkeys p ON p.id = s.passkey_id
          WHERE s.token_hash = ${tokenHash}
            AND s.revoked_at IS NULL
            AND p.revoked_at IS NULL
            AND s.expires_at > ${now}
          LIMIT 1
          FOR SHARE OF s, p`
      : await tx<SessionRow[]>`
          SELECT s.id, s.passkey_id, s.device_name, s.created_at, s.expires_at
          FROM auth_sessions s
          JOIN auth_passkeys p ON p.id = s.passkey_id
          WHERE s.token_hash = ${tokenHash}
            AND s.revoked_at IS NULL
            AND p.revoked_at IS NULL
            AND s.expires_at > ${now}
          LIMIT 1`;
    if (!row) return null;
    return {
      id: row.id,
      passkeyId: row.passkey_id,
      deviceName: row.device_name,
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
    };
  }
}
