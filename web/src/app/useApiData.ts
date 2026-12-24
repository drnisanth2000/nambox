import { useCallback, useEffect, useRef, useState } from 'react'
import type { NamBoxApi } from '../api/contract'
import { useApi, useSwrCache, useWriteCount } from './ApiContext'

export type ApiData<T> = {
  status: 'loading' | 'ready' | 'error'
  data?: T
  error?: unknown
  reload(): void
}

export interface UseApiDataOptions {
  cacheKey?: string
  /** When true, skips automatic refetches on unrelated context write/SSE bumps. */
  ignoreWrites?: boolean
  /**
   * When true (default), keeps previous/cached data visible while revalidating in the background
   * so route switches and refreshes never flash a loading placeholder over valid data.
   */
  keepPreviousData?: boolean
}

type State<T> = { status: 'loading' | 'ready' | 'error'; data?: T; error?: unknown }

const SIMPLE_API_CALL = /^\(?\s*([a-zA-Z_$][\w$]*)\s*\)?\s*=>\s*\1\.([a-zA-Z_$][\w$]*)\(\s*\)$/
const fnIds = new WeakMap<(...args: never[]) => unknown, number>()
let nextFnId = 0

function getStableFnId(fn: (...args: never[]) => unknown): number {
  let id = fnIds.get(fn)
  if (id === undefined) {
    id = ++nextFnId
    fnIds.set(fn, id)
  }
  return id
}

/**
 * Derives a safe SWR cache key for unkeyed callers that pass either:
 *  - a pure zero-closure arrow like `(a) => a.getRegistry()`, or
 *  - a stable module-level named loader function (e.g. `loadMail`) with empty deps.
 * Inline closures like `() => loader()` are intentionally left unkeyed so distinct closures never collide.
 */
function deriveAutoCacheKey<T>(load: (api: NamBoxApi) => Promise<T>, deps: unknown[]): string | undefined {
  if (deps.length > 0) return undefined
  const match = SIMPLE_API_CALL.exec(load.toString().trim())
  if (match) return `auto:api:${match[2]}`
  if (load.name && load.length >= 1) {
    return `auto:fn:${getStableFnId(load as (...args: never[]) => unknown)}:${load.name}`
  }
  return undefined
}

export function useApiData<T>(
  load: (api: NamBoxApi) => Promise<T>,
  deps: unknown[],
  options?: UseApiDataOptions,
): ApiData<T> {
  const api = useApi()
  const writes = useWriteCount()
  const cache = useSwrCache()
  const explicitCacheKey = options?.cacheKey
  const cacheKey = explicitCacheKey ?? deriveAutoCacheKey(load, deps)
  const ignoreWrites = Boolean(options?.ignoreWrites)
  const keepPreviousData = options?.keepPreviousData ?? true
  const effectiveWrites = ignoreWrites ? 0 : writes
  const wipedRef = useRef(false)
  const epochRetryCountRef = useRef(0)
  const prevDepsRef = useRef<unknown[]>(deps)
  const [state, setState] = useState<State<T>>(() => {
    if (cacheKey) {
      const hit = cache.get<T>(cacheKey)
      if (hit) return { status: 'ready', data: hit.value }
    }
    return { status: 'loading' }
  })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => {
    wipedRef.current = false
    epochRetryCountRef.current = 0
    if (cacheKey) cache.invalidate(cacheKey)
    setTick((n) => n + 1)
  }, [cache, cacheKey])

  useEffect(() => {
    return cache.subscribeClear((reason) => {
      if (reason === 'device-revoked' && !explicitCacheKey) return
      wipedRef.current = reason !== 'erased'
      setState({ status: 'loading' })
      if (reason === 'erased') {
        epochRetryCountRef.current = 0
        setTick((n) => n + 1)
      }
    })
  }, [cache, explicitCacheKey])

  useEffect(() => {
    const prevDeps = prevDepsRef.current
    if (prevDeps.length !== deps.length || prevDeps.some((d, i) => !Object.is(d, deps[i]))) {
      epochRetryCountRef.current = 0
      prevDepsRef.current = deps
    }
    let current = true // false after unmount or when deps change: a stale response is ignored
    const startEpoch = cache.getEpoch()
    const maybeRetryEpochChange = () => {
      // An ordinary cache.invalidate() (not logout/401/device-revoked wipe) bumped epoch
      // while an ignoreWrites read was in-flight; retry at most once per load/reload to avoid loops.
      if (ignoreWrites && !wipedRef.current && epochRetryCountRef.current < 1 && !cache.get<T>(cacheKey!)) {
        epochRetryCountRef.current += 1
        setTick((n) => n + 1)
      }
    }
    if (cacheKey) {
      const hit = cache.get<T>(cacheKey)
      if (hit) {
        setState({ status: 'ready', data: hit.value })
        if (!hit.stale) {
          return () => {
            current = false
          }
        }
      } else {
        setState((s) => {
          if (keepPreviousData && s.data !== undefined) {
            return s.status === 'ready' ? s : { status: 'ready', data: s.data }
          }
          return s.status === 'loading' ? s : { status: 'loading', data: s.data }
        })
      }
      cache
        .fetchWithMeta<T>(cacheKey, () => load(api), {
          onUpdate: (next) => {
            if (current && cache.getEpoch() === startEpoch) setState({ status: 'ready', data: next })
          },
        })
        .then(
          (res) => {
            if (!current) return
            if (cache.getEpoch() !== startEpoch) {
              maybeRetryEpochChange()
              return
            }
            if (res.committed) {
              setState({ status: 'ready', data: res.value })
            } else {
              const latest = cache.get<T>(cacheKey)
              if (latest) {
                setState({ status: 'ready', data: latest.value })
              } else {
                setTick((n) => n + 1)
              }
            }
          },
          (error: unknown) => {
            if (!current) return
            if (cache.getEpoch() !== startEpoch) {
              maybeRetryEpochChange()
              return
            }
            if (!hit) setState({ status: 'error', error })
          },
        )
    } else {
      setState((s) => {
        if (keepPreviousData && s.data !== undefined) {
          return s.status === 'ready' ? s : { status: 'ready', data: s.data }
        }
        return s.status === 'loading' ? s : { status: 'loading', data: s.data }
      })
      load(api).then(
        (data) => {
          if (current && cache.getEpoch() === startEpoch) setState({ status: 'ready', data })
        },
        (error: unknown) => {
          if (current && cache.getEpoch() === startEpoch) setState({ status: 'error', error })
        },
      )
    }
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, cache, cacheKey, tick, effectiveWrites, ...deps])

  return { ...state, reload }
}
