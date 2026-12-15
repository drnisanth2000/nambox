import { useEffect, useRef, useState } from 'react'
import { Inbox } from '../screens/Inbox/Inbox'
import { Placeholder } from '../screens/Placeholder'
import { Settings } from '../screens/Settings/Settings'
import { Sidebar } from './Sidebar'
import { Link, replaceRoute, useRoute } from './router'
import { applyPreferences, browserStorage, loadPreferences, savePreferences, type UiPreferences } from './preferences'
import css from './AppFrame.module.css'

const NARROW = '(max-width: 899px)'
const DARK = '(prefers-color-scheme: dark)'

function matches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false
}

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => matches(NARROW))
  useEffect(() => {
    const mq = window.matchMedia?.(NARROW)
    if (!mq) return
    const on = () => setNarrow(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return narrow
}

function Screen({
  route,
  preferences,
  onPreferences,
}: {
  route: string
  preferences: UiPreferences
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
}) {
  switch (route) {
    case '/today':
      return <Placeholder name="Today" />
    case '/outbox':
      return <Placeholder name="Outbox" />
    case '/settings':
      return <Settings preferences={preferences} onPreferences={onPreferences} />
    // First-release screens (A7). Each is filled in by its own ticket (E3, E5, E6, E8); E2 built the Inbox.
    case '/inbox':
      return <Inbox />
    case '/approvals':
      return <Placeholder name="Approvals" />
    case '/cleanup':
      return <Placeholder name="Clean-up" />
    case '/rules':
      return <Placeholder name="Rules" />
    case '/setup':
      return <Placeholder name="First-run setup" />
    default:
      return (
        <div>
          <h1>Not found</h1>
          <p>
            <Link to="/today">Today</Link>
          </p>
        </div>
      )
  }
}

export function AppFrame() {
  const route = useRoute()
  const [preferences, setPreferences] = useState<UiPreferences>(() => loadPreferences(browserStorage()))
  const narrow = useNarrow()
  // Session only: below 900px the stored choice is never touched.
  const [expandedWhileNarrow, setExpandedWhileNarrow] = useState(false)

  useEffect(() => {
    if (route === '/') replaceRoute('/today')
  }, [route])

  const latest = useRef(preferences)

  // Follow the OS light or dark switch while this visit's theme is system.
  // Reads the live choice, so a choice that could not be saved still wins.
  useEffect(() => {
    const mq = window.matchMedia?.(DARK)
    if (!mq) return
    const on = () => {
      if (latest.current.theme === 'system') applyPreferences(latest.current, document.documentElement, mq.matches)
    }
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])

  function change(update: (p: UiPreferences) => UiPreferences) {
    const next = update(latest.current)
    latest.current = next
    setPreferences(next)
    try {
      const storage = browserStorage()
      if (storage) savePreferences(storage, next)
    } catch {
      // Storage may be full or blocked; the choice still applies for this visit.
    }
    applyPreferences(next, document.documentElement, matches(DARK))
  }

  const collapsed = narrow ? !expandedWhileNarrow : preferences.sidebarCollapsed

  function toggleCollapsed() {
    if (narrow) setExpandedWhileNarrow((v) => !v)
    else change((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }))
  }

  return (
    <div className={css.frame}>
      <Sidebar collapsed={collapsed} preferences={preferences} onPreferences={change} onToggleCollapsed={toggleCollapsed} />
      <main className={css.main}>
        {route === '/' ? null : <Screen route={route} preferences={preferences} onPreferences={change} />}
      </main>
    </div>
  )
}
