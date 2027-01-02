import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import {
  createHttpMailV2Api,
  createStandInMailV2Api,
  formatLastPulled,
  isGmailTabKey,
  loadAllKindRecords,
  type GmailTabKey,
  type MailV2Api,
  type WorkspaceOption,
} from '../api/mailV2'
import { CF_REAUTH_EVENT } from '../api/http/transport'
import { fetchTaxonomySettings } from '../api/settings'
import { createHttpV2Api, createStandInV2Api } from '../api/v2'
import type { OutboxTab } from '../api/views'
import { listSnoozedMail, Wave3ApiError } from '../api/wave3'
import { FinanceApiError, listAllZohoDeals, type ZohoDealItem } from '../api/finance'
import { listCalendarEvents, Wave4ApiError } from '../api/wave4'
import { Calendar } from '../screens/Calendar/Calendar'
import { Finance } from '../screens/Finance/Finance'
import { isProtectedPhiFields, type FinanceTabKey } from '../screens/Finance/types'
import { Inbox } from '../screens/Inbox/Inbox'
import { Login, type PasskeyBrowserAdapter } from '../screens/Login/Login'
import { MyBox } from '../screens/MyBox/MyBox'
import { Outbox } from '../screens/Outbox/Outbox'
import { Settings } from '../screens/Settings/Settings'
import { Setup } from '../screens/Setup/Setup'
import { Snippets } from '../screens/Snippets/Snippets'
import { SnippetsQuickPop } from '../screens/Snippets/SnippetsQuickPop'
import { Snoozed } from '../screens/Snoozed/Snoozed'
import { Vault } from '../screens/Vault/Vault'
import { CreatorStudio } from '../screens/CreatorStudio/CreatorStudio'
import type { CreatorTileId } from '../screens/CreatorStudio/types'
import { InboxGuardBannerHost } from '../components/GuardBanners'
import { NewModal } from '../components/NewModal'
import { extractAttachments } from '../components/ProposalCenter'
import {
  bodySnippetOf,
  emailPillStyle,
  RecordActionPanel,
  recordTimestampIso,
  resolveSafeRecordDisplay,
  workspacePillStyle,
  workspacesOfRecord,
} from '../components/UnifiedRecordPanel'
import type { RecordView, SlimRecordItem, Version } from '../api/contract'
import { formatAuditAction, formatAuditOutcome, formatAuditReason, formatLocalTime } from '../ui/formatTime'
import { ScreenHeader } from '../ui/ScreenHeader'
import { useApi, useLiveEventsSync, useNotifyWrite, useSwrCache, useV2Api, useWriteCount } from './ApiContext'
import { CommandPalette } from './CommandPalette'
import { Icon } from './icons'
import { applyPreferences, browserStorage, loadPreferences, savePreferences, type UiPreferences } from './preferences'
import { Link, matchWorkspaceRoute, navigate, replaceRoute, useLocationSearch, useRoute } from './router'
import { matchTagRoute, MobileBottomNav, Sidebar, type SidebarCounts, type TaxonomyOption } from './Sidebar'
import { useApiData } from './useApiData'
import css from './AppFrame.module.css'

// Compact rail below 1024px (Tablet 768–1023px and Phone <768px) and auto-collapsed rail on narrow Laptop 1024–1200px.
const COMPACT = '(max-width: 1023px)'
const LAPTOP_COMPACT = '(min-width: 1024px) and (max-width: 1200px)'
const DARK = '(prefers-color-scheme: dark)'
const SYNC_POLL_MS = 30_000
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 320
const DEFAULT_SIDEBAR_WIDTH = 224
const SIDEBAR_WIDTH_KEY = 'nambox.ui.sidebarWidth'

function loadPersistedSidebarWidth(): number {
  try {
    const raw = browserStorage()?.getItem(SIDEBAR_WIDTH_KEY)
    const n = raw ? Number(raw) : NaN
    if (Number.isFinite(n)) return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(n)))
  } catch {
    // ignore storage errors
  }
  return DEFAULT_SIDEBAR_WIDTH
}

function matches(query: string): boolean {
  return window.matchMedia?.(query).matches ?? false
}

