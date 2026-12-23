// GB9 (V2-09, V2-33): Editable Outbox Action History Ledger, §11 Approval Queue & Rule Management.
// 3 tabs: Scheduled | Running / Queue | Done / History.
// - Scheduled tab holds full §11 previews + hash-bound Approve / Refuse controls for BOTH pending
//   action proposals (reusing ActionParams, respecting kill switch) AND pending record proposals
//   (rendering item titles and full old -> new facet diffs).
// - Dedicated Rules & Automation section keeps all existing rules manageable after retiring /rules
//   even when action history is empty.
// - Expanding an action row lets the owner:
//   1) Edit kept summary/notes (writes a new immutable §11 record_versions version)
//   2) Tweak/pause the exact matching rule (never falls back to unrelated rules)
//   3) Trigger reversible undo/restore (creates an approval-gated §11 action proposal;
//      NEVER executes an unapproved external mutation and NEVER claims "Restored" when only proposed).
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
import { loadAllKindRecords } from '../../api/mailV2'
import {
  createHttpViewsApi,
  createIntentIdempotencyKey,
  createStandInViewsApi,
  type OutboxLedgerItem,
  type OutboxTab,
  type OutboxViewResponse,
  type ViewsApi,
} from '../../api/views'
import { useApi, useSwrCache, useWriteCount } from '../../app/ApiContext'
import { useApiData } from '../../app/useApiData'
import { ActionParams, facetLabel, formatValue, itemTitle, kindLabel } from '../Approvals/Approvals'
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
  'mail.reply': 'Reply to email',
  'mail.new': 'Send new email',
  'mail.forward': 'Forward email',
  'mail.archive': 'Archive email',
  'mail.label_add': 'Add Gmail label',
  'mail.label_remove': 'Remove Gmail label',
  'mail.mark_read': 'Mark email read',
  'mail.mark_unread': 'Mark email unread',
  'mail.save_draft': 'Save draft in Gmail',
  'mail.trash': 'Move email to Trash',
  'mail.delete_forever': 'Delete email forever',
  'mail.unspam': 'Rescue email from Spam',
  'mail.trash_batch': 'Move batch to Trash',
  'mail.untrash_batch': 'Restore batch from Trash',
  'pdf.file': 'File PDF',
  'file.cleanup': 'Clean up filed PDFs',
  'agent.handoff': 'Hand off to Agent project',
  'zoho.file_deal': 'File deal to Zoho',
  'browser.open': 'Open in browser',
  'email.send': 'Send email',
  'archive.copy': 'Copy to archive',
  'trash.move': 'Move to Trash',
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function describeAction(action: OutboxLedgerItem): string {
  const p = action.params
  const base = ACTION_TITLES[action.action_type]
  switch (action.action_type) {
    case 'mail.reply':
    case 'mail.new':
    case 'mail.save_draft':
    case 'email.send': {
      const to = Array.isArray(p.to) ? strList(p.to).join(', ') : str(p.to)
      const subject = str(p.subject).trim()
      if (to && subject) return `${base} to ${to} — "${subject}"`
      if (to) return `${base} to ${to}`
      if (subject) return `${base} — "${subject}"`
      return base
    }
    case 'mail.forward': {
      const to = strList(p.to).join(', ')
      return to ? `${base} to ${to}` : base
    }
    case 'mail.label_add':
    case 'mail.label_remove': {
      const label = str(p.label).trim()
      return label ? `${base}: ${label}` : base
    }
    case 'mail.trash_batch':
    case 'mail.untrash_batch': {
      const count = strList(p.mail_ids).length
      return `${base} (${count} ${count === 1 ? 'email' : 'emails'})`
    }
    case 'pdf.file': {
      const name = str(p.file_name).trim() || str(p.attachment_name).trim()
      const folder = str(p.folder).trim()
      if (folder && name) return `${base}: ${folder}/${name}`
      return name ? `${base}: ${name}` : base
    }
    case 'file.cleanup': {
      const folder = str(p.folder).trim()
      const count = Array.isArray(p.files) ? p.files.length : 0
      return folder ? `${base} in ${folder} (${count} ${count === 1 ? 'file' : 'files'})` : base
    }
    case 'archive.copy':
    case 'trash.move': {
      const dest = str(p.destination).trim()
      return dest ? `${base} (${dest})` : base
    }
    case 'browser.open': {
      const url = str(p.url).trim()
      return url ? `${base}: ${url}` : base
    }
    default:
      return base
  }
}

