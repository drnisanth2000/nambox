import { describe, expect, it, vi } from 'vitest'
import { SwrCache, WIPE_EVENTS } from './swrCache'

describe('SwrCache (V2-25)', () => {
  it('returns fresh cache hits immediately with zero extra network calls', async () => {
    let nowMs = 1_000
    const cache = new SwrCache({ maxEntries: 10, staleMs: 30_000, maxAgeMs: 300_000, now: () => nowMs })
    const fetcher = vi.fn(async () => ({ items: ['a'] }))

    const first = await cache.fetch('inbox:default', fetcher)
    nowMs += 5_000
    const second = await cache.fetch('inbox:default', fetcher)

    expect(first).toEqual({ items: ['a'] })
    expect(second).toEqual({ items: ['a'] })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('serves stale values immediately and revalidates in background', async () => {
    let nowMs = 0
    const cache = new SwrCache({ staleMs: 1_000, maxAgeMs: 10_000, now: () => nowMs })
    let n = 0
    const fetcher = vi.fn(async () => {
      n += 1
      return `v${n}`
    })
    const onUpdate = vi.fn()

    expect(await cache.fetch('k', fetcher)).toBe('v1')
    nowMs = 2_000
    expect(await cache.fetch('k', fetcher, { onUpdate })).toBe('v1')

    await new Promise((r) => setTimeout(r, 10))
    expect(onUpdate).toHaveBeenCalledWith('v2')
    expect(cache.get('k')?.value).toBe('v2')
  })

  it('expires entries after maxAgeMs and evicts LRU entries past maxEntries', () => {
    let nowMs = 0
    const cache = new SwrCache({ maxEntries: 2, staleMs: 1_000, maxAgeMs: 5_000, now: () => nowMs })
    cache.set('a', 1)
    cache.set('b', 2)
    expect(cache.get('a')?.value).toBe(1) // touch a so b is oldest
    cache.set('c', 3)
    expect(cache.get('b')).toBeNull()
    expect(cache.get('a')?.value).toBe(1)
    expect(cache.get('c')?.value).toBe(3)

    nowMs = 5_001
    expect(cache.get('a')).toBeNull()
    expect(cache.get('c')).toBeNull()
  })

  it('deduplicates concurrent in-flight fetches for the same key', async () => {
    const cache = new SwrCache()
    let resolveFn: (v: string) => void = () => {}
    const fetcher = vi.fn(() => new Promise<string>((resolve) => { resolveFn = resolve }))

    const p1 = cache.fetch('shared', fetcher)
    const p2 = cache.fetch('shared', fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)

    resolveFn('done')
    expect(await Promise.all([p1, p2])).toEqual(['done', 'done'])
  })

  it('prevents pre-wipe in-flight fetches from repopulating cache after clear()', async () => {
    const cache = new SwrCache()
    let resolveFn: (v: string) => void = () => {}
    const p = cache.fetch('sensitive', () => new Promise<string>((resolve) => { resolveFn = resolve }))

    cache.clear()
    resolveFn('stale-secret')
    await p
    expect(cache.size).toBe(0)
    expect(cache.get('sensitive')).toBeNull()
  })

  it('wipes deterministically on unauthorized, logout, device-revoked, and record-erased events', () => {
    const target = new EventTarget()
    const cache = new SwrCache()
    const detach = cache.attachWipeListeners(target)

    for (const eventName of WIPE_EVENTS) {
      cache.set('inbox:1', { subject: 'Synthetic' })
      expect(cache.size).toBe(1)
      target.dispatchEvent(new Event(eventName))
      expect(cache.size, eventName).toBe(0)
    }

    detach()
    cache.set('inbox:1', { subject: 'After detach' })
    target.dispatchEvent(new Event('nambox:logout'))
    expect(cache.size).toBe(1)
  })

  it('drops matching in-flight requests on invalidate() so reloads do not reuse pre-write promises', async () => {
    const cache = new SwrCache()
    let resolveFirst!: (v: string) => void
    const first = cache.fetch('inbox:page1', () => new Promise<string>((r) => { resolveFirst = r }))

    cache.invalidate('inbox:')
    const second = cache.fetch('inbox:page1', async () => 'post-write-fresh')
    expect(await second).toBe('post-write-fresh')

    resolveFirst('pre-write-stale')
    await first
    expect(cache.get('inbox:page1')?.value).toBe('post-write-fresh')
  })

  it('notifies subscribeClear listeners when clear() wipes the cache', () => {
    const cache = new SwrCache()
    const onClear = vi.fn()
    const unsub = cache.subscribeClear(onClear)
    cache.set('k', 'v')
    cache.clear()
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(onClear).toHaveBeenCalledWith('wipe')
    unsub()
    cache.clear()
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('skips background onUpdate when clear() or invalidate(key) happens after commit', async () => {
    let nowMs = 0
    const cache = new SwrCache({ staleMs: 1_000, maxAgeMs: 10_000, now: () => nowMs })
    cache.set('k', 'v1')
    nowMs = 2_000
    const onUpdate = vi.fn()

    await cache.fetch('k', async () => 'v2', { onUpdate })
    cache.clear()
    await Promise.resolve()
    await Promise.resolve()
    expect(onUpdate).not.toHaveBeenCalled()

    cache.set('k2', 'v1')
    nowMs = 4_000
    const onUpdate2 = vi.fn()
    await cache.fetch('k2', async () => 'v2', { onUpdate: onUpdate2 })
    cache.invalidate('k2')
    await Promise.resolve()
    await Promise.resolve()
    expect(onUpdate2).not.toHaveBeenCalled()
  })

  it('emits erased vs wipe clear reasons and keeps bookkeeping bounded across invalidations', () => {
    const target = new EventTarget()
    const cache = new SwrCache({ maxEntries: 5 })
    const reasons: string[] = []
    cache.subscribeClear((reason) => reasons.push(reason))
    const detach = cache.attachWipeListeners(target)

    target.dispatchEvent(new Event('nambox:record-erased'))
    target.dispatchEvent(new Event('nambox:logout'))
    expect(reasons).toEqual(['erased', 'wipe'])
    detach()

    for (let i = 0; i < 50; i++) {
      const k = `ephemeral-${i}`
      cache.set(k, i)
      cache.invalidate(k)
    }
    expect(cache.size).toBe(0)
    expect((cache as unknown as { inflight: Map<string, unknown> }).inflight.size).toBe(0)
    expect('keyEpochs' in (cache as unknown as Record<string, unknown>)).toBe(false)
  })
})
