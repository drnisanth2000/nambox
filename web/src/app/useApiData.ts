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
}

type State<T> = { status: 'loading' | 'ready' | 'error'; data?: T; error?: unknown }

export function useApiData<T>(
  load: (api: NamBoxApi) => Promise<T>,
  deps: unknown[],
  options?: UseApiDataOptions,
): ApiData<T> {
  const api = useApi()
  const writes = useWriteCount()
  const cache = useSwrCache()
  const cacheKey = options?.cacheKey
  const ignoreWrites = Boolean(options?.ignoreWrites)
  const effectiveWrites = ignoreWrites ? 0 : writes
  const wipedRef = useRef(false)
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
    if (cacheKey) cache.invalidate(cacheKey)
    setTick((n) => n + 1)
  }, [cache, cacheKey])

  useEffect(() => {
    return cache.subscribeClear((reason) => {
      if (reason === 'device-revoked' && !cacheKey) return
      wipedRef.current = reason !== 'erased'
      setState({ status: 'loading' })
      if (reason === 'erased') setTick((n) => n + 1)
    })
  }, [cache, cacheKey])

  useEffect(() => {
    let current = true // false after unmount or when deps change: a stale response is ignored
    const startEpoch = cache.getEpoch()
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
        setState((s) => (s.status === 'loading' ? s : { status: 'loading', data: s.data }))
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
              // An ordinary cache.invalidate() (not logout/401/device-revoked wipe) bumped epoch
              // while an ignoreWrites read was in-flight; retry once instead of hanging in loading.
              if (ignoreWrites && !wipedRef.current && !cache.get<T>(cacheKey)) {
                setTick((n) => n + 1)
              }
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
              if (ignoreWrites && !wipedRef.current && !cache.get<T>(cacheKey)) {
                setTick((n) => n + 1)
              }
              return
            }
            if (!hit) setState({ status: 'error', error })
          },
        )
    } else {
      setState((s) => (s.status === 'loading' ? s : { status: 'loading', data: s.data }))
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
