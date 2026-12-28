import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { API_METHODS, WRITE_METHODS, type NamBoxApi, type V2ExtendedApi } from '../api/contract'
import { HttpApi } from '../api/http/HttpApi'
import { createHttpV2Api, createStandInV2Api, subscribeLiveEvents } from '../api/v2'
import { SwrCache } from './cache/swrCache'

interface ApiContextValue {
  api: NamBoxApi
  v2Api: V2ExtendedApi
  /** Counts successful writes through `api` or `v2Api`. Reads that depend on it load again after any write. */
  writes: number
  /** Manually bump write counter & mark SWR stale after V2/Settings mutations. */
  notifyWrite: () => void
  /** Bounded SWR RAM cache wiped deterministically on logout/401/revoke/record.erase (V2-25). */
  cache: SwrCache
  /** Internal demand counter toggled by authenticated AppFrame via useLiveEventsSync. */
  setLiveEventsDemand: (delta: 1 | -1) => void
}

const ApiContext = createContext<ApiContextValue | null>(null)

const WRITES: ReadonlySet<string> = new Set(WRITE_METHODS)

/** The same api, except that each successful write method call bumps `onWrite`. */
function watchWrites(api: NamBoxApi, onWrite: (method: string) => void): NamBoxApi {
  const wrapped: Record<string, unknown> = {}
  for (const name of API_METHODS) {
    wrapped[name] = async (...args: unknown[]) => {
      // Looked up at call time, so a method replaced on the api later is still the one called.
      const result = await (api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args)
      if (WRITES.has(name)) onWrite(name)
      return result
    }
  }
  return wrapped as unknown as NamBoxApi
}

export function ApiProvider({
  api,
  liveEvents = false,
  children,
}: {
  api: NamBoxApi
  liveEvents?: boolean
  children: ReactNode
}) {
  const [writes, setWrites] = useState(0)
  const [liveEventsDemand, setDemandCount] = useState(0)
  const cache = useMemo(() => new SwrCache(), [])

  const setLiveEventsDemand = useCallback((delta: 1 | -1) => {
    setDemandCount((n) => Math.max(0, n + delta))
  }, [])

  const notifyWrite = useCallback(() => {
    cache.markStale()
    setWrites((n) => n + 1)
  }, [cache])

  useEffect(() => {
    const detach = cache.attachWipeListeners()
    const onTaxonomyUpdated = () => {
      cache.invalidate('shell:taxonomy')
      cache.invalidate('shell:registry')
      setWrites((n) => n + 1)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('nambox:taxonomy-updated', onTaxonomyUpdated)
    }
    return () => {
      detach()
      if (typeof window !== 'undefined') {
        window.removeEventListener('nambox:taxonomy-updated', onTaxonomyUpdated)
      }
      cache.clear()
    }
  }, [cache])

  const shouldSubscribeLiveEvents = liveEvents || liveEventsDemand > 0

  useEffect(() => {
    if (!shouldSubscribeLiveEvents) return
    return subscribeLiveEvents(
      (ev) => {
        if (ev.type === 'record.erased') return
        if (ev.type === 'proposals.progress') {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('nambox:proposals-progress', { detail: ev }))
          }
          if (ev.status === 'done' || ev.status === 'completed' || ev.budget_paused) {
            cache.markStale()
            setWrites((n) => n + 1)
          }
          return
        }
        if (ev.type === 'taxonomy.updated') {
          cache.invalidate('shell:taxonomy')
          cache.invalidate('shell:registry')
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('nambox:taxonomy-updated'))
          }
          setWrites((n) => n + 1)
          return
        }
        cache.markStale()
        setWrites((n) => n + 1)
      },
      {
        onReconnect: () => {
          cache.markStale()
          setWrites((n) => n + 1)
        },
      },
    )
  }, [cache, shouldSubscribeLiveEvents])

  const wrapped = useMemo(
    () =>
      watchWrites(api, (method) => {
        if (method === 'revokeDevice' && typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
          globalThis.dispatchEvent(new CustomEvent('nambox:device-revoked'))
        } else {
          cache.markStale()
        }
        setWrites((n) => n + 1)
      }),
    [api, cache],
  )
  const v2Api = useMemo<V2ExtendedApi>(
    () => (api instanceof HttpApi ? createHttpV2Api() : createStandInV2Api(api)),
    [api],
  )
  const value = useMemo(
    () => ({ api: wrapped, v2Api, writes, notifyWrite, cache, setLiveEventsDemand }),
    [wrapped, v2Api, writes, notifyWrite, cache, setLiveEventsDemand],
  )
  return <ApiContext.Provider value={value}>{children}</ApiContext.Provider>
}

function useApiContext(): ApiContextValue {
  const value = useContext(ApiContext)
  if (!value) throw new Error('useApi needs an ApiProvider above it')
  return value
}

export function useApi(): NamBoxApi {
  return useApiContext().api
}

export function useV2Api(): V2ExtendedApi {
  return useApiContext().v2Api
}

export function useNotifyWrite(): () => void {
  return useApiContext().notifyWrite
}

/** How many writes have succeeded through the provider's api so far. */
export function useWriteCount(): number {
  return useApiContext().writes
}

/** Optional variant that returns 0 when rendered outside ApiProvider (e.g. standalone unit tests). */
export function useOptionalWriteCount(): number {
  return useContext(ApiContext)?.writes ?? 0
}

export function useSwrCache(): SwrCache {
  return useApiContext().cache
}

/** Enables live SSE invalidation while an authenticated HTTP workspace is mounted. */
export function useLiveEventsSync(enabled: boolean): void {
  const { setLiveEventsDemand } = useApiContext()
  useEffect(() => {
    if (!enabled) return
    setLiveEventsDemand(1)
    return () => setLiveEventsDemand(-1)
  }, [enabled, setLiveEventsDemand])
}
