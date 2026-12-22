import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createHttpMailV2Api,
  createStandInMailV2Api,
  deriveWorkspaces,
  formatLastPulled,
  isGmailTabKey,
  type GmailTabKey,
  type MailV2Api,
} from '../api/mailV2'
import { Approvals } from '../screens/Approvals/Approvals'
import { Cleanup } from '../screens/Cleanup/Cleanup'
import { Inbox } from '../screens/Inbox/Inbox'
import { Login, type PasskeyBrowserAdapter } from '../screens/Login/Login'
import { Outbox } from '../screens/Outbox/Outbox'
import { Rules } from '../screens/Rules/Rules'
import { Settings } from '../screens/Settings/Settings'
import { Setup } from '../screens/Setup/Setup'
import { Today } from '../screens/Today/Today'
import { ScreenHeader } from '../ui/ScreenHeader'
import { useApi, useLiveEventsSync, useSwrCache, useWriteCount } from './ApiContext'
import { CommandPalette } from './CommandPalette'
import { Icon } from './icons'
import { MailTabsBar } from './MailTabsBar'
import { applyPreferences, browserStorage, loadPreferences, savePreferences, type UiPreferences } from './preferences'
import { Link, matchWorkspaceRoute, navigate, replaceRoute, useLocationSearch, useRoute } from './router'
import { MobileBottomNav, Sidebar } from './Sidebar'
import { useApiData } from './useApiData'
import css from './AppFrame.module.css'

// Compact rail below 1024px (covers Tablet 768–1023px and Phone <768px) without mutating stored preference.
const COMPACT = '(max-width: 1023px)'
const DARK = '(prefers-color-scheme: dark)'
const SYNC_POLL_MS = 30_000

function matches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false
}

