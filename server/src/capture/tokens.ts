// GB10 (V2-37): Scoped, revocable Quick Capture bearer tokens for iPhone Apple Shortcut.
// Zero DB migrations: hashed token metadata is persisted via SecretStore (AES-256-GCM, tenant-RLS)
// or an injectable store for tests. Plaintext tokens are NEVER stored and are returned ONCE on mint.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Sql } from 'postgres';
import { uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import type { SecretStore } from '../secrets/index.js';

export const CAPTURE_TOKEN_PREFIX = 'nbcap_';
export const CAPTURE_TOKEN_SCOPE = 'capture:write' as const;
export const CAPTURE_SECRET_NAME = 'capture_tokens_v1';
export const MAX_CAPTURE_TOKENS_PER_TENANT = 50;
export const DEFAULT_CAPTURE_TOKEN_TTL_DAYS = 90;
export const MAX_CAPTURE_TOKEN_TTL_DAYS = 365;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CaptureTokenScope = typeof CAPTURE_TOKEN_SCOPE;

export interface StoredCaptureToken {
  id: string;
  label: string;
  scope: CaptureTokenScope;
  token_hash: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface PublicCaptureToken {
  id: string;
  label: string;
  scope: CaptureTokenScope;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  active: boolean;
}

export interface AppleShortcutSetup {
  name: string;
  endpoint: string;
  method: 'POST';
  headers: {
    Authorization: string;
    'Content-Type': 'application/json';
    'Idempotency-Key': string;
    'CF-Access-Client-Id'?: string;
    'CF-Access-Client-Secret'?: string;
  };
  body_template: {
    text: string;
    source: 'iphone_shortcut';
  };
  steps: readonly string[];
}

export interface MintedCaptureToken extends PublicCaptureToken {
  /** Shown ONCE on creation; never stored in plaintext or returned again. */
  token: string;
  shortcut_setup: AppleShortcutSetup;
}

export class CaptureAuthError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 422;
  readonly code: string;

  constructor(status: 400 | 401 | 403 | 404 | 409 | 422, code: string, message: string) {
    super(message);
    this.name = 'CaptureAuthError';
    this.status = status;
    this.code = code;
  }
}

export interface CaptureTokenStore {
  load(): Promise<StoredCaptureToken[]>;
  save(tokens: StoredCaptureToken[]): Promise<void>;
  /** Optional atomic read-modify-write hook (used for Postgres advisory-locked transactions). */
  mutate?<T>(fn: (tokens: StoredCaptureToken[]) => Promise<{ next: StoredCaptureToken[] | null; result: T }>): Promise<T>;
}

export class MemoryCaptureTokenStore implements CaptureTokenStore {
  private tokens: StoredCaptureToken[] = [];

  async load(): Promise<StoredCaptureToken[]> {
    return this.tokens.map((t) => ({ ...t }));
  }

  async save(tokens: StoredCaptureToken[]): Promise<void> {
    this.tokens = tokens.map((t) => ({ ...t }));
  }
}

export class SecretStoreCaptureTokenStore implements CaptureTokenStore {
  constructor(
    private readonly secretStore: SecretStore,
    private readonly tenantId: string,
    private readonly sql?: Sql,
  ) {}

  private parse(raw: string | null): StoredCaptureToken[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isStoredCaptureToken);
    } catch {
      return [];
    }
  }

  async load(): Promise<StoredCaptureToken[]> {
    return this.parse(await this.secretStore.get(this.tenantId, CAPTURE_SECRET_NAME));
  }

  async save(tokens: StoredCaptureToken[]): Promise<void> {
    await this.secretStore.put(
      this.tenantId,
      CAPTURE_SECRET_NAME,
      JSON.stringify(tokens),
      { id: this.tenantId, kind: 'owner' },
    );
  }

  async mutate<T>(
    fn: (tokens: StoredCaptureToken[]) => Promise<{ next: StoredCaptureToken[] | null; result: T }>,
  ): Promise<T> {
    if (!this.sql) {
      const current = await this.load();
      const { next, result } = await fn(current);
      if (next !== null) await this.save(next);
      return result;
    }
    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.tenantId}:${CAPTURE_SECRET_NAME}`}, 0))`;
      const current = this.parse(await this.secretStore.get(this.tenantId, CAPTURE_SECRET_NAME, tx));
      const { next, result } = await fn(current);
      if (next !== null) {
        await this.secretStore.put(
          this.tenantId,
          CAPTURE_SECRET_NAME,
          JSON.stringify(next),
          { id: this.tenantId, kind: 'owner' },
          tx,
        );
      }
      return result;
    });
  }
}

