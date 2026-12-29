// GB9 (V2-22, V2-25, V2-29, V2-33) + Staging QA (#16):
// MyBox screen with LifeMap | Everything | Notes tabs.
// Powered strictly by the 4 canonical read-only SQL VIEWs via /api/v1/views/lifemap and
// /api/v1/views/lifemap/history (zero duplicate tables), with GB8 UPI Needs-a-Note queue,
// vanish-to-History lifecycle, minimal soothing category accents, and local 12-hour AM/PM times.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { RecordView, SlimRecordItem, Version } from '../../api/contract'
import { type WorkspaceOption } from '../../api/mailV2'
import {
  createHttpViewsApi,
  createIntentIdempotencyKey,
  createStandInViewsApi,
  type LifeMapHistoryResponse,
  type LifeMapItem,
  type LifeMapResponse,
  type ViewsApi,
} from '../../api/views'
import { savePersonalUpiNote, type UpiNotePayload, type UpiNoteResponse } from '../../api/workflows'
import { useApi, useSwrCache, useV2Api, useWriteCount } from '../../app/ApiContext'
import { useLocationSearch } from '../../app/router'
import { useApiData } from '../../app/useApiData'
import { UpiNotePrompt } from '../../components/NewModal/UpiNotePrompt'
import {
  capturePillStyle,
  emailPillStyle,
  RecordActionPanel,
  workspacePillStyle,
  workspacesOfRecord,
} from '../../components/UnifiedRecordPanel'
import { ScreenHeader } from '../../ui/ScreenHeader'
import { StoriesSection } from './StoriesSection'
import css from './MyBox.module.css'

export type MyBoxTab = 'lifemap' | 'everything' | 'notes'

export interface MyBoxProps {
  viewsApi?: ViewsApi
  useHttpViews?: boolean
  workspaces?: readonly WorkspaceOption[]
  refreshTick?: number
  now?: () => Date
  onSaveUpiNote?: (payload: UpiNotePayload) => Promise<UpiNoteResponse>
}

const KIND_LABELS: Record<string, string> = {
  mail: 'Email',
  note: 'Note',
  open_loop: 'Open Loop',
  upi_payment: 'UPI',
  upi_transaction: 'UPI',
  subscription: 'Subscription',
  deal: 'Deal',
  invoice: 'Invoice',
  receipt: 'Receipt',
  capture: 'Quick Capture',
}

function humanizeKind(kind: string): string {
  const key = kind.trim().toLowerCase()
  return (
    KIND_LABELS[key] ??
    kind
      .replace(/[_-]+/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
  )
}

function formatInr(amount: number): string {
  if (!Number.isFinite(amount) || amount === 0) return '₹0'
  return `₹${Math.round(amount).toLocaleString('en-IN')}`
}

function formatLocalDateTime(iso: string | null, referenceNow: Date = new Date()): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const includeYear = d.getFullYear() !== referenceNow.getFullYear()
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(d)
}

function isHeldRecord(row: RecordView): boolean {
  const f = row.current.fields
  if (typeof f.held === 'string' && f.held.trim()) return true
  const sens = typeof f.sensitivity === 'string' ? f.sensitivity.trim().toLowerCase() : ''
  return sens === 'phi' || sens === 'vault'
}

