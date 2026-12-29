// GB2 (V2-25): bounded short-TTL in-memory session cache keyed by SHA-256 of the opaque token.
// Never stores raw session tokens. Flushed deterministically on logout, device revocation, or 401.
import { createHash } from 'node:crypto';
import type { AuthSession } from '../auth/index.js';

interface CacheEntry {
  session: AuthSession;
  expiresAtMs: number;
}

export interface SessionCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

export function hashSessionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class SessionCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private generation = 0;

  constructor(opts: SessionCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 128;
    this.ttlMs = opts.ttlMs ?? 20_000;
    this.now = opts.now ?? (() => Date.now());
  }

  captureGeneration(): number {
    return this.generation;
  }

  getWithStatus(rawToken: string): { session: AuthSession | null; expired: boolean } {
    const key = hashSessionToken(rawToken);
    const entry = this.entries.get(key);
    if (!entry) return { session: null, expired: false };
    const nowMs = this.now();
    if (entry.expiresAtMs <= nowMs || Date.parse(entry.session.expiresAt) <= nowMs) {
      this.entries.delete(key);
      return { session: null, expired: true };
    }
    // Refresh insertion order for lightweight LRU behavior.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { session: entry.session, expired: false };
  }

  get(rawToken: string): AuthSession | null {
    return this.getWithStatus(rawToken).session;
  }

  set(rawToken: string, session: AuthSession): boolean {
    const nowMs = this.now();
    const sessionExpiryMs = Date.parse(session.expiresAt);
    const expiresAtMs = Number.isFinite(sessionExpiryMs)
      ? Math.min(nowMs + this.ttlMs, sessionExpiryMs)
      : nowMs + this.ttlMs;
    if (expiresAtMs <= nowMs) return false;

    const key = hashSessionToken(rawToken);
    this.entries.delete(key);
    this.prune(nowMs);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { session, expiresAtMs });
    return true;
  }

  /** Stores the verified session only if it is unexpired and no invalidation occurred since captureGeneration(). */
  setIfGeneration(rawToken: string, session: AuthSession, expectedGeneration: number): 'stored' | 'expired' | 'stale_generation' {
    if (this.generation !== expectedGeneration) return 'stale_generation';
    return this.set(rawToken, session) ? 'stored' : 'expired';
  }

  deleteByToken(rawToken: string | null | undefined, opts: { onlyIfPresent?: boolean } = {}): boolean {
    if (!rawToken) return false;
    const key = hashSessionToken(rawToken);
    const existed = this.entries.delete(key);
    if (!opts.onlyIfPresent || existed) {
      this.generation += 1;
    }
    return existed;
  }

  invalidateByPasskey(passkeyId: string): void {
    const normalized = passkeyId.toLowerCase();
    this.generation += 1;
    for (const [k, entry] of this.entries) {
      if (entry.session.passkeyId.toLowerCase() === normalized) {
        this.entries.delete(k);
      }
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(nowMs: number): void {
    for (const [k, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) this.entries.delete(k);
    }
  }
}
