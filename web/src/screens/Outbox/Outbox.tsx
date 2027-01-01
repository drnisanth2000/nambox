// GB9 (V2-09, V2-33) + Staging QA (#4, #13):
// Human-readable Outbox Action History Ledger, §11 Approval Queue & Rule Management.
// 3 tabs: Scheduled | Running / Queue | Done / History.
// - Zero raw 64-char hex hashes, machine IDs, or UTC timestamps in human-facing UI.
// - Every row prominently shows plain-English action label, target Email Subject + Sender,
//   ONE concise status badge, and local 12-hour AM/PM time.
// - Scheduled rows support Approve, inline Edit (linked note or revised proposal), and Cancel / Refuse.
// - Queued rows show a 1-line summary, Cancel, and Edit Linked Note (when editable).
// - Every row expands on click to reveal clean human-readable details, note editor, matched rule, and undo.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type {
  ActionParamsByType,
  ActionType,
  FacetChange,
  FirstReleaseActionType,
  Proposal,
  RecordView,
  Registry,
  Rule,
} from '../../api/contract'
import {
  createHttpViewsApi,
  createIntentIdempotencyKey,
  createStandInViewsApi,
  type OutboxLedgerItem,
  type OutboxTab,
  type OutboxViewResponse,
  type ViewsApi,
} from '../../api/views'
import { useApi, useNotifyWrite, useSwrCache, useV2Api, useWriteCount } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ActionParams, facetLabel, formatValue, itemTitle, kindLabel } from '../Approvals/Approvals'
import {
  emailPillStyle,
  RecordActionPanel,
  workspacePillStyle,
  workspacesOfRecord,
} from '../../components/UnifiedRecordPanel'
import { ScreenHeader } from '../../ui/ScreenHeader'
import css from './Outbox.module.css'

type DoneSubFilter = 'all' | 'committed' | 'failed'

export interface OutboxProps {
  initialTab?: OutboxTab
  viewsApi?: ViewsApi
  useHttpViews?: boolean
  refreshTick?: number
}

const ACTION_TITLES: Record<ActionType, string> = {
  'mail.reply': 'Reply',
  'mail.new': 'Send Email',
  'mail.forward': 'Forward Email',
  'mail.archive': 'Archive',
  'mail.label_add': 'Add Label',
  'mail.label_remove': 'Remove Label',
  'mail.mark_read': 'Mark as Read',
  'mail.mark_unread': 'Mark as Unread',
  'mail.save_draft': 'Save Draft',
  'mail.trash': 'Move to Bin',
  'mail.delete_forever': 'Delete Forever',
  'mail.unspam': 'Rescue from Spam',
  'mail.unsubscribe': 'Unsubscribe',
  'mail.trash_batch': 'Move Batch to Bin',
  'mail.untrash_batch': 'Restore Batch from Bin',
  'pdf.file': 'File Document',
  'file.cleanup': 'Clean Up Filed Documents',
  'agent.handoff': 'Hand Off to Agent',
  'zoho.file_deal': 'File Zoho Deal',
  'doc.export_gdrive': 'Export Document to Drive',
  'mcp.capture': 'Save MCP Capture Note',
  'mcp.task': 'Save MCP Task',
  'mcp.reply_draft': 'Save MCP Reply Draft',
  'context.update_diff': 'Update Context Overlay',
  'creator.approve_production': 'Approve Episode Production',
  'creator.publish_episode': 'Publish Episode & Syndicate Blog',
  'browser.open': 'Open Link',
  'email.send': 'Send Email',
  'archive.copy': 'Copy to Archive',
  'trash.move': 'Move to Bin',
}

const OUTGOING_ACTION_TYPES: ReadonlySet<ActionType> = new Set([
  'mail.reply',
  'mail.new',
  'mail.forward',
  'mail.save_draft',
  'email.send',
])

// Matches KNOWN_ACTION_TYPES accepted by generic POST /api/v1/actions in server/src/web/routes.ts
// (excludes mail.unspam and zoho.file_deal, which have dedicated endpoints and return 422 on generic create).
const EDITABLE_ACTION_TYPES: ReadonlySet<ActionType> = new Set([
  'browser.open',
  'email.send',
  'archive.copy',
  'trash.move',
  'mail.reply',
  'mail.new',
  'mail.forward',
  'mail.archive',
  'mail.label_add',
  'mail.label_remove',
  'mail.mark_read',
  'mail.mark_unread',
  'mail.save_draft',
  'mail.trash',
  'mail.delete_forever',
  'mail.trash_batch',
  'mail.untrash_batch',
  'pdf.file',
  'file.cleanup',
  'agent.handoff',
])

const HEX_HASH_RE = /^[0-9a-f]{32,}$/i
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HIDDEN_RECEIPT_KEYS = new Set([
  'hash',
  'sha256',
  'action_hash',
  'content_hash',
  'undoes_action_id',
  'record_id',
  'mail_id',
  'message_id',
])

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function looksLikeMachineId(value: string): boolean {
  const trimmed = value.trim()
  return HEX_HASH_RE.test(trimmed) || UUID_RE.test(trimmed)
}

function actionLabel(actionType: ActionType): string {
  return (
    ACTION_TITLES[actionType] ??
    String(actionType)
      .replace(/[._]/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase())
  )
}

function isHeldMail(mail: RecordView | undefined): boolean {
  if (!mail) return false
  const f = mail.current.fields
  if (typeof f.held === 'string' && f.held.trim()) return true
  const sens = typeof f.sensitivity === 'string' ? f.sensitivity.trim().toLowerCase() : ''
  return sens === 'phi' || sens === 'vault'
}

interface EmailContext {
  subject: string
  partyLabel: 'From' | 'To' | 'Customer' | null
  partyValue: string | null
  extraTag: string | null
}

function resolveEmailContext(
  action: OutboxLedgerItem,
  mailById: ReadonlyMap<string, RecordView>,
): EmailContext {
  const p = action.params
  const mailIds = strList(p.mail_ids)
  const singleMailId =
    str(p.mail_id).trim() ||
    action.about_record_id ||
    (mailIds.length === 1 ? mailIds[0]!.trim() : '')
  const mail = singleMailId ? mailById.get(singleMailId) : undefined
  const linkedSens = action.linked_record?.sensitivity?.trim().toLowerCase() ?? ''
  const held = isHeldMail(mail) || linkedSens === 'phi' || linkedSens === 'vault'

  if (held) {
    return {
      subject: 'Held: possible patient mail',
      partyLabel: null,
      partyValue: null,
      extraTag: null,
    }
  }

  const mailSubject =
    str(mail?.current.fields.title).trim() || str(mail?.current.fields.subject).trim()
  const mailSender =
    str(mail?.current.fields.sender).trim() || str(mail?.current.fields.from).trim()

  const toList = Array.isArray(p.to) ? strList(p.to).join(', ') : str(p.to).trim()
  const paramSubject = str(p.subject).trim() || str(p.subject_preview).trim()
  const paramSender = str(p.sender).trim()
  const linkedTitle = action.linked_record?.title?.trim() ?? ''

  let subject =
    paramSubject ||
    str(p.deal_title).trim() ||
    mailSubject ||
    linkedTitle

  let extraTag: string | null = null

  if (action.action_type === 'pdf.file') {
    const attachName = str(p.attachment_name).trim() || str(p.file_name).trim()
    const folder = str(p.folder).trim()
    if (attachName && subject && !subject.includes(attachName)) {
      subject = `${attachName} — ${subject}`
    } else if (!subject) {
      const name = str(p.file_name).trim() || attachName
      subject = folder && name ? `${folder}/${name}` : name || folder || 'PDF attachment'
    }
    if (folder && !subject.includes(folder)) extraTag = `Folder: ${folder}`
  }

  if (!subject) {
    switch (action.action_type) {
      case 'mail.trash_batch':
      case 'mail.untrash_batch':
        subject = `${mailIds.length} ${mailIds.length === 1 ? 'email' : 'emails'}`
        break
      case 'file.cleanup': {
        const folder = str(p.folder).trim()
        const count = Array.isArray(p.files) ? p.files.length : 0
        subject = folder
          ? `${folder} (${count} ${count === 1 ? 'file' : 'files'})`
          : `${count} ${count === 1 ? 'file' : 'files'}`
        break
      }
      case 'archive.copy':
      case 'trash.move':
        subject = str(p.destination).trim() || 'Selected email'
        break
      case 'browser.open':
        subject = str(p.url).trim() || 'External link'
        break
      default:
        subject = action.rationale.trim() || 'Selected email'
        break
    }
  }

  if (action.action_type === 'mail.label_add' || action.action_type === 'mail.label_remove') {
    const label = str(p.label).trim()
    if (label) extraTag = `Label: ${label}`
  }

  let partyLabel: EmailContext['partyLabel'] = null
  let partyValue: string | null = null

  if (OUTGOING_ACTION_TYPES.has(action.action_type) && toList) {
    partyLabel = 'To'
    partyValue = toList
  } else if (paramSender || mailSender) {
    partyLabel = 'From'
    partyValue = paramSender || mailSender
  } else if (str(p.customer_name).trim()) {
    partyLabel = 'Customer'
    partyValue = str(p.customer_name).trim()
  }

  return { subject, partyLabel, partyValue, extraTag }
}

