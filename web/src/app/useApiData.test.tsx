// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { fixedClock } from '../api/clock'
import { StandInApi } from '../api/standin/StandInApi'
import { ApiProvider } from './ApiContext'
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
})