function useCompact(): boolean {
  const [compact, setCompact] = useState(() => matches(COMPACT))
  useEffect(() => {
    const mq = window.matchMedia?.(COMPACT)
    if (!mq) return
    const on = () => setCompact(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return compact
}

function MyBoxShellView() {
  const mail = useApiData((api) => api.queryRecords({ kinds: ['mail'], limit: 25 }), [], { cacheKey: 'mybox:mail' })
  const matters = useApiData((api) => api.queryRecords({ kinds: ['matter'], limit: 25 }), [], { cacheKey: 'mybox:matters' })
  return (
    <div>
      <ScreenHeader eyebrow="MYBOX" title="MyBox" />
      <p className={css.recordMeta}>
        Unified view of your matters and filed mail across workspaces. All edits remain versioned in canonical records.
      </p>
      <div className={css.shellCard}>
        <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Matters ({matters.data?.rows.length ?? 0})</h2>
        <ul className={css.recordList}>
          {(matters.data?.rows ?? []).map((row) => (
            <li key={row.id} className={css.recordRow}>
              <span>{typeof row.current.fields.title === 'string' ? row.current.fields.title : 'Untitled matter'}</span>
              <span className={css.recordMeta}>
                {typeof row.current.fields.stage === 'string' ? row.current.fields.stage : 'open'}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <div className={css.shellCard}>
        <h2 style={{ margin: '0 0 10px', fontSize: 15 }}>Mail ({mail.data?.rows.length ?? 0})</h2>
        <ul className={css.recordList}>
          {(mail.data?.rows ?? []).map((row) => {
            const held = typeof row.current.fields.held === 'string'
            const title = held
              ? 'Held: possible patient mail'
              : (typeof row.current.fields.title === 'string' ? row.current.fields.title : 'Untitled mail')
            return (
              <li key={row.id} className={css.recordRow}>
                <span>{title}</span>
                <span className={css.recordMeta}>{held ? 'held' : 'ordinary'}</span>
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

function WorkspaceView({ tag }: { tag: string }) {
  const mail = useApiData(
    (api) => api.queryRecords({ kinds: ['mail'], limit: 50 }),
    [tag],
    { cacheKey: `workspace:${tag}` },
  )
  const matching = (mail.data?.rows ?? []).filter((row) => {
    const tags = row.current.fields.workspace_tags
    return Array.isArray(tags) && tags.some((t) => typeof t === 'string' && t.toLowerCase() === tag.toLowerCase())
  })
  return (
    <div>
      <ScreenHeader eyebrow="WORKSPACE" title={tag} />
      <p className={css.recordMeta}>
        Showing mail tagged with <strong>{tag}</strong>. Changes still go through your approval queue.
      </p>
      {matching.length === 0 ? (
        <div className={css.shellCard}>
          <p style={{ margin: 0, color: 'var(--text-2)' }}>No mail is tagged in {tag} yet.</p>
          <p style={{ margin: '8px 0 0' }}>
            <Link to="/inbox">Open Inbox</Link>
          </p>
        </div>
      ) : (
        <ul className={css.recordList}>
          {matching.map((row) => {
            const held = typeof row.current.fields.held === 'string'
            const title = held
              ? 'Held: possible patient mail'
              : (typeof row.current.fields.title === 'string' ? row.current.fields.title : 'Untitled mail')
            return (
              <li key={row.id} className={css.recordRow}>
                <span>{title}</span>
                <span className={css.recordMeta}>{held ? 'held' : tag}</span>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function StudyShellView() {
  const mail = useApiData((api) => api.queryRecords({ kinds: ['mail'], limit: 50 }), [], { cacheKey: 'shell:study-mail' })
  return (
    <div>
      <ScreenHeader eyebrow="SETTINGS" title="Study" />
      <div className={css.shellCard}>
        <p style={{ margin: '0 0 8px', color: 'var(--text-2)' }}>
          Review side-by-side Rules vs AI suggestions directly inside the Inbox ({mail.data?.rows.length ?? 0} mail records loaded).
        </p>
        <Link to="/inbox">Open Inbox study queue</Link>
      </div>
    </div>
  )
}

function AuditShellView() {
  const audit = useApiData((api) => api.getAudit(), [], { cacheKey: 'shell:audit' })
  return (
    <div>
      <ScreenHeader eyebrow="SETTINGS" title="Audit" />
      <div className={css.shellCard}>
        {audit.status === 'loading' ? (
          <p style={{ margin: 0, color: 'var(--text-3)' }}>Loading audit events…</p>
        ) : (audit.data ?? []).length === 0 ? (
          <p style={{ margin: 0, color: 'var(--text-3)' }}>No audit events recorded yet.</p>
        ) : (
          <ul className={css.recordList}>
            {(audit.data ?? []).slice(0, 30).map((ev) => (
              <li key={ev.id} className={css.recordRow}>
                <span>{ev.action}</span>
                <span className={css.recordMeta}>{ev.outcome}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function Screen({
  route,
  search,
  labels,
  preferences,
  onPreferences,
}: {
  route: string
  search: string
  labels: readonly string[]
  preferences: UiPreferences
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
}) {
  const workspaceTag = matchWorkspaceRoute(route)
  if (workspaceTag) {
    return <WorkspaceView tag={workspaceTag} />
  }

  switch (route) {
    case '/today':
      return <Today />
    case '/outbox':
      return <Outbox />
    case '/mybox':
      return <MyBoxShellView />
    case '/settings':
    case '/devices':
      return <Settings preferences={preferences} onPreferences={onPreferences} />
    case '/study':
      return <StudyShellView />
    case '/audit':
      return <AuditShellView />
    case '/inbox': {
      const params = new URLSearchParams(search)
      const rawTab = params.get('tab')
      const activeTab: GmailTabKey = isGmailTabKey(rawTab) ? rawTab : 'primary'
      const activeLabel = params.get('label') || null
      const setTab = (nextTab: GmailTabKey) => {
        const next = new URLSearchParams(search)
        if (nextTab === 'primary') next.delete('tab')
        else next.set('tab', nextTab)
        const qs = next.toString()
        navigate(qs ? `/inbox?${qs}` : '/inbox')
      }
      const setLabel = (nextLabel: string | null) => {
        const next = new URLSearchParams(search)
        if (!nextLabel) next.delete('label')
        else next.set('label', nextLabel)
        const qs = next.toString()
        navigate(qs ? `/inbox?${qs}` : '/inbox')
      }
      return (
        <>
          <MailTabsBar
            activeTab={activeTab}
            activeLabel={activeLabel}
            labels={labels}
            onSelectTab={setTab}
            onSelectLabel={setLabel}
          />
          <Inbox />
        </>
      )
    }
    case '/approvals':
      return <Approvals />
    case '/cleanup':
      return <Cleanup />
    case '/rules':
      return <Rules />
    case '/setup':
      return <Setup />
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

export interface AppFrameProps {
  /** When true (HTTP server mode), gates the workspace behind passkey Login until signed in. */
  requireAuth?: boolean
  authFetchImpl?: typeof fetch
  webauthn?: PasskeyBrowserAdapter
  /** Optional override for Mail V2 sync-status/labels client (primarily for tests). */
  mailV2Api?: MailV2Api
}

export function AppFrame({ requireAuth = false, authFetchImpl, webauthn, mailV2Api }: AppFrameProps = {}) {
  const api = useApi()
  const cache = useSwrCache()
  const writes = useWriteCount()
  const [signedIn, setSignedIn] = useState(!requireAuth)
  const route = useRoute()
  const search = useLocationSearch()
  const [preferences, setPreferences] = useState<UiPreferences>(() => loadPreferences(browserStorage()))
  const compact = useCompact()
  // Session only: below 1024px the stored choice is never touched.
  const [expandedWhileCompact, setExpandedWhileCompact] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [newDialogOpen, setNewDialogOpen] = useState(false)
  const [syncingManual, setSyncingManual] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [manualPulledAt, setManualPulledAt] = useState<string | null>(null)
  const [clockTick, setClockTick] = useState(() => Date.now())

  const mailV2 = useMemo<MailV2Api>(
    () =>
      mailV2Api ?? (
        requireAuth
          ? createHttpMailV2Api({
            ...(authFetchImpl ? { fetch: authFetchImpl } : {}),
            onUnauthorized: () => setSignedIn(false),
          })
          : createStandInMailV2Api(api)
      ),
    [api, authFetchImpl, mailV2Api, requireAuth],
  )

  const registry = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const workspaces = useMemo(() => deriveWorkspaces(registry.data), [registry.data])

  const labelsState = useApiData(
    () => (signedIn ? mailV2.listLabels() : Promise.resolve([])),
    [mailV2, signedIn],
    { cacheKey: 'mail:labels' },
  )
  const labels = labelsState.data ?? []

  const syncStatusState = useApiData(
    () => (signedIn ? mailV2.getSyncStatus() : Promise.resolve({ lastPulledAt: null, syncing: false, lastError: null })),
    [mailV2, signedIn, writes],
    { cacheKey: 'mail:sync-status' },
  )

  useEffect(() => {
    if (!signedIn) return
    const timer = setInterval(() => {
      setClockTick(Date.now())
      syncStatusState.reload()
    }, SYNC_POLL_MS)
    return () => clearInterval(timer)
  }, [signedIn, syncStatusState.reload])

  useEffect(() => {
    if (signedIn && route === '/') replaceRoute('/today')
  }, [signedIn, route])

  useEffect(() => {
    if (!signedIn) return
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setNewDialogOpen(false)
        setPaletteOpen((open) => !open)
      } else if (e.key === 'Escape' && newDialogOpen) {
        e.preventDefault()
        setNewDialogOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [signedIn, newDialogOpen])

  const latest = useRef(preferences)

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

  const collapsed = compact ? !expandedWhileCompact : preferences.sidebarCollapsed

  function toggleCollapsed() {
    if (compact) setExpandedWhileCompact((v) => !v)
    else change((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }))
  }

  const handleManualRefresh = useCallback(async () => {
    if (syncingManual) return
    setSyncingManual(true)
    setSyncError(null)
    try {
      await api.syncMail()
      const nowIso = new Date().toISOString()
      setManualPulledAt(nowIso)
      setClockTick(Date.now())
      cache.invalidate('mail:sync-status')
      cache.invalidate('mail:labels')
      syncStatusState.reload()
      labelsState.reload()
    } catch {
      setSyncError('Sync failed; will retry.')
    } finally {
      setSyncingManual(false)
    }
  }, [api, cache, labelsState.reload, syncStatusState.reload, syncingManual])

  const handleSignedIn = useCallback(() => setSignedIn(true), [])
  useLiveEventsSync(Boolean(requireAuth && signedIn))

  useEffect(() => {
    if (!requireAuth) return
    const onUnauthorized = () => setSignedIn(false)
    window.addEventListener('nambox:unauthorized', onUnauthorized)
    return () => window.removeEventListener('nambox:unauthorized', onUnauthorized)
  }, [requireAuth])

  if (requireAuth && !signedIn) {
    return (
      <Login
        onSignedIn={handleSignedIn}
        {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        {...(webauthn ? { webauthn } : {})}
      />
    )
  }

  const effectiveLastPulled = manualPulledAt && (!syncStatusState.data?.lastPulledAt || manualPulledAt > syncStatusState.data.lastPulledAt)
    ? manualPulledAt
    : (syncStatusState.data?.lastPulledAt ?? null)
  const effectiveSyncing = syncingManual || Boolean(syncStatusState.data?.syncing)
  const effectiveSyncError = syncError ?? syncStatusState.data?.lastError ?? null
  const lastPulledText = effectiveSyncing
    ? 'Syncing…'
    : `Last pulled: ${formatLastPulled(effectiveLastPulled, clockTick)}`

  return (
    <div className={css.frame}>
      <Sidebar
        collapsed={collapsed}
        preferences={preferences}
        workspaces={workspaces}
        onPreferences={change}
        onToggleCollapsed={toggleCollapsed}
        onOpenSearch={() => setPaletteOpen(true)}
        onOpenNew={() => setNewDialogOpen(true)}
        {...(compact ? { onCloseMobile: () => setExpandedWhileCompact(false) } : {})}
      />

      <div className={css.contentColumn}>
        <header className={css.topbar}>
          <div className={css.topbarLeft}>
            <button
              type="button"
              className={css.mobileMenuBtn}
              aria-label="Open navigation menu"
              onClick={() => setExpandedWhileCompact(true)}
            >
              <Icon name="menu" size={18} />
            </button>

            <button
              type="button"
              className={css.searchChip}
              aria-label="Open search"
              onClick={() => setPaletteOpen(true)}
            >
              <Icon name="search" size={14} />
              <span className={css.searchChipText}>Search NamBox…</span>
              <span className={css.kbd} aria-hidden="true">⌘K</span>
            </button>
          </div>

          <div className={css.topbarRight}>
            <span
              role="status"
              aria-live="polite"
              data-testid="last-pulled-chip"
              className={`${css.syncChip} ${effectiveSyncError ? css.syncError : ''}`}
              title={effectiveSyncError ?? undefined}
            >
              <span>{effectiveSyncError ? `${lastPulledText} · error` : lastPulledText}</span>
            </span>
            <button
              type="button"
              className={css.refreshBtn}
              aria-label="Refresh mail"
              disabled={effectiveSyncing}
              onClick={() => void handleManualRefresh()}
            >
              <Icon name="refresh" size={13} />
              <span>Refresh</span>
            </button>
          </div>
        </header>

        <main className={css.main}>
          {route === '/' ? null : (
            <Screen
              route={route}
              search={search}
              labels={labels}
              preferences={preferences}
              onPreferences={change}
            />
          )}
        </main>
      </div>

      <MobileBottomNav />

      <CommandPalette
        open={paletteOpen}
        workspaces={workspaces}
        labels={labels}
        onClose={() => setPaletteOpen(false)}
        onOpenNew={() => setNewDialogOpen(true)}
      />

      {newDialogOpen ? (
        <div
          className={css.modalBackdrop}
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewDialogOpen(false)
          }}
        >
          <div role="dialog" aria-modal="true" aria-label="New item" className={css.modal}>
            <div className={css.modalHeader}>
              <h2 className={css.modalTitle}>New item</h2>
              <button
                type="button"
                aria-label="Close new item dialog"
                className={css.modalClose}
                onClick={() => setNewDialogOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-2)' }}>
              Start a new draft or record. Nothing is sent or changed in Gmail without your approval.
            </p>
            <div className={css.modalActions}>
              <Link
                to="/outbox"
                className={css.modalAction}
                onClick={() => setNewDialogOpen(false)}
              >
                <Icon name="out" size={16} />
                <span>Open Outbox to review or send drafts</span>
              </Link>
              <Link
                to="/inbox"
                className={css.modalAction}
                onClick={() => setNewDialogOpen(false)}
              >
                <Icon name="inbox" size={16} />
                <span>Open Inbox to triage or propose actions</span>
              </Link>
              <Link
                to="/approvals"
                className={css.modalAction}
                onClick={() => setNewDialogOpen(false)}
              >
                <Icon name="action" size={16} />
                <span>Review pending approvals</span>
              </Link>
            </div>
            <p className={css.modalNote}>One inbox, one outbox, nothing leaves without you.</p>
          </div>
        </div>
      ) : null}
    </div>
  )
}