function formatLocalTime(iso: string | null): string {
  if (!iso) return 'Not yet'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const includeYear = date.getFullYear() !== new Date().getFullYear()
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {}),
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date)
}

function stripHashParams(params: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (k.endsWith('_hash') || k === 'hash' || k === 'sha256') continue
    clean[k] = v
  }
  return clean
}

function formatReceiptEntries(receipt: Record<string, unknown> | null): Array<[string, string]> {
  if (!receipt) return []
  const labels: Record<string, string> = {
    provider: 'Provider',
    response: 'Provider response',
    smtp_response: 'Mail server response',
    copied: 'Files copied',
    destination: 'Destination',
    already_gone: 'Already removed',
    path: 'Saved path',
    receipts: 'Batch summary',
  }

  const out: Array<[string, string]> = []
  for (const [key, value] of Object.entries(receipt)) {
    if (HIDDEN_RECEIPT_KEYS.has(key) || key.endsWith('_hash') || key.endsWith('_id')) continue
    if (value === null || value === undefined) continue

    if (key === 'receipts' && Array.isArray(value)) {
      let committed = 0
      let failed = 0
      let gone = 0
      for (const item of value) {
        if (!item || typeof item !== 'object') continue
        const st = (item as { status?: unknown }).status
        if (st === 'committed') committed += 1
        else if (st === 'failed') failed += 1
        else if (st === 'already_gone') gone += 1
      }
      const parts: string[] = []
      if (committed > 0) parts.push(`${committed} completed`)
      if (failed > 0) parts.push(`${failed} failed`)
      if (gone > 0) parts.push(`${gone} already removed`)
      if (parts.length > 0) out.push([labels[key] ?? 'Batch summary', parts.join(', ')])
      continue
    }

    let formatted = ''
    if (typeof value === 'boolean') formatted = value ? 'Yes' : 'No'
    else if (typeof value === 'number') formatted = String(value)
    else if (typeof value === 'string') {
      if (looksLikeMachineId(value)) continue
      formatted = value.trim()
    } else if (Array.isArray(value)) {
      const safeItems = value
        .filter((v): v is string | number => (typeof v === 'string' && !looksLikeMachineId(v)) || typeof v === 'number')
        .map(String)
      formatted = safeItems.join(', ')
    }
    if (!formatted) continue

    const label = labels[key] ?? key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
    out.push([label, formatted])
  }
  return out
}

function statusOf(action: OutboxLedgerItem, killSwitchOn: boolean): {
  kind: 'committed' | 'failed' | 'queued' | 'refused' | 'expired' | 'superseded' | 'waiting'
  label: string
} {
  if (action.outcome === 'committed') return { kind: 'committed', label: 'Done' }
  if (
    action.outcome === 'failed'
    && typeof action.receipt === 'object'
    && action.receipt !== null
    && (action.receipt as Record<string, unknown>).cancelled_by_owner === true
  ) {
    return { kind: 'refused', label: 'Cancelled' }
  }
  if (action.outcome === 'failed') return { kind: 'failed', label: 'Failed' }
  if (action.state === 'approved') {
    return {
      kind: 'queued',
      label: killSwitchOn ? 'Paused (kill switch)' : 'Queued to run',
    }
  }
  if (action.state === 'refused') return { kind: 'refused', label: 'Refused' }
  if (action.state === 'expired') return { kind: 'expired', label: 'Expired' }
  if (action.state === 'superseded') return { kind: 'superseded', label: 'Superseded' }
  return {
    kind: 'waiting',
    label: killSwitchOn ? 'Paused (kill switch)' : 'Pending approval',
  }
}

function formatOrigin(origin: OutboxLedgerItem['origin'], onBehalfOf: string | null): string {
  if (origin === 'rule') return onBehalfOf ? `Rule "${onBehalfOf}"` : 'Rule'
  if (origin === 'agent') return 'AI suggestion'
  return 'Your request'
}

type UndoSpec<T extends FirstReleaseActionType = FirstReleaseActionType> = {
  actionType: T
  params: ActionParamsByType[T]
  label: string
  rationale: string
}

function buildUndoSpec(action: OutboxLedgerItem): UndoSpec | null {
  const p = action.params

  // #05 & #21: For mail.trash_batch, inspect per-mail committed receipts even on partially failed batches
  // so only mails actually moved to Bin (status === 'committed', excluding failed/already_gone) are restored.
  if (action.action_type === 'mail.trash_batch') {
    if (action.outcome === null) return null
    const rawReceipts = Array.isArray(action.receipt?.receipts)
      ? (action.receipt!.receipts as Array<{ mail_id?: unknown; status?: unknown }>)
      : null
    const committedIds = rawReceipts
      ? rawReceipts
          .filter((r) => r.status === 'committed' && typeof r.mail_id === 'string' && r.mail_id.trim())
          .map((r) => r.mail_id as string)
      : action.outcome === 'committed'
        ? strList(p.mail_ids)
        : []
    if (committedIds.length === 0) return null
    return {
      actionType: 'mail.untrash_batch',
      params: { mail_ids: committedIds, undoes_action_id: action.id },
      label: `Propose Restore Batch (${committedIds.length})`,
      rationale: 'Undo batch move to Bin',
    }
  }

  if (action.outcome !== 'committed') return null
  const mailId = str(p.mail_id).trim() || action.about_record_id || ''
  switch (action.action_type) {
    case 'mail.trash':
      if (!mailId) return null
      return {
        actionType: 'mail.untrash_batch',
        params: { mail_ids: [mailId], undoes_action_id: action.id },
        label: 'Propose Restore from Bin',
        rationale: 'Undo move to Bin',
      }
    case 'mail.label_add': {
      const label = str(p.label).trim()
      if (!mailId || !label) return null
      return {
        actionType: 'mail.label_remove',
        params: { mail_id: mailId, label },
        label: `Propose Remove Label "${label}"`,
        rationale: `Undo adding label "${label}"`,
      }
    }
    case 'mail.label_remove': {
      const label = str(p.label).trim()
      if (!mailId || !label) return null
      return {
        actionType: 'mail.label_add',
        params: { mail_id: mailId, label },
        label: `Propose Re-add Label "${label}"`,
        rationale: `Undo removing label "${label}"`,
      }
    }
    case 'mail.mark_read':
      if (!mailId) return null
      return {
        actionType: 'mail.mark_unread',
        params: { mail_id: mailId },
        label: 'Propose Mark as Unread',
        rationale: 'Undo marking email read',
      }
    case 'mail.mark_unread':
      if (!mailId) return null
      return {
        actionType: 'mail.mark_read',
        params: { mail_id: mailId },
        label: 'Propose Mark as Read',
        rationale: 'Undo marking email unread',
      }
    // #03 & #22: mail.archive is intentionally omitted here because mail.label_add rejects system folder 'INBOX'.
    default:
      return null
  }
}

