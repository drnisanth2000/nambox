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
import type { SecretStore } from '../secrets/store.js';
import { hashPassword, validatePasswordStrength, verifyPassword } from './password.js';
import { buildOtpAuthUri, generateTotpSecret, verifyTotp } from './totp.js';

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_PENDING_CHALLENGES = 32;
const DEFAULT_MAX_FAILED_PASSWORD_ATTEMPTS = 5;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_RATE_LIMIT_BUCKETS = 256;
const PASSWORD_CRED_PREFIX = 'password-totp:';
const PASSWORD_SECRET_NAME = 'auth_password_totp';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEVICE_NAME_LEN = 120;

interface StoredPasswordCredential {
  email: string;
  passwordHash: string;
  totpSecret: string;
  deviceId: string;
}

interface PendingPasswordSetup {
  challengeId: string;
  email: string;
  passwordHash: string;
  totpSecret: string;
  deviceName: string;
  expiresAt: string;
}

interface RateLimitBucket {
  failures: number;
  resetAtMs: number;
}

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
   * first credential when 0 credentials exist. Fails closed if omitted or blank; permanently ignored
   * once any credential is registered.
   */
  bootstrapToken?: string;
  /** Optional encrypted SecretStore enabling Email + Password + TOTP 2FA (V2-06). */
  secrets?: SecretStore;
  sessionTtlMs?: number;
  challengeTtlMs?: number;
  /** Maximum active unexpired challenges per tenant before returning 429 rate_limited. Defaults to 32. */
  maxPendingChallenges?: number;
  /** Maximum failed password+TOTP attempts per window before 429 rate_limited. Defaults to 5. */
  maxFailedPasswordAttempts?: number;
  /** Rate limit window in milliseconds. Defaults to 15 minutes. */
  rateLimitWindowMs?: number;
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
  has_password_auth: boolean;
  has_credentials: boolean;
  session: AuthSession | null;
}

