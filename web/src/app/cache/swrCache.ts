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
  versionId: number
  stale?: boolean
}

interface InflightEntry<T> {
  reqId: number
  promise: Promise<{ value: T; committed: boolean; versionId: number | null }>
}

export const WIPE_EVENTS = [
  'nambox:unauthorized',
  'nambox:cf-reauth',
  'nambox:logout',
  'nambox:device-revoked',
  'nambox:record-erased',
] as const

export type WipeEventName = (typeof WIPE_EVENTS)[number]
export type ClearReason = 'wipe' | 'erased' | 'device-revoked'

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
  private readonly inflight = new Map<string, InflightEntry<unknown>>()
  private readonly clearListeners = new Set<(reason: ClearReason) => void>()
  private wipeEpoch = 0
  private nextReqId = 0
  private nextVersionId = 0

  constructor(opts: SwrCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 200
    this.staleMs = opts.staleMs ?? 30_000
    this.maxAgeMs = opts.maxAgeMs ?? 300_000
    this.now = opts.now ?? (() => Date.now())
  }

  getEpoch(): number {
    return this.wipeEpoch
  }

  subscribeClear(listener: (reason: ClearReason) => void): () => void {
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
    return { value: entry.value as T, stale: Boolean(entry.stale) || ageMs >= this.staleMs }
  }

  set<T>(key: string, value: T): number {
    this.entries.delete(key)
    this.pruneExpired()
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
    const versionId = ++this.nextVersionId
    this.entries.set(key, { value, storedAtMs: this.now(), versionId, stale: false })
    return versionId
  }

  /**
   * Returns fresh cache hits immediately with zero network call.
   * For stale hits, returns cached value immediately and revalidates in background,
   * calling `opts.onUpdate` only if the background refresh commits and no wipe/invalidation
   * replaced or cleared that entry before delivery.
   */
  async fetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    opts?: { onUpdate?: (value: T) => void; onError?: (error: unknown) => void; force?: boolean },
  ): Promise<T> {
    const res = await this.fetchWithMeta(key, fetcher, opts)
    return res.value
  }

  /** Like fetch(), but exposes whether a miss/force result actually committed to the cache. */
  async fetchWithMeta<T>(
    key: string,
    fetcher: () => Promise<T>,
    opts?: { onUpdate?: (value: T) => void; onError?: (error: unknown) => void; force?: boolean },
  ): Promise<{ value: T; committed: boolean }> {
    if (!opts?.force) {
      const cached = this.get<T>(key)
      if (cached) {
        if (cached.stale) {
          const epochAtRevalidate = this.wipeEpoch
          void this.startInflight(key, fetcher)
            .then((next) => {
              if (
                next.committed
                && next.versionId !== null
                && epochAtRevalidate === this.wipeEpoch
                && this.entries.get(key)?.versionId === next.versionId
              ) {
                opts?.onUpdate?.(next.value)
              }
            })
            .catch((err: unknown) => {
              // Background revalidation errors leave the existing cached entry untouched
              // and surface refreshError to callers when no wipe occurred.
              if (epochAtRevalidate === this.wipeEpoch) {
                opts?.onError?.(err)
              }
            })
        }
        return { value: cached.value, committed: true }
      }
    }
    const result = await this.startInflight(key, fetcher)
    return { value: result.value, committed: result.committed }
  }

  prefetch<T>(key: string, fetcher: () => Promise<T>): Promise<void> {
    const cached = this.get<T>(key)
    if (cached && !cached.stale) return Promise.resolve()
    return this.startInflight(key, fetcher)
      .then(() => undefined)
      .catch(() => undefined)
  }

  /**
   * Marks matching entries stale and clears in-flight requests so subsequent reads serve
   * cached data immediately (zero flicker) while revalidating silently in the background.
   */
  markStale(keyOrPrefix?: string): void {
    if (keyOrPrefix === undefined) {
      this.wipeEpoch += 1
      this.inflight.clear()
      for (const entry of this.entries.values()) {
        entry.stale = true
      }
      return
    }
    for (const [key, entry] of this.entries) {
      if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
        entry.stale = true
      }
    }
    for (const key of this.inflight.keys()) {
      if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
        this.inflight.delete(key)
      }
    }
  }

  /** Invalidates matching entries AND in-flight requests so reloads never reuse pre-write promises. */
  invalidate(keyOrPrefix?: string): void {
    if (keyOrPrefix === undefined) {
      this.wipeEpoch += 1
      this.entries.clear()
      this.inflight.clear()
      return
    }
    for (const key of this.entries.keys()) {
      if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
        this.entries.delete(key)
      }
    }
    for (const key of this.inflight.keys()) {
      if (key === keyOrPrefix || key.startsWith(keyOrPrefix)) {
        this.inflight.delete(key)
      }
    }
  }

  /** Deterministically wipes all cached entries, cancels in-flight commits, and notifies mounted subscribers. */
  clear(reason: ClearReason = 'wipe'): void {
    this.wipeEpoch += 1
    this.entries.clear()
    this.inflight.clear()
    for (const listener of this.clearListeners) {
      try {
        listener(reason)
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
    const listeners: Array<[WipeEventName, EventListener]> = WIPE_EVENTS.map((eventName) => {
      const reason: ClearReason = eventName === 'nambox:record-erased'
        ? 'erased'
        : eventName === 'nambox:device-revoked'
          ? 'device-revoked'
          : 'wipe'
      const handler: EventListener = () => this.clear(reason)
      target.addEventListener(eventName, handler)
      return [eventName, handler]
    })
    return () => {
      for (const [eventName, handler] of listeners) {
        target.removeEventListener(eventName, handler)
      }
    }
  }

  private startInflight<T>(
    key: string,
    fetcher: () => Promise<T>,
  ): Promise<{ value: T; committed: boolean; versionId: number | null }> {
    const existing = this.inflight.get(key) as InflightEntry<T> | undefined
    if (existing) return existing.promise

    const epochAtStart = this.wipeEpoch
    const reqId = ++this.nextReqId
    let raw: Promise<T>
    try {
      raw = Promise.resolve(fetcher())
    } catch (err) {
      raw = Promise.reject(err)
    }
    const promise = raw
      .then((value) => {
        const committed = epochAtStart === this.wipeEpoch && this.inflight.get(key)?.reqId === reqId
        const versionId = committed ? this.set(key, value) : null
        return { value, committed, versionId }
      })
      .finally(() => {
        if (this.inflight.get(key)?.reqId === reqId) {
          this.inflight.delete(key)
        }
      })

    this.inflight.set(key, { reqId, promise })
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