function resolveLinkedRecordId(action: OutboxLedgerItem): string | null {
  const mailId = str(action.params.mail_id).trim()
  if (mailId) return mailId
  if (action.about_record_id && action.about_record_id.trim()) {
    return action.about_record_id.trim()
  }
  const mailIds = strList(action.params.mail_ids)
  if (mailIds.length === 1 && mailIds[0]!.trim()) {
    return mailIds[0]!.trim()
  }
  return null
}

export function Outbox({
  initialTab,
  viewsApi: viewsApiProp,
  useHttpViews = false,
  refreshTick = 0,
}: OutboxProps = {}) {
  const api = useApi()
  const cache = useSwrCache()
  const writes = useWriteCount()

  const viewsApi = useMemo<ViewsApi>(
    () => viewsApiProp ?? (useHttpViews ? createHttpViewsApi() : createStandInViewsApi(api)),
    [api, useHttpViews, viewsApiProp],
  )

  const [activeTab, setActiveTab] = useState<OutboxTab>(initialTab ?? 'done')
  const userPickedTabRef = useRef<boolean>(Boolean(initialTab))
  const [doneFilter, setDoneFilter] = useState<DoneSubFilter>('all')
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [erasedTick, setErasedTick] = useState(0)

  const [ledger, setLedger] = useState<OutboxViewResponse | null>(null)
  const [ledgerStatus, setLedgerStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [ledgerError, setLedgerError] = useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const selectTab = useCallback((tab: OutboxTab) => {
    userPickedTabRef.current = true
    setActiveTab(tab)
  }, [])

  // R6 + Major #7: Default to Running / Queue only on initial ledger load when active queued items exist
  // and no explicit tab was requested; never yank the user after they click a tab or after initial load settles.
  useEffect(() => {
    if (userPickedTabRef.current || initialTab || !ledger) return
    userPickedTabRef.current = true
    if (ledger.counts.queue > 0 && activeTab !== 'queue') {
      setActiveTab('queue')
    }
  }, [activeTab, initialTab, ledger])

  const [pendingProposals, setPendingProposals] = useState<Proposal[]>([])
  const [proposalsError, setProposalsError] = useState<string | null>(null)
  const [selectedRecord, setSelectedRecord] = useState<RecordView | null>(null)
  const [panelLoading, setPanelLoading] = useState(false)
  const [panelLoadError, setPanelLoadError] = useState<string | null>(null)

  const outboxReqRef = useRef(0)
  const proposalsReqRef = useRef(0)
  const mailResolveReqRef = useRef(0)
  const panelReqRef = useRef(0)
  const lastPanelTriggerRef = useRef<HTMLElement | null>(null)

  const killSwitch = useApiData((a) => a.getKillSwitch(), [refreshTick, writes])
  const rulesState = useApiData((a) => a.listRules(), [refreshTick, writes])
  const registryState = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const [mailById, setMailById] = useState<ReadonlyMap<string, RecordView>>(() => new Map())

  // Qodo #4: Resolve ONLY the unique mail IDs referenced by currently visible Outbox items
  // instead of scanning the entire mailbox via loadAllKindRecords.
  const referencedMailIds = useMemo(() => {
    const ids = new Set<string>()
    for (const item of ledger?.items ?? []) {
      const p = item.params
      const mailIds = strList(p.mail_ids)
      const hasSubject = Boolean(
        str(p.subject).trim() ||
          str(p.subject_preview).trim() ||
          item.linked_record?.title?.trim(),
      )
      const hasParty = Boolean(
        str(p.sender).trim() ||
          (Array.isArray(p.to) ? strList(p.to).length > 0 : Boolean(str(p.to).trim())),
      )
      const needsLookup = item.state === 'pending' || !hasSubject || !hasParty
      if (!needsLookup) continue

      const singleId = str(p.mail_id).trim()
      if (singleId) ids.add(singleId)
      if (item.about_record_id && item.about_record_id.trim()) ids.add(item.about_record_id.trim())
      if (item.state === 'pending') {
        for (const mid of mailIds) {
          if (mid.trim()) ids.add(mid.trim())
        }
      } else if (mailIds.length === 1 && mailIds[0]!.trim()) {
        ids.add(mailIds[0]!.trim())
      }
    }
    return Array.from(ids).sort()
  }, [ledger?.items])

  const referencedMailKey = referencedMailIds.join('|')

  useEffect(() => {
    if (referencedMailIds.length === 0) {
      setMailById(new Map())
      return
    }
    const reqId = ++mailResolveReqRef.current
    void Promise.allSettled(referencedMailIds.map((id) => api.getRecord(id))).then((results) => {
      if (reqId !== mailResolveReqRef.current) return
      const next = new Map<string, RecordView>()
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value) {
          next.set(res.value.id, res.value)
        }
      }
      setMailById(next)
    })
  }, [api, referencedMailKey, refreshTick, writes, erasedTick])

  useEffect(() => {
    if (initialTab) {
      userPickedTabRef.current = true
      setActiveTab(initialTab)
    }
  }, [initialTab])

  // #19 (CWE-459): Immediately clear mounted React state on record erasure or session invalidation.
  useEffect(() => {
    const clearLocal = (reload: boolean) => {
      outboxReqRef.current += 1
      proposalsReqRef.current += 1
      mailResolveReqRef.current += 1
      panelReqRef.current += 1
      setLedger(null)
      setPendingProposals([])
      setMailById(new Map())
      setExpandedIds({})
      setLoadMoreError(null)
      setLoadingMore(false)
      setSelectedRecord(null)
      setPanelLoading(false)
      setPanelLoadError(null)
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

  const loadOutbox = useCallback(async () => {
    const reqId = ++outboxReqRef.current
    setLoadingMore(false)
    setLedgerStatus('loading')
    setLedgerError(null)
    setLoadMoreError(null)
    try {
      const data = await viewsApi.getOutbox({ tab: activeTab })
      if (reqId !== outboxReqRef.current) return
      setLedger(data)
      setLedgerStatus('ready')
    } catch (err) {
      if (reqId !== outboxReqRef.current) return
      setLedgerError(err instanceof Error ? err.message : 'Could not load the outbox and receipts.')
      setLedgerStatus('error')
    }
  }, [activeTab, viewsApi])

  const loadPendingProposals = useCallback(async () => {
    const reqId = ++proposalsReqRef.current
    setProposalsError(null)
    try {
      const items = await api.listProposals({ include: 'waiting' })
      if (reqId !== proposalsReqRef.current) return
      setPendingProposals(items.filter((p) => p.state === 'pending'))
    } catch (err) {
      if (reqId !== proposalsReqRef.current) return
      setProposalsError(err instanceof Error ? err.message : 'Could not load pending record proposals.')
    }
  }, [api])

  useEffect(() => {
    void loadOutbox()
  }, [loadOutbox, refreshTick, writes, erasedTick])

  useEffect(() => {
    void loadPendingProposals()
  }, [loadPendingProposals, refreshTick, writes, erasedTick])

  const handleLoadMore = useCallback(async () => {
    if (ledgerStatus === 'loading' || !ledger?.next_cursor) return
    const reqId = ++outboxReqRef.current
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      const next = await viewsApi.getOutbox({ tab: activeTab, cursor: ledger.next_cursor })
      if (reqId !== outboxReqRef.current) return
      setLedger((prev) => {
        if (!prev) return next
        const seen = new Set(prev.items.map((i) => i.id))
        return {
          ...next,
          items: [...prev.items, ...next.items.filter((i) => !seen.has(i.id))],
        }
      })
    } catch (err) {
      if (reqId !== outboxReqRef.current) return
      setLoadMoreError(err instanceof Error ? err.message : 'Could not load more outbox items.')
    } finally {
      if (reqId === outboxReqRef.current) {
        setLoadingMore(false)
      }
    }
  }, [activeTab, ledger, ledgerStatus, viewsApi])

  const toggleExpanded = useCallback((id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])

  const expandRow = useCallback((id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: true }))
  }, [])

  const refreshAll = useCallback(async () => {
    cache.invalidate('mybox:everything')
    cache.invalidate('outbox:mail:preview')
    await Promise.all([loadOutbox(), loadPendingProposals()])
    rulesState.reload()
  }, [cache, loadOutbox, loadPendingProposals, rulesState])

  const openActionPanelForRecord = useCallback(async (recordId: string, trigger?: HTMLElement | null) => {
    if (trigger) lastPanelTriggerRef.current = trigger
    const cached = mailById.get(recordId)
    if (cached) {
      panelReqRef.current += 1
      setSelectedRecord(cached)
      setPanelLoading(false)
      setPanelLoadError(null)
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
      setPanelLoadError(err instanceof Error ? err.message : 'Could not load linked record.')
    } finally {
      if (reqId === panelReqRef.current) {
        setPanelLoading(false)
      }
    }
  }, [api, mailById])

  const closeActionPanel = useCallback(() => {
    panelReqRef.current += 1
    setSelectedRecord(null)
    setPanelLoading(false)
    setPanelLoadError(null)
  }, [])

  const handlePanelMutated = useCallback(async () => {
    const startReqId = panelReqRef.current
    const targetId = selectedRecord?.id ?? null
    await refreshAll()
    if (targetId && panelReqRef.current === startReqId) {
      try {
        const refreshed = await api.getRecord(targetId)
        if (panelReqRef.current !== startReqId) return
        setSelectedRecord(refreshed)
      } catch {
        // Ignore if record was erased
      }
    }
  }, [api, refreshAll, selectedRecord])

  const panelOpen = Boolean(selectedRecord || panelLoading || panelLoadError)

  const killSwitchOn = killSwitch.data?.on === true
  const counts = ledger?.counts ?? { scheduled: 0, queue: 0, done: 0, total: 0 }
  const scheduledTotal = counts.scheduled + pendingProposals.length
  const rawItems = ledger?.items ?? []
  const shown =
    activeTab === 'done'
      ? doneFilter === 'committed'
        ? rawItems.filter((i) => i.outcome === 'committed')
        : doneFilter === 'failed'
          ? rawItems.filter((i) => i.outcome === 'failed')
          : rawItems
      : rawItems

  const rules = rulesState.data ?? []

  // CodeRabbit #9: Protect prerequisite proposals referenced by another action's params.after_action_id.
  const dependentPrerequisiteIds = useMemo(() => {
    const deps = new Set<string>()
    for (const item of rawItems) {
      const afterId = str(item.params.after_action_id).trim()
      if (afterId) deps.add(afterId)
    }
    return deps
  }, [rawItems])

  return (
    <div className={css.page}>
      <ScreenHeader
        eyebrow="OUTBOX"
        title="Outbox"
        right={<span className={css.pill}>Action History &amp; Approvals · Nothing leaves without you</span>}
      />

      <div className={css.tabBar}>
        <div role="tablist" aria-label="Outbox tabs" className={css.tabs}>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'scheduled'}
            className={css.tab}
            onClick={() => selectTab('scheduled')}
          >
            Scheduled · {scheduledTotal}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'queue'}
            className={css.tab}
            onClick={() => selectTab('queue')}
          >
            Running / Queue · {counts.queue}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'done'}
            className={css.tab}
            onClick={() => selectTab('done')}
          >
            Done / History · {counts.done}
          </button>
        </div>

        {activeTab === 'done' ? (
          <div className={css.filters} role="group" aria-label="History filters">
            <button
              type="button"
              className={css.filter}
              aria-pressed={doneFilter === 'all'}
              onClick={() => setDoneFilter('all')}
            >
              All
            </button>
            <button
              type="button"
              className={css.filter}
              aria-pressed={doneFilter === 'committed'}
              onClick={() => setDoneFilter('committed')}
            >
              Done
            </button>
            <button
              type="button"
              className={css.filter}
              aria-pressed={doneFilter === 'failed'}
              onClick={() => setDoneFilter('failed')}
            >
              Failed
            </button>
          </div>
        ) : null}
      </div>

      <div className={`${css.splitLayout} ${panelOpen ? css.splitLayoutWithPanel : ''}`}>
        <div className={css.splitMain}>
      {ledgerStatus === 'error' ? (
        <div role="alert" className={css.errorBox} data-testid="outbox-error">
          <span>{ledgerError ?? 'Could not load the outbox and receipts.'}</span>
          <button type="button" className={css.btn} onClick={() => void loadOutbox()}>
            Retry
          </button>
        </div>
      ) : null}

      {loadMoreError ? (
        <div role="alert" className={css.errorBox} data-testid="outbox-load-more-error">
          <span>{loadMoreError}</span>
          <button type="button" className={css.btn} onClick={() => void handleLoadMore()}>
            Retry
          </button>
        </div>
      ) : null}

      {activeTab === 'scheduled' && proposalsError ? (
        <div role="alert" className={css.errorBox} data-testid="outbox-proposals-error">
          <span>{proposalsError}</span>
          <button type="button" className={css.btn} onClick={() => void loadPendingProposals()}>
            Retry
          </button>
        </div>
      ) : null}

      {activeTab === 'scheduled' && pendingProposals.length > 0 ? (
        <section aria-label="Pending record proposals" className={css.list} data-testid="outbox-pending-proposals">
          {pendingProposals.map((proposal) => (
            <PendingRecordProposalCard
              key={proposal.id}
              proposal={proposal}
              registry={registryState.data}
              onDecided={refreshAll}
            />
          ))}
        </section>
      ) : null}

      {ledgerStatus === 'ready' && shown.length === 0 && (activeTab !== 'scheduled' || pendingProposals.length === 0) ? (
        <p className={css.note}>Nothing in this view yet.</p>
      ) : null}

      <div className={css.list} aria-label="Outbox items">
        {shown.map((action) => (
          <OutboxRowCard
            key={action.id}
            action={action}
            killSwitchOn={killSwitchOn}
            hasDependentAction={dependentPrerequisiteIds.has(action.id)}
            expanded={Boolean(expandedIds[action.id])}
            onToggle={() => toggleExpanded(action.id)}
            onExpand={() => expandRow(action.id)}
            rules={rules}
            mailById={mailById}
            onOpenActionPanel={(recordId, trigger) => void openActionPanelForRecord(recordId, trigger)}
            onMutated={refreshAll}
          />
        ))}
      </div>

      {ledger?.next_cursor ? (
        <div>
          <button
            type="button"
            className={css.btn}
            disabled={ledgerStatus === 'loading' || loadingMore}
            onClick={() => void handleLoadMore()}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        </div>
      ) : null}

      {/* #18: Dedicated Rules & Automation section so all rules stay manageable even with zero action history. */}
      <RulesManagementSection
        rules={rules}
        status={rulesState.status}
        onRetry={rulesState.reload}
        onMutated={refreshAll}
      />
        </div>

        <RecordActionPanel
          record={selectedRecord}
          loading={panelLoading}
          loadError={panelLoadError}
          onClose={closeActionPanel}
          onMutated={handlePanelMutated}
          returnFocusTo={lastPanelTriggerRef.current}
        />
      </div>
    </div>
  )
}