function recordDisplayTitle(row: RecordView): string {
  if (isHeldRecord(row)) return 'Held: possible patient mail'
  const f = row.current.fields
  for (const key of ['title', 'subject', 'upi_display_label', 'subscription_service', 'expected_merchant']) {
    const val = f[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return `Untitled ${humanizeKind(row.kind)}`
}

function recordDisplaySummary(row: RecordView): string | null {
  if (isHeldRecord(row)) return null
  const f = row.current.fields
  for (const key of ['kept_summary', 'upi_note', 'summary', 'next_step']) {
    const val = f[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  if (row.current.body.trim()) return row.current.body.trim().slice(0, 180)
  return null
}

/** Returns only an explicitly saved kept_summary for editing so raw body/derived text is never copied into kept_summary. */
function recordEditableNote(row: RecordView): string {
  if (isHeldRecord(row)) return ''
  const v = row.current.fields.kept_summary
  return typeof v === 'string' ? v : ''
}

const DEFAULT_NOW = () => new Date()

export function MyBox({
  viewsApi: viewsApiProp,
  useHttpViews = false,
  workspaces = [],
  refreshTick = 0,
  now = DEFAULT_NOW,
  onSaveUpiNote,
}: MyBoxProps) {
  const api = useApi()
  const cache = useSwrCache()
  const writes = useWriteCount()
  const locationSearch = useLocationSearch()
  const highlightedStoryId = useMemo(() => {
    const params = new URLSearchParams(locationSearch)
    const id = params.get('story')?.trim()
    return id ? id : null
  }, [locationSearch])

  const viewsApi = useMemo<ViewsApi>(
    () => viewsApiProp ?? (useHttpViews ? createHttpViewsApi() : createStandInViewsApi(api, now)),
    [api, now, useHttpViews, viewsApiProp],
  )

  const [activeTab, setActiveTab] = useState<MyBoxTab>('lifemap')
  const [selectedWorkspace, setSelectedWorkspace] = useState<string>('')
  const [openedStoryId, setOpenedStoryId] = useState<string | null>(null)
  const effectiveHighlightedStoryId = openedStoryId ?? highlightedStoryId

  useEffect(() => {
    if (highlightedStoryId) {
      setActiveTab('lifemap')
      setSelectedWorkspace('')
      setOpenedStoryId(highlightedStoryId)
    }
  }, [highlightedStoryId])

  useEffect(() => {
    const onOpenStory = (evt: Event) => {
      const detail = (evt as CustomEvent<{ storyId?: string }>).detail
      const id = typeof detail?.storyId === 'string' && detail.storyId.trim() ? detail.storyId.trim() : null
      if (!id) return
      setActiveTab('lifemap')
      setSelectedWorkspace('')
      setOpenedStoryId(id)
    }
    window.addEventListener('nambox:open-story', onOpenStory)
    return () => window.removeEventListener('nambox:open-story', onOpenStory)
  }, [])
  const [historyQuery, setHistoryQuery] = useState<string>('')
  const [debouncedHistoryQuery, setDebouncedHistoryQuery] = useState<string>('')
  const [everythingQuery, setEverythingQuery] = useState<string>('')
  const [erasedTick, setErasedTick] = useState<number>(0)

  const [lifeMap, setLifeMap] = useState<LifeMapResponse | null>(null)
  const [lifeMapStatus, setLifeMapStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [lifeMapError, setLifeMapError] = useState<string | null>(null)

  const [history, setHistory] = useState<LifeMapHistoryResponse | null>(null)
  const [historyStatus, setHistoryStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [historyError, setHistoryError] = useState<string | null>(null)

  const [actionStatus, setActionStatus] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<string>('')
  const [loadingMoreSection, setLoadingMoreSection] = useState<string | null>(null)
  const [selectedRecord, setSelectedRecord] = useState<RecordView | null>(null)
  const [panelLoading, setPanelLoading] = useState(false)
  const [panelLoadError, setPanelLoadError] = useState<string | null>(null)

  const lifeMapReqRef = useRef(0)
  const historyReqRef = useRef(0)
  const panelReqRef = useRef(0)
  const lastPanelTriggerRef = useRef<HTMLElement | null>(null)

  // #10: Debounce completed-history search so typing does not fire a DB ILIKE scan on every keystroke.
  useEffect(() => {
    const trimmed = historyQuery.trim()
    if (trimmed === '') {
      setDebouncedHistoryQuery('')
      return
    }
    const timer = setTimeout(() => setDebouncedHistoryQuery(trimmed), 250)
    return () => clearTimeout(timer)
  }, [historyQuery])

  // #19 (CWE-459): Immediately wipe mounted React state on record erasure or session invalidation.
  useEffect(() => {
    const clearLocal = (reload: boolean) => {
      lifeMapReqRef.current += 1
      historyReqRef.current += 1
      panelReqRef.current += 1
      setLifeMap(null)
      setHistory(null)
      setEditingId(null)
      setEditDraft('')
      setActionStatus(null)
      setActionError(null)
      setLoadingMoreSection(null)
      setSelectedRecord(null)
      setPanelLoading(false)
      setPanelLoadError(null)
      cache.invalidate('mybox:everything')
      if (reload) setErasedTick((n) => n + 1)
    }
    const onErased = () => clearLocal(true)
    const onUnauthorized = () => clearLocal(false)
    window.addEventListener('nambox:record-erased', onErased)
    window.addEventListener('nambox:unauthorized', onUnauthorized)
    window.addEventListener('nambox:logout', onUnauthorized)
    return () => {
      window.removeEventListener('nambox:record-erased', onErased)
      window.removeEventListener('nambox:unauthorized', onUnauthorized)
      window.removeEventListener('nambox:logout', onUnauthorized)
    }
  }, [cache])

  const loadLifeMap = useCallback(async () => {
    const reqId = ++lifeMapReqRef.current
    setLoadingMoreSection(null)
    setLifeMapStatus('loading')
    setLifeMapError(null)
    try {
      const data = await viewsApi.getLifeMap({
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
      })
      if (reqId !== lifeMapReqRef.current) return
      setLifeMap(data)
      setLifeMapStatus('ready')
    } catch (err) {
      if (reqId !== lifeMapReqRef.current) return
      setLifeMapError(err instanceof Error ? err.message : 'Could not load LifeMap views.')
      setLifeMapStatus('error')
    }
  }, [selectedWorkspace, viewsApi])

  const loadHistory = useCallback(async () => {
    const reqId = ++historyReqRef.current
    setLoadingMoreSection(null)
    setHistoryStatus('loading')
    setHistoryError(null)
    try {
      const data = await viewsApi.getLifeMapHistory({
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        ...(debouncedHistoryQuery ? { q: debouncedHistoryQuery } : {}),
      })
      if (reqId !== historyReqRef.current) return
      setHistory(data)
      setHistoryStatus('ready')
    } catch (err) {
      if (reqId !== historyReqRef.current) return
      setHistoryError(err instanceof Error ? err.message : 'Could not load completed history.')
      setHistoryStatus('error')
    }
  }, [debouncedHistoryQuery, selectedWorkspace, viewsApi])

  useEffect(() => {
    void loadLifeMap()
  }, [loadLifeMap, refreshTick, writes, erasedTick])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory, refreshTick, writes, erasedTick])

  const v2Api = useV2Api()
  const allRecords = useApiData(
    async () => {
      if (activeTab === 'lifemap') return []
      const page = await v2Api.queryRecordsSlim({
        ...(activeTab === 'notes' ? { kinds: ['note'] } : {}),
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        limit: 100,
      })
      return page.items
        .filter((r) => !r.trashed)
        .map((item: SlimRecordItem): RecordView => ({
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
        }))
    },
    [activeTab, selectedWorkspace, refreshTick, writes, erasedTick, v2Api],
    { cacheKey: activeTab === 'lifemap' ? 'mybox:everything:idle' : `mybox:${activeTab}:${selectedWorkspace || 'all'}` },
  )

  const handleLoadMoreSection = useCallback(
    async (section: 'money' | 'subscriptions' | 'open_loops' | 'deals') => {
      // #20: Ignore Load more while a LifeMap reload is already pending so stale cursors never mix workspaces.
      if (lifeMapStatus === 'loading' || !lifeMap) return
      const cursor = lifeMap[section].next_cursor
      if (!cursor) return
      const baseGen = lifeMapReqRef.current
      setLoadingMoreSection(section)
      setActionError(null)
      try {
        const cursorKey = `${section}_cursor` as const
        const next = await viewsApi.getLifeMap({
          ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
          [cursorKey]: cursor,
        })
        if (baseGen !== lifeMapReqRef.current) return
        setLifeMap((prev) => {
          if (!prev) return next
          const seen = new Set(prev[section].items.map((i) => i.id))
          const merged = [...prev[section].items, ...next[section].items.filter((i) => !seen.has(i.id))]
          return {
            ...prev,
            [section]: {
              ...prev[section],
              items: merged,
              next_cursor: next[section].next_cursor,
            },
          }
        })
      } catch (err) {
        if (baseGen !== lifeMapReqRef.current) return
        setActionError(err instanceof Error ? err.message : 'Could not load more items.')
      } finally {
        if (baseGen === lifeMapReqRef.current) {
          setLoadingMoreSection((cur) => (cur === section ? null : cur))
        }
      }
    },
    [lifeMap, lifeMapStatus, selectedWorkspace, viewsApi],
  )

  const handleLoadMoreNeedsNote = useCallback(async () => {
    if (lifeMapStatus === 'loading' || !lifeMap?.money.needs_note_next_cursor) return
    const baseGen = lifeMapReqRef.current
    setLoadingMoreSection('needs_note')
    setActionError(null)
    try {
      const next = await viewsApi.getLifeMap({
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        needs_note_cursor: lifeMap.money.needs_note_next_cursor,
      })
      if (baseGen !== lifeMapReqRef.current) return
      setLifeMap((prev) => {
        if (!prev) return next
        const seen = new Set(prev.money.needs_note_items.map((i) => i.id))
        return {
          ...prev,
          money: {
            ...prev.money,
            needs_note_items: [
              ...prev.money.needs_note_items,
              ...next.money.needs_note_items.filter((i) => !seen.has(i.id)),
            ],
            needs_note_next_cursor: next.money.needs_note_next_cursor,
          },
        }
      })
    } catch (err) {
      if (baseGen !== lifeMapReqRef.current) return
      setActionError(err instanceof Error ? err.message : 'Could not load more UPI items.')
    } finally {
      if (baseGen === lifeMapReqRef.current) {
        setLoadingMoreSection((cur) => (cur === 'needs_note' ? null : cur))
      }
    }
  }, [lifeMap, lifeMapStatus, selectedWorkspace, viewsApi])

  const handleLoadMoreHistory = useCallback(async () => {
    if (historyStatus === 'loading' || !history?.next_cursor) return
    const reqId = ++historyReqRef.current
    setLoadingMoreSection('history')
    setActionError(null)
    try {
      const next = await viewsApi.getLifeMapHistory({
        ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
        ...(debouncedHistoryQuery ? { q: debouncedHistoryQuery } : {}),
        cursor: history.next_cursor,
      })
      if (reqId !== historyReqRef.current) return
      setHistory((prev) => {
        if (!prev) return next
        const seen = new Set(prev.items.map((i) => i.id))
        return {
          ...prev,
          items: [...prev.items, ...next.items.filter((i) => !seen.has(i.id))],
          next_cursor: next.next_cursor,
        }
      })
    } catch (err) {
      if (reqId !== historyReqRef.current) return
      setActionError(err instanceof Error ? err.message : 'Could not load more history.')
    } finally {
      if (reqId === historyReqRef.current) {
        setLoadingMoreSection(null)
      }
    }
  }, [debouncedHistoryQuery, history, historyStatus, selectedWorkspace, viewsApi])

  const handleCompleteItem = useCallback(
    async (item: LifeMapItem) => {
      setBusyId(item.id)
      setActionError(null)
      setActionStatus(null)
      try {
        const nowIso = now().toISOString()
        await api.editRecord(
          item.id,
          item.current_version_id,
          item.content_hash,
          {
            set: { completed_at: nowIso, loop_status: 'closed' },
            ...(item.waiting_on ? { unset: ['waiting_on'] } : {}),
          },
          createIntentIdempotencyKey(`mybox-complete-${item.id}`),
        )
        cache.invalidate('mybox:everything')
        setActionStatus(`Completed "${item.title}" — moved to searchable History.`)
        await Promise.all([loadLifeMap(), loadHistory()])
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not mark item complete.')
      } finally {
        setBusyId(null)
      }
    },
    [api, cache, loadHistory, loadLifeMap, now],
  )

  const startEditing = useCallback((id: string, currentSummary: string | null) => {
    setEditingId(id)
    setEditDraft(currentSummary ?? '')
    setActionError(null)
    setActionStatus(null)
  }, [])

  const handleSaveSummary = useCallback(
    async (
      e: FormEvent,
      target: { id: string; versionId: string; contentHash: string; title: string },
    ) => {
      e.preventDefault()
      setBusyId(target.id)
      setActionError(null)
      setActionStatus(null)
      try {
        await api.editRecord(
          target.id,
          target.versionId,
          target.contentHash,
          { set: { kept_summary: editDraft.trim() } },
          createIntentIdempotencyKey(`mybox-summary-${target.id}`),
        )
        setEditingId(null)
        cache.invalidate('mybox:everything')
        setActionStatus(`Saved note for "${target.title}" (new immutable version).`)
        await Promise.all([loadLifeMap(), loadHistory()])
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Could not save summary.')
      } finally {
        setBusyId(null)
      }
    },
    [api, cache, editDraft, loadHistory, loadLifeMap],
  )

  const handleUpiNoteSave = useCallback(
    async (payload: UpiNotePayload): Promise<UpiNoteResponse> => {
      const resp = onSaveUpiNote
        ? await onSaveUpiNote(payload)
        : await savePersonalUpiNote(payload, createIntentIdempotencyKey(`upi-note-${payload.record_id}`))
      await loadLifeMap()
      return resp
    },
    [loadLifeMap, onSaveUpiNote],
  )

  const filteredEverything = useMemo(() => {
    const rows = allRecords.data ?? []
    const q = everythingQuery.trim().toLowerCase()
    const ws = selectedWorkspace.trim().toLowerCase()
    return rows.filter((r) => {
      if (ws) {
        const w1 = Array.isArray(r.current.fields.workspaces) ? r.current.fields.workspaces : []
        const w2 = Array.isArray(r.current.fields.workspace_tags) ? r.current.fields.workspace_tags : []
        const tags = [...w1, ...w2].filter((x): x is string => typeof x === 'string')
        if (!tags.some((t) => t.toLowerCase() === ws)) return false
      }
      if (!q) return true
      const title = recordDisplayTitle(r).toLowerCase()
      const summary = (recordDisplaySummary(r) ?? '').toLowerCase()
      return title.includes(q) || summary.includes(q)
    })
  }, [allRecords.data, everythingQuery, selectedWorkspace])

  const notesRows = useMemo(
    () =>
      filteredEverything.filter((r) => {
        if (isHeldRecord(r)) return false
        const summary = recordDisplaySummary(r)
        return Boolean(summary && summary.length > 0)
      }),
    [filteredEverything],
  )

  const openRecordPanel = useCallback((record: RecordView, trigger?: HTMLElement | null) => {
    panelReqRef.current += 1
    if (trigger) lastPanelTriggerRef.current = trigger
    setSelectedRecord(record)
    setPanelLoading(false)
    setPanelLoadError(null)
  }, [])

  const openRecordById = useCallback(async (recordId: string, trigger?: HTMLElement | null) => {
    if (trigger) lastPanelTriggerRef.current = trigger
    const cached = (allRecords.data ?? []).find((r) => r.id === recordId)
    if (cached) {
      openRecordPanel(cached, trigger)
      return
    }
    const reqId = ++panelReqRef.current
    setSelectedRecord(null)
    setPanelLoading(true)
    setPanelLoadError(null)
    try {
      const rec = await api.getRecord(recordId)
      if (reqId !== panelReqRef.current) return
      setSelectedRecord(rec)
    } catch (err) {
      if (reqId !== panelReqRef.current) return
      setPanelLoadError(err instanceof Error ? err.message : 'Could not load record details.')
    } finally {
      if (reqId === panelReqRef.current) {
        setPanelLoading(false)
      }
    }
  }, [allRecords.data, api, openRecordPanel])

  const closeRecordPanel = useCallback(() => {
    panelReqRef.current += 1
    setSelectedRecord(null)
    setPanelLoading(false)
    setPanelLoadError(null)
  }, [])

  const handlePanelMutated = useCallback(async () => {
    const startReqId = panelReqRef.current
    const targetId = selectedRecord?.id ?? null
    cache.invalidate('mybox:everything')
    await Promise.all([loadLifeMap(), loadHistory()])
    allRecords.reload()
    if (targetId && panelReqRef.current === startReqId) {
      try {
        const refreshed = await api.getRecord(targetId)
        if (panelReqRef.current !== startReqId) return
        if (refreshed.current.trashed) {
          setSelectedRecord(null)
        } else {
          setSelectedRecord(refreshed)
        }
      } catch {
        // Ignore refresh error if record was erased
      }
    }
  }, [allRecords, api, cache, loadHistory, loadLifeMap, selectedRecord])

  const renderLifeMapList = (
    items: LifeMapItem[],
    section: 'money' | 'subscriptions' | 'open_loops' | 'deals',
    nextCursor: string | null,
    completable: boolean,
  ) => (
    <>
      {items.length === 0 ? (
        <p className={css.empty}>No active items in this view.</p>
      ) : (
        <ul className={css.list}>
          {items.map((item) => {
            const dueFormatted = formatLocalDateTime(item.due_at, now())
            const isSelected = selectedRecord?.id === item.id
            const kindKey = (item.record_kind ?? item.kind).toLowerCase()
            const kindStyle = kindKey === 'capture'
              ? capturePillStyle()
              : kindKey === 'mail'
                ? emailPillStyle()
                : undefined
            return (
              <li
                key={item.id}
                className={`${css.itemRow} ${css.itemRowClickable} ${isSelected ? css.itemRowSelected : ''}`}
                data-testid={`lifemap-item-${item.id}`}
                onClick={(e) => {
                  const titleBtn = e.currentTarget.querySelector<HTMLElement>(`.${css.itemTitleBtn}`)
                  void openRecordById(item.id, titleBtn ?? e.currentTarget)
                }}
              >
                <div className={css.itemTop}>
                  <div className={css.itemTitleGroup}>
                    <button
                      type="button"
                      className={`${css.itemTitleBtn} ${css.itemTitle}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        void openRecordById(item.id, e.currentTarget)
                      }}
                    >
                      {item.title}
                    </button>
                    <div className={css.itemMeta}>
                      {item.workspaces.length > 0 ? (
                        item.workspaces.map((ws) => (
                          <span key={ws} className={css.metaPill} style={workspacePillStyle(ws)}>
                            {ws}
                          </span>
                        ))
                      ) : (
                        <span className={css.metaPill} style={kindStyle}>
                          {humanizeKind(item.record_kind ?? item.kind)}
                        </span>
                      )}
                      {item.waiting_on ? <span className={css.metaText}>{item.waiting_on}</span> : null}
                      {dueFormatted ? <span className={css.metaText}>Due {dueFormatted}</span> : null}
                      <span className={css.metaMuted}>v{item.seq}</span>
                    </div>
                  </div>
                  <div className={css.actions} onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className={css.btn}
                      onClick={() =>
                        startEditing(
                          item.id,
                          typeof item.fields.kept_summary === 'string' ? item.fields.kept_summary : '',
                        )
                      }
                      disabled={busyId === item.id}
                    >
                      Edit Note
                    </button>
                    {completable ? (
                      <button
                        type="button"
                        className={`${css.btn} ${css.btnPrimary}`}
                        onClick={() => void handleCompleteItem(item)}
                        disabled={busyId === item.id}
                      >
                        {busyId === item.id ? 'Completing…' : 'Mark Complete'}
                      </button>
                    ) : null}
                  </div>
                </div>
                {item.summary ? <p className={css.itemSummary}>{item.summary}</p> : null}
                {editingId === item.id ? (
                  <form
                    className={css.editForm}
                    onClick={(e) => e.stopPropagation()}
                    onSubmit={(e) =>
                      void handleSaveSummary(e, {
                        id: item.id,
                        versionId: item.current_version_id,
                        contentHash: item.content_hash,
                        title: item.title,
                      })
                    }
                  >
                    <input
                      type="text"
                      className={css.input}
                      aria-label={`Edit note for ${item.title}`}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      placeholder="Add or update kept summary…"
                    />
                    <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busyId === item.id}>
                      Save
                    </button>
                    <button type="button" className={css.btn} onClick={() => setEditingId(null)}>
                      Cancel
                    </button>
                  </form>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
      {nextCursor ? (
        <div>
          <button
            type="button"
            className={css.btn}
            disabled={lifeMapStatus === 'loading' || loadingMoreSection === section}
            onClick={() => void handleLoadMoreSection(section)}
          >
            {loadingMoreSection === section ? 'Loading…' : 'Load more'}
          </button>
        </div>
      ) : null}
    </>
  )

  const panelOpen = Boolean(selectedRecord || panelLoading || panelLoadError)

  return (
    <div className={css.page}>
      <ScreenHeader
        eyebrow="MYBOX"
        title="MyBox"
        right={<span className={css.badge}>Single source of truth · Live SQL views</span>}
      />

      <div className={css.tabBar}>
        <div role="tablist" aria-label="MyBox tabs" className={css.tabs}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'lifemap'}
            className={css.tab}
            onClick={() => setActiveTab('lifemap')}
          >
            LifeMap
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'everything'}
            className={css.tab}
            onClick={() => setActiveTab('everything')}
          >
            Everything ({filteredEverything.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'notes'}
            className={css.tab}
            onClick={() => setActiveTab('notes')}
          >
            Notes ({notesRows.length})
          </button>
        </div>

        <select
          aria-label="Filter by workspace"
          className={css.wsSelect}
          value={selectedWorkspace}
          onChange={(e) => setSelectedWorkspace(e.target.value)}
        >
          <option value="">All Workspaces</option>
          {workspaces.map((ws) => (
            <option key={ws.key} value={ws.key}>
              {ws.label}
            </option>
          ))}
        </select>
      </div>

      {actionError ? (
        <div role="alert" className={css.errorBox}>
          <span>{actionError}</span>
        </div>
      ) : null}
      {actionStatus ? (
        <div role="status" className={css.statusBox}>
          {actionStatus}
        </div>
      ) : null}

      <div className={`${css.splitLayout} ${panelOpen ? css.splitLayoutWithPanel : ''}`}>
        <div className={css.splitMain}>
      {activeTab === 'lifemap' ? (
        <>
          {lifeMapStatus === 'error' ? (
            <div role="alert" className={css.errorBox} data-testid="lifemap-error">
              <span>{lifeMapError ?? 'Could not load LifeMap views.'}</span>
              <button type="button" className={css.btn} onClick={() => void loadLifeMap()}>
                Retry
              </button>
            </div>
          ) : null}

          <div className={css.kpiGrid} aria-label="LifeMap summary cards">
            <div className={`${css.kpiCard} ${css.accentMoney}`} data-testid="lifemap-kpi-money">
              <span className={css.kpiLabel}>Money &amp; Bills</span>
              <span className={css.kpiValue}>{lifeMap ? formatInr(lifeMap.money.kpi.total_amount_inr) : '—'}</span>
              <span className={css.kpiSub}>
                {lifeMap
                  ? `${lifeMap.money.kpi.total_count} items`
                  : lifeMapStatus === 'error' ? 'Unavailable' : 'Loading…'}
                {lifeMap && lifeMap.money.kpi.needs_note_count > 0
                  ? ` · ${lifeMap.money.kpi.needs_note_count} need a note`
                  : ''}
              </span>
            </div>

            <div className={`${css.kpiCard} ${css.accentSubscriptions}`} data-testid="lifemap-kpi-subscriptions">
              <span className={css.kpiLabel}>Subscriptions &amp; Renewals</span>
              <span className={css.kpiValue}>{lifeMap ? lifeMap.subscriptions.kpi.active_count : '—'}</span>
              <span className={css.kpiSub}>
                {lifeMap
                  ? `${lifeMap.subscriptions.kpi.upcoming_renewals_count} renewing soon · ${formatInr(lifeMap.subscriptions.kpi.monthly_total_inr)}`
                  : lifeMapStatus === 'error' ? 'Unavailable' : 'Loading…'}
              </span>
            </div>

            <div className={`${css.kpiCard} ${css.accentOpenLoops}`} data-testid="lifemap-kpi-open-loops">
              <span className={css.kpiLabel}>Open Loops &amp; Waiting-On</span>
              <span className={css.kpiValue}>{lifeMap ? lifeMap.open_loops.kpi.open_count : '—'}</span>
              <span className={`${css.kpiSub} ${lifeMap && lifeMap.open_loops.kpi.overdue_count > 0 ? css.kpiWarn : ''}`}>
                {lifeMap
                  ? `${lifeMap.open_loops.kpi.overdue_count} overdue`
                  : lifeMapStatus === 'error' ? 'Unavailable' : 'Loading…'}
              </span>
            </div>

            <div className={`${css.kpiCard} ${css.accentDeals}`} data-testid="lifemap-kpi-deals">
              <span className={css.kpiLabel}>Zoho Deals &amp; Orders</span>
              <span className={css.kpiValue}>{lifeMap ? lifeMap.deals.kpi.active_count : '—'}</span>
              <span className={css.kpiSub}>
                {lifeMap
                  ? `${formatInr(lifeMap.deals.kpi.total_value_inr)} active value`
                  : lifeMapStatus === 'error' ? 'Unavailable' : 'Loading…'}
              </span>
            </div>
          </div>

          <StoriesSection
            selectedWorkspace={selectedWorkspace}
            highlightedStoryId={effectiveHighlightedStoryId}
            refreshTick={refreshTick}
          />

          {lifeMap && lifeMap.money.needs_note_items.length > 0 ? (
            <section
              className={`${css.section} ${css.accentNeedsNote}`}
              aria-label="Needs a Note UPI queue"
              data-testid="lifemap-upi-needs-note"
            >
              <div className={css.sectionHead}>
                <h2 className={css.sectionTitle}>Needs a Note (Personal UPI)</h2>
                <span className={`${css.badge} ${css.badgeNeedsNote}`}>
                  {lifeMap.money.kpi.needs_note_count} waiting
                </span>
              </div>
              <div className={css.list}>
                {lifeMap.money.needs_note_items.map((upi) => (
                  <UpiNotePrompt
                    key={upi.id}
                    recordId={upi.id}
                    baseVersionId={upi.current_version_id}
                    displayLabel={upi.title}
                    onSave={handleUpiNoteSave}
                  />
                ))}
              </div>
              {lifeMap.money.needs_note_next_cursor ? (
                <div>
                  <button
                    type="button"
                    className={css.btn}
                    disabled={lifeMapStatus === 'loading' || loadingMoreSection === 'needs_note'}
                    onClick={() => void handleLoadMoreNeedsNote()}
                  >
                    {loadingMoreSection === 'needs_note' ? 'Loading…' : 'Load more UPI notes'}
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          {lifeMap ? (
            <>
              <section className={`${css.section} ${css.accentOpenLoops}`} aria-label="Open Loops and Waiting-On">
                <div className={css.sectionHead}>
                  <h2 className={css.sectionTitle}>Open Loops &amp; Waiting-On</h2>
                  <span className={`${css.badge} ${css.badgeOpenLoops}`}>{lifeMap.open_loops.kpi.open_count}</span>
                </div>
                {renderLifeMapList(lifeMap.open_loops.items, 'open_loops', lifeMap.open_loops.next_cursor, true)}
              </section>

              <section className={`${css.section} ${css.accentMoney}`} aria-label="Money and UPI">
                <div className={css.sectionHead}>
                  <h2 className={css.sectionTitle}>Money &amp; Bills</h2>
                  <span className={`${css.badge} ${css.badgeMoney}`}>{lifeMap.money.kpi.total_count}</span>
                </div>
                {renderLifeMapList(lifeMap.money.items, 'money', lifeMap.money.next_cursor, false)}
              </section>

              <section className={`${css.section} ${css.accentSubscriptions}`} aria-label="Subscriptions and Renewals">
                <div className={css.sectionHead}>
                  <h2 className={css.sectionTitle}>Subscriptions &amp; Renewals</h2>
                  <span className={`${css.badge} ${css.badgeSubscriptions}`}>{lifeMap.subscriptions.kpi.active_count}</span>
                </div>
                {renderLifeMapList(
                  lifeMap.subscriptions.items,
                  'subscriptions',
                  lifeMap.subscriptions.next_cursor,
                  false,
                )}
              </section>

              <section className={`${css.section} ${css.accentDeals}`} aria-label="Orders, Deals, Travel and Credentials">
                <div className={css.sectionHead}>
                  <h2 className={css.sectionTitle}>Zoho Deals, Orders &amp; Travel</h2>
                  <span className={`${css.badge} ${css.badgeDeals}`}>{lifeMap.deals.kpi.active_count}</span>
                </div>
                {renderLifeMapList(lifeMap.deals.items, 'deals', lifeMap.deals.next_cursor, true)}
              </section>
            </>
          ) : null}

          <section
            className={`${css.section} ${css.accentHistory}`}
            aria-label="Completed History"
            data-testid="lifemap-history-section"
          >
            <div className={css.sectionHead}>
              <h2 className={css.sectionTitle}>Completed History</h2>
              <span className={`${css.badge} ${css.badgeHistory}`}>{history?.total_count ?? 0}</span>
            </div>
            <div className={css.searchRow}>
              <input
                type="search"
                className={css.input}
                aria-label="Search completed history"
                placeholder="Search completed loops, deals, or notes…"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
              />
            </div>
            {historyStatus === 'error' ? (
              <div role="alert" className={css.errorBox}>
                <span>{historyError ?? 'Could not load completed history.'}</span>
                <button type="button" className={css.btn} onClick={() => void loadHistory()}>
                  Retry
                </button>
              </div>
            ) : (history?.items.length ?? 0) === 0 ? (
              <p className={css.empty}>No completed items match this filter yet.</p>
            ) : (
              <>
                <ul className={css.list}>
                  {history!.items.map((item) => {
                    const completedFormatted = formatLocalDateTime(item.completed_at, now())
                    return (
                      <li key={item.id} className={css.itemRow} data-testid={`history-item-${item.id}`}>
                        <div className={css.itemTop}>
                          <div className={css.itemTitleGroup}>
                            <div className={css.itemTitle}>{item.title}</div>
                            <div className={css.itemMeta}>
                              <span className={css.metaText}>
                                {completedFormatted ? `Completed ${completedFormatted}` : 'Completed'}
                              </span>
                              <span className={css.metaMuted}>v{item.seq}</span>
                            </div>
                          </div>
                        </div>
                        {item.summary ? <p className={css.itemSummary}>{item.summary}</p> : null}
                      </li>
                    )
                  })}
                </ul>
                {history?.next_cursor ? (
                  <div>
                    <button
                      type="button"
                      className={css.btn}
                      disabled={loadingMoreSection === 'history'}
                      onClick={() => void handleLoadMoreHistory()}
                    >
                      {loadingMoreSection === 'history' ? 'Loading…' : 'Load more history'}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>
        </>
      ) : null}

      {activeTab === 'everything' || activeTab === 'notes' ? (
        <section className={css.section} aria-label={activeTab === 'everything' ? 'Everything' : 'Notes'}>
          <div className={css.searchRow}>
            <input
              type="search"
              className={css.input}
              aria-label={activeTab === 'everything' ? 'Filter all records' : 'Filter notes'}
              placeholder={activeTab === 'everything' ? 'Filter all canonical records…' : 'Filter notes and summaries…'}
              value={everythingQuery}
              onChange={(e) => setEverythingQuery(e.target.value)}
            />
          </div>

          {allRecords.status === 'error' ? (
            <div role="alert" className={css.errorBox}>
              <span>Could not load canonical records.</span>
              <button type="button" className={css.btn} onClick={allRecords.reload}>
                Retry
              </button>
            </div>
          ) : (activeTab === 'everything' ? filteredEverything : notesRows).length === 0 ? (
            <p className={css.empty}>No records in this view yet.</p>
          ) : (
            <ul className={css.list}>
              {(activeTab === 'everything' ? filteredEverything : notesRows).map((row) => {
                const title = recordDisplayTitle(row)
                const summary = recordDisplaySummary(row)
                const held = isHeldRecord(row)
                const updatedAt = formatLocalDateTime(row.current.created_at, now())
                const effectiveKind =
                  typeof row.current.fields.record_kind === 'string' && row.current.fields.record_kind.trim()
                    ? row.current.fields.record_kind.trim()
                    : row.kind
                const kindKey = effectiveKind.toLowerCase()
                const kindPillStyle = kindKey === 'capture'
                  ? capturePillStyle()
                  : kindKey === 'mail'
                    ? emailPillStyle()
                    : undefined
                const rowWorkspaces = held ? [] : workspacesOfRecord(row)
                const isSelected = selectedRecord?.id === row.id
                return (
                  <li
                    key={row.id}
                    className={`${css.itemRow} ${css.itemRowClickable} ${isSelected ? css.itemRowSelected : ''}`}
                    data-testid={`mybox-record-${row.id}`}
                    onClick={(e) => {
                      const titleBtn = e.currentTarget.querySelector<HTMLElement>(`.${css.itemTitleBtn}`)
                      openRecordPanel(row, titleBtn ?? e.currentTarget)
                    }}
                  >
                    <div className={css.itemTop}>
                      <div className={css.itemTitleGroup}>
                        <button
                          type="button"
                          className={`${css.itemTitleBtn} ${css.itemTitle}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            openRecordPanel(row, e.currentTarget)
                          }}
                        >
                          {title}
                        </button>
                        <div className={css.itemMeta}>
                          <span className={css.metaPill} style={kindPillStyle}>
                            {humanizeKind(effectiveKind)}
                          </span>
                          {rowWorkspaces.map((ws) => (
                            <span key={ws} className={css.metaPill} style={workspacePillStyle(ws)}>
                              {ws}
                            </span>
                          ))}
                          {updatedAt ? <span className={css.metaText}>{updatedAt}</span> : null}
                          <span className={css.metaMuted}>v{row.current.seq}</span>
                          {held ? <span className={css.metaMuted}>Held</span> : null}
                        </div>
                      </div>
                      {!held ? (
                        <button
                          type="button"
                          className={css.btn}
                          onClick={(e) => {
                            e.stopPropagation()
                            startEditing(row.id, recordEditableNote(row))
                          }}
                          disabled={busyId === row.id}
                        >
                          Edit Note
                        </button>
                      ) : null}
                    </div>
                    {summary ? <p className={css.itemSummary}>{summary}</p> : null}
                    {editingId === row.id && !held ? (
                      <form
                        className={css.editForm}
                        onClick={(e) => e.stopPropagation()}
                        onSubmit={(e) =>
                          void handleSaveSummary(e, {
                            id: row.id,
                            versionId: row.current.id,
                            contentHash: row.current.content_hash,
                            title,
                          })
                        }
                      >
                        <input
                          type="text"
                          className={css.input}
                          aria-label={`Edit note for ${title}`}
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                        />
                        <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busyId === row.id}>
                          Save
                        </button>
                        <button type="button" className={css.btn} onClick={() => setEditingId(null)}>
                          Cancel
                        </button>
                      </form>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      ) : null}
        </div>

        <RecordActionPanel
          record={selectedRecord}
          loading={panelLoading}
          loadError={panelLoadError}
          onClose={closeRecordPanel}
          onMutated={handlePanelMutated}
          returnFocusTo={lastPanelTriggerRef.current}
        />
      </div>
    </div>
  )
}