function formatWhen(iso: string | null): string {
  if (!iso) return 'Not yet'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function formatReceiptValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number' || typeof value === 'string') return String(value)
  if (Array.isArray(value)) return value.map(formatReceiptValue).filter(Boolean).join(', ')
  return JSON.stringify(value)
}

function receiptLabel(key: string): string {
  const labels: Record<string, string> = {
    provider: 'Provider',
    response: 'Provider answer',
    smtp_response: 'SMTP answer',
    message_id: 'Message ref',
    copied: 'Files copied',
    destination: 'Destination',
    already_gone: 'Already gone',
    path: 'Saved path',
  }
  return labels[key] ?? key.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

function statusOf(action: OutboxLedgerItem, killSwitchOn: boolean): {
  kind: 'committed' | 'failed' | 'queued' | 'refused' | 'expired' | 'superseded' | 'waiting'
  label: string
} {
  if (action.outcome === 'committed') return { kind: 'committed', label: 'Done' }
  if (action.outcome === 'failed') return { kind: 'failed', label: 'Failed' }
  if (action.state === 'approved') {
    return {
      kind: 'queued',
      label: killSwitchOn ? 'Approved: paused by kill switch' : 'Approved — waiting to run',
    }
  }
  if (action.state === 'refused') return { kind: 'refused', label: 'Refused' }
  if (action.state === 'expired') return { kind: 'expired', label: 'Expired' }
  if (action.state === 'superseded') return { kind: 'superseded', label: 'Superseded' }
  return {
    kind: 'waiting',
    label: killSwitchOn ? 'Scheduled: kill switch on' : 'Scheduled · awaiting approval',
  }
}

function formatOrigin(origin: OutboxLedgerItem['origin'], onBehalfOf: string | null): string {
  if (origin === 'rule') return onBehalfOf ? `From the rule "${onBehalfOf}"` : 'From a rule'
  if (origin === 'agent') return 'From the AI'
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
  // so only mails actually moved to Trash (status === 'committed', excluding failed/already_gone) are restored.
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
      rationale: 'Undo batch move to Trash',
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
        label: 'Propose Restore from Trash',
        rationale: 'Undo move to Trash',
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
        label: 'Propose Mark Unread',
        rationale: 'Undo marking email read',
      }
    case 'mail.mark_unread':
      if (!mailId) return null
      return {
        actionType: 'mail.mark_read',
        params: { mail_id: mailId },
        label: 'Propose Mark Read',
        rationale: 'Undo marking email unread',
      }
    // #03 & #22: mail.archive is intentionally omitted here because mail.label_add rejects system folder 'INBOX'.
    default:
      return null
  }
}