function isStoredCaptureToken(v: unknown): v is StoredCaptureToken {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === 'string'
    && typeof o.label === 'string'
    && o.scope === CAPTURE_TOKEN_SCOPE
    && typeof o.token_hash === 'string'
    && /^[0-9a-f]{64}$/.test(o.token_hash)
    && typeof o.created_at === 'string'
    && typeof o.expires_at === 'string'
    && (o.revoked_at === null || typeof o.revoked_at === 'string')
    && (o.last_used_at === null || typeof o.last_used_at === 'string')
  );
}

export function hashCaptureToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function constantTimeHashEquals(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, 'utf8');
  const bBuf = Buffer.from(bHex, 'utf8');
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

export function buildAppleShortcutSetup(baseUrl = 'https://your-nambox-host'): AppleShortcutSetup {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    name: 'NamBox Quick Capture',
    endpoint: `${cleanBase}/api/v1/capture`,
    method: 'POST',
    headers: {
      Authorization: 'Bearer <paste token shown once above>',
      'Content-Type': 'application/json',
      'Idempotency-Key': '<fresh UUID generated per run>',
      'CF-Access-Client-Id': '<optional: Cloudflare Access Service Token Client ID if behind Zero Trust>',
      'CF-Access-Client-Secret': '<optional: Cloudflare Access Service Token Client Secret if behind Zero Trust>',
    },
    body_template: {
      text: '<Shortcut Input or Dictated Text>',
      source: 'iphone_shortcut',
    },
    steps: [
      '1. Open the Apple Shortcuts app on iPhone and create a new Shortcut named "NamBox Quick Capture".',
      '2. Add "Ask for Input" (Text) or enable "Show in Share Sheet" for Text and URLs.',
      '3. Generate a fresh UUID per run (or omit Idempotency-Key) and add "Get Contents of URL" with Method POST, Content-Type application/json, Authorization header set to Bearer <your token>, and JSON body {"text": Shortcut Input, "source": "iphone_shortcut"}.',
      '4. If your NamBox host sits behind Cloudflare Access Zero Trust, also add CF-Access-Client-Id and CF-Access-Client-Secret headers for your Service Token.',
      '5. Add "Show Notification" confirming "Captured to NamBox Inbox".',
    ],
  };
}

export interface CaptureTokenServiceOptions {
  store: CaptureTokenStore;
  now?: () => Date;
  baseUrl?: string;
}

export class CaptureTokenService {
  private readonly store: CaptureTokenStore;
  private readonly now: () => Date;
  private readonly baseUrl: string;
  private mutationTail: Promise<void> = Promise.resolve();
  /** Bounded in-memory last_used_at map (V2-25) so verify() avoids rewriting secrets & audit_events on every capture (Qodo #15). */
  private readonly lastUsedByTokenId = new Map<string, string>();

