import { useCallback, useEffect, useState } from 'react'
import type { NamBoxApi } from '../api/contract'
import { useApi, useWriteCount } from './ApiContext'

export type ApiData<T> = {
  status: 'loading' | 'ready' | 'error'
  data?: T
  error?: unknown
  reload(): void
}

type State<T> = { status: 'loading' | 'ready' | 'error'; data?: T; error?: unknown }

export function useApiData<T>(load: (api: NamBoxApi) => Promise<T>, deps: unknown[]): ApiData<T> {
  const api = useApi()
  const writes = useWriteCount()
  const [state, setState] = useState<State<T>>({ status: 'loading' })
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((n) => n + 1), [])

  useEffect(() => {
    let current = true // false after unmount or when deps change: a stale response is ignored
    setState((s) => (s.status === 'loading' ? s : { status: 'loading', data: s.data }))
    load(api).then(
      (data) => {
        if (current) setState({ status: 'ready', data })
      },
      (error: unknown) => {
        if (current) setState({ status: 'error', error })
      },
    )
    return () => {
      current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, tick, writes, ...deps])

  return { ...state, reload }
}
