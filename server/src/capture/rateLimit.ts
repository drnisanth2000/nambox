// GB10 (V2-37, V2-25): Bounded sliding-window rate limiter for Quick Capture tokens.
// Pure in-memory buffer with deterministic maxKeys cap and explicit clear() on shutdown.

export interface RateLimitConfig {
  /** Maximum requests allowed within `windowMs`. Defaults to 30. */
  maxRequests?: number;
  /** Sliding window length in milliseconds. Defaults to 60_000 (1 minute). */
  windowMs?: number;
  /** Maximum distinct keys tracked simultaneously (V2-25 bounded buffer). Defaults to 1024. */
  maxKeys?: number;
  /** Clock function for deterministic testing. Defaults to Date.now. */
  now?: () => number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  limit: number;
  remaining: number;
  retry_after_seconds: number;
  reset_at: string;
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(config: RateLimitConfig = {}) {
    this.maxRequests = Math.max(1, Math.floor(config.maxRequests ?? 30));
    this.windowMs = Math.max(1_000, Math.floor(config.windowMs ?? 60_000));
    this.maxKeys = Math.max(16, Math.floor(config.maxKeys ?? 1024));
    this.now = config.now ?? (() => Date.now());
  }

  check(key: string): RateLimitVerdict {
    const nowMs = this.now();
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryMs = Math.max(1_000, oldest + this.windowMs - nowMs);
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retry_after_seconds: Math.ceil(retryMs / 1_000),
        reset_at: new Date(oldest + this.windowMs).toISOString(),
      };
    }

    active.push(nowMs);
    if (!this.buckets.has(key) && this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }
    this.buckets.set(key, active);

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - active.length),
      retry_after_seconds: 0,
      reset_at: new Date(nowMs + this.windowMs).toISOString(),
    };
  }

  clear(): void {
    this.buckets.clear();
  }

  get size(): number {
    return this.buckets.size;
  }
}
