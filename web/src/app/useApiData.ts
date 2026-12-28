import { useCallback, useEffect, useRef, useState } from 'react'
import type { NamBoxApi } from '../api/contract'
import { useApi, useSwrCache, useWriteCount } from './ApiContext'

export type ApiData<T> = {
  status: 'loading' | 'ready' | 'error'
  data?: T
  error?: unknown
  refreshError?: unknown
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

type State<T> = { status: 'loading' | 'ready' | 'error'; data?: T; error?: unknown; refreshError?: unknown }

const SIMPLE_API_CALL = /^\(?\s*([a-zA-Z_$][\w$]*)\s*\)?\s*=>\s*\1\.([a-zA-Z_$][\w$]*)\(\s*\)$/
// `listDevices` stays mounted on Settings across `revokeDevice()` (which dispatches `nambox:device-revoked`),
// so it must not be auto-keyed into SwrCache where a device-revoked wipe would unmount the active list item.
const AUTO_CACHE_EXCLUDED_METHODS = new Set(['listDevices'])

/**
 * Derives a safe SWR cache key for unkeyed callers that pass a pure zero-closure
 * arrow like `(a) => a.getRegistry()` with empty deps.
 * Render-scoped closures/functions are intentionally left unkeyed so distinct
 * closures never collide or mint new cache keys across re-renders.
 */
function deriveAutoCacheKey<T>(load: (api: NamBoxApi) => Promise<T>, deps: unknown[]): string | undefined {
  if (deps.length > 0) return undefined
  const match = SIMPLE_API_CALL.exec(load.toString().trim())
  if (match && !AUTO_CACHE_EXCLUDED_METHODS.has(match[2]!)) return `auto:api:${match[2]}`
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
  const cacheKey = options?.cacheKey ?? deriveAutoCacheKey(load, deps)
  const ignoreWrites = Boolean(options?.ignoreWrites)
  const keepPreviousData = options?.keepPreviousData ?? true
  const effectiveWrites = ignoreWrites ? 0 : writes
  const wipedRef = useRef(false)
  const epochRetryCountRef = useRef(0)
  const prevDepsRef = useRef<unknown[]>(deps)
  const dataIdentityRef = useRef<{ cacheKey: string | undefined; deps: unknown[] } | null>(null)
  const [state, setState] = useState<State<T>>(() => {
    if (cacheKey) {
      const hit = cache.get<T>(cacheKey)
      if (hit) {
        dataIdentityRef.current = { cacheKey, deps }
        return { status: 'ready', data: hit.value }
      }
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
      if (reason === 'device-revoked' && !cacheKey) return
      wipedRef.current = reason !== 'erased'
      dataIdentityRef.current = null
      setState({ status: 'loading' })
      if (reason === 'erased') {
        epochRetryCountRef.current = 0
        setTick((n) => n + 1)
      }
    })
  }, [cache, cacheKey])

  useEffect(() => {
    const prevDeps = prevDepsRef.current
    if (prevDeps.length !== deps.length || prevDeps.some((d, i) => !Object.is(d, deps[i]))) {
      epochRetryCountRef.current = 0
      prevDepsRef.current = deps
    }
    const isSameIdentityAsData = () => {
      const id = dataIdentityRef.current
      return (
        id !== null
        && id.cacheKey === cacheKey
        && id.deps.length === deps.length
        && id.deps.every((d, i) => Object.is(d, deps[i]))
      )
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
        dataIdentityRef.current = { cacheKey, deps }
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
            if (current && cache.getEpoch() === startEpoch) {
              dataIdentityRef.current = { cacheKey, deps }
              setState({ status: 'ready', data: next })
            }
          },
          onError: (error) => {
            if (current && cache.getEpoch() === startEpoch) {
              setState((s) => {
                if (keepPreviousData && s.data !== undefined && isSameIdentityAsData()) {
                  return { status: 'ready', data: s.data, refreshError: error }
                }
                if (hit) {
                  dataIdentityRef.current = { cacheKey, deps }
                  return { status: 'ready', data: hit.value, refreshError: error }
                }
                dataIdentityRef.current = null
                return { status: 'error', error }
              })
            }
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
              dataIdentityRef.current = { cacheKey, deps }
              setState({ status: 'ready', data: res.value })
            } else {
              const latest = cache.get<T>(cacheKey)
              if (latest) {
                dataIdentityRef.current = { cacheKey, deps }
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
            setState((s) => {
              if (keepPreviousData && s.data !== undefined && isSameIdentityAsData()) {
                return { status: 'ready', data: s.data, refreshError: error }
              }
              if (hit) {
                dataIdentityRef.current = { cacheKey, deps }
                return { status: 'ready', data: hit.value, refreshError: error }
              }
              dataIdentityRef.current = null
              return { status: 'error', error }
            })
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
          if (current && cache.getEpoch() === startEpoch) {
            dataIdentityRef.current = { cacheKey, deps }
            setState({ status: 'ready', data })
          }
        },
        (error: unknown) => {
          if (current && cache.getEpoch() === startEpoch) {
            setState((s) => {
              if (keepPreviousData && s.data !== undefined && isSameIdentityAsData()) {
                return { status: 'ready', data: s.data, refreshError: error }
              }
              dataIdentityRef.current = null
              return { status: 'error', error }
            })
          }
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