function useMediaMatch(query: string): boolean {
  const [matched, setMatched] = useState(() => matches(query))
  useEffect(() => {
    const mq = window.matchMedia?.(query)
    if (!mq) return
    const on = () => setMatched(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [query])
  return matched
}

function slimToView(item: SlimRecordItem): RecordView {
  return {
    id: item.id,
    kind: item.kind,
    current: {
      id: item.current_version_id,
      record_id: item.id,
      seq: item.seq,
      parent_version_id: null,
      trashed: item.trashed,
      fields: item.fields,
      body: item.snippet ?? (typeof item.fields.kept_summary === 'string' ? item.fields.kept_summary : ''),
      content_hash: item.content_hash,
      created_at: item.version_created_at,
      created_by: 'system',
      source: item.source as Version['source'],
    },
  }
}

function WorkspaceView({
  tag,
  displayLabel,
  eyebrow = 'WORKSPACE',
  refreshTick = 0,
}: {
  tag: string
  displayLabel: string
  eyebrow?: string
  refreshTick?: number
}) {
  const v2Api = useV2Api()
  const cache = useSwrCache()
  const cacheKey = `shell:ws:${eyebrow.toLowerCase()}:${tag.toLowerCase()}`
  const mail = useApiData(
    () => v2Api.queryRecordsSlim({
      kinds: ['mail'],
      ...(eyebrow === 'TAG' ? { tag } : { workspace: tag }),
      limit: 100,
    }),
    [v2Api, tag, eyebrow, refreshTick],
    { cacheKey },
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const lastTriggerRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    setSelectedId(null)
    setExpandedId(null)
  }, [tag, eyebrow])

  const matching = useMemo(
    () => (mail.data?.items ?? []).filter((r) => !r.trashed).map(slimToView),
    [mail.data],
  )

  const selectedRecord = matching.find((r) => r.id === selectedId) ?? null

  const handleClosePanel = useCallback(() => {
    setSelectedId(null)
  }, [])

  const handleMutated = useCallback(() => {
    cache.invalidate(cacheKey)
    mail.reload()
  }, [cache, cacheKey, mail])

  return (
    <div>
      <ScreenHeader eyebrow={eyebrow} title={displayLabel} />
      <p className={css.recordMeta}>
        Showing mail tagged with <strong>{displayLabel}</strong>. Click any row to inspect, act, or update rules.
      </p>
      {mail.status === 'error' ? (
        <div role="alert" className={css.shellCard}>
          <p style={{ margin: '0 0 8px', color: 'var(--danger)' }}>Could not load workspace mail.</p>
          <button type="button" className={css.refreshBtn} onClick={mail.reload}>Retry</button>
        </div>
      ) : matching.length === 0 ? (
        <div className={css.shellCard}>
          <p style={{ margin: 0, color: 'var(--text-2)' }}>No mail is tagged in {displayLabel} yet.</p>
          <p style={{ margin: '8px 0 0' }}>
            <Link to="/inbox">Open Inbox</Link>
          </p>
        </div>
      ) : (
        <div className={`${css.workspaceSplit} ${selectedRecord ? css.workspaceSplitWithPanel : ''}`}>
          <ul className={css.workspaceList} data-testid="workspace-mail-list">
            {matching.map((row) => {
              const safe = resolveSafeRecordDisplay(row)
              const atts = safe.masked ? [] : extractAttachments(row)
              const snippet = safe.masked ? '' : bodySnippetOf(safe.body)
              const rowWorkspaces = safe.masked ? [] : workspacesOfRecord(row)
              const isSelected = selectedId === row.id
              const isExpanded = expandedId === row.id
              const ts = recordTimestampIso(row)

              return (
                <li
                  key={row.id}
                  className={`${css.workspaceItem} ${isSelected ? css.workspaceItemSelected : ''}`}
                  data-testid={`workspace-row-${row.id}`}
                >
                  <button
                    type="button"
                    className={css.workspaceRowBtn}
                    aria-expanded={isExpanded}
                    onClick={(e) => {
                      lastTriggerRef.current = e.currentTarget
                      setSelectedId(row.id)
                      setExpandedId((prev) => (prev === row.id && isSelected ? null : row.id))
                    }}
                  >
                    <span className={css.workspaceSender}>
                      {safe.masked ? (safe.isHeld ? 'Held' : 'Encrypted') : safe.sender}
                    </span>
                    <span className={css.workspaceContent}>
                      <span className={css.workspaceSubject}>{safe.title}</span>
                      {snippet ? <span className={css.workspaceSnippet}>— {snippet}</span> : null}
                    </span>
                    <span className={css.workspaceRight}>
                      {!safe.masked ? (
                        <span className={css.workspacePill} style={emailPillStyle()}>Email</span>
                      ) : null}
                      {rowWorkspaces.length > 0 ? (
                        rowWorkspaces.slice(0, 2).map((ws) => (
                          <span key={ws} className={css.workspacePill} style={workspacePillStyle(ws)}>
                            {ws}
                          </span>
                        ))
                      ) : !safe.masked ? (
                        <span className={css.workspacePill} style={workspacePillStyle(displayLabel)}>
                          {displayLabel}
                        </span>
                      ) : null}
                      {atts.length > 0 ? (
                        <span
                          className={css.workspaceAttach}
                          title={`${atts.length} attachment${atts.length === 1 ? '' : 's'}`}
                          data-testid={`workspace-attach-${row.id}`}
                        >
                          <Icon name="paperclip" size={12} /> {atts.length}
                        </span>
                      ) : null}
                      <time className={css.recordMeta} dateTime={ts}>
                        {formatLocalTime(ts)}
                      </time>
                    </span>
                  </button>
                  {isExpanded ? (
                    <div className={css.workspacePreview} data-testid={`workspace-preview-${row.id}`}>
                      {safe.masked
                        ? (safe.isHeld
                          ? 'Held: possible patient mail — content and attachments are hidden.'
                          : 'Patient / Classified (encrypted) — content and attachments are hidden.')
                        : (safe.body || 'No message preview available.')}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>

          <RecordActionPanel
            record={selectedRecord}
            onClose={handleClosePanel}
            onMutated={handleMutated}
            returnFocusTo={lastTriggerRef.current}
          />
        </div>
      )}
    </div>
  )
}

function DevicesShellView() {
  const api = useApi()
  const devices = useApiData((a) => a.listDevices(), [])
  const [pairingCode, setPairingCode] = useState<{ code: string; expires_at: string; device_name: string } | null>(null)
  const [newHelperName, setNewHelperName] = useState('Mac Helper')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const list = devices.data ?? []
  const helpers = list.filter((d) => d.device_kind === 'helper')
  const passkeys = list.filter((d) => d.device_kind !== 'helper')

  const handlePair = async () => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      const res = await api.createPairingCode(newHelperName.trim() || 'Mac Helper')
      setPairingCode(res)
      setMsg('Pairing code generated. Enter it in the Mac Helper app before it expires.')
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not create pairing code.')
    } finally {
      setBusy(false)
    }
  }

  const handleRevoke = async (id: string, name: string) => {
    setBusy(true)
    setErr(null)
    setMsg(null)
    try {
      await api.revokeDevice(id, `revoke-device-${id}-${Date.now()}`)
      setMsg(`Revoked ${name}.`)
      devices.reload()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not revoke device.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="devices-screen">
      <ScreenHeader eyebrow="DEVICES" title="Devices & Mac Helper" />
      <p className={css.recordMeta}>
        Manage your sign-in passkeys and paired Mac Helper devices for local filing.{' '}
        <Link to="/settings">Back to Settings</Link>
      </p>
      {msg ? <p role="status" className={css.recordMeta}>{msg}</p> : null}
      {err ? <p role="alert" style={{ color: 'var(--danger)' }}>{err}</p> : null}

      <section className={css.shellCard} style={{ marginBottom: 16 }}>
        <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Mac Helper (Local Drive Filing)</h2>
        <p className={css.recordMeta} style={{ margin: '0 0 12px' }}>
          {helpers.some((h) => h.revoked_at === null)
            ? `${helpers.filter((h) => h.revoked_at === null).length} active Mac Helper connected.`
            : 'No Mac Helper paired yet.'}
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <input
            type="text"
            value={newHelperName}
            onChange={(e) => setNewHelperName(e.target.value)}
            placeholder="Mac Helper name"
            aria-label="Mac Helper device name"
            style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid #DCE5F2' }}
          />
          <button type="button" className={css.refreshBtn} disabled={busy} onClick={() => void handlePair()}>
            {busy ? 'Generating…' : 'Generate pairing code'}
          </button>
        </div>
        {pairingCode ? (
          <div style={{ padding: 12, borderRadius: 10, background: '#FEF8EC', border: '1px solid #F3E2C2', marginBottom: 12 }}>
            <strong>Code: {pairingCode.code}</strong> · for {pairingCode.device_name} (expires {formatLocalTime(pairingCode.expires_at)})
          </div>
        ) : null}
        {helpers.length > 0 ? (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {helpers.map((d) => (
              <li key={d.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>
                  <strong>{d.name}</strong> · {d.revoked_at ? 'Revoked' : 'Active'} · Paired {formatLocalTime(d.paired_at)}
                </span>
                {!d.revoked_at ? (
                  <button type="button" className={css.refreshBtn} disabled={busy} onClick={() => void handleRevoke(d.id, d.name)}>
                    Revoke
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className={css.shellCard}>
        <h2 style={{ margin: '0 0 8px', fontSize: 16 }}>Sign-in Passkeys &amp; Sessions</h2>
        {passkeys.length === 0 ? (
          <p className={css.recordMeta} style={{ margin: 0 }}>No sign-in passkeys registered yet.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {passkeys.map((d) => (
              <li key={d.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span>
                  <strong>{d.name}</strong> · {d.revoked_at ? 'Revoked' : 'Active'} · Paired {formatLocalTime(d.paired_at)}
                </span>
                {!d.revoked_at ? (
                  <button type="button" className={css.refreshBtn} disabled={busy} onClick={() => void handleRevoke(d.id, d.name)}>
                    Revoke
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function StudyShellView({ refreshTick = 0 }: { refreshTick?: number }) {
  const mail = useApiData((api) => loadAllKindRecords(api, 'mail'), [refreshTick], { cacheKey: 'shell:mail:all' })
  return (
    <div>
      <ScreenHeader eyebrow="SETTINGS" title="Study" />
      <div className={css.shellCard}>
        {mail.status === 'error' ? (
          <div role="alert">
            <p style={{ margin: '0 0 8px', color: 'var(--danger)' }}>Could not load study mail.</p>
            <button type="button" className={css.refreshBtn} onClick={mail.reload}>Retry</button>
          </div>
        ) : (
          <p style={{ margin: '0 0 8px', color: 'var(--text-2)' }}>
            Review side-by-side Rules vs AI suggestions directly inside the Inbox ({mail.data?.length ?? 0} mail records loaded).
          </p>
        )}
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
        {audit.status === 'loading' && !audit.data ? (
          <p style={{ margin: 0, color: 'var(--text-3)' }}>Loading audit events…</p>
        ) : (audit.data ?? []).length === 0 ? (
          <p style={{ margin: 0, color: 'var(--text-3)' }}>No audit events recorded yet.</p>
        ) : (
          <ul className={css.recordList} data-testid="audit-event-list">
            {(audit.data ?? []).slice(0, 30).map((ev) => (
              <li key={ev.id} className={css.recordRow}>
                <div className={css.auditMain}>
                  <span className={css.auditAction}>{formatAuditAction(ev.action)}</span>
                  {ev.reason ? <span className={css.auditReason}>{formatAuditReason(ev.reason)}</span> : null}
                </div>
                <div className={css.auditRight}>
                  <span className={css.auditBadge}>{formatAuditOutcome(ev.outcome)}</span>
                  <time className={css.recordMeta} dateTime={ev.at}>
                    {formatLocalTime(ev.at)}
                  </time>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function isOutboxTab(v: string | null): v is OutboxTab {
  return v === 'scheduled' || v === 'queue' || v === 'done'
}

const RETIRED_ROUTE_REDIRECTS: Record<string, string> = {
  '/': '/inbox',
  '/today': '/mybox',
  '/approvals': '/outbox?tab=scheduled',
  '/cleanup': '/inbox',
  '/rules': '/outbox?tab=done',
}

function Screen({
  route,
  search,
  labels,
  nbLabels,
  tags,
  workspaces,
  preferences,
  onPreferences,
  refreshTick,
  financeRefreshTick = refreshTick,
  useHttpViews,
  onSnoozedMutated,
  onCalendarMutated,
  onFinanceMutated,
  authFetchImpl,
}: {
  route: string
  search: string
  labels: readonly string[]
  nbLabels: readonly TaxonomyOption[]
  tags: readonly TaxonomyOption[]
  workspaces: readonly WorkspaceOption[]
  preferences: UiPreferences
  onPreferences: (update: (p: UiPreferences) => UiPreferences) => void
  refreshTick: number
  financeRefreshTick?: number
  useHttpViews: boolean
  onSnoozedMutated?: () => void
  onCalendarMutated?: () => void
  onFinanceMutated?: () => void
  authFetchImpl?: typeof fetch
}) {
  const workspaceTag = matchWorkspaceRoute(route, search)
  if (workspaceTag) {
    const matched = workspaces.find(
      (w) => w.key.toLowerCase() === workspaceTag.toLowerCase() || w.label.toLowerCase() === workspaceTag.toLowerCase(),
    )
    return <WorkspaceView tag={matched?.key ?? workspaceTag} displayLabel={matched?.label ?? workspaceTag} refreshTick={refreshTick} />
  }

  const sidebarTag = matchTagRoute(route)
  if (sidebarTag) {
    const matchedTag = tags.find(
      (t) => t.label.toLowerCase() === sidebarTag.toLowerCase() || t.key.toLowerCase() === sidebarTag.toLowerCase(),
    )
    const tagDisplay = matchedTag?.label ?? sidebarTag
    return <WorkspaceView tag={tagDisplay} displayLabel={tagDisplay} eyebrow="TAG" refreshTick={refreshTick} />
  }

  switch (route) {
    case '/outbox': {
      const params = new URLSearchParams(search)
      const rawTab = params.get('tab')
      const explicitTab: OutboxTab | undefined = isOutboxTab(rawTab) ? rawTab : undefined
      return <Outbox {...(explicitTab ? { initialTab: explicitTab } : {})} useHttpViews={useHttpViews} refreshTick={refreshTick} />
    }
    case '/mybox':
      return <MyBox workspaces={workspaces} useHttpViews={useHttpViews} refreshTick={refreshTick} />
    case '/snoozed':
      return (
        <Snoozed
          refreshTick={refreshTick}
          {...(onSnoozedMutated ? { onMutated: onSnoozedMutated } : {})}
          {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        />
      )
    case '/calendar':
      return (
        <Calendar
          refreshTick={refreshTick}
          {...(onCalendarMutated ? { onMutated: onCalendarMutated } : {})}
          {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        />
      )
    case '/finance': {
      const params = new URLSearchParams(search)
      const rawTab = params.get('tab')
      const initialTab: FinanceTabKey =
        rawTab === 'statements' || rawTab === 'reconciliation' || rawTab === 'imprint'
          ? rawTab
          : 'invoices'
      return (
        <Finance
          initialTab={initialTab}
          initialRecordId={params.get('record')}
          initialAction={params.get('action')}
          useHttpViews={useHttpViews}
          refreshTick={financeRefreshTick}
          {...(onFinanceMutated ? { onMutated: onFinanceMutated } : {})}
          {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        />
      )
    }
    case '/snippets': {
      const params = new URLSearchParams(search)
      const initialWs = params.get('workspace')
      return (
        <Snippets
          workspaces={workspaces}
          initialWorkspace={initialWs}
          refreshTick={refreshTick}
          {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        />
      )
    }
    case '/settings':
      return <Settings preferences={preferences} onPreferences={onPreferences} />
    case '/vault':
      return <Vault {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})} />
    case '/creator': {
      const params = new URLSearchParams(search)
      const rawTile = params.get('tile')
      const validTiles: readonly CreatorTileId[] = [
        'inbox', 'strategy', 'production', 'publishing', 'engagement', 'intelligence',
      ]
      const initialTile: CreatorTileId = validTiles.includes(rawTile as CreatorTileId)
        ? (rawTile as CreatorTileId)
        : 'production'
      return <CreatorStudio initialTile={initialTile} />
    }
    case '/devices':
      return <DevicesShellView />
    case '/study':
      return <StudyShellView refreshTick={refreshTick} />
    case '/audit':
      return <AuditShellView />
    case '/inbox': {
      const params = new URLSearchParams(search)
      const rawTab = params.get('tab')
      const activeTab: GmailTabKey = isGmailTabKey(rawTab) ? rawTab : 'primary'
      const activeEmailLabel = params.get('email_label') || params.get('label') || null
      const activeNbLabel = params.get('nb_label') || null
      const setTab = (nextTab: GmailTabKey) => {
        const next = new URLSearchParams(search)
        if (nextTab === 'primary') next.delete('tab')
        else next.set('tab', nextTab)
        const qs = next.toString()
        navigate(qs ? `/inbox?${qs}` : '/inbox')
      }
      const setEmailLabel = (nextLabel: string | null) => {
        const next = new URLSearchParams(search)
        next.delete('label')
        if (!nextLabel) next.delete('email_label')
        else next.set('email_label', nextLabel)
        const qs = next.toString()
        navigate(qs ? `/inbox?${qs}` : '/inbox')
      }
      const setNbLabel = (nextNbLabel: string | null) => {
        const next = new URLSearchParams(search)
        if (!nextNbLabel) next.delete('nb_label')
        else next.set('nb_label', nextNbLabel)
        const qs = next.toString()
        navigate(qs ? `/inbox?${qs}` : '/inbox')
      }
      return (
        <>
          <InboxGuardBannerHost refreshTick={refreshTick} />
          <Inbox
            activeTab={activeTab}
            activeLabel={activeEmailLabel}
            activeNbLabel={activeNbLabel}
            availableLabels={labels}
            availableNbLabels={nbLabels}
            availableTags={tags}
            onSelectTab={setTab}
            onSelectLabel={setEmailLabel}
            onSelectNbLabel={setNbLabel}
            hideWorkspaceChips
          />
        </>
      )
    }
    case '/setup':
      return <Setup />
    default:
      return (
        <div>
          <h1>Not found</h1>
          <p>
            <Link to="/inbox">Inbox</Link>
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
  const [signedIn, setSignedIn] = useState(!requireAuth)
  const handleSignedIn = useCallback(() => setSignedIn(true), [])
  const handleUnauthorized = useCallback(() => {
    if (requireAuth) setSignedIn(false)
  }, [requireAuth])

  useEffect(() => {
    if (!requireAuth) return
    const onSignOut = () => setSignedIn(false)
    window.addEventListener('nambox:unauthorized', onSignOut)
    window.addEventListener('nambox:logout', onSignOut)
    return () => {
      window.removeEventListener('nambox:unauthorized', onSignOut)
      window.removeEventListener('nambox:logout', onSignOut)
    }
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

  return (
    <AuthenticatedShell
      requireAuth={requireAuth}
      onUnauthorized={handleUnauthorized}
      {...(authFetchImpl ? { authFetchImpl } : {})}
      {...(mailV2Api ? { mailV2Api } : {})}
    />
  )
}

function AuthenticatedShell({
  requireAuth,
  onUnauthorized,
  authFetchImpl,
  mailV2Api,
}: {
  requireAuth: boolean
  onUnauthorized: () => void
  authFetchImpl?: typeof fetch
  mailV2Api?: MailV2Api
}) {
  const api = useApi()
  const cache = useSwrCache()
  const notifyWrite = useNotifyWrite()
  const writes = useWriteCount()
  const route = useRoute()
  const search = useLocationSearch()
  const [preferences, setPreferences] = useState<UiPreferences>(() => loadPreferences(browserStorage()))
  const compact = useMediaMatch(COMPACT)
  const laptopCompact = useMediaMatch(LAPTOP_COMPACT)
  // Session only: below 1280px the stored desktop preference is never mutated.
  const [expandedWhileCompact, setExpandedWhileCompact] = useState(false)
  useEffect(() => {
    setExpandedWhileCompact(false)
  }, [compact, laptopCompact])
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => loadPersistedSidebarWidth())
  const sidebarWidthRef = useRef(sidebarWidth)
  sidebarWidthRef.current = sidebarWidth
  const sidebarSplitterCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => {
    return () => {
      sidebarSplitterCleanupRef.current?.()
      sidebarSplitterCleanupRef.current = null
    }
  }, [])
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [snippetsQuickPopOpen, setSnippetsQuickPopOpen] = useState(false)
  const [newDialogOpen, setNewDialogOpen] = useState(false)
  const [cfReauthExpired, setCfReauthExpired] = useState(false)
  const [taxonomyRefreshTick, setTaxonomyRefreshTick] = useState(0)
  const [syncingManual, setSyncingManual] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncErrorBaselineAt, setSyncErrorBaselineAt] = useState<string | null | undefined>(undefined)
  const [syncErrorSinceGen, setSyncErrorSinceGen] = useState<number | null>(null)
  const syncStatusFetchGenRef = useRef(0)
  const [syncRefreshTick, setSyncRefreshTick] = useState(0)
  const [manualPulledAt, setManualPulledAt] = useState<string | null>(null)
  const [clockTick, setClockTick] = useState(() => Date.now())
  const newDialogRef = useRef<HTMLDivElement | null>(null)
  const newDialogCloseBtnRef = useRef<HTMLButtonElement | null>(null)
  const newDialogOpenerRef = useRef<HTMLElement | null>(null)
  const closePalette = useCallback(() => setPaletteOpen(false), [])
  const closeSnippetsQuickPop = useCallback(() => setSnippetsQuickPopOpen(false), [])

  const openNewDialog = useCallback((opener?: HTMLElement | null) => {
    const validOpener = opener instanceof HTMLElement
      ? opener
      : (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    newDialogOpenerRef.current = validOpener
    setNewDialogOpen(true)
  }, [])

  const closeNewDialog = useCallback(() => {
    setNewDialogOpen(false)
    newDialogOpenerRef.current?.focus()
    newDialogOpenerRef.current = null
  }, [])

  useEffect(() => {
    if (!newDialogOpen) return
    const timer = setTimeout(() => newDialogCloseBtnRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [newDialogOpen])

  const mailV2 = useMemo<MailV2Api>(
    () =>
      mailV2Api ?? (
        requireAuth
          ? createHttpMailV2Api({
            ...(authFetchImpl ? { fetch: authFetchImpl } : {}),
            onUnauthorized,
          })
          : createStandInMailV2Api(api)
      ),
    [api, authFetchImpl, mailV2Api, onUnauthorized, requireAuth],
  )

  const v2Api = useMemo(
    () =>
      requireAuth
        ? createHttpV2Api({
          ...(authFetchImpl ? { fetch: authFetchImpl } : {}),
          onUnauthorized,
        })
        : createStandInV2Api(api),
    [api, authFetchImpl, onUnauthorized, requireAuth],
  )

  const registry = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const taxonomyState = useApiData(
    async () => {
      try {
        return await fetchTaxonomySettings()
      } catch {
        return null
      }
    },
    [writes, taxonomyRefreshTick],
    { cacheKey: 'shell:taxonomy' },
  )

  const workspaces = useMemo<WorkspaceOption[]>(() => {
    if (taxonomyState.data && Array.isArray(taxonomyState.data.workspaces)) {
      return taxonomyState.data.workspaces
        .filter((w) => !w.archived)
        .map((w) => ({ key: w.id, label: w.name }))
    }
    const wsFacet = registry.data?.facets.find((f) => f.key === 'workspace_tags')
    return (wsFacet?.options ?? []).map((opt) => ({ key: opt.key, label: opt.label || opt.key }))
  }, [taxonomyState.data, registry.data])

  const nbLabels = useMemo<TaxonomyOption[]>(() => {
    if (!taxonomyState.data || !Array.isArray(taxonomyState.data.nb_labels)) return []
    return taxonomyState.data.nb_labels
      .filter((l) => !l.archived)
      .map((l) => ({ key: l.id, label: l.name }))
  }, [taxonomyState.data])

  const tags = useMemo<TaxonomyOption[]>(() => {
    if (!taxonomyState.data || !Array.isArray(taxonomyState.data.tags)) return []
    return taxonomyState.data.tags
      .filter((t) => !t.archived)
      .map((t) => ({ key: t.id, label: t.name }))
  }, [taxonomyState.data])

  const [snoozedRefreshTick, setSnoozedRefreshTick] = useState(0)
  const [calendarRefreshTick, setCalendarRefreshTick] = useState(0)
  const [financeRefreshTick, setFinanceRefreshTick] = useState(0)

  const handleSnoozedMutated = useCallback(() => {
    cache.invalidate('shell:snoozed-count')
    cache.invalidate('shell:bootstrap')
    setSnoozedRefreshTick((n) => n + 1)
  }, [cache])

  const handleCalendarMutated = useCallback(() => {
    cache.invalidate('shell:calendar-count')
    cache.invalidate('shell:bootstrap')
    setCalendarRefreshTick((n) => n + 1)
  }, [cache])

  const handleFinanceMutated = useCallback(() => {
    cache.invalidate('shell:finance-count:on')
    cache.invalidate('shell:finance-count:off')
    cache.invalidate('shell:bootstrap')
    setFinanceRefreshTick((n) => n + 1)
  }, [cache])

  const bootstrapState = useApiData(
    () => v2Api.getBootstrap(),
    [v2Api, writes, syncRefreshTick, snoozedRefreshTick, calendarRefreshTick, financeRefreshTick],
    { cacheKey: 'shell:bootstrap' },
  )

  const snoozedCountState = useApiData(
    async () => {
      try {
        const res = await listSnoozedMail({
          ...(authFetchImpl ? { fetchImpl: authFetchImpl } : {}),
          silent401: true,
        })
        let earliestWakeMs: number | null = null
        for (const item of res.items) {
          const ms = Date.parse(item.snoozed_until)
          if (Number.isFinite(ms) && (earliestWakeMs === null || ms < earliestWakeMs)) {
            earliestWakeMs = ms
          }
        }
        return { totalCount: res.total_count, earliestWakeMs }
      } catch (err) {
        // Stand-in / unauthenticated harnesses without /views/snoozed return 404;
        // let transient 500s/network errors propagate so useApiData preserves the last known count.
        if (err instanceof Wave3ApiError && err.status === 404) {
          return { totalCount: 0, earliestWakeMs: null }
        }
        throw err
      }
    },
    [writes, syncRefreshTick, snoozedRefreshTick, authFetchImpl],
    { cacheKey: 'shell:snoozed-count' },
  )

  // Schedule a bounded wake-time refresh when the earliest snoozed email is due to resurface.
  const earliestSnoozeWakeMs = snoozedCountState.data?.earliestWakeMs ?? null
  useEffect(() => {
    if (earliestSnoozeWakeMs === null) return
    const now = Date.now()
    if (earliestSnoozeWakeMs <= now) return
    const delayMs = Math.max(1000, Math.min(earliestSnoozeWakeMs - now + 1000, 2_147_000_000))
    const timer = window.setTimeout(() => {
      cache.invalidate('shell:snoozed-count')
      cache.invalidate('shell:bootstrap')
      notifyWrite()
      setSnoozedRefreshTick((n) => n + 1)
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [cache, earliestSnoozeWakeMs, notifyWrite])

  const calendarCountState = useApiData(
    async () => {
      try {
        const res = await listCalendarEvents({
          ...(authFetchImpl ? { fetchImpl: authFetchImpl } : {}),
          silent401: true,
        })
        const now = Date.now()
        let earliestUpcomingMs: number | null = null
        for (const ev of res.items) {
          const ms = Date.parse(ev.start_at)
          if (Number.isFinite(ms) && ms > now && (earliestUpcomingMs === null || ms < earliestUpcomingMs)) {
            earliestUpcomingMs = ms
          }
        }
        return { totalCount: res.total_count, earliestUpcomingMs }
      } catch (err) {
        // Stand-in / unauthenticated harnesses without /calendar/events return 404;
        // let transient 500s/network errors propagate so useApiData preserves the last known count.
        if (err instanceof Wave4ApiError && err.status === 404) {
          return { totalCount: 0, earliestUpcomingMs: null }
        }
        throw err
      }
    },
    [writes, syncRefreshTick, calendarRefreshTick, authFetchImpl],
    { cacheKey: 'shell:calendar-count' },
  )

  const accountingPackOn = preferences.accountingPackEnabled !== false
  const financeCountState = useApiData(
    async () => {
      if (!accountingPackOn) {
        return { pendingCount: 0 }
      }
      let allDeals: ZohoDealItem[] = []
      try {
        allDeals = await listAllZohoDeals({
          ...(authFetchImpl ? { fetchImpl: authFetchImpl } : {}),
          silent401: true,
        })
      } catch (err) {
        if (!(err instanceof FinanceApiError && err.isUnavailable)) {
          throw err
        }
      }
      const pendingDeals = allDeals.filter((d) => d.zoho_filing_state !== 'approved_filed').length

      // Build dedup index across all deals (pending or filed) so a source invoice already turned into a deal
      // is never double-counted or left pending after filing completes.
      const dealSourceIds = new Set<string>()
      const dealInvoiceKeys = new Set<string>()
      for (const d of allDeals) {
        const note = typeof d.phone_context_note === 'string' ? d.phone_context_note : ''
        const srcMatch = note.match(/Source:\s*([^\s·]+)/)
        if (srcMatch?.[1]) dealSourceIds.add(srcMatch[1])
        const invNum = (d.invoice_number ?? '').trim().toLowerCase()
        if (invNum) {
          dealInvoiceKeys.add(`${invNum}::${(d.workspace ?? '').trim().toLowerCase()}`)
          dealInvoiceKeys.add(invNum)
        }
      }

      // Scan canonical mail records beyond the 50-item Inbox bootstrap page (bounded at 10 pages of 100).
      let unpostedRecords = 0
      try {
        let cursor: string | null = null
        for (let page = 0; page < 10; page += 1) {
          const slim = await v2Api.queryRecordsSlim({
            kinds: ['mail'],
            limit: 100,
            ...(cursor ? { cursor } : {}),
          })
          for (const item of slim.items) {
            if (item.trashed) continue
            const f = item.fields
            if (!f || typeof f !== 'object') continue
            // Fail-closed PHI check matching Finance's isProtectedPhiRecord
            if (isProtectedPhiFields(f as Record<string, unknown>)) continue
            const status = f.finance_status
            if (status === 'filed' || status === 'reconciled') continue
            const parsedInv = f.parsed_invoice
            const parsedStmt = f.parsed_statement
            if (!parsedInv && !parsedStmt) continue
            // Dedup against existing deals
            if (dealSourceIds.has(item.id)) continue
            if (parsedInv && typeof parsedInv === 'object' && !Array.isArray(parsedInv)) {
              const invNum = typeof (parsedInv as Record<string, unknown>).invoice_number === 'string'
                ? ((parsedInv as Record<string, unknown>).invoice_number as string).trim().toLowerCase()
                : ''
              if (invNum && dealInvoiceKeys.has(invNum)) continue
            }
            unpostedRecords += 1
          }
          if (!slim.next_cursor || slim.items.length === 0) break
          cursor = slim.next_cursor
        }
      } catch (err) {
        const status = typeof (err as { status?: unknown })?.status === 'number'
          ? (err as { status: number }).status
          : null
        if (status !== 404 && status !== 501 && status !== 503) {
          throw err
        }
      }

      return { pendingCount: pendingDeals + unpostedRecords }
    },
    [writes, syncRefreshTick, financeRefreshTick, authFetchImpl, accountingPackOn, v2Api],
    { cacheKey: `shell:finance-count:${accountingPackOn ? 'on' : 'off'}` },
  )

  // Schedule a bounded refresh timer for the next upcoming calendar event's start_at so the badge updates when it starts.
  const earliestUpcomingEventMs = calendarCountState.data?.earliestUpcomingMs ?? null
  useEffect(() => {
    if (earliestUpcomingEventMs === null) return
    const now = Date.now()
    if (earliestUpcomingEventMs <= now) return
    const delayMs = Math.max(1000, Math.min(earliestUpcomingEventMs - now + 1000, 2_147_000_000))
    const timer = window.setTimeout(() => {
      cache.invalidate('shell:calendar-count')
      setCalendarRefreshTick((n) => n + 1)
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [cache, earliestUpcomingEventMs])

  const navCounts = useMemo<SidebarCounts | undefined>(() => {
    const c = bootstrapState.data?.counts
    const rawSnoozed = snoozedCountState.data?.totalCount
    const snoozedCount = typeof rawSnoozed === 'number' && rawSnoozed > 0
      ? rawSnoozed
      : undefined
    const rawCalendar = calendarCountState.data?.totalCount
    const calendarCount = typeof rawCalendar === 'number' && rawCalendar > 0
      ? rawCalendar
      : undefined
    const items = bootstrapState.data?.initial_records?.items ?? []
    const financePending = accountingPackOn ? (financeCountState.data?.pendingCount ?? 0) : 0
    const financeCount = financePending > 0 ? financePending : undefined

    if (!c && snoozedCount === undefined && calendarCount === undefined && financeCount === undefined) return undefined
    const inbox = typeof c?.inbox === 'number' ? c.inbox : undefined
    const pendingActions = typeof c?.pending_actions === 'number' ? c.pending_actions : 0
    const pendingProposals = typeof c?.pending_proposals === 'number' ? c.pending_proposals : 0
    const outbox =
      typeof c?.pending_actions === 'number' || typeof c?.pending_proposals === 'number'
        ? pendingActions + pendingProposals
        : undefined
    const myboxOpen = items.filter((item) => {
      if (item.trashed) return false
      const f = item.fields
      if (!f || typeof f !== 'object') return false
      if (typeof f.completed_at === 'string' && f.completed_at.length > 0) return false
      return Boolean(
        f.due_at
        || f.waiting_on
        || f.needs_note
        || f.record_kind === 'open_loop'
        || f.record_kind === 'money'
        || f.record_kind === 'subscription'
        || f.record_kind === 'deal',
      )
    }).length
    const mybox = myboxOpen > 0 ? myboxOpen : undefined
    return {
      ...(inbox !== undefined ? { inbox } : {}),
      ...(outbox !== undefined ? { outbox } : {}),
      ...(mybox !== undefined ? { mybox } : {}),
      ...(snoozedCount !== undefined ? { snoozed: snoozedCount } : {}),
      ...(calendarCount !== undefined ? { calendar: calendarCount } : {}),
      ...(financeCount !== undefined ? { finance: financeCount } : {}),
    }
  }, [accountingPackOn, bootstrapState.data, snoozedCountState.data, calendarCountState.data, financeCountState.data])

  // Do not refetch Gmail labels on unrelated writes/SSE bumps (avoids IMAP connection storms).
  const labelsState = useApiData(
    () => mailV2.listLabels(),
    [mailV2],
    { cacheKey: 'mail:labels', ignoreWrites: true },
  )
  const labels = labelsState.data ?? []

  const syncStatusState = useApiData(
    async () => {
      const data = await mailV2.getSyncStatus()
      syncStatusFetchGenRef.current += 1
      return data
    },
    [mailV2, writes],
    { cacheKey: 'mail:sync-status' },
  )

  // Clear local syncError only after a post-failure ready status observation advances past the baseline (clock-skew safe).
  useEffect(() => {
    const remoteAt = syncStatusState.data?.lastPulledAt ?? null
    if (
      syncError
      && syncStatusState.status === 'ready'
      && syncErrorSinceGen !== null
      && syncStatusFetchGenRef.current > syncErrorSinceGen
      && syncErrorBaselineAt !== undefined
      && remoteAt !== null
      && remoteAt !== syncErrorBaselineAt
      && !syncStatusState.data?.lastError
    ) {
      setSyncError(null)
      setSyncErrorBaselineAt(undefined)
      setSyncErrorSinceGen(null)
    }
  }, [
    syncError,
    syncErrorBaselineAt,
    syncErrorSinceGen,
    syncStatusState.data?.lastError,
    syncStatusState.data?.lastPulledAt,
    syncStatusState.status,
  ])

  useLiveEventsSync(requireAuth)

  // Clear local shell state immediately on logout, 401, or CF Access re-auth expiry, and refresh taxonomy on SSE/save.
  useEffect(() => {
    const clearShellState = () => {
      setManualPulledAt(null)
      setSyncError(null)
      setSyncErrorBaselineAt(undefined)
      setSyncErrorSinceGen(null)
      setPaletteOpen(false)
      setSnippetsQuickPopOpen(false)
      setNewDialogOpen(false)
      setExpandedWhileCompact(false)
    }
    const onCfReauth = () => {
      clearShellState()
      setCfReauthExpired(true)
    }
    const onTaxonomyUpdated = () => {
      cache.invalidate('shell:taxonomy')
      setTaxonomyRefreshTick((n) => n + 1)
    }
    const onSnoozedUpdated = () => {
      cache.invalidate('shell:snoozed-count')
      cache.invalidate('shell:bootstrap')
      setSnoozedRefreshTick((n) => n + 1)
    }
    const onCalendarUpdated = () => {
      cache.invalidate('shell:calendar-count')
      cache.invalidate('shell:bootstrap')
      setCalendarRefreshTick((n) => n + 1)
    }
    const onFinanceUpdated = () => {
      cache.invalidate('shell:finance-count:on')
      cache.invalidate('shell:finance-count:off')
      cache.invalidate('shell:bootstrap')
      setFinanceRefreshTick((n) => n + 1)
    }
    window.addEventListener('nambox:unauthorized', clearShellState)
    window.addEventListener('nambox:logout', clearShellState)
    window.addEventListener(CF_REAUTH_EVENT, onCfReauth)
    window.addEventListener('nambox:taxonomy-updated', onTaxonomyUpdated)
    window.addEventListener('nambox:snoozed-updated', onSnoozedUpdated)
    window.addEventListener('nambox:calendar-updated', onCalendarUpdated)
    window.addEventListener('nambox:finance-updated', onFinanceUpdated)
    return () => {
      window.removeEventListener('nambox:unauthorized', clearShellState)
      window.removeEventListener('nambox:logout', clearShellState)
      window.removeEventListener(CF_REAUTH_EVENT, onCfReauth)
      window.removeEventListener('nambox:taxonomy-updated', onTaxonomyUpdated)
      window.removeEventListener('nambox:snoozed-updated', onSnoozedUpdated)
      window.removeEventListener('nambox:calendar-updated', onCalendarUpdated)
      window.removeEventListener('nambox:finance-updated', onFinanceUpdated)
    }
  }, [cache])

  useEffect(() => {
    const timer = setInterval(() => {
      setClockTick(Date.now())
      syncStatusState.reload()
    }, SYNC_POLL_MS)
    return () => clearInterval(timer)
  }, [syncStatusState.reload])

  useEffect(() => {
    const target = RETIRED_ROUTE_REDIRECTS[route]
    if (target) replaceRoute(target)
  }, [route])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        setPaletteOpen(false)
        setSnippetsQuickPopOpen((open) => !open)
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setNewDialogOpen(false)
        setSnippetsQuickPopOpen(false)
        setPaletteOpen((open) => !open)
      } else if (e.key === 'Escape') {
        if (snippetsQuickPopOpen) {
          e.preventDefault()
          closeSnippetsQuickPop()
        } else if (newDialogOpen) {
          e.preventDefault()
          closeNewDialog()
        } else if (expandedWhileCompact && (compact || laptopCompact)) {
          e.preventDefault()
          setExpandedWhileCompact(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [closeNewDialog, closeSnippetsQuickPop, compact, expandedWhileCompact, laptopCompact, newDialogOpen, snippetsQuickPopOpen])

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

  const collapsed = (compact || laptopCompact) ? !expandedWhileCompact : preferences.sidebarCollapsed

  function toggleCollapsed() {
    if (compact || laptopCompact) setExpandedWhileCompact((v) => !v)
    else change((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed }))
  }

  const adjustSidebarWidth = useCallback((delta: number) => {
    const next = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(sidebarWidthRef.current + delta)))
    setSidebarWidth(next)
    sidebarWidthRef.current = next
    try {
      browserStorage()?.setItem(SIDEBAR_WIDTH_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }, [])

  function startSidebarResize(startEvent: React.MouseEvent<HTMLDivElement> | React.PointerEvent<HTMLDivElement>) {
    startEvent.preventDefault()
    sidebarSplitterCleanupRef.current?.()
    const startX = startEvent.clientX
    const startWidth = sidebarWidthRef.current
    function onMove(moveEvent: MouseEvent | PointerEvent) {
      const next = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(startWidth + (moveEvent.clientX - startX))))
      setSidebarWidth(next)
      sidebarWidthRef.current = next
    }
    function cleanupDrag() {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', cleanupDrag)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', cleanupDrag)
      try {
        browserStorage()?.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidthRef.current))
      } catch {
        // ignore storage errors
      }
      if (sidebarSplitterCleanupRef.current === cleanupDrag) {
        sidebarSplitterCleanupRef.current = null
      }
    }
    sidebarSplitterCleanupRef.current = cleanupDrag
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', cleanupDrag)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', cleanupDrag)
  }

  const handleManualRefresh = useCallback(async () => {
    if (syncingManual) return
    const baselineAt = syncStatusState.data?.lastPulledAt ?? null
    setSyncingManual(true)
    setSyncError(null)
    setSyncErrorBaselineAt(undefined)
    setSyncErrorSinceGen(null)
    try {
      const syncRes = await api.syncMail()
      if (syncRes && syncRes.configured === false) {
        setSyncError(null)
      } else {
        const nowIso = new Date().toISOString()
        setManualPulledAt(nowIso)
        setClockTick(Date.now())
      }
      cache.invalidate('mail:sync-status')
      cache.invalidate('mail:labels')
      cache.invalidate('shell:mail:all')
      cache.invalidate('shell:bootstrap')
      syncStatusState.reload()
      labelsState.reload()
    } catch {
      setSyncError('Sync failed; will retry.')
      setSyncErrorBaselineAt(baselineAt)
      setSyncErrorSinceGen(syncStatusFetchGenRef.current)
      // Still invalidate and refresh only mail keys so unrelated pending reads (e.g. listDevices) stay intact.
      cache.invalidate('mail:sync-status')
      cache.invalidate('mail:labels')
      cache.invalidate('shell:mail:all')
      cache.invalidate('shell:bootstrap')
      syncStatusState.reload()
      labelsState.reload()
      setSyncRefreshTick((n) => n + 1)
    } finally {
      setSyncingManual(false)
    }
  }, [api, cache, labelsState.reload, syncStatusState.data?.lastPulledAt, syncStatusState.reload, syncingManual])

  const onNewDialogKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || !newDialogRef.current) return
    const focusables = Array.from(
      newDialogRef.current.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    )
    if (focusables.length === 0) return
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    const active = document.activeElement
    if (e.shiftKey && (active === first || !newDialogRef.current.contains(active))) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && (active === last || !newDialogRef.current.contains(active))) {
      e.preventDefault()
      first.focus()
    }
  }, [])

  const effectiveLastPulled = manualPulledAt && (!syncStatusState.data?.lastPulledAt || manualPulledAt > syncStatusState.data.lastPulledAt)
    ? manualPulledAt
    : (syncStatusState.data?.lastPulledAt ?? null)
  const effectiveSyncing = syncingManual || Boolean(syncStatusState.data?.syncing)
  const effectiveSyncError = syncError ?? syncStatusState.data?.lastError ?? null
  const syncStatusLoaded = syncStatusState.data !== undefined
  const syncStatusLoading = syncStatusState.status === 'loading' && !syncStatusLoaded
  const rawLastError = syncStatusState.data?.lastError ?? null
  const isNotConfiguredError = rawLastError !== null && /not configured/i.test(rawLastError)
  const gmailNotConnected =
    syncStatusLoaded
    && !effectiveSyncing
    && effectiveLastPulled === null
    && !syncError
    && (!rawLastError || isNotConfiguredError)
  const showSyncError = !syncStatusLoading && !gmailNotConnected && Boolean(effectiveSyncError)
  const lastPulledText = effectiveSyncing
    ? 'Syncing…'
    : `Last pulled: ${formatLastPulled(effectiveLastPulled, clockTick)}`
  const syncChipText = effectiveSyncing
    ? 'Syncing…'
    : syncStatusLoading
      ? 'Checking sync…'
      : gmailNotConnected
        ? 'Gmail not connected'
        : showSyncError
          ? `${lastPulledText} · error`
          : lastPulledText

  return (
    <div className={css.frame}>
      <Sidebar
        collapsed={collapsed}
        {...(!compact ? { width: sidebarWidth } : {})}
        preferences={preferences}
        workspaces={workspaces}
        labels={labels}
        nbLabels={nbLabels}
        tags={tags}
        {...(navCounts ? { counts: navCounts } : {})}
        onPreferences={change}
        onToggleCollapsed={toggleCollapsed}
        {...(!compact ? { onStartResize: startSidebarResize, onAdjustWidth: adjustSidebarWidth } : {})}
        onOpenNew={() => openNewDialog()}
        {...(compact ? { onCloseMobile: () => setExpandedWhileCompact(false) } : {})}
      />

      <div className={css.contentColumn}>
        {cfReauthExpired ? (
          <div role="alert" className={css.cfReauthBanner} data-testid="cf-reauth-banner">
            <span>Your Cloudflare Access session expired — reload to sign back in.</span>
            <button
              type="button"
              className={css.cfReauthBtn}
              onClick={() => window.location.reload()}
            >
              Reload session
            </button>
          </div>
        ) : null}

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
              <span className={css.searchChipText}>Search reports, files, or tags…</span>
              <span className={`${css.kbd} nb-kbd-hint`} aria-hidden="true">⌘K</span>
            </button>

            <button
              type="button"
              className={css.mobileNewBtn}
              aria-label="New"
              onClick={() => openNewDialog()}
            >
              + New
            </button>
          </div>

          <div className={css.topbarRight}>
            <button
              type="button"
              className={css.refreshBtn}
              aria-label="Open snippets (Cmd+Shift+S)"
              title="Snippets Quick-Pop (⇧⌘S)"
              data-testid="topbar-snippets-btn"
              onClick={() => setSnippetsQuickPopOpen((open) => !open)}
            >
              <Icon name="snippet" size={13} />
              <span>Snippets</span>
            </button>
            <span
              role="status"
              aria-live="polite"
              data-testid="last-pulled-chip"
              className={`${css.syncChip} ${showSyncError ? css.syncError : ''} ${syncStatusLoading || gmailNotConnected ? css.syncNeutral : ''}`}
              title={showSyncError ? (effectiveSyncError ?? undefined) : undefined}
            >
              <span>{syncChipText}</span>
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
          {RETIRED_ROUTE_REDIRECTS[route] ? null : (
            <Screen
              route={route}
              search={search}
              labels={labels}
              nbLabels={nbLabels}
              tags={tags}
              workspaces={workspaces}
              preferences={preferences}
              onPreferences={change}
              refreshTick={syncRefreshTick}
              financeRefreshTick={syncRefreshTick + writes + financeRefreshTick}
              useHttpViews={requireAuth}
              onSnoozedMutated={handleSnoozedMutated}
              onCalendarMutated={handleCalendarMutated}
              onFinanceMutated={handleFinanceMutated}
              {...(authFetchImpl ? { authFetchImpl } : {})}
            />
          )}
        </main>
      </div>

      <MobileBottomNav />

      <CommandPalette
        open={paletteOpen}
        workspaces={workspaces}
        labels={labels}
        onClose={closePalette}
        onOpenNew={openNewDialog}
      />

      <SnippetsQuickPop
        open={snippetsQuickPopOpen}
        activeWorkspace={(() => {
          const activeWs = matchWorkspaceRoute(route, search)
          if (!activeWs) return null
          const activeWsOpt = workspaces.find(
            (w) => w.key.toLowerCase() === activeWs.toLowerCase() || w.label.toLowerCase() === activeWs.toLowerCase(),
          )
          return activeWsOpt?.label ?? activeWs
        })()}
        {...(authFetchImpl ? { fetchImpl: authFetchImpl } : {})}
        onClose={closeSnippetsQuickPop}
      />

      <NewModal
        open={newDialogOpen}
        onClose={closeNewDialog}
        emailProps={(() => {
          const activeWs = matchWorkspaceRoute(route, search)
          const activeWsOpt = activeWs
            ? workspaces.find((w) => w.key.toLowerCase() === activeWs.toLowerCase() || w.label.toLowerCase() === activeWs.toLowerCase())
            : null
          const initialEmailWs = activeWsOpt?.label ?? activeWs
          return {
            ...(workspaces.length > 0 ? { workspaces: workspaces.map((w) => w.label) } : {}),
            ...(initialEmailWs ? { initialWorkspace: initialEmailWs } : {}),
          }
        })()}
        captureProps={{
          ...(workspaces.length > 0 ? { workspaces: workspaces.map((w) => ({ key: w.key, label: w.label })) } : {}),
          ...(matchWorkspaceRoute(route, search) ? { initialWorkspace: matchWorkspaceRoute(route, search)! } : {}),
        }}
      />
    </div>
  )
}
