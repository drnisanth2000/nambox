// GB2 (V2-25): zero-dependency bounded SWR RAM cache with deterministic wipe hooks.
// Wipes immediately on 401/logout/device-revoke/record-erase, clears in-flight entries on
// invalidate() so post-write reloads never reuse stale pre-write requests, and guards against
// pre-wipe in-flight promises repopulating cache or React state after a wipe.

export interface SwrCacheOptions {
  maxEntries?: number
  staleMs?: number
  maxAgeMs?: number
  now?: () => number
}

interface CacheEntry<T> {
  value: T
  storedAtMs: number
}

export const WIPE_EVENTS = [
  'nambox:unauthorized',
  'nambox:logout',
  'nambox:device-revoked',
  'nambox:record-erased',
] as const

export type WipeEventName = (typeof WIPE_EVENTS)[number]

export function dispatchWipeEvent(name: WipeEventName): void {
  const g = globalThis as { dispatchEvent?: (ev: unknown) => boolean; CustomEvent?: new (type: string) => unknown }
  if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
    g.dispatchEvent(new g.CustomEvent(name))
  }
}

export class SwrCache {
  private readonly maxEntries: number
  private readonly staleMs: number
  private readonly maxAgeMs: number
  private readonly now: () => number
  private readonly entries = new Map<string, CacheEntry<unknown>>()
  private readonly inflight = new Map<string, Promise<unknown>>()
  private readonly keyEpochs = new Map<string, number>()
  private readonly clearListeners = new Set<() => void>()
  private wipeEpoch = 0

  constructor(opts: SwrCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 200
    this.staleMs = opts.staleMs ?? 30_000
    this.maxAgeMs = opts.maxAgeMs ?? 300_000
    this.now = opts.now ?? (() => Date.now())
  }

  getEpoch(): number {
    return this.wipeEpoch
  }

  subscribeClear(listener: () => void): () => void {
    this.clearListeners.add(listener)
    return () => {
      this.clearListeners.delete(listener)
    }
  }

  get<T>(key: string): { value: T; stale: boolean } | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const ageMs = this.now() - entry.storedAtMs
    if (ageMs >= this.maxAgeMs) {
      this.entries.delete(key)
      return null
    }
    // Lightweight LRU touch.
    this.entries.delete(key)
    this.entries.set(key, entry)
    return { value: entry.value as T, stale: ageMs >= this.staleMs }
  }

  set<T>(key: string, value: T): void {
    this.entries.delete(key)
    this.pruneExpired()
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    this.entries.set(key, { value, storedAtMs: this.now() })
  }

  /**
   * Returns fresh cache hits immediately with zero network call.
   * For stale hits, returns cached value immediately and revalidates in background,
   * calling `opts.onUpdate` if the background refresh succeeds before any wipe/invalidation.
   */
  async fetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    opts?: { onUpdate?: (value: T) => void; force?: boolean },
  ): Promise<T> {
    if (!opts?.force) {
      const cached = this.get<T>(key)
      if (cached) {
        if (cached.stale) {
          void this.startInflight(key, fetcher)
            .then((next) => {
              if (next.committed) opts?.onUpdate?.(next.value)
            })
            .catch(() => {
              // Background revalidation errors leave the existing cached entry untouched.
            })
        }
        return cached.value
      }
    }
    const result = await this.startInflight(key, fetcher)
    return result.value
  }

  prefetch<T>(key: string, fetcher: () => Promise<T>): Promise<void> {
    const cached = this.get<T>(key)
    if (cached && !cached.stale) return Promise.resolve()
    return this.startInflight(key, fetcher)
      .then(() => undefined)
      .catch(() => undefined)
  }

  /** Invalidates matching entries AND in-flight requests so subsequent loads never reuse pre-write promises. */
  invalidate(keyOrPrefix?: string): void {
    if (keyOrPrefix === undefined) {
      this.wipeEpoch += 1
      this.entries.clear()
      this.inflight.clear()
      this.keyEpochs.clear()
      return
    }
    for (const key of new Set([...this.entries.keys(), ...this.inflight.keys()])) {
      if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
        this.entries.delete(key)
        this.inflight.delete(key)
        this.keyEpochs.set(key, (this.keyEpochs.get(key) ?? 0) + 1)
      }
    }
  }

  /** Deterministically wipes all cached entries, cancels in-flight commits, and notifies mounted subscribers. */
  clear(): void {
    this.wipeEpoch += 1
    this.entries.clear()
    this.inflight.clear()
    this.keyEpochs.clear()
    for (const listener of this.clearListeners) {
      try {
        listener()
      } catch {
        this.clearListeners.delete(listener)
      }
    }
  }

  get size(): number {
    return this.entries.size
  }

  /** Attaches automatic wipe listeners for 401/logout/device-revoke/record-erase events. */
  attachWipeListeners(target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined): () => void {
    if (!target) return () => {}
    const onWipe = () => this.clear()
    for (const eventName of WIPE_EVENTS) {
      target.addEventListener(eventName, onWipe)
    }
    return () => {
      for (const eventName of WIPE_EVENTS) {
        target.removeEventListener(eventName, onWipe)
      }
    }
  }

  private startInflight<T>(
    key: string,
    fetcher: () => Promise<T>,
  ): Promise<{ value: T; committed: boolean }> {
    const existing = this.inflight.get(key) as Promise<{ value: T; committed: boolean }> | undefined
    if (existing) return existing

    const epochAtStart = this.wipeEpoch
    const keyEpochAtStart = this.keyEpochs.get(key) ?? 0
    let raw: Promise<T>
    try {
      raw = Promise.resolve(fetcher())
    } catch (err) {
      raw = Promise.reject(err)
    }
    const promise = raw
      .then((value) => {
        const currentKeyEpoch = this.keyEpochs.get(key) ?? 0
        const committed = epochAtStart === this.wipeEpoch && keyEpochAtStart === currentKeyEpoch
        if (committed) {
          this.set(key, value)
        }
        return { value, committed }
      })
      .finally(() => {
        if (
          epochAtStart === this.wipeEpoch
          && (this.keyEpochs.get(key) ?? 0) === keyEpochAtStart
          && this.inflight.get(key) === promise
        ) {
          this.inflight.delete(key)
        }
      })

    this.inflight.set(key, promise)
    return promise
  }

  private pruneExpired(): void {
    const nowMs = this.now()
    for (const [k, entry] of this.entries) {
      if (nowMs - entry.storedAtMs >= this.maxAgeMs) {
        this.entries.delete(k)
      }
    }
  }
}