export function Outbox({
  initialTab = 'done',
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

  const [activeTab, setActiveTab] = useState<OutboxTab>(initialTab)
  const [doneFilter, setDoneFilter] = useState<DoneSubFilter>('all')
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [erasedTick, setErasedTick] = useState(0)

  const [ledger, setLedger] = useState<OutboxViewResponse | null>(null)
  const [ledgerStatus, setLedgerStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [ledgerError, setLedgerError] = useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)

  const [pendingProposals, setPendingProposals] = useState<Proposal[]>([])
  const [proposalsError, setProposalsError] = useState<string | null>(null)

  const outboxReqRef = useRef(0)
  const proposalsReqRef = useRef(0)

  const killSwitch = useApiData((a) => a.getKillSwitch(), [refreshTick, writes])
  const rulesState = useApiData((a) => a.listRules(), [refreshTick, writes])
  const registryState = useApiData((a) => a.getRegistry(), [], { cacheKey: 'shell:registry' })
  const mailRecordsState = useApiData(
    (a) => (activeTab === 'scheduled' ? loadAllKindRecords(a, 'mail') : Promise.resolve([])),
    [activeTab, refreshTick, writes, erasedTick],
    { cacheKey: activeTab === 'scheduled' ? 'outbox:mail:preview' : 'outbox:mail:idle' },
  )

  const mailById = useMemo<ReadonlyMap<string, RecordView>>(
    () => new Map((mailRecordsState.data ?? []).map((r) => [r.id, r])),
    [mailRecordsState.data],
  )

  useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])

  // #19 (CWE-459): Immediately clear mounted React state on record erasure or session invalidation.
  useEffect(() => {
    const clearLocal = (reload: boolean) => {
      outboxReqRef.current += 1
      proposalsReqRef.current += 1
      setLedger(null)
      setPendingProposals([])
      setExpandedIds({})
      setLoadMoreError(null)
      setLoadingMore(false)
      cache.invalidate('outbox:mail:preview')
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

  const refreshAll = useCallback(async () => {
    cache.invalidate('mybox:everything')
    cache.invalidate('outbox:mail:preview')
    await Promise.all([loadOutbox(), loadPendingProposals()])
    rulesState.reload()
  }, [cache, loadOutbox, loadPendingProposals, rulesState])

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
            onClick={() => setActiveTab('scheduled')}
          >
            Scheduled · {scheduledTotal}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'queue'}
            className={css.tab}
            onClick={() => setActiveTab('queue')}
          >
            Running / Queue · {counts.queue}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'done'}
            className={css.tab}
            onClick={() => setActiveTab('done')}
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
            expanded={Boolean(expandedIds[action.id])}
            onToggle={() => toggleExpanded(action.id)}
            rules={rules}
            mailById={mailById}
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
        <strong>{rule.name}</strong> ({rule.source} · {rule.enabled ? 'active' : 'paused'})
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
          <div className={css.eyebrow}>
            RECORD PROPOSAL · {proposal.origin === 'rule' ? 'From a rule' : proposal.origin === 'agent' ? 'From the AI' : proposal.origin}
          </div>
          <h2 className={css.cardTitle}>
            {proposal.rationale || `Update ${proposal.items.length} ${proposal.items.length === 1 ? 'record' : 'records'}`}
          </h2>
        </div>
        <span className={`${css.badge} ${css.badgeWarn}`}>Awaiting approval</span>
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
              <dt>Content hash</dt>
              <dd className={css.mono}>{item.content_hash}</dd>
            </dl>
          </div>
        ))}

        <dl className={css.rows}>
          <dt>Created</dt>
          <dd>{formatWhen(proposal.created_at)}</dd>
        </dl>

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
            Refuse
          </button>
        </div>
      </div>
    </article>
  )
}

