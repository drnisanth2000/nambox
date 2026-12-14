import { createContext, useContext, type ReactNode } from 'react'
import type { NamBoxApi } from '../api/contract'

const ApiContext = createContext<NamBoxApi | null>(null)

export function ApiProvider({ api, children }: { api: NamBoxApi; children: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
}

export function useApi(): NamBoxApi {
  const api = useContext(ApiContext)
  if (!api) throw new Error('useApi needs an ApiProvider above it')
  return api
}
