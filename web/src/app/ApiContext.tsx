import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { API_METHODS, WRITE_METHODS, type NamBoxApi } from '../api/contract'

interface ApiContextValue {
  api: NamBoxApi
  /** Counts successful writes through `api`. Reads that depend on it load again after any write. */
  writes: number
}

const ApiContext = createContext<ApiContextValue | null>(null)

const WRITES: ReadonlySet<string> = new Set(WRITE_METHODS)

/** The same api, except that each successful write method call bumps `onWrite`. */
function watchWrites(api: NamBoxApi, onWrite: () => void): NamBoxApi {
  const wrapped: Record<string, unknown> = {}
  for (const name of API_METHODS) {
    wrapped[name] = async (...args: unknown[]) => {
      // Looked up at call time, so a method replaced on the api later is still the one called.
      const result = await (api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args)
      if (WRITES.has(name)) onWrite()
      return result
    }
  }
  return wrapped as unknown as NamBoxApi
}

export function ApiProvider({ api, children }: { api: NamBoxApi; children: ReactNode }) {
  const [writes, setWrites] = useState(0)
  const wrapped = useMemo(() => watchWrites(api, () => setWrites((n) => n + 1)), [api])
  const value = useMemo(() => ({ api: wrapped, writes }), [wrapped, writes])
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