function OutboxRowCard({
  action,
  killSwitchOn,
  expanded,
  onToggle,
  rules,
  mailById,
  onMutated,
}: {
  action: OutboxLedgerItem
  killSwitchOn: boolean
  expanded: boolean
  onToggle: () => void
  rules: readonly Rule[]
  mailById: ReadonlyMap<string, RecordView>
  onMutated: () => Promise<void>
}) {
  const api = useApi()
  const status = statusOf(action, killSwitchOn)
  const [summaryDraft, setSummaryDraft] = useState(action.linked_record?.kept_summary ?? '')
  const [busy, setBusy] = useState(false)
  const [rowNotice, setRowNotice] = useState<string | null>(null)
  const [rowError, setRowError] = useState<string | null>(null)

  useEffect(() => {
    setSummaryDraft(action.linked_record?.kept_summary ?? '')
  }, [action.linked_record?.kept_summary, action.linked_record?.version_id])

  const receiptEntries = Object.entries(action.receipt ?? {})
    .map(([k, v]) => [receiptLabel(k), formatReceiptValue(v)] as const)
    .filter(([, v]) => v !== '')

  // #06: Only bind an action row to a rule when on_behalf_of actually matches by id or name.
  const matchingRules = useMemo(() => {
    const ref = action.on_behalf_of?.trim()
    if (!ref || rules.length === 0) return []
    const lower = ref.toLowerCase()
    return rules.filter((r) => r.id === ref || r.name.toLowerCase() === lower)
  }, [action.on_behalf_of, rules])

  const undoSpec = useMemo(() => buildUndoSpec(action), [action])

  const cardClass =
    status.kind === 'committed'
      ? `${css.card} ${css.cardCommitted}`
      : status.kind === 'failed'
        ? `${css.card} ${css.cardFailed}`
        : css.card

  const badgeClass =
    status.kind === 'committed'
      ? `${css.badge} ${css.badgeOk}`
      : status.kind === 'failed' || status.kind === 'refused'
        ? `${css.badge} ${css.badgeDanger}`
        : status.kind === 'waiting' || status.kind === 'queued'
          ? `${css.badge} ${css.badgeWarn}`
          : css.badge

  const eyebrowLabel =
    status.kind === 'waiting'
      ? 'SCHEDULED'
      : status.kind === 'queued'
        ? 'RUNNING / QUEUE'
        : status.kind === 'superseded'
          ? 'SUPERSEDED'
          : 'HISTORY RECEIPT'

  const when = action.decided_at ?? action.created_at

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
      setRowError(err instanceof Error ? err.message : 'Could not refuse action.')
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
      setRowNotice(`Saved kept summary (v${nextVer.seq}) — updated across Outbox, MyBox & search.`)
      await onMutated()
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Could not save kept summary.')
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

  const handleSaveRuleTweak = async (rule: Rule, subjectDraft: string): Promise<boolean> => {
    setBusy(true)
    setRowError(null)
    setRowNotice(null)
    try {
      const updated = await api.editRule(
        rule.id,
        { when: buildNextRuleWhen(rule, subjectDraft) },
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

  return (
    <article className={cardClass} data-testid={`outbox-item-${action.id}`} data-outcome={status.kind}>
      <div className={css.cardHead}>
        <div className={css.cardTitleGroup}>
          <div className={css.eyebrow}>
            {eyebrowLabel} · {formatOrigin(action.origin, action.on_behalf_of)}
          </div>
          <h2 className={css.cardTitle}>{describeAction(action)}</h2>
        </div>
        <div className={css.headActions}>
          <span className={badgeClass}>{status.label}</span>
          <button
            type="button"
            className={css.btn}
            aria-expanded={expanded}
            data-testid={`outbox-expand-${action.id}`}
            onClick={onToggle}
          >
            {expanded ? 'Hide details' : 'Details & Actions'}
          </button>
        </div>
      </div>

      <div className={css.cardBody}>
        <p className={css.rationale}>{action.rationale}</p>

        {action.linked_record?.kept_summary ? (
          <p className={css.keptSummaryLine} data-testid={`outbox-summary-${action.id}`}>
            <strong>Kept summary:</strong> {action.linked_record.kept_summary}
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

        {/* #25: Render complete external action parameters (sender, recipients, Cc, subject, body, targets) before Approve. */}
        {action.state === 'pending' ? (
          <div className={css.drawerSection} data-testid={`outbox-action-preview-${action.id}`}>
            <ActionParams action={action} mailById={mailById} />
          </div>
        ) : null}

        <dl className={css.rows}>
          <dt>{status.kind === 'waiting' ? 'Created' : 'When'}</dt>
          <dd>{formatWhen(when)}</dd>

          {status.kind !== 'waiting' ? (
            <>
              <dt>Outcome</dt>
              <dd>{status.label}</dd>
            </>
          ) : null}

          {receiptEntries.map(([label, value]) => (
            <div key={label} style={{ display: 'contents' }}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}

          {status.kind === 'refused' && action.owner_note ? (
            <>
              <dt>Your note</dt>
              <dd>{action.owner_note}</dd>
            </>
          ) : null}

          <dt>Bound to</dt>
          <dd className={css.mono}>{action.action_hash}</dd>
        </dl>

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
            <button
              type="button"
              className={css.btn}
              disabled={busy}
              data-testid={`outbox-refuse-action-${action.id}`}
              onClick={() => void handleRefuseAction()}
            >
              Refuse
            </button>
          </div>
        ) : null}

        {expanded ? (
          <div className={css.drawer} data-testid={`outbox-drawer-${action.id}`}>
            {action.linked_record ? (
              <div className={css.drawerSection}>
                <h3 className={css.drawerTitle}>
                  Kept Summary / Notes ({action.linked_record.title} · v{action.linked_record.seq})
                </h3>
                {action.linked_record.can_edit ? (
                  <form className={css.inlineForm} onSubmit={(e) => void handleSaveSummary(e)}>
                    <input
                      type="text"
                      className={css.input}
                      aria-label="Edit kept summary"
                      value={summaryDraft}
                      onChange={(e) => setSummaryDraft(e.target.value)}
                      placeholder="Write a concise kept summary…"
                    />
                    <button type="submit" className={`${css.btn} ${css.btnPrimary}`} disabled={busy}>
                      {busy ? 'Saving…' : 'Save Summary'}
                    </button>
                  </form>
                ) : (
                  <p className={css.footerNote}>
                    Protected or erased record — summary editing is disabled.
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
                    className={css.btn}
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

        {status.kind === 'waiting' ? (
          <p className={css.footerNote}>Waiting for your approval before anything leaves NamBox.</p>
        ) : status.kind === 'queued' ? (
          <p className={css.footerNote}>Approved and waiting for the outside action to finish.</p>
        ) : (
          <p className={css.footerNote}>Recorded in the audit log as a receipt.</p>
        )}
      </div>
    </article>
  )
}