function RuleEditorRow({
  rule,
  busy,
  onToggle,
  onSaveSubject,
}: {
  rule: Rule
  busy: boolean
  onToggle: (rule: Rule) => Promise<void>
  onSaveSubject: (rule: Rule, subjectDraft: string) => Promise<boolean>
}) {
  const [editing, setEditing] = useState(false)
  const [subjectDraft, setSubjectDraft] = useState(rule.when.subject_has ?? '')

  useEffect(() => {
    setSubjectDraft(rule.when.subject_has ?? '')
  }, [rule.when.subject_has])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const ok = await onSaveSubject(rule, subjectDraft)
    if (ok) setEditing(false)
  }

  return (
    <div className={css.ruleRow} data-testid={`outbox-rule-${rule.id}`}>
      <span>
        <strong>{rule.name}</strong> ({rule.source === 'learned' ? 'Learned' : 'Your rule'} ·{' '}
        {rule.enabled ? 'Active' : 'Paused'})
        {rule.when.subject_has ? ` · subject contains "${rule.when.subject_has}"` : ''}
      </span>
      <div className={css.headActions}>
        <button type="button" className={css.btn} disabled={busy} onClick={() => void onToggle(rule)}>
          {rule.enabled ? 'Pause Rule' : 'Resume Rule'}
        </button>
        <button
          type="button"
          className={css.btn}
          disabled={busy}
          onClick={() => {
            setEditing((v) => !v)
            setSubjectDraft(rule.when.subject_has ?? '')
          }}
        >
          Tweak Rule
        </button>
      </div>
      {editing ? (
        <form className={css.inlineForm} onSubmit={(e) => void handleSubmit(e)}>
          <input
            type="text"
            className={css.input}
            aria-label={`Subject match for ${rule.name}`}
            value={subjectDraft}
            onChange={(e) => setSubjectDraft(e.target.value)}
            placeholder="Subject contains… (leave empty to clear)"
          />
          <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}>
            Save Rule
          </button>
        </form>
      ) : null}
    </div>
  )
}

