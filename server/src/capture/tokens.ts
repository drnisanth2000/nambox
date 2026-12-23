// GB10 (V2-37): Scoped, revocable Quick Capture bearer tokens for iPhone Apple Shortcut.
// Zero DB migrations: hashed token metadata is persisted via SecretStore (AES-256-GCM, tenant-RLS)
// or an injectable store for tests. Plaintext tokens are NEVER stored and are returned ONCE on mint.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { uuidv7 } from '../db/canonical.js';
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
  ) {}

  async load(): Promise<StoredCaptureToken[]> {
    const raw = await this.secretStore.get(this.tenantId, CAPTURE_SECRET_NAME);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isStoredCaptureToken);
    } catch {
      return [];
    }
  }

  async save(tokens: StoredCaptureToken[]): Promise<void> {
    await this.secretStore.put(
      this.tenantId,
      CAPTURE_SECRET_NAME,
      JSON.stringify(tokens),
      { id: null, kind: 'owner' },
    );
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
      'Idempotency-Key': '<Shortcut UUID>',
    },
    body_template: {
      text: '<Shortcut Input or Dictated Text>',
      source: 'iphone_shortcut',
    },
    steps: [
      '1. Open the Apple Shortcuts app on iPhone and create a new Shortcut named "NamBox Quick Capture".',
      '2. Add "Ask for Input" (Text) or enable "Show in Share Sheet" for Text and URLs.',
      '3. Add "Get Contents of URL" with Method POST, Content-Type application/json, Authorization header set to Bearer <your token>, and JSON body {"text": Shortcut Input, "source": "iphone_shortcut"}.',
      '4. Add "Show Notification" confirming "Captured to NamBox Inbox".',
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

  constructor(opts: CaptureTokenServiceOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => new Date());
    this.baseUrl = opts.baseUrl ?? 'https://your-nambox-host';
  }

  private toPublic(row: StoredCaptureToken, nowMs: number): PublicCaptureToken {
    const expMs = Date.parse(row.expires_at);
    const active = row.revoked_at === null && Number.isFinite(expMs) && expMs > nowMs;
    return {
      id: row.id,
      label: row.label,
      scope: row.scope,
      created_at: row.created_at,
      expires_at: row.expires_at,
      revoked_at: row.revoked_at,
      last_used_at: row.last_used_at,
      active,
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

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const existing = await this.store.load();
    const activeCount = existing.filter(
      (t) => t.revoked_at === null && Date.parse(t.expires_at) > nowMs,
    ).length;
    if (activeCount >= MAX_CAPTURE_TOKENS_PER_TENANT) {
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

    const next = [...existing, stored].slice(-MAX_CAPTURE_TOKENS_PER_TENANT * 2);
    await this.store.save(next);

    return {
      ...this.toPublic(stored, nowMs),
      token: plaintextToken,
      shortcut_setup: buildAppleShortcutSetup(this.baseUrl),
    };
  }

  async revoke(tokenId: string): Promise<{ id: string; revoked: true; revoked_at: string }> {
    const cleanId = tokenId.trim();
    if (!UUID_RE.test(cleanId)) {
      throw new CaptureAuthError(422, 'invalid_params', 'Token ID must be a valid UUID');
    }
    const existing = await this.store.load();
    const idx = existing.findIndex((t) => t.id.toLowerCase() === cleanId.toLowerCase());
    if (idx === -1) {
      throw new CaptureAuthError(404, 'not_found', 'Capture token not found');
    }
    const revokedAt = existing[idx]!.revoked_at ?? this.now().toISOString();
    existing[idx] = { ...existing[idx]!, revoked_at: revokedAt };
    await this.store.save(existing);
    return { id: existing[idx]!.id, revoked: true, revoked_at: revokedAt };
  }

  async verify(rawToken: string | null): Promise<PublicCaptureToken | null> {
    if (!rawToken || !rawToken.startsWith(CAPTURE_TOKEN_PREFIX) || rawToken.length < 24) {
      return null;
    }
    const incomingHash = hashCaptureToken(rawToken);
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const existing = await this.store.load();

    let matchedIdx = -1;
    for (let i = 0; i < existing.length; i += 1) {
      if (constantTimeHashEquals(incomingHash, existing[i]!.token_hash)) {
        matchedIdx = i;
      }
    }
    if (matchedIdx === -1) return null;

    const matched = existing[matchedIdx]!;
    if (matched.scope !== CAPTURE_TOKEN_SCOPE) return null;
    if (matched.revoked_at !== null) return null;
    const expMs = Date.parse(matched.expires_at);
    if (!Number.isFinite(expMs) || expMs <= nowMs) return null;

    const updated: StoredCaptureToken = { ...matched, last_used_at: nowDate.toISOString() };
    existing[matchedIdx] = updated;
    await this.store.save(existing);
    return this.toPublic(updated, nowMs);
  }
}