function pendingSecretName(challengeId: string): string {
  return `auth_pw_pending_${challengeId.replaceAll('-', '').toLowerCase()}`;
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
  private readonly maxFailedPasswordAttempts: number;
  private readonly rateLimitWindowMs: number;
  private readonly secrets: SecretStore | null;
  private readonly rateLimitBuckets = new Map<string, RateLimitBucket>();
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
    this.maxFailedPasswordAttempts = o.maxFailedPasswordAttempts ?? DEFAULT_MAX_FAILED_PASSWORD_ATTEMPTS;
    this.rateLimitWindowMs = o.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.secrets = o.secrets ?? null;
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
    if (!Number.isInteger(this.maxFailedPasswordAttempts) || this.maxFailedPasswordAttempts <= 0) {
      throw new RangeError('maxFailedPasswordAttempts must be a positive integer');
    }
    if (!Number.isFinite(this.rateLimitWindowMs) || this.rateLimitWindowMs <= 0) {
      throw new RangeError('rateLimitWindowMs must be a finite positive number');
    }
    this.now = o.now ?? (() => new Date());
  }

  /** Clears the bounded in-memory failed-attempt rate limit table (V2-25). */
  clearRateLimits(): void {
    this.rateLimitBuckets.clear();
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
   * Returns whether any WebAuthn passkey or password+TOTP credential has been registered for this
   * tenant (closing first-time bootstrap permanently even if later revoked) and whether the caller
   * holds a valid session.
   */
  async getStatus(rawToken: string | null): Promise<AuthStatus> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [counts] = await tx<{ passkeys: number; passwords: number; total: number }[]>`
        SELECT
          count(*) FILTER (WHERE credential_id NOT LIKE ${`${PASSWORD_CRED_PREFIX}%`} AND revoked_at IS NULL)::int AS passkeys,
          count(*) FILTER (WHERE credential_id LIKE ${`${PASSWORD_CRED_PREFIX}%`} AND revoked_at IS NULL)::int AS passwords,
          count(*)::int AS total
        FROM auth_passkeys`;
      const hasPasskeys = (counts?.passkeys ?? 0) > 0;
      const hasPasswordAuth = (counts?.passwords ?? 0) > 0;
      const hasCredentials = (counts?.total ?? 0) > 0;
      const session = rawToken ? await this._verifySessionTx(tx, rawToken) : null;
      return {
        authenticated: session !== null,
        has_passkeys: hasPasskeys,
        has_password_auth: hasPasswordAuth,
        has_credentials: hasCredentials,
        session,
      };
    });
  }

  /**
   * Starts passkey registration. During first-passkey bootstrap (0 credentials ever registered),
   * requires a valid owner bootstrap token (fail-closed if none is configured). Once any credential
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
      const realPasskeys = existing.filter((c) => !c.credential_id.startsWith(PASSWORD_CRED_PREFIX));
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
        excludeCredentials: realPasskeys.map((c) => ({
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
        SELECT credential_id, transports
        FROM auth_passkeys
        WHERE revoked_at IS NULL
          AND credential_id NOT LIKE ${`${PASSWORD_CRED_PREFIX}%`}`;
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

  /**
   * Returns true if `rawToken` matches a real session row in `auth_sessions` that has expired
   * or been revoked (returns false for unknown/bogus tokens).
   */
  async hasExpiredSession(rawToken: string | null): Promise<boolean> {
    if (!rawToken) return false;
    const now = this.now();
    const tokenHash = sha256Hex(rawToken);
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<{ exists: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM auth_sessions
          WHERE token_hash = ${tokenHash}
            AND (revoked_at IS NOT NULL OR expires_at <= ${now})
        ) AS exists`;
      return row?.exists === true;
    });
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

  private _requireSecrets(): SecretStore {
    if (!this.secrets) {
      throw new AuthError(400, 'invalid_params', 'Password and authenticator sign-in is not configured on this server');
    }
    return this.secrets;
  }

  private _rateLimitKey(email: string): string {
    return createHash('sha256').update(`${this.o.tenantId}:${email.toLowerCase()}`, 'utf8').digest('hex');
  }

  private readonly activeScryptCount = { value: 0 };

  private _pruneRateLimits(nowMs: number): void {
    for (const [k, v] of this.rateLimitBuckets) {
      if (v.resetAtMs <= nowMs) this.rateLimitBuckets.delete(k);
    }
    if (this.rateLimitBuckets.size < MAX_RATE_LIMIT_BUCKETS) return;
    // Never evict an actively locked-out bucket during FIFO pruning (prevents dummy-email bypass).
    for (const [k, v] of this.rateLimitBuckets) {
      if (k === '__global__') continue;
      if (v.failures < this.maxFailedPasswordAttempts) {
        this.rateLimitBuckets.delete(k);
        if (this.rateLimitBuckets.size < MAX_RATE_LIMIT_BUCKETS) return;
      }
    }
  }

  private _assertNotRateLimited(key: string, nowMs: number): void {
    for (const k of ['__global__', key]) {
      const bucket = this.rateLimitBuckets.get(k);
      if (!bucket) continue;
      if (bucket.resetAtMs <= nowMs) {
        this.rateLimitBuckets.delete(k);
        continue;
      }
      const limit = k === '__global__'
        ? Math.max(this.maxFailedPasswordAttempts * 3, 15)
        : this.maxFailedPasswordAttempts;
      if (bucket.failures >= limit) {
        throw new AuthError(429, 'rate_limited', 'Too many failed sign-in attempts; wait before trying again');
      }
    }
  }

  private _bumpBucket(key: string, nowMs: number): RateLimitBucket | null {
    const existing = this.rateLimitBuckets.get(key);
    if (!existing || existing.resetAtMs <= nowMs) {
      this._pruneRateLimits(nowMs);
      if (this.rateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS && key !== '__global__' && !this.rateLimitBuckets.has(key)) {
        // Table saturated with locked-out entries; fail closed under global limit.
        return null;
      }
      const fresh: RateLimitBucket = { failures: 1, resetAtMs: nowMs + this.rateLimitWindowMs };
      this.rateLimitBuckets.set(key, fresh);
      return fresh;
    }
    existing.failures += 1;
    return existing;
  }

  private _recordPasswordFailure(key: string, nowMs: number): Array<[string, RateLimitBucket]> {
    const reserved: Array<[string, RateLimitBucket]> = [];
    const userBucket = this._bumpBucket(key, nowMs);
    if (userBucket) reserved.push([key, userBucket]);
    const globalBucket = this._bumpBucket('__global__', nowMs);
    if (globalBucket) reserved.push(['__global__', globalBucket]);
    return reserved;
  }

  private _refundPasswordAttempt(reserved: Array<[string, RateLimitBucket]>): void {
    for (const [k, bucket] of reserved) {
      // Only refund if this exact bucket instance is still current (never erase a newer window's failure).
      if (this.rateLimitBuckets.get(k) !== bucket) continue;
      bucket.failures -= 1;
      if (bucket.failures <= 0) this.rateLimitBuckets.delete(k);
    }
  }

  /**
   * Begins Email + Password + Authenticator TOTP enrollment (V2-06).
   * Requires the one-time bootstrap token when 0 credentials exist; requires an active verified
   * session once any passkey or password credential exists.
   */
  async beginPasswordSetup(opts: {
    email: string;
    password: string;
    deviceName?: string;
    rawSessionToken?: string | null;
    bootstrapToken?: string | null;
  }): Promise<{ challengeId: string; totpSecret: string; otpauthUri: string; expiresAt: string }> {
    const secrets = this._requireSecrets();
    const email = typeof opts.email === 'string' ? opts.email.trim().toLowerCase() : '';
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
      throw new AuthError(400, 'invalid_params', 'Enter a valid email address');
    }
    const pwErr = validatePasswordStrength(opts.password);
    if (pwErr) {
      throw new AuthError(400, 'invalid_params', pwErr);
    }
    if (this.activeScryptCount.value >= 4) {
      throw new AuthError(429, 'rate_limited', 'Too many sign-in checks running at once; try again in a moment');
    }
    const deviceName = cleanDeviceName(opts.deviceName ?? 'NamBox Desktop');
    const now = this.now();

    // Reserve scrypt slot synchronously BEFORE awaiting DB auth so concurrent calls cannot bypass the cap.
    this.activeScryptCount.value += 1;
    let challengeId: string;
    let expiresAt: string;
    let passwordHash: string;
    try {
      // Gate authorization BEFORE hashing password or issuing challenge.
      const res = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
        const [countRow] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM auth_passkeys`;
        const verifiedSession = opts.rawSessionToken
          ? await this._verifySessionTx(tx, opts.rawSessionToken)
          : null;
        if ((countRow?.n ?? 0) > 0) {
          if (!verifiedSession) {
            throw new AuthError(401, 'unauthenticated', 'Sign in first to set up password and authenticator sign-in');
          }
        } else if (!this._verifyBootstrapToken(opts.bootstrapToken)) {
          throw new AuthError(401, 'unauthenticated', 'A valid one-time setup token is required to set up sign-in');
        }
        const expiredPending = await tx<{ name: string }[]>`
          SELECT s.name FROM secrets s
          WHERE starts_with(s.name, 'auth_pw_pending_')
            AND NOT EXISTS (
              SELECT 1 FROM auth_challenges c
              WHERE c.kind = 'register'
                AND c.used_at IS NULL
                AND c.expires_at > ${now}
                AND s.name = 'auth_pw_pending_' || replace(c.id::text, '-', '')
            )`;
        for (const row of expiredPending) {
          await secrets.remove(this.o.tenantId, row.name, { id: null, kind: 'system' }, tx);
        }
        const id = await this._insertChallengeTx(tx, 'register', sha256Hex(`pw-setup:${email}`), now);
        return { challengeId: id, expiresAt: new Date(now.getTime() + this.challengeTtlMs).toISOString() };
      });
      challengeId = res.challengeId;
      expiresAt = res.expiresAt;
      passwordHash = await hashPassword(opts.password);
    } finally {
      this.activeScryptCount.value -= 1;
    }
    const totpSecret = generateTotpSecret();
    const pending: PendingPasswordSetup = {
      challengeId,
      email,
      passwordHash,
      totpSecret,
      deviceName,
      expiresAt,
    };
    await secrets.put(this.o.tenantId, pendingSecretName(challengeId), JSON.stringify(pending), {
      id: this.o.tenantId,
      kind: 'owner',
    });

    return {
      challengeId,
      totpSecret,
      otpauthUri: buildOtpAuthUri({ issuer: this.rpName, accountName: email, secretBase32: totpSecret }),
      expiresAt,
    };
  }

  /**
   * Completes Email + Password + Authenticator TOTP enrollment by verifying the first 6-digit
   * code, sealing the credential in SecretStore atomically inside the same locked DB transaction
   * as the logical device row, and issuing a 30-day session.
   */
  async finishPasswordSetup(opts: {
    challengeId: string;
    totpCode: string;
    rawSessionToken?: string | null;
    bootstrapToken?: string | null;
  }): Promise<{ device: Device; session: AuthSession; sessionToken: string }> {
    const secrets = this._requireSecrets();
    if (!UUID.test(opts.challengeId)) {
      throw new AuthError(400, 'invalid_params', 'Invalid setup challenge');
    }
    const now = this.now();
    const pendingName = pendingSecretName(opts.challengeId);

    // Burn challenge atomically before reading/verifying pending secret.
    await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
      const [countRow] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM auth_passkeys`;
      const verifiedSession = opts.rawSessionToken
        ? await this._verifySessionTx(tx, opts.rawSessionToken, true)
        : null;
      if ((countRow?.n ?? 0) > 0) {
        if (!verifiedSession) {
          throw new AuthError(401, 'unauthenticated', 'Sign in first to set up password and authenticator sign-in');
        }
      } else if (!this._verifyBootstrapToken(opts.bootstrapToken)) {
        throw new AuthError(401, 'unauthenticated', 'A valid one-time setup token is required to set up sign-in');
      }
      const [ch] = await tx<{ id: string }[]>`
        UPDATE auth_challenges
        SET used_at = ${now}
        WHERE id = ${opts.challengeId}
          AND kind = 'register'
          AND used_at IS NULL
          AND expires_at > ${now}
        RETURNING id`;
      if (!ch) {
        throw new AuthError(400, 'invalid_params', 'Setup challenge is missing, expired, or already used');
      }
    });

    const pendingRaw = await secrets.get(this.o.tenantId, pendingName);
    if (!pendingRaw) {
      throw new AuthError(400, 'invalid_params', 'No pending password setup found');
    }
    let pending: PendingPasswordSetup;
    try {
      pending = JSON.parse(pendingRaw) as PendingPasswordSetup;
    } catch {
      await secrets.remove(this.o.tenantId, pendingName, { id: this.o.tenantId, kind: 'owner' });
      throw new AuthError(400, 'invalid_params', 'Pending password setup could not be read');
    }
    if (
      pending.challengeId.toLowerCase() !== opts.challengeId.toLowerCase()
      || Date.parse(pending.expiresAt) <= now.getTime()
    ) {
      await secrets.remove(this.o.tenantId, pendingName, { id: this.o.tenantId, kind: 'owner' });
      throw new AuthError(400, 'invalid_params', 'Setup challenge has expired');
    }

    const matchedStep = verifyTotp(pending.totpSecret, opts.totpCode, now.getTime());
    if (matchedStep === null) {
      await secrets.remove(this.o.tenantId, pendingName, { id: this.o.tenantId, kind: 'owner' });
      throw new AuthError(400, 'invalid_params', 'The 6-digit authenticator code did not match');
    }

    const deviceId = uuidv7();
    const stored: StoredPasswordCredential = {
      email: pending.email,
      passwordHash: pending.passwordHash,
      totpSecret: pending.totpSecret,
      deviceId,
    };

    // Perform credential sealing, device row rotation, session creation, pending cleanup, and
    // FOR SHARE session re-check atomically inside one locked transaction.
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:auth_register`}, 0))`;
      const [countRow] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM auth_passkeys`;
      const verifiedSession = opts.rawSessionToken
        ? await this._verifySessionTx(tx, opts.rawSessionToken, true)
        : null;
      if ((countRow?.n ?? 0) > 0 && !verifiedSession) {
        throw new AuthError(401, 'unauthenticated', 'Sign in first to set up password and authenticator sign-in');
      }

      // Revoke any previous password-totp credential row so only one active password credential exists.
      await tx`
        UPDATE auth_passkeys
        SET revoked_at = ${now}
        WHERE credential_id LIKE ${`${PASSWORD_CRED_PREFIX}%`}
          AND revoked_at IS NULL`;
      await tx`
        UPDATE auth_sessions s
        SET revoked_at = ${now}
        FROM auth_passkeys p
        WHERE s.passkey_id = p.id
          AND p.credential_id LIKE ${`${PASSWORD_CRED_PREFIX}%`}
          AND s.revoked_at IS NULL`;

      await tx`
        INSERT INTO auth_passkeys
          (id, tenant_id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at)
        VALUES
          (${deviceId}, ${this.o.tenantId}, ${`${PASSWORD_CRED_PREFIX}${deviceId}`}, ${Buffer.from([0])},
           ${matchedStep}, '["internal"]'::jsonb, ${pending.deviceName}, ${now}, ${now})`;

      await secrets.put(this.o.tenantId, PASSWORD_SECRET_NAME, JSON.stringify(stored), {
        id: this.o.tenantId,
        kind: 'owner',
      }, tx);
      await secrets.remove(this.o.tenantId, pendingName, {
        id: this.o.tenantId,
        kind: 'owner',
      }, tx);

      const { session, sessionToken } = await this._createSessionTx(tx, deviceId, pending.deviceName, now);
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: this.o.tenantId,
        actorKind: 'owner',
        action: 'auth.password_register',
        outcome: 'committed',
        detail: { contract: true, passkey_id: deviceId, device_name: pending.deviceName, method: 'password_totp' },
      });

      return {
        device: {
          id: deviceId,
          name: pending.deviceName,
          paired_at: now.toISOString(),
          last_seen_at: now.toISOString(),
          revoked_at: null,
        },
        session,
        sessionToken,
      };
    });
  }

  /**
   * Signs in with Email + Password (scrypt) + 6-digit Authenticator TOTP code (V2-06).
   * Enforces per-email + global rate limiting, bounded concurrent scrypt checks, and atomic TOTP
   * step replay protection.
   */
  async loginWithPasswordTotp(opts: {
    email: string;
    password: string;
    totpCode: string;
  }): Promise<{ session: AuthSession; sessionToken: string }> {
    const secrets = this._requireSecrets();
    const email = typeof opts.email === 'string' ? opts.email.trim().toLowerCase() : '';
    const password = typeof opts.password === 'string' ? opts.password : '';
    const totpCode = typeof opts.totpCode === 'string' ? opts.totpCode : '';
    const now = this.now();
    const nowMs = now.getTime();
    const rlKey = this._rateLimitKey(email || 'unknown');
    this._assertNotRateLimited(rlKey, nowMs);
    if (this.activeScryptCount.value >= 4) {
      throw new AuthError(429, 'rate_limited', 'Too many sign-in checks running at once; try again in a moment');
    }

    // Reserve an attempt slot BEFORE awaiting scrypt so parallel guesses cannot race past the limit.
    const reservedBuckets = this._recordPasswordFailure(rlKey, nowMs);
    const auditFailure = async (reason: string) => {
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: this.o.tenantId,
          actorKind: 'owner',
          action: 'auth.password_failed',
          outcome: 'refused',
          reason,
          detail: { contract: true, method: 'password_totp' },
        });
      });
    };

    let rawCred: string | null;
    try {
      rawCred = await secrets.get(this.o.tenantId, PASSWORD_SECRET_NAME);
    } catch {
      await auditFailure('unreadable');
      throw new AuthError(401, 'unauthenticated', 'Invalid email, password, or authenticator code');
    }
    if (!rawCred) {
      await auditFailure('not_configured');
      throw new AuthError(401, 'unauthenticated', 'Invalid email, password, or authenticator code');
    }
    let stored: StoredPasswordCredential;
    try {
      const parsed = JSON.parse(rawCred) as Partial<StoredPasswordCredential> | null;
      if (
        !parsed
        || typeof parsed.email !== 'string'
        || typeof parsed.passwordHash !== 'string'
        || typeof parsed.totpSecret !== 'string'
        || typeof parsed.deviceId !== 'string'
      ) {
        throw new Error('malformed stored password credential');
      }
      stored = parsed as StoredPasswordCredential;
    } catch {
      await auditFailure('unreadable');
      throw new AuthError(401, 'unauthenticated', 'Invalid email, password, or authenticator code');
    }

    const emailA = createHash('sha256').update(email, 'utf8').digest();
    const emailB = createHash('sha256').update(stored.email.toLowerCase(), 'utf8').digest();
    const emailOk = timingSafeEqual(emailA, emailB);
    this.activeScryptCount.value += 1;
    let passwordOk = false;
    try {
      passwordOk = await verifyPassword(password, stored.passwordHash);
    } finally {
      this.activeScryptCount.value -= 1;
    }
    let matchedStep: number | null = null;
    try {
      matchedStep = verifyTotp(stored.totpSecret, totpCode, nowMs);
    } catch {
      matchedStep = null;
    }

    if (!emailOk || !passwordOk || matchedStep === null) {
      await auditFailure('bad_credentials');
      throw new AuthError(401, 'unauthenticated', 'Invalid email, password, or authenticator code');
    }

    const credId = `${PASSWORD_CRED_PREFIX}${stored.deviceId}`;
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [row] = await tx<PasskeyRow[]>`
        SELECT id, credential_id, public_key, counter, transports, device_name, created_at, last_used_at, revoked_at
        FROM auth_passkeys
        WHERE id = ${stored.deviceId}
          AND credential_id = ${credId}
          AND revoked_at IS NULL
        FOR UPDATE`;
      if (!row) {
        return { ok: false as const, reason: 'device_revoked' };
      }
      if (matchedStep <= Number(row.counter)) {
        return { ok: false as const, reason: 'totp_replay' };
      }

      await tx`
        UPDATE auth_passkeys
        SET counter = ${matchedStep}, last_used_at = ${now}
        WHERE id = ${row.id}`;
      const { session, sessionToken } = await this._createSessionTx(tx, row.id, row.device_name, now);
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: this.o.tenantId,
        actorKind: 'owner',
        action: 'auth.login',
        outcome: 'committed',
        detail: { contract: true, passkey_id: row.id, session_id: session.id, method: 'password_totp' },
      });
      return { ok: true as const, session, sessionToken };
    });

    if (!outcome.ok) {
      await auditFailure(outcome.reason);
      throw new AuthError(
        401,
        'unauthenticated',
        outcome.reason === 'totp_replay'
          ? 'This authenticator code was already used. Wait for the next 6-digit code.'
          : 'Invalid email, password, or authenticator code',
      );
    }

    this._refundPasswordAttempt(reservedBuckets);
    const reservedUser = reservedBuckets.find(([k]) => k === rlKey)?.[1];
    if (reservedUser && this.rateLimitBuckets.get(rlKey) === reservedUser) {
      this.rateLimitBuckets.delete(rlKey);
    }
    return { session: outcome.session, sessionToken: outcome.sessionToken };
  }
}
