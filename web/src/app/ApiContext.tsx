import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { API_METHODS, WRITE_METHODS, type NamBoxApi } from '../api/contract'
import { SwrCache } from './cache/swrCache'

interface ApiContextValue {
  api: NamBoxApi
  /** Counts successful writes through `api`. Reads that depend on it load again after any write. */
  writes: number
  /** Bounded SWR RAM cache wiped deterministically on logout/401/revoke/record.erase (V2-25). */
  cache: SwrCache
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

export function ApiProvider({ api, children }: { api: NamBoxApi; children: ReactNode }) {
  const [writes, setWrites] = useState(0)
  const cache = useMemo(() => new SwrCache(), [])

  useEffect(() => {
    const detach = cache.attachWipeListeners()
    return () => {
      detach()
      cache.clear()
    }
  }, [cache])

  const wrapped = useMemo(
    () =>
      watchWrites(api, (method) => {
        if (method === 'revokeDevice' && typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
          globalThis.dispatchEvent(new CustomEvent('nambox:device-revoked'))
        } else {
          cache.invalidate()
        }
        setWrites((n) => n + 1)
      }),
    [api, cache],
  )
  const value = useMemo(() => ({ api: wrapped, writes, cache }), [wrapped, writes, cache])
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

/** How many writes have succeeded through the provider's api so far. */
export function useWriteCount(): number {
  return useApiContext().writes
}

export function useSwrCache(): SwrCache {
  return useApiContext().cache
}
