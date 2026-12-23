import { useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from 'react'

const ROUTE_EVENT = 'nambox:navigate'

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange)
  window.addEventListener(ROUTE_EVENT, onChange)
  return () => {
    window.removeEventListener('popstate', onChange)
    window.removeEventListener(ROUTE_EVENT, onChange)
  }
}

/** A trailing slash names the same place: /today/ is /today. */
function currentPath(): string {
  const path = window.location.pathname
  return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') || '/' : path
}

function currentSearch(): string {
  return window.location.search
}

export function useRoute(): string {
  return useSyncExternalStore(subscribe, currentPath)
}

export function useLocationSearch(): string {
  return useSyncExternalStore(subscribe, currentSearch)
}

export function workspacePath(tag: string): string {
  const encoded = tag === '.' || tag === '..'
    ? tag.replace(/\./g, '%2E')
    : encodeURIComponent(tag)
  return `/workspaces/${encoded}`
}

export function matchWorkspaceRoute(path: string): string | null {
  if (!path.startsWith('/workspaces/')) return null
  const raw = path.slice('/workspaces/'.length)
  if (!raw || raw.includes('/')) return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export function navigate(path: string): void {
  const full = `${window.location.pathname}${window.location.search}`
  if (path === full) return
  if (!path.includes('?') && !window.location.search && path === currentPath()) return
  window.history.pushState({}, '', path)
  window.dispatchEvent(new Event(ROUTE_EVENT))
}

export function replaceRoute(path: string): void {
  window.history.replaceState({}, '', path)
  window.dispatchEvent(new Event(ROUTE_EVENT))
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { to: string }

export function Link({ to, onClick, children, ...rest }: LinkProps) {
  function handle(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e)
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    navigate(to)
  }
  return (
    <a href={to} onClick={handle} {...rest}>
      {children}
    </a>
  )
}
