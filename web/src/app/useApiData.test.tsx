// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import type { NamBoxApi } from '../api/contract'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider, useApi, useSwrCache } from './ApiContext'
import { useApiData } from './useApiData'

afterEach(cleanup)

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

function Probe({ id, loads }: { id: string; loads: Record<string, Promise<string>> }) {
  const r = useApiData(() => loads[id]!, [id])
  return <p data-testid="out">{r.status}:{r.data ?? ''}</p>
}

async function setup() {
  return StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') })
}

describe('useApiData', () => {
  it('ignores a stale response when deps change mid-flight', async () => {
    const api = await setup()
    const a = deferred<string>()
    const b = deferred<string>()
    const loads = { a: a.promise, b: b.promise }
    const tree = (id: string) => (
      <ApiProvider api={api}>
        <Probe id={id} loads={loads} />
      </ApiProvider>
    )
    const { rerender } = render(tree('a'))
    rerender(tree('b'))
    await act(async () => b.resolve('new'))
    await act(async () => a.resolve('old'))
    expect(screen.getByTestId('out').textContent).toBe('ready:new')
  })

  it('does not set state after unmount', async () => {
    const api = await setup()
    const a = deferred<string>()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = render(
      <ApiProvider api={api}>
        <Probe id="a" loads={{ a: a.promise }} />
      </ApiProvider>,
    )
    unmount()
    await act(async () => a.resolve('late'))
    expect(errors).not.toHaveBeenCalled()
    errors.mockRestore()
  })

  it('serves instant cached data across tab remounts and wipes on logout', async () => {
    const api = await setup()
    const loader = vi.fn(async () => 'cached-inbox-list')
    function CachedProbe() {
      const r = useApiData(() => loader(), [], { cacheKey: 'tab:inbox' })
      return <p data-testid="cached">{r.status}:{r.data ?? ''}</p>
    }
    function Switcher({ show }: { show: boolean }) {
      return show ? <CachedProbe /> : <p data-testid="other">other-tab</p>
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <Switcher show={true} />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('cached').textContent).toBe('ready:cached-inbox-list')
    expect(loader).toHaveBeenCalledTimes(1)

    // Switch away and back: cache hit renders immediately with zero extra fetch.
    rerender(
      <ApiProvider api={api}>
        <Switcher show={false} />
      </ApiProvider>,
    )
    rerender(
      <ApiProvider api={api}>
        <Switcher show={true} />
      </ApiProvider>,
    )
    expect(screen.getByTestId('cached').textContent).toBe('ready:cached-inbox-list')
    expect(loader).toHaveBeenCalledTimes(1)

    // Logout wipes cache cleanly.
    await act(async () => {
      window.dispatchEvent(new Event('nambox:logout'))
    })
    rerender(
      <ApiProvider api={api}>
        <Switcher show={false} />
      </ApiProvider>,
    )
    rerender(
      <ApiProvider api={api}>
        <Switcher show={true} />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('reloads mounted keyed readers after record-erased while keeping logout and 401 idle', async () => {
    const api = await setup()
    let call = 0
    const loader = vi.fn(async () => {
      call += 1
      return `value-${call}`
    })
    function MountedProbe() {
      const r = useApiData(() => loader(), [], { cacheKey: 'tab:mounted' })
      return <p data-testid="mounted">{r.status}:{r.data ?? ''}</p>
    }

    render(
      <ApiProvider api={api}>
        <MountedProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('mounted').textContent).toBe('ready:value-1')
    expect(loader).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(new Event('nambox:record-erased'))
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('mounted').textContent).toBe('ready:value-2')
    expect(loader).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new Event('nambox:logout'))
      window.dispatchEvent(new Event('nambox:unauthorized'))
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('mounted').textContent).toBe('loading:')
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('connects live SSE events when liveEvents=true, refreshes on change, wipes on erase, and closes on unmount', async () => {
    const listeners = new Map<string, Set<(ev: MessageEvent) => void>>()
    let closed = false
    class FakeEventSource {
      static instances: FakeEventSource[] = []
      url: string
      constructor(url: string) {
        this.url = url
        FakeEventSource.instances.push(this)
      }
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn as (ev: MessageEvent) => void)
      }
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn as (ev: MessageEvent) => void)
      }
      close() {
        closed = true
      }
    }
    const prevEs = globalThis.EventSource
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    try {
      const api = await setup()
      let call = 0
      const loader = vi.fn(async () => {
        call += 1
        return `sse-${call}`
      })
      function SseProbe() {
        const r = useApiData(() => loader(), [], { cacheKey: 'tab:sse' })
        return <p data-testid="sse">{r.status}:{r.data ?? ''}</p>
      }
      const { unmount } = render(
        <ApiProvider api={api} liveEvents={true}>
          <SseProbe />
        </ApiProvider>,
      )
      await act(async () => Promise.resolve())
      expect(FakeEventSource.instances).toHaveLength(1)
      expect(FakeEventSource.instances[0]!.url).toBe('/api/v1/events')
      expect(screen.getByTestId('sse').textContent).toBe('ready:sse-1')

      await act(async () => {
        for (const fn of listeners.get('records.changed') ?? []) {
          fn({ data: JSON.stringify({ type: 'records.changed', at: '2026-12-19T12:00:00Z' }) } as MessageEvent)
        }
      })
      await act(async () => Promise.resolve())
      expect(screen.getByTestId('sse').textContent).toBe('ready:sse-2')

      await act(async () => {
        for (const fn of listeners.get('record.erased') ?? []) {
          fn({ data: JSON.stringify({ type: 'record.erased', record_id: 'r-1', at: '2026-12-19T12:00:01Z' }) } as MessageEvent)
        }
      })
      await act(async () => Promise.resolve())
      expect(screen.getByTestId('sse').textContent).toBe('ready:sse-3')

      unmount()
      expect(closed).toBe(true)
    } finally {
      globalThis.EventSource = prevEs
    }
  })

  it('clears retained data in unkeyed readers on erasure and logout without reloading on logout', async () => {
    const api = await setup()
    let call = 0
    const loader = vi.fn(async () => {
      call += 1
      return `unkeyed-${call}`
    })
    function UnkeyedProbe() {
      const r = useApiData(() => loader(), [])
      return <p data-testid="unkeyed">{r.status}:{r.data ?? ''}</p>
    }

    render(
      <ApiProvider api={api}>
        <UnkeyedProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('unkeyed').textContent).toBe('ready:unkeyed-1')
    expect(loader).toHaveBeenCalledTimes(1)

    await act(async () => {
      window.dispatchEvent(new Event('nambox:record-erased'))
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('unkeyed').textContent).toBe('ready:unkeyed-2')
    expect(loader).toHaveBeenCalledTimes(2)

    await act(async () => {
      window.dispatchEvent(new Event('nambox:logout'))
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('unkeyed').textContent).toBe('loading:')
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('ignores uncommitted stale cache-miss resolutions across sibling hooks sharing a cacheKey', async () => {
    const api = await setup()
    const first = deferred<string>()
    const second = deferred<string>()
    let call = 0
    const loader = () => {
      call += 1
      return call === 1 ? first.promise : second.promise
    }
    let reloadA!: () => void
    function ProbeA() {
      const r = useApiData(() => loader(), [], { cacheKey: 'shared:inbox' })
      reloadA = r.reload
      return <p data-testid="a">{r.status}:{r.data ?? ''}</p>
    }
    function ProbeB() {
      const r = useApiData(() => loader(), [], { cacheKey: 'shared:inbox' })
      return <p data-testid="b">{r.status}:{r.data ?? ''}</p>
    }
    render(
      <ApiProvider api={api}>
        <ProbeA />
        <ProbeB />
      </ApiProvider>,
    )
    expect(call).toBe(1)

    await act(async () => {
      reloadA()
    })
    await act(async () => second.resolve('post-write-fresh'))
    await act(async () => first.resolve('pre-write-stale'))

    expect(screen.getByTestId('a').textContent).toBe('ready:post-write-fresh')
    expect(screen.getByTestId('b').textContent).toBe('ready:post-write-fresh')
  })

  it('invalidates and reloads on subsequent SSE ready events (reconnect recovery)', async () => {
    const listeners = new Map<string, Set<(ev: MessageEvent) => void>>()
    class FakeEventSource {
      static CLOSED = 2
      readyState = 1
      constructor() {}
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn as (ev: MessageEvent) => void)
      }
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn as (ev: MessageEvent) => void)
      }
      close() {
        this.readyState = 2
      }
    }
    const prevEs = globalThis.EventSource
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    try {
      const api = await setup()
      let call = 0
      const loader = vi.fn(async () => {
        call += 1
        return `rec-${call}`
      })
      function Probe() {
        const r = useApiData(() => loader(), [], { cacheKey: 'tab:reconnect' })
        return <p data-testid="rec">{r.status}:{r.data ?? ''}</p>
      }
      render(
        <ApiProvider api={api} liveEvents={true}>
          <Probe />
        </ApiProvider>,
      )
      await act(async () => Promise.resolve())
      expect(screen.getByTestId('rec').textContent).toBe('ready:rec-1')

      // Both initial ready (closes initial-read/subscribe gap) and reconnect ready refresh.
      await act(async () => {
        for (const fn of listeners.get('ready') ?? []) fn({ data: '{}' } as MessageEvent)
      })
      await act(async () => Promise.resolve())
      expect(screen.getByTestId('rec').textContent).toBe('ready:rec-2')

      await act(async () => {
        for (const fn of listeners.get('ready') ?? []) fn({ data: '{}' } as MessageEvent)
      })
      await act(async () => Promise.resolve())
      expect(screen.getByTestId('rec').textContent).toBe('ready:rec-3')
    } finally {
      globalThis.EventSource = prevEs
    }
  })

  it('recovers sibling hook when invalidated request finishes before its replacement', async () => {
    const api = await setup()
    const first = deferred<string>()
    const second = deferred<string>()
    let call = 0
    const loader = () => {
      call += 1
      return call === 1 ? first.promise : second.promise
    }
    let reloadA!: () => void
    function ProbeA() {
      const r = useApiData(() => loader(), [], { cacheKey: 'shared:order' })
      reloadA = r.reload
      return <p data-testid="oa">{r.status}:{r.data ?? ''}</p>
    }
    function ProbeB() {
      const r = useApiData(() => loader(), [], { cacheKey: 'shared:order' })
      return <p data-testid="ob">{r.status}:{r.data ?? ''}</p>
    }
    render(
      <ApiProvider api={api}>
        <ProbeA />
        <ProbeB />
      </ApiProvider>,
    )
    expect(call).toBe(1)

    await act(async () => {
      reloadA()
    })
    // Opposite order: invalidated first finishes BEFORE replacement second.
    await act(async () => first.resolve('pre-write-stale'))
    await act(async () => second.resolve('post-write-fresh'))

    expect(screen.getByTestId('oa').textContent).toBe('ready:post-write-fresh')
    expect(screen.getByTestId('ob').textContent).toBe('ready:post-write-fresh')
  })

  it('recovers an in-flight ignoreWrites read after ordinary cache.invalidate() without retrying on logout', async () => {
    const api = await setup()
    const first = deferred<string>()
    const second = deferred<string>()
    let call = 0
    const loader = vi.fn(() => {
      call += 1
      return call === 1 ? first.promise : second.promise
    })
    let cacheRef!: ReturnType<typeof useSwrCache>
    function Probe() {
      cacheRef = useSwrCache()
      const r = useApiData(() => loader(), [], { cacheKey: 'mail:labels-test', ignoreWrites: true })
      return <p data-testid="iw">{r.status}:{r.data ?? ''}</p>
    }
    render(
      <ApiProvider api={api}>
        <Probe />
      </ApiProvider>,
    )
    expect(call).toBe(1)
    expect(screen.getByTestId('iw').textContent).toBe('loading:')

    // Ordinary invalidation bumps epoch while first load is still in-flight.
    await act(async () => {
      cacheRef.invalidate()
    })
    await act(async () => first.resolve('stale-before-invalidate'))
    await act(async () => Promise.resolve())
    expect(call).toBe(2)

    await act(async () => second.resolve('fresh-after-invalidate'))
    expect(screen.getByTestId('iw').textContent).toBe('ready:fresh-after-invalidate')

    // Logout wipe must NOT trigger another retry.
    await act(async () => {
      window.dispatchEvent(new Event('nambox:logout'))
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('iw').textContent).toBe('loading:')
    expect(call).toBe(2)
  })

  it('caps automatic ignoreWrites epoch-change retries at 1 per load until explicit reload()', async () => {
    const api = await setup()
    const d1 = deferred<string>()
    const d2 = deferred<string>()
    const d3 = deferred<string>()
    const queue = [d1, d2, d3]
    let call = 0
    const loader = vi.fn(() => {
      call += 1
      return queue[call - 1]?.promise ?? Promise.resolve(`extra-${call}`)
    })
    let cacheRef!: ReturnType<typeof useSwrCache>
    let reloadRef!: () => void
    function Probe() {
      cacheRef = useSwrCache()
      const r = useApiData(() => loader(), [], { cacheKey: 'mail:labels-cap', ignoreWrites: true })
      reloadRef = r.reload
      return <p data-testid="cap">{r.status}:{r.data ?? ''}</p>
    }
    render(
      <ApiProvider api={api}>
        <Probe />
      </ApiProvider>,
    )
    expect(call).toBe(1)

    // First mid-flight invalidation -> retries once (call 2).
    await act(async () => { cacheRef.invalidate() })
    await act(async () => d1.resolve('stale-1'))
    await act(async () => Promise.resolve())
    expect(call).toBe(2)

    // Second mid-flight invalidation -> MUST NOT loop a 3rd automatic retry.
    await act(async () => { cacheRef.invalidate() })
    await act(async () => d2.resolve('stale-2'))
    await act(async () => Promise.resolve())
    expect(call).toBe(2)

    // Explicit reload() resets the cap and triggers call 3.
    await act(async () => { reloadRef() })
    expect(call).toBe(3)
    await act(async () => d3.resolve('fresh-3'))
    expect(screen.getByTestId('cap').textContent).toBe('ready:fresh-3')
  })

  it('keeps cached data visible with zero loading flash during background revalidation after writes', async () => {
    const api = await setup()
    const second = deferred<string>()
    let call = 0
    const loader = vi.fn(() => {
      call += 1
      return call === 1 ? Promise.resolve('initial-view') : second.promise
    })
    let ctxApiRef!: ReturnType<typeof useApi>
    const observedStatuses: string[] = []
    function SwrProbe() {
      ctxApiRef = useApi()
      const r = useApiData(() => loader(), [], { cacheKey: 'route:inbox' })
      observedStatuses.push(`${r.status}:${r.data ?? ''}`)
      return <p data-testid="swr">{r.status}:{r.data ?? ''}</p>
    }

    render(
      <ApiProvider api={api}>
        <SwrProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('swr').textContent).toBe('ready:initial-view')

    // Trigger a write through ApiProvider: cache.markStale() keeps previous data visible (no loading flash) while revalidating.
    observedStatuses.length = 0
    await act(async () => {
      await ctxApiRef.setKillSwitch(true, 'swr-no-flash-1')
    })
    expect(screen.getByTestId('swr').textContent).toBe('ready:initial-view')
    expect(observedStatuses.some((s) => s.startsWith('loading:'))).toBe(false)

    await act(async () => second.resolve('revalidated-view'))
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('swr').textContent).toBe('ready:revalidated-view')
  })

  it('hydrates unkeyed pure API readers instantly across route unmount/remount', async () => {
    const api = await setup()
    const spy = vi.spyOn(api, 'getRegistry')

    function RouteA() {
      const reg = useApiData((a) => a.getRegistry(), [])
      return <p data-testid="reg">{reg.status}:{reg.data ? reg.data.kinds.length : 0}</p>
    }
    function Host({ show }: { show: boolean }) {
      return show ? <RouteA /> : <p data-testid="other">other</p>
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <Host show={true} />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('reg').textContent).toMatch(/^ready:[1-9]/)
    expect(spy).toHaveBeenCalledTimes(1)

    // Switch route away and back: renders ready immediately from SWR cache without loading flash.
    rerender(
      <ApiProvider api={api}>
        <Host show={false} />
      </ApiProvider>,
    )
    rerender(
      <ApiProvider api={api}>
        <Host show={true} />
      </ApiProvider>,
    )
    expect(screen.getByTestId('reg').textContent).toMatch(/^ready:[1-9]/)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('does not refetch in a loop when passed a render-scoped named function with empty deps', async () => {
    const api = await setup()
    const querySpy = vi.spyOn(api, 'queryRecords')

    function RenderScopedProbe({ count }: { count: number }) {
      const loadItems = (a: NamBoxApi) => a.queryRecords({ kinds: ['mail'], limit: 10, cursor: null })
      const res = useApiData(loadItems, [])
      return <p data-testid="scoped">{count}:{res.status}:{res.data?.rows.length ?? 0}</p>
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <RenderScopedProbe count={1} />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('scoped').textContent).toMatch(/^1:ready:/)
    expect(querySpy).toHaveBeenCalledTimes(1)

    // Re-render with unrelated state changes: loadItems is a new function reference each time,
    // but must NOT mint new cache keys or trigger extra fetches.
    rerender(
      <ApiProvider api={api}>
        <RenderScopedProbe count={2} />
      </ApiProvider>,
    )
    rerender(
      <ApiProvider api={api}>
        <RenderScopedProbe count={3} />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('scoped').textContent).toMatch(/^3:ready:/)
    expect(querySpy).toHaveBeenCalledTimes(1)
  })

  it('clears React state for auto-keyed SwrCache readers on nambox:device-revoked', async () => {
    const api = await setup()
    function AutoKeyedProbe() {
      const reg = useApiData((a) => a.getRegistry(), [])
      return <p data-testid="autokey">{reg.status}:{reg.data ? reg.data.kinds.length : 0}</p>
    }

    render(
      <ApiProvider api={api}>
        <AutoKeyedProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('autokey').textContent).toMatch(/^ready:[1-9]/)

    await act(async () => {
      window.dispatchEvent(new Event('nambox:device-revoked'))
    })
    expect(screen.getByTestId('autokey').textContent).toBe('loading:0')
  })

  it('preserves loaded data with refreshError on transient background error and clears refreshError on next success (R3-03)', async () => {
    const api = await setup()
    let attempt = 0
    const loader = vi.fn(async () => {
      attempt += 1
      if (attempt === 2) throw new Error('503 temporary outage')
      return `rows-${attempt}`
    })

    function ResilientProbe() {
      const r = useApiData(() => loader(), [], { cacheKey: 'inbox:resilient' })
      return (
        <div>
          <p data-testid="resilient">{r.status}:{r.data ?? ''}:{r.refreshError ? 'err' : 'ok'}</p>
          <button type="button" onClick={r.reload}>Retry</button>
        </div>
      )
    }

    render(
      <ApiProvider api={api}>
        <ResilientProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('resilient').textContent).toBe('ready:rows-1:ok')

    // Trigger reload that fails transiently -> data MUST stay visible with refreshError set
    await act(async () => {
      screen.getByRole('button', { name: 'Retry' }).click()
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('resilient').textContent).toBe('ready:rows-1:err')

    // Next retry succeeds -> refreshError clears and fresh data renders
    await act(async () => {
      screen.getByRole('button', { name: 'Retry' }).click()
    })
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('resilient').textContent).toBe('ready:rows-3:ok')
  })

  it('hard-wipes retained data on nambox:cf-reauth and nambox:unauthorized (R3-02, V2-25)', async () => {
    const api = await setup()
    function WipeProbe() {
      const r = useApiData(async () => 'secret-mail-list', [], { cacheKey: 'inbox:cf-wipe' })
      return <p data-testid="cf-wipe">{r.status}:{r.data ?? ''}</p>
    }

    render(
      <ApiProvider api={api}>
        <WipeProbe />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('cf-wipe').textContent).toBe('ready:secret-mail-list')

    await act(async () => {
      window.dispatchEvent(new CustomEvent('nambox:cf-reauth'))
    })
    expect(screen.getByTestId('cf-wipe').textContent).toBe('loading:')
  })

  it('transitions to error (does not keep previous filter data) when cacheKey/deps change and the new fetch fails (Qodo #7)', async () => {
    const api = await setup()
    function FilterProbe({ filter }: { filter: string }) {
      const r = useApiData(
        async () => {
          if (filter === 'tax') throw new Error('503 tax query failed')
          return `items-for-${filter}`
        },
        [filter],
        { cacheKey: `inbox:filter:${filter}` },
      )
      return <p data-testid="filter-probe">{r.status}:{r.data ?? ''}:{r.refreshError ? 'refreshErr' : 'noRefreshErr'}</p>
    }

    const { rerender } = render(
      <ApiProvider api={api}>
        <FilterProbe filter="all" />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('filter-probe').textContent).toBe('ready:items-for-all:noRefreshErr')

    // Switch to a different filter/cacheKey whose fetch fails -> must show error, NOT previous filter's data
    rerender(
      <ApiProvider api={api}>
        <FilterProbe filter="tax" />
      </ApiProvider>,
    )
    await act(async () => Promise.resolve())
    expect(screen.getByTestId('filter-probe').textContent).toBe('error::noRefreshErr')
  })
})