function buildNextRuleWhen(rule: Rule, subjectDraft: string): Rule['when'] {
  // #02 & #24: Explicitly omit subject_has when cleared so the old filter is removed instead of retained.
  const { subject_has: _removed, ...restWhen } = rule.when
  const trimmed = subjectDraft.trim()
  return trimmed ? { ...restWhen, subject_has: trimmed } : restWhen
}

function RulesManagementSection({
  rules,
  status,
  onRetry,
  onMutated,
}: {
  rules: readonly Rule[]
  status: 'loading' | 'ready' | 'error'
  onRetry: () => void
  onMutated: () => Promise<void>
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleToggle = async (rule: Rule) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await api.editRule(
        rule.id,
        { enabled: !rule.enabled },
        createIntentIdempotencyKey(`outbox-rules-toggle-${rule.id}`),
      )
      setNotice(updated.enabled ? `Resumed rule "${updated.name}".` : `Paused rule "${updated.name}".`)
      await onMutated()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update rule.')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveSubject = async (rule: Rule, subjectDraft: string): Promise<boolean> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const updated = await api.editRule(
        rule.id,
        { when: buildNextRuleWhen(rule, subjectDraft) },
        createIntentIdempotencyKey(`outbox-rules-tweak-${rule.id}`),
      )
      setNotice(`Updated rule "${updated.name}".`)
      await onMutated()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update rule.')
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className={css.drawerSection}
      aria-label="Rules and Automation"
      data-testid="outbox-rules-management"
    >
      <h2 className={css.drawerTitle}>Rules &amp; Automation ({rules.length})</h2>
      {status === 'error' ? (
        <div role="alert" className={css.errorBox}>
          <span>Could not load rules.</span>
          <button type="button" className={css.btn} onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : rules.length === 0 ? (
        <p className={css.footerNote}>No rules configured yet.</p>
      ) : (
        <>
          {error ? (
            <div role="alert" className={css.failureBox}>
              {error}
            </div>
          ) : null}
          {notice ? (
            <div role="status" className={css.statusBox}>
              {notice}
            </div>
          ) : null}
          {rules.map((rule) => (
            <RuleEditorRow
              key={rule.id}
              rule={rule}
              busy={busy}
              onToggle={handleToggle}
              onSaveSubject={handleSaveSubject}
            />
          ))}
        </>
      )}
    </section>
  )
}