  constructor(opts: CaptureTokenServiceOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => new Date());
    this.baseUrl = opts.baseUrl ?? 'https://your-nambox-host';
  }

  /** Serializes all read-modify-write operations (mint, revoke) in-process. */
  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async atomicMutate<T>(
    fn: (tokens: StoredCaptureToken[]) => Promise<{ next: StoredCaptureToken[] | null; result: T }>,
  ): Promise<T> {
    return this.runSerialized(async () => {
      if (this.store.mutate) {
        return this.store.mutate(fn);
      }
      const current = await this.store.load();
      const { next, result } = await fn(current);
      if (next !== null) await this.store.save(next);
      return result;
    });
  }

  private isActive(row: StoredCaptureToken, nowMs: number): boolean {
    const expMs = Date.parse(row.expires_at);
    return row.revoked_at === null && Number.isFinite(expMs) && expMs > nowMs;
  }

  private toPublic(row: StoredCaptureToken, nowMs: number): PublicCaptureToken {
    return {
      id: row.id,
      label: row.label,
      scope: row.scope,
      created_at: row.created_at,
      expires_at: row.expires_at,
      revoked_at: row.revoked_at,
      last_used_at: this.lastUsedByTokenId.get(row.id) ?? row.last_used_at,
      active: this.isActive(row, nowMs),
    };
  }

  async list(): Promise<{ tokens: PublicCaptureToken[]; shortcut_setup: AppleShortcutSetup }> {
    const nowMs = this.now().getTime();
    const rows = await this.store.load();
    return {
      tokens: rows.map((r) => this.toPublic(r, nowMs)),
      shortcut_setup: buildAppleShortcutSetup(this.baseUrl),
    };
  }

  async mint(input: { label: string; ttl_days?: number }): Promise<MintedCaptureToken> {
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
      throw new CaptureAuthError(422, 'invalid_params', 'Token label must be 1–80 printable characters');
    }

    const ttlDays = input.ttl_days ?? DEFAULT_CAPTURE_TOKEN_TTL_DAYS;
    if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_CAPTURE_TOKEN_TTL_DAYS) {
      throw new CaptureAuthError(
        422,
        'invalid_params',
        `Token expiry must be an integer between 1 and ${MAX_CAPTURE_TOKEN_TTL_DAYS} days`,
      );
    }

    return this.atomicMutate(async (existing) => {
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const activeTokens = existing.filter((t) => this.isActive(t, nowMs));
      const inactiveTokens = existing.filter((t) => !this.isActive(t, nowMs));

      if (activeTokens.length >= MAX_CAPTURE_TOKENS_PER_TENANT) {
        throw new CaptureAuthError(
          409,
          'token_limit_reached',
          `At most ${MAX_CAPTURE_TOKENS_PER_TENANT} active capture tokens are allowed; revoke an unused token first`,
        );
      }

      const plaintextToken = `${CAPTURE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
      const stored: StoredCaptureToken = {
        id: uuidv7(),
        label,
        scope: CAPTURE_TOKEN_SCOPE,
        token_hash: hashCaptureToken(plaintextToken),
        created_at: nowDate.toISOString(),
        expires_at: new Date(nowMs + ttlDays * 24 * 60 * 60 * 1000).toISOString(),
        revoked_at: null,
        last_used_at: null,
      };

      // Prune inactive (expired/revoked) history first so active tokens are NEVER evicted.
      const maxHistory = MAX_CAPTURE_TOKENS_PER_TENANT * 2;
      const nextActive = [...activeTokens, stored];
      const remainingHistorySlots = Math.max(0, maxHistory - nextActive.length);
      const retainedInactive = remainingHistorySlots > 0 ? inactiveTokens.slice(-remainingHistorySlots) : [];
      const next = [...retainedInactive, ...nextActive];

      return {
        next,
        result: {
          ...this.toPublic(stored, nowMs),
          token: plaintextToken,
          shortcut_setup: buildAppleShortcutSetup(this.baseUrl),
        },
      };
    });
  }

  async revoke(tokenId: string): Promise<{ id: string; revoked: true; revoked_at: string }> {
    const cleanId = tokenId.trim();
    if (!UUID_RE.test(cleanId)) {
      throw new CaptureAuthError(422, 'invalid_params', 'Token ID must be a valid UUID');
    }
    return this.atomicMutate(async (existing) => {
      const idx = existing.findIndex((t) => t.id.toLowerCase() === cleanId.toLowerCase());
      if (idx === -1) {
        throw new CaptureAuthError(404, 'not_found', 'Capture token not found');
      }
      const revokedAt = existing[idx]!.revoked_at ?? this.now().toISOString();
      const next = existing.map((t, i) => (i === idx ? { ...t, revoked_at: revokedAt } : t));
      this.lastUsedByTokenId.delete(existing[idx]!.id);
      return {
        next,
        result: { id: existing[idx]!.id, revoked: true, revoked_at: revokedAt },
      };
    });
  }

  /**
   * Read-only verification against stored hashed tokens (Qodo #15): never rewrites secrets or
   * appends audit_events on every capture; updates bounded in-memory last_used_at instead.
   */
  async verify(rawToken: string | null): Promise<PublicCaptureToken | null> {
    if (!rawToken || !rawToken.startsWith(CAPTURE_TOKEN_PREFIX) || rawToken.length < 24) {
      return null;
    }
    const incomingHash = hashCaptureToken(rawToken);
    // Wait for any in-flight mint/revoke mutation to settle so verification sees the latest revocation state.
    await this.mutationTail;
    const existing = await this.store.load();
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    let matchedIdx = -1;
    for (let i = 0; i < existing.length; i += 1) {
      if (constantTimeHashEquals(incomingHash, existing[i]!.token_hash)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx === -1) return null;

    const matched = existing[matchedIdx]!;
    if (matched.scope !== CAPTURE_TOKEN_SCOPE) return null;
    if (!this.isActive(matched, nowMs)) return null;

    const nowIso = nowDate.toISOString();
    if (!this.lastUsedByTokenId.has(matched.id) && this.lastUsedByTokenId.size >= MAX_CAPTURE_TOKENS_PER_TENANT * 2) {
      const oldestKey = this.lastUsedByTokenId.keys().next().value;
      if (oldestKey !== undefined) this.lastUsedByTokenId.delete(oldestKey);
    }
    this.lastUsedByTokenId.set(matched.id, nowIso);
    return this.toPublic(matched, nowMs);
  }
}