function PendingRecordProposalCard({
  proposal,
  registry,
  onDecided,
}: {
  proposal: Proposal
  registry: Registry | undefined
  onDecided: () => Promise<void>
}) {
  const api = useApi()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const facets = registry?.facets ?? []
  // Hashes are passed internally to §11 approveProposal, never displayed as raw hex in UI.
  const hashes = proposal.items.map((i) => i.content_hash)

  const handleApprove = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.approveProposal(
        proposal.id,
        hashes,
        createIntentIdempotencyKey(`outbox-approve-proposal-${proposal.id}`),
      )
      await onDecided()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not approve record proposal.')
    } finally {
      setBusy(false)
    }
  }

  const handleRefuse = async () => {
    setBusy(true)
    setError(null)
    try {
      await api.refuseProposal(
        proposal.id,
        'not_wanted',
        '',
        createIntentIdempotencyKey(`outbox-refuse-proposal-${proposal.id}`),
      )
      await onDecided()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not refuse record proposal.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className={css.card} data-testid={`outbox-proposal-${proposal.id}`}>
      <div className={css.cardHead}>
        <div className={css.cardTitleGroup}>
          <div className={css.titleLine}>
            <span className={css.actionPill}>Record Update</span>
            <h2 className={css.cardTitle}>
              {proposal.rationale || `Update ${proposal.items.length} ${proposal.items.length === 1 ? 'record' : 'records'}`}
            </h2>
          </div>
          <div className={css.metaLine}>
            <span>
              {proposal.origin === 'rule'
                ? 'From a rule'
                : proposal.origin === 'agent'
                  ? 'AI suggestion'
                  : 'Your edit'}
            </span>
            <span className={css.metaDot} aria-hidden="true">·</span>
            <span>{formatLocalTime(proposal.created_at)}</span>
          </div>
        </div>
        <span className={`${css.badge} ${css.badgeWarn}`}>Pending approval</span>
      </div>

      <div className={css.cardBody}>
        {/* #23: Show each item's record title, kind, and full old -> new values before Approve. */}
        {proposal.items.map((item) => (
          <div key={item.record_id} className={css.drawerSection} data-testid={`outbox-proposal-item-${item.record_id}`}>
            <div className={css.ruleRow}>
              <strong>{itemTitle(item, registry)}</strong>
              <span className={css.badge}>{kindLabel(item.kind, registry)}</span>
            </div>
            <dl className={css.rows}>
              {item.changes.map((c: FacetChange) => (
                <div key={c.facet} style={{ display: 'contents' }}>
                  <dt>{facetLabel(c.facet, facets)}</dt>
                  <dd>
                    {formatValue(c.old)} → <strong>{formatValue(c.new)}</strong>
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        ))}

        {error ? (
          <div role="alert" className={css.failureBox}>
            {error}
          </div>
        ) : null}

        <div className={css.headActions}>
          <button
            type="button"
            className={`${css.btn} ${css.btnPrimary}`}
            disabled={busy}
            data-testid={`outbox-approve-proposal-${proposal.id}`}
            onClick={() => void handleApprove()}
          >
            {busy ? 'Working…' : proposal.items.length > 1 ? `Approve all ${proposal.items.length}` : 'Approve'}
          </button>
          <button
            type="button"
            className={css.btn}
            disabled={busy}
            data-testid={`outbox-refuse-proposal-${proposal.id}`}
            onClick={() => void handleRefuse()}
          >
            Cancel / Refuse
          </button>
        </div>
      </div>
    </article>
  )
}

function OutboxRowCard({
  action,
  killSwitchOn,
  hasDependentAction,
  expanded,
  onToggle,
  onExpand,
  rules,
  mailById,
  onOpenActionPanel,
  onMutated,
}: {
  action: OutboxLedgerItem
  killSwitchOn: boolean
  hasDependentAction: boolean
  expanded: boolean
  onToggle: () => void
  onExpand: () => void
  rules: readonly Rule[]
  mailById: ReadonlyMap<string, RecordView>
  onOpenActionPanel: (recordId: string, trigger?: HTMLElement | null) => void
  onMutated: () => Promise<void>
}) {
  const api = useApi()
  const status = statusOf(action, killSwitchOn)
  const label = actionLabel(action.action_type)
  const emailCtx = useMemo(() => resolveEmailContext(action, mailById), [action, mailById])
  const displayAction = useMemo(
    () => ({ ...action, params: stripHashParams(action.params) }),
    [action],
  )

  const [summaryDraft, setSummaryDraft] = useState(action.linked_record?.kept_summary ?? '')
  const [editingProposal, setEditingProposal] = useState(false)
  const [rationaleDraft, setRationaleDraft] = useState(action.rationale)
  const [subjectDraft, setSubjectDraft] = useState(str(action.params.subject))
  const [bodyDraft, setBodyDraft] = useState(str(action.params.body))
  const [busy, setBusy] = useState(false)
  const [pendingRetryOldRefusal, setPendingRetryOldRefusal] = useState(false)
  const [rowNotice, setRowNotice] = useState<string | null>(null)
  const [rowError, setRowError] = useState<string | null>(null)
  const revisionStateRef = useRef<{
    createdId: string | null
    createKey: string
    refuseKey: string
  } | null>(null)

  useEffect(() => {
    setSummaryDraft(action.linked_record?.kept_summary ?? '')
  }, [action.linked_record?.kept_summary, action.linked_record?.version_id])

  const paramSubject = str(action.params.subject)
  const paramBody = str(action.params.body)
  useEffect(() => {
    if (editingProposal) return
    setRationaleDraft(action.rationale)
    setSubjectDraft(paramSubject)
    setBodyDraft(paramBody)
  }, [action.id, action.action_hash, action.rationale, paramSubject, paramBody, editingProposal])

  const receiptEntries = useMemo(() => formatReceiptEntries(action.receipt), [action.receipt])

  // #06: Only bind an action row to a rule when on_behalf_of actually matches by id or name.
  const matchingRules = useMemo(() => {
    const ref = action.on_behalf_of?.trim()
    if (!ref || rules.length === 0) return []
    const lower = ref.toLowerCase()
    return rules.filter((r) => r.id === ref || r.name.toLowerCase() === lower)
  }, [action.on_behalf_of, rules])

  const undoSpec = useMemo(() => buildUndoSpec(action), [action])
  const isOutgoing = OUTGOING_ACTION_TYPES.has(action.action_type)
  const canEditProposal =
    action.state === 'pending' &&
    EDITABLE_ACTION_TYPES.has(action.action_type) &&
    !hasDependentAction

  const cardClass =
    status.kind === 'committed'
      ? `${css.card} ${css.cardCommitted}`
      : status.kind === 'failed'
        ? `${css.card} ${css.cardFailed}`
        : status.kind === 'queued'
          ? `${css.card} ${css.cardQueued}`
          : css.card

  const badgeClass =
    status.kind === 'committed'
      ? `${css.badge} ${css.badgeOk}`
      : status.kind === 'failed' || status.kind === 'refused'
        ? `${css.badge} ${css.badgeDanger}`
        : status.kind === 'waiting' || status.kind === 'queued'
          ? `${css.badge} ${css.badgeWarn}`
          : css.badge

  const when = action.decided_at ?? action.created_at
  const formattedWhen = formatLocalTime(when)

  const handleApproveAction = async () => {
    if (killSwitchOn) return
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      await api.approveAction(
        action.id,
        action.action_hash,
        createIntentIdempotencyKey(`outbox-approve-action-${action.id}`),
      )
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not approve action.')
    } finally {
      setBusy(false)
    }
  }

  const handleRefuseAction = async () => {
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      await api.refuseAction(
        action.id,
        'not_wanted',
        '',
        createIntentIdempotencyKey(`outbox-refuse-action-${action.id}`),
      )
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not cancel action.')
    } finally {
      setBusy(false)
    }
  }

  const v2Api = useV2Api()
  const notifyWrite = useNotifyWrite()
  const handleCancelQueuedAction = async () => {
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      if (typeof v2Api.cancelAction === 'function') {
        await v2Api.cancelAction(
          action.id,
          'Cancelled from Outbox',
          createIntentIdempotencyKey(`outbox-cancel-action-${action.id}`),
        )
        notifyWrite()
      } else {
        await api.refuseAction(
          action.id,
          'not_wanted',
          'Cancelled from Outbox',
          createIntentIdempotencyKey(`outbox-cancel-action-${action.id}`),
        )
      }
      setRowNotice('Cancelled and removed from queue.')
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not cancel queued action.')
    } finally {
      setBusy(false)
    }
  }

  const resetRevisionIfNotCreated = () => {
    if (revisionStateRef.current && !revisionStateRef.current.createdId) {
      revisionStateRef.current = null
    }
  }

  const handleCloseEditProposal = () => {
    if (revisionStateRef.current && !revisionStateRef.current.createdId) {
      revisionStateRef.current = null
    }
    setEditingProposal(false)
  }

  const handleSaveRevisedProposal = async (e: FormEvent) => {
    e.preventDefault()
    if (!canEditProposal) return

    const alreadyCreated = Boolean(revisionStateRef.current?.createdId)
    const requiresSubjectAndBody = action.action_type === 'mail.new' || action.action_type === 'mail.reply'
    if (!alreadyCreated && requiresSubjectAndBody) {
      if (!subjectDraft.trim()) {
        setRowError('Subject cannot be empty.')
        return
      }
      if (!bodyDraft.trim()) {
        setRowError('Message body cannot be empty.')
        return
      }
    }

    const nextRationale = rationaleDraft.trim() || action.rationale
    const nextParams: Record<string, unknown> = { ...action.params }
    if (isOutgoing) {
      if (subjectDraft.trim()) nextParams.subject = subjectDraft.trim()
      if (bodyDraft.length > 0) nextParams.body = bodyDraft
    }
    if (!revisionStateRef.current) {
      revisionStateRef.current = {
        createdId: null,
        createKey: createIntentIdempotencyKey(`outbox-revise-create-${action.id}`),
        refuseKey: createIntentIdempotencyKey(`outbox-revise-refuse-${action.id}`),
      }
    }
    const rev = revisionStateRef.current
    let createdInThisAttempt = false

    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      if (!rev.createdId) {
        const created = await api.createActionProposal(
          action.action_type as FirstReleaseActionType,
          nextParams as never,
          nextRationale,
          action.about_record_id,
          rev.createKey,
        )
        rev.createdId = created.id
        createdInThisAttempt = true
      }
      await api.refuseAction(
        action.id,
        'not_now',
        'Replaced by edited proposal',
        rev.refuseKey,
      )
      revisionStateRef.current = null
      setPendingRetryOldRefusal(false)
      setEditingProposal(false)
      setRowNotice('Saved updated proposal — awaiting your approval.')
      await onMutated()
    } catch (err) {
      if (rev.createdId) {
        setPendingRetryOldRefusal(true)
        const reason = err instanceof Error ? err.message : 'network error'
        setRowError(
          `Updated proposal was created, but retiring the previous proposal failed (${reason}). Click "Retry removing old proposal" to finish.`,
        )
        if (createdInThisAttempt) {
          await onMutated()
        }
      } else {
        setRowError(err instanceof Error ? err.message : 'Could not save edited proposal.')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleSaveSummary = async (e: FormEvent) => {
    e.preventDefault()
    const rec = action.linked_record
    if (!rec || !rec.can_edit) return
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      const nextVer = await api.editRecord(
        rec.id,
        rec.version_id,
        rec.content_hash,
        { set: { kept_summary: summaryDraft.trim() } },
        createIntentIdempotencyKey(`outbox-summary-${rec.id}`),
      )
      setRowNotice(`Saved note (v${nextVer.seq}) — updated across Outbox, MyBox & search.`)
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not save note.')
    } finally {
      setBusy(false)
    }
  }

  const handleToggleRule = async (rule: Rule) => {
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      const updated = await api.editRule(
        rule.id,
        { enabled: !rule.enabled },
        createIntentIdempotencyKey(`outbox-rule-toggle-${rule.id}`),
      )
      setRowNotice(
        updated.enabled
          ? `Resumed rule "${updated.name}".`
          : `Paused rule "${updated.name}" for future messages.`,
      )
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not update rule.')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveRuleTweak = async (rule: Rule, nextSubject: string): Promise<boolean> => {
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      const updated = await api.editRule(
        rule.id,
        { when: buildNextRuleWhen(rule, nextSubject) },
        createIntentIdempotencyKey(`outbox-rule-tweak-${rule.id}`),
      )
      setRowNotice(`Updated rule "${updated.name}".`)
      await onMutated()
      return true
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not tweak rule.')
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleProposeUndo = async () => {
    if (!undoSpec) return
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      await api.createActionProposal(
        undoSpec.actionType,
        undoSpec.params as never,
        undoSpec.rationale,
        action.about_record_id,
        createIntentIdempotencyKey(`outbox-undo-${action.id}`),
      )
      // Never claim "Restored" when only proposed: undo is approval-gated per §11.
      setRowNotice('Undo proposed — awaiting your approval in Scheduled.')
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not propose undo.')
    } finally {
      setBusy(false)
    }
  }

  const linkedRecordId = resolveLinkedRecordId(action)
  const linkedMail = linkedRecordId ? mailById.get(linkedRecordId) : undefined
  const linkedHeld =
    isHeldMail(linkedMail)
    || action.linked_record?.sensitivity?.trim().toLowerCase() === 'phi'
    || action.linked_record?.sensitivity?.trim().toLowerCase() === 'vault'
  const rowWorkspaces = useMemo(() => {
    if (linkedHeld) return []
    const wsFromMail = linkedMail ? workspacesOfRecord(linkedMail) : []
    const wsParam = str(action.params.workspace).trim()
    if (wsParam && !wsFromMail.some((w) => w.toLowerCase() === wsParam.toLowerCase())) {
      return [wsParam, ...wsFromMail]
    }
    return wsFromMail
  }, [action.params.workspace, linkedHeld, linkedMail])
  const isMailAction = action.action_type.startsWith('mail.') || action.action_type === 'email.send'

  const queuedSummary = emailCtx.partyValue
    ? `Will ${label.toLowerCase()} "${emailCtx.subject}" (${emailCtx.partyLabel}: ${emailCtx.partyValue}).`
    : `Will ${label.toLowerCase()} "${emailCtx.subject}".`

  return (
    <article className={cardClass} data-testid={`outbox-item-${action.id}`} data-outcome={status.kind}>
      <div
        className={css.cardHead}
        onClick={onToggle}
      >
        <div className={css.cardTitleGroup}>
          <div className={css.titleLine}>
            <span
              className={css.actionPill}
              style={isMailAction ? emailPillStyle() : undefined}
            >
              {label}
            </span>
            {rowWorkspaces.slice(0, 2).map((ws) => (
              <span key={ws} className={css.wsPill} style={workspacePillStyle(ws)}>
                {ws}
              </span>
            ))}
            <h2 className={css.cardTitle}>{emailCtx.subject}</h2>
          </div>
          <div className={css.metaLine}>
            {emailCtx.partyLabel && emailCtx.partyValue ? (
              <>
                <span className={css.partyText}>
                  {emailCtx.partyLabel}: <strong>{emailCtx.partyValue}</strong>
                </span>
                <span className={css.metaDot} aria-hidden="true">·</span>
              </>
            ) : null}
            {emailCtx.extraTag ? (
              <>
                <span>{emailCtx.extraTag}</span>
                <span className={css.metaDot} aria-hidden="true">·</span>
              </>
            ) : null}
            <span>{formatOrigin(action.origin, action.on_behalf_of)}</span>
            <span className={css.metaDot} aria-hidden="true">·</span>
            <time dateTime={when ?? undefined}>{formattedWhen}</time>
          </div>
        </div>
        <div className={css.headActions} onClick={(e) => e.stopPropagation()}>
          <span className={badgeClass} data-testid={`outbox-status-badge-${action.id}`}>
            {status.label}
          </span>
          {linkedRecordId ? (
            <button
              type="button"
              className={css.btn}
              data-testid={`outbox-open-panel-${action.id}`}
              onClick={(e) => onOpenActionPanel(linkedRecordId, e.currentTarget)}
            >
              Open Action Panel
            </button>
          ) : null}
          <button
            type="button"
            className={css.btn}
            aria-expanded={expanded}
            data-testid={`outbox-expand-${action.id}`}
            onClick={onToggle}
          >
            {expanded ? 'Hide details' : 'Details'}
          </button>
        </div>
      </div>

      <div className={css.cardBody}>
        {status.kind === 'queued' ? (
          <p className={css.queuedSummary} data-testid={`outbox-queued-summary-${action.id}`}>
            {queuedSummary}
          </p>
        ) : action.rationale && action.rationale.trim() !== emailCtx.subject ? (
          <p className={css.rationale}>{action.rationale}</p>
        ) : null}

        {action.linked_record?.kept_summary ? (
          <p className={css.keptSummaryLine} data-testid={`outbox-summary-${action.id}`}>
            <strong>Note:</strong> {action.linked_record.kept_summary}
          </p>
        ) : null}

        {status.kind === 'failed' ? (
          <div role="alert" className={css.failureBox} data-testid="failed-receipt-notice">
            <strong>Failed</strong>
            {action.failure_reason
              ? `: ${action.failure_reason}.`
              : ': the outside provider did not accept this action.'}{' '}
            Nothing retries itself.
          </div>
        ) : null}

        {/* #25: Render complete external action parameters (with hashes stripped) before Approve. */}
        {action.state === 'pending' ? (
          <div className={css.drawerSection} data-testid={`outbox-action-preview-${action.id}`}>
            <ActionParams action={displayAction} mailById={mailById} />
          </div>
        ) : null}

        {rowError ? (
          <div role="alert" className={css.failureBox}>
            {rowError}
          </div>
        ) : null}
        {rowNotice ? (
          <div role="status" className={css.statusBox} data-testid={`outbox-notice-${action.id}`}>
            {rowNotice}
          </div>
        ) : null}

        {action.state === 'pending' ? (
          <div className={css.headActions} data-testid={`outbox-decision-bar-${action.id}`}>
            <button
              type="button"
              className={`${css.btn} ${css.btnPrimary}`}
              disabled={busy || killSwitchOn}
              title={killSwitchOn ? 'Kill switch is on — outside actions are paused' : undefined}
              data-testid={`outbox-approve-action-${action.id}`}
              onClick={() => void handleApproveAction()}
            >
              {killSwitchOn ? 'Approve (kill switch on)' : busy ? 'Approving…' : 'Approve'}
            </button>
            {canEditProposal ? (
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                data-testid={`outbox-edit-action-${action.id}`}
                onClick={() => {
                  if (editingProposal) {
                    handleCloseEditProposal()
                  } else {
                    setEditingProposal(true)
                  }
                }}
              >
                {editingProposal ? 'Close Edit' : 'Edit'}
              </button>
            ) : null}
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              data-testid={`outbox-refuse-action-${action.id}`}
              onClick={() => void handleRefuseAction()}
            >
              Cancel / Refuse
            </button>
          </div>
        ) : null}

        {status.kind === 'queued' ? (
          <div className={css.headActions} data-testid={`outbox-queue-actions-${action.id}`}>
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              data-testid={`outbox-cancel-queued-${action.id}`}
              onClick={() => void handleCancelQueuedAction()}
            >
              {busy ? 'Cancelling…' : 'Cancel / Delete'}
            </button>
            {action.linked_record?.can_edit ? (
              <button
                type="button"
                className={css.btn}
                disabled={busy}
                data-testid={`outbox-edit-note-${action.id}`}
                onClick={onExpand}
              >
                Edit Linked Note
              </button>
            ) : null}
          </div>
        ) : null}

        {canEditProposal && editingProposal ? (
          <form
            className={css.drawerSection}
            data-testid={`outbox-edit-form-${action.id}`}
            onSubmit={(e) => void handleSaveRevisedProposal(e)}
          >
            <h3 className={css.drawerTitle}>Edit Proposal Before Approval</h3>
            <label className={css.fieldLabel}>
              <span>Reason / summary</span>
              <input
                type="text"
                className={css.input}
                aria-label="Edit proposal rationale"
                value={rationaleDraft}
                disabled={busy || pendingRetryOldRefusal}
                onChange={(e) => {
                  resetRevisionIfNotCreated()
                  setRationaleDraft(e.target.value)
                }}
                placeholder="Describe why this action should run…"
              />
            </label>
            {isOutgoing ? (
              <>
                <label className={css.fieldLabel}>
                  <span>Subject</span>
                  <input
                    type="text"
                    className={css.input}
                    aria-label="Edit draft subject"
                    value={subjectDraft}
                    disabled={busy || pendingRetryOldRefusal}
                    onChange={(e) => {
                      resetRevisionIfNotCreated()
                      setSubjectDraft(e.target.value)
                    }}
                  />
                </label>
                <label className={css.fieldLabel}>
                  <span>Message</span>
                  <textarea
                    className={css.textarea}
                    aria-label="Edit draft message"
                    rows={3}
                    value={bodyDraft}
                    disabled={busy || pendingRetryOldRefusal}
                    onChange={(e) => {
                      resetRevisionIfNotCreated()
                      setBodyDraft(e.target.value)
                    }}
                  />
                </label>
              </>
            ) : null}
            <div className={css.headActions}>
              <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}>
                {busy
                  ? 'Saving…'
                  : pendingRetryOldRefusal
                    ? 'Retry removing old proposal'
                    : 'Save Changes'}
              </button>
              <button type="button" className={css.btn} onClick={handleCloseEditProposal}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {expanded ? (
          <div className={css.drawer} data-testid={`outbox-drawer-${action.id}`}>
            <div className={css.drawerSection}>
              <h3 className={css.drawerTitle}>Action Details</h3>
              <dl className={css.rows}>
                <dt>Action</dt>
                <dd>{label}</dd>

                <dt>Email / Target</dt>
                <dd>{emailCtx.subject}</dd>

                {emailCtx.partyLabel && emailCtx.partyValue ? (
                  <>
                    <dt>{emailCtx.partyLabel}</dt>
                    <dd>{emailCtx.partyValue}</dd>
                  </>
                ) : null}

                <dt>Requested by</dt>
                <dd>{formatOrigin(action.origin, action.on_behalf_of)}</dd>

                <dt>{status.kind === 'waiting' ? 'Created' : 'When'}</dt>
                <dd>{formattedWhen}</dd>

                {receiptEntries.map(([rLabel, rValue]) => (
                  <div key={rLabel} style={{ display: 'contents' }}>
                    <dt>{rLabel}</dt>
                    <dd>{rValue}</dd>
                  </div>
                ))}

                {status.kind === 'refused' && action.owner_note ? (
                  <>
                    <dt>Your note</dt>
                    <dd>{action.owner_note}</dd>
                  </>
                ) : null}
              </dl>
            </div>

            {action.linked_record ? (
              <div className={css.drawerSection}>
                <h3 className={css.drawerTitle}>
                  Linked Note ({action.linked_record.title} · v{action.linked_record.seq})
                </h3>
                {action.linked_record.can_edit ? (
                  <form className={css.inlineForm} onSubmit={(e) => void handleSaveSummary(e)}>
                    <input
                      type="text"
                      className={css.input}
                      aria-label="Edit kept summary"
                      value={summaryDraft}
                      onChange={(e) => setSummaryDraft(e.target.value)}
                      placeholder="Write a concise note…"
                    />
                    <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}>
                      {busy ? 'Saving…' : 'Save Summary'}
                    </button>
                  </form>
                ) : (
                  <p className={css.footerNote}>
                    Protected or erased record — note editing is disabled.
                  </p>
                )}
              </div>
            ) : null}

            {matchingRules.length > 0 ? (
              <div className={css.drawerSection}>
                <h3 className={css.drawerTitle}>Matched Rule</h3>
                {matchingRules.map((rule) => (
                  <RuleEditorRow
                    key={rule.id}
                    rule={rule}
                    busy={busy}
                    onToggle={handleToggleRule}
                    onSaveSubject={handleSaveRuleTweak}
                  />
                ))}
              </div>
            ) : null}

            {undoSpec ? (
              <div className={css.drawerSection}>
                <h3 className={css.drawerTitle}>Reversible Undo / Restore</h3>
                <p className={css.footerNote}>
                  Creates a new approval-gated proposal in Scheduled. Nothing runs externally until you approve it.
                </p>
                <div>
                  <button
                    type="button"
                    className={`${css.btn} ${css.undoBtn}`}
                    disabled={busy}
                    data-testid={`outbox-undo-btn-${action.id}`}
                    onClick={() => void handleProposeUndo()}
                  >
                    {undoSpec.label}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  )
}
