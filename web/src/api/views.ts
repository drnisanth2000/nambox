// GB9 (V2-22, V2-25, V2-29, V2-09, V2-33): Typed web client for canonical read-only SQL VIEW
// projections (/api/v1/views/lifemap, /api/v1/views/lifemap/history, /api/v1/views/outbox),
// plus a stand-in adapter that derives the exact same projections live from NamBoxApi.
import type { ActionType, NamBoxApi, ProposalState, RecordView } from './contract'
import { namboxFetch } from './http/transport'
import { loadAllKindRecords } from './mailV2'

export type OutboxTab = 'scheduled' | 'queue' | 'done'

export interface LifeMapItem {
  id: string
  kind: string
  record_kind: string | null
  current_version_id: string
  content_hash: string
  seq: number
  title: string
  summary: string | null
  workspaces: string[]
  tags: string[]
  waiting_on: string | null
  due_at: string | null
  completed_at: string | null
  occurred_at: string | null
  version_created_at: string
  fields: Record<string, unknown>
}

export interface MoneyKpi {
  total_count: number
  total_amount_inr: number
  needs_note_count: number
}

export interface SubscriptionsKpi {
  active_count: number
  upcoming_renewals_count: number
  monthly_total_inr: number
}

export interface OpenLoopsKpi {
  open_count: number
  overdue_count: number
}

export interface DealsKpi {
  active_count: number
  total_value_inr: number
}

export interface LifeMapSection<Kpi> {
  kpi: Kpi
  items: LifeMapItem[]
  next_cursor: string | null
}

export interface LifeMapResponse {
  generated_at: string
  workspace: string | null
  money: LifeMapSection<MoneyKpi> & {
    needs_note_items: LifeMapItem[]
    needs_note_next_cursor: string | null
  }
  subscriptions: LifeMapSection<SubscriptionsKpi>
  open_loops: LifeMapSection<OpenLoopsKpi>
  deals: LifeMapSection<DealsKpi>
}

export interface LifeMapHistoryResponse {
  workspace: string | null
  q: string | null
  total_count: number
  items: LifeMapItem[]
  next_cursor: string | null
}

export interface OutboxLinkedRecord {
  id: string
  version_id: string
  content_hash: string
  seq: number
  title: string
  kept_summary: string | null
  can_edit: boolean
  sensitivity: string
}

export interface OutboxLedgerItem {
  id: string
  action_type: ActionType
  params: Record<string, unknown>
  action_hash: string
  state: ProposalState
  origin: 'rule' | 'agent' | 'owner'
  on_behalf_of: string | null
  rationale: string
  expires_at: string
  about_record_id: string | null
  created_at: string
  decided_at: string | null
  outcome: 'committed' | 'failed' | null
  receipt: Record<string, unknown> | null
  owner_note: string | null
  tab: OutboxTab
  failure_reason: string | null
  linked_record: OutboxLinkedRecord | null
}

export interface OutboxCounts {
  scheduled: number
  queue: number
  done: number
  total: number
}

export interface OutboxViewResponse {
  tab: OutboxTab | 'all'
  counts: OutboxCounts
  items: OutboxLedgerItem[]
  next_cursor: string | null
}

export interface GetLifeMapParams {
  workspace?: string | null
  limit?: number
  money_cursor?: string | null
  needs_note_cursor?: string | null
  subscriptions_cursor?: string | null
  open_loops_cursor?: string | null
  deals_cursor?: string | null
}

export interface GetLifeMapHistoryParams {
  workspace?: string | null
  q?: string | null
  limit?: number
  cursor?: string | null
}

export interface GetOutboxParams {
  tab?: OutboxTab | 'all'
  limit?: number
  cursor?: string | null
}

export interface ViewsApi {
  getLifeMap(params?: GetLifeMapParams): Promise<LifeMapResponse>
  getLifeMapHistory(params?: GetLifeMapHistoryParams): Promise<LifeMapHistoryResponse>
  getOutbox(params?: GetOutboxParams): Promise<OutboxViewResponse>
}

let fallbackIntentSeq = 0

/** Generates a fresh per-intent idempotency key (never static `action-${id}` that replays stale refusals). */
export function createIntentIdempotencyKey(prefix: string): string {
  const uuid = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${++fallbackIntentSeq}`
  return `${prefix}-${uuid}`
}

function notifyUnauthorizedIf401(status: number, onUnauthorized?: () => void): void {
  if (status === 401) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
    }
    onUnauthorized?.()
  }
}

export function createHttpViewsApi(opts: {
  fetch?: typeof fetch
  onUnauthorized?: () => void
} = {}): ViewsApi {
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis)

  async function getJson<T>(path: string, params: Record<string, string | number | null | undefined>): Promise<T> {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        qs.set(k, String(v))
      }
    }
    const url = qs.size > 0 ? `${path}?${qs.toString()}` : path
    const res = await namboxFetch(url, { method: 'GET' }, { fetchImpl, readOnly: true })
    notifyUnauthorizedIf401(res.status, opts.onUnauthorized)
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = typeof (body as { message?: unknown }).message === 'string'
        ? (body as { message: string }).message
        : `Request failed (${res.status})`
      throw new Error(msg)
    }
    return body as T
  }

  return {
    getLifeMap: (params = {}) =>
      getJson<LifeMapResponse>('/api/v1/views/lifemap', {
        workspace: params.workspace,
        limit: params.limit,
        money_cursor: params.money_cursor,
        needs_note_cursor: params.needs_note_cursor,
        subscriptions_cursor: params.subscriptions_cursor,
        open_loops_cursor: params.open_loops_cursor,
        deals_cursor: params.deals_cursor,
      }),
    getLifeMapHistory: (params = {}) =>
      getJson<LifeMapHistoryResponse>('/api/v1/views/lifemap/history', {
        workspace: params.workspace,
        q: params.q,
        limit: params.limit,
        cursor: params.cursor,
      }),
    getOutbox: (params = {}) =>
      getJson<OutboxViewResponse>('/api/v1/views/outbox', {
        tab: params.tab,
        limit: params.limit,
        cursor: params.cursor,
      }),
  }
}

function asStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

function asStrArray(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
}

function asNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function isRestricted(fields: Record<string, unknown>): boolean {
  const held = asStr(fields.held)
  const sens = asStr(fields.sensitivity)?.toLowerCase()
  return Boolean(held) || sens === 'phi' || sens === 'vault'
}

function recordWorkspaces(fields: Record<string, unknown>): string[] {
  const primary = asStrArray(fields.workspaces)
  return primary.length > 0 ? primary : asStrArray(fields.workspace_tags)
}

function recordTitle(fields: Record<string, unknown>, recordKind: string | null): string {
  return (
    asStr(fields.title)
    ?? asStr(fields.subject)
    ?? asStr(fields.upi_display_label)
    ?? asStr(fields.subscription_service)
    ?? asStr(fields.expected_merchant)
    ?? asStr(fields.counterparty)
    ?? asStr(fields.upi_merchant)
    ?? asStr(fields.bank_name)
    ?? (recordKind ? recordKind.replace(/_/g, ' ') : 'Untitled record')
  )
}

function toStandInLifeMapItem(rec: RecordView): LifeMapItem {
  const f = rec.current.fields
  const rk = asStr(f.record_kind)
  const waitingOn = asStr(f.waiting_on)
  return {
    id: rec.id,
    kind: rec.kind,
    record_kind: rk,
    current_version_id: rec.current.id,
    content_hash: rec.current.content_hash,
    seq: rec.current.seq,
    title: recordTitle(f, rk),
    summary: asStr(f.kept_summary) ?? asStr(f.upi_note) ?? asStr(f.summary) ?? asStr(f.next_step) ?? waitingOn,
    workspaces: recordWorkspaces(f),
    tags: asStrArray(f.tags),
    waiting_on: waitingOn,
    due_at: asStr(f.due_at),
    completed_at: asStr(f.completed_at),
    occurred_at: asStr(f.occurred_at) ?? asStr(f.received_at),
    version_created_at: rec.current.created_at,
    fields: f,
  }
}

export function classifyOutboxTab(state: ProposalState, outcome: 'committed' | 'failed' | null): OutboxTab {
  if (outcome === 'committed' || outcome === 'failed') return 'done'
  if (state === 'pending') return 'scheduled'
  if (state === 'approved') return 'queue'
  return 'done'
}

function matchesWorkspace(item: LifeMapItem, workspace: string | null): boolean {
  if (!workspace) return true
  const target = workspace.toLowerCase()
  return item.workspaces.some((w) => w.toLowerCase() === target)
}

function paginateStandIn<T>(all: T[], limit: number, cursor: string | null | undefined): { items: T[]; next_cursor: string | null } {
  const start = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0
  const slice = all.slice(start, start + limit)
  const next = start + limit < all.length ? String(start + limit) : null
  return { items: slice, next_cursor: next }
}

/**
 * Stand-in adapter for unit tests & non-server mode: projects live from NamBoxApi
 * canonical records and action proposals with zero duplicate state.
 */
export function createStandInViewsApi(api: NamBoxApi, now: () => Date = () => new Date()): ViewsApi {
  async function loadAllCanonical(): Promise<RecordView[]> {
    const reg = await api.getRegistry()
    const pages = await Promise.all(reg.kinds.map((k) => loadAllKindRecords(api, k.key)))
    return pages.flat()
  }

  return {
    async getLifeMap(params = {}): Promise<LifeMapResponse> {
      const limit = params.limit ?? 50
      const workspace = asStr(params.workspace)
      const nowDate = now()
      const horizonMs = nowDate.getTime() + 30 * 24 * 60 * 60 * 1000
      const all = (await loadAllCanonical())
        .filter((r) => !r.current.trashed && !isRestricted(r.current.fields))
        .map(toStandInLifeMapItem)
        .filter((item) => matchesWorkspace(item, workspace))

      const active = all.filter((i) => !i.completed_at)

      const moneyAll = active
        .filter(
          (i) =>
            ['receipt', 'invoice', 'payment', 'upi', 'upi_transaction', 'bill'].includes(i.record_kind ?? '')
            || i.tags.includes('money')
            || i.workspaces.some((w) => w.toLowerCase() === 'finance'),
        )
        .sort((a, b) => (b.occurred_at ?? b.version_created_at).localeCompare(a.occurred_at ?? a.version_created_at))

      const needsNote = moneyAll.filter(
        (i) => ['upi', 'upi_transaction'].includes(i.record_kind ?? '') && !asStr(i.fields.upi_note),
      )

      const subsAll = active
        .filter(
          (i) =>
            (i.record_kind === 'subscription' || i.tags.includes('subscription'))
            && (asStr(i.fields.subscription_status)?.toLowerCase() ?? 'active') !== 'cancelled',
        )
        .sort((a, b) => (a.due_at ?? '9999').localeCompare(b.due_at ?? '9999'))

      const loopsAll = active
        .filter((i) => Boolean(i.waiting_on || i.due_at))
        .sort((a, b) => (a.due_at ?? '9999').localeCompare(b.due_at ?? '9999'))

      const dealsAll = active
        .filter((i) => i.kind === 'deal' || i.record_kind === 'deal' || i.tags.includes('deal'))
        .sort((a, b) => (b.occurred_at ?? b.version_created_at).localeCompare(a.occurred_at ?? a.version_created_at))

      const moneyPage = paginateStandIn(moneyAll, limit, params.money_cursor)
      const needsNotePage = paginateStandIn(needsNote, limit, params.needs_note_cursor)
      const subsPage = paginateStandIn(subsAll, limit, params.subscriptions_cursor)
      const loopsPage = paginateStandIn(loopsAll, limit, params.open_loops_cursor)
      const dealsPage = paginateStandIn(dealsAll, limit, params.deals_cursor)

      const monthlySubAmount = (item: LifeMapItem): number => {
        const cur = asStr(item.fields.subscription_currency)?.toUpperCase() ?? 'INR'
        if (cur !== 'INR') return 0
        const amt = asNum(item.fields.subscription_amount)
        const cadence = asStr(item.fields.subscription_cadence)?.toLowerCase() ?? 'monthly'
        if (cadence === '' || cadence === 'monthly') return amt
        if (cadence === 'yearly' || cadence === 'annual' || cadence === 'annually') return amt / 12
        if (cadence === 'quarterly') return amt / 3
        if (cadence === 'weekly') return (amt * 52) / 12
        return 0
      }

      return {
        generated_at: nowDate.toISOString(),
        workspace,
        money: {
          kpi: {
            total_count: moneyAll.length,
            total_amount_inr: moneyAll.reduce(
              (sum, i) =>
                sum
                + (asNum(i.fields.upi_amount_inr)
                  || asNum(i.fields.netbanking_amount_inr)
                  || asNum(i.fields.amount_inr)),
              0,
            ),
            needs_note_count: needsNote.length,
          },
          items: moneyPage.items,
          needs_note_items: needsNotePage.items,
          needs_note_next_cursor: needsNotePage.next_cursor,
          next_cursor: moneyPage.next_cursor,
        },
        subscriptions: {
          kpi: {
            active_count: subsAll.length,
            upcoming_renewals_count: subsAll.filter((i) => {
              if (!i.due_at) return false
              const ms = Date.parse(i.due_at)
              return ms >= nowDate.getTime() && ms <= horizonMs
            }).length,
            monthly_total_inr: Math.round(subsAll.reduce((sum, i) => sum + monthlySubAmount(i), 0) * 100) / 100,
          },
          items: subsPage.items,
          next_cursor: subsPage.next_cursor,
        },
        open_loops: {
          kpi: {
            open_count: loopsAll.length,
            overdue_count: loopsAll.filter((i) => i.due_at !== null && Date.parse(i.due_at) < nowDate.getTime()).length,
          },
          items: loopsPage.items,
          next_cursor: loopsPage.next_cursor,
        },
        deals: {
          kpi: {
            active_count: dealsAll.length,
            total_value_inr: dealsAll.reduce(
              (sum, i) => sum + (asNum(i.fields.expected_amount_inr) || asNum(i.fields.deal_value_inr) || asNum(i.fields.amount_inr)),
              0,
            ),
          },
          items: dealsPage.items,
          next_cursor: dealsPage.next_cursor,
        },
      }
    },

    async getLifeMapHistory(params = {}): Promise<LifeMapHistoryResponse> {
      const limit = params.limit ?? 50
      const workspace = asStr(params.workspace)
      const q = asStr(params.q)
      const qLower = q?.toLowerCase() ?? null

      const completed = (await loadAllCanonical())
        .filter((r) => !r.current.trashed && !isRestricted(r.current.fields))
        .map(toStandInLifeMapItem)
        .filter((i) => Boolean(i.completed_at) && matchesWorkspace(i, workspace))
        .filter((i) => {
          if (!qLower) return true
          // Search all underlying canonical fields independently, matching server/src/views/service.ts.
          const hay = [
            asStr(i.fields.title) ?? '',
            asStr(i.fields.subject) ?? '',
            asStr(i.fields.kept_summary) ?? '',
            asStr(i.fields.upi_note) ?? '',
            asStr(i.fields.expected_merchant) ?? '',
            asStr(i.fields.subscription_service) ?? '',
            asStr(i.fields.counterparty) ?? '',
            asStr(i.fields.upi_merchant) ?? '',
            i.record_kind ?? '',
          ]
            .join(' ')
            .toLowerCase()
          return hay.includes(qLower)
        })
        .sort((a, b) => (b.completed_at ?? '').localeCompare(a.completed_at ?? ''))

      const page = paginateStandIn(completed, limit, params.cursor)
      return {
        workspace,
        q,
        total_count: completed.length,
        items: page.items,
        next_cursor: page.next_cursor,
      }
    },

    async getOutbox(params = {}): Promise<OutboxViewResponse> {
      const tab = params.tab ?? 'all'
      const limit = params.limit ?? 50
      const [actions, waitingActions, audit, records] = await Promise.all([
        api.listActionProposals({ include: 'all' }),
        api.listActionProposals({ include: 'waiting' }),
        api.getAudit(),
        loadAllCanonical(),
      ])

      const waitingIds = new Set(waitingActions.map((a) => a.id))
      const recordById = new Map(records.map((r) => [r.id, r]))
      const auditByAction = new Map<string, (typeof audit)[number]>()
      for (const ev of audit) {
        if (ev.outcome === 'conflicted') continue
        if (ev.action_proposal_id && !auditByAction.has(ev.action_proposal_id)) {
          auditByAction.set(ev.action_proposal_id, ev)
        }
      }

      const mapped: OutboxLedgerItem[] = actions.map((action) => {
        const ev = auditByAction.get(action.id)
        const rec = action.about_record_id ? recordById.get(action.about_record_id) : undefined
        const isEffectivelyExpired =
          action.state === 'pending' && action.outcome === null && !waitingIds.has(action.id)
        const effectiveState: ProposalState = isEffectivelyExpired ? 'expired' : action.state
        let linked_record: OutboxLinkedRecord | null = null
        if (rec) {
          const restricted = isRestricted(rec.current.fields)
          const rk = asStr(rec.current.fields.record_kind)
          linked_record = {
            id: rec.id,
            version_id: rec.current.id,
            content_hash: rec.current.content_hash,
            seq: rec.current.seq,
            title: restricted ? 'Held: possible patient mail' : recordTitle(rec.current.fields, rk),
            kept_summary: restricted ? null : asStr(rec.current.fields.kept_summary),
            can_edit: !restricted && !rec.current.trashed,
            sensitivity: restricted ? 'phi' : (asStr(rec.current.fields.sensitivity) ?? 'normal'),
          }
        }
        return {
          ...action,
          state: effectiveState,
          receipt: action.receipt ?? ev?.receipt ?? null,
          tab: classifyOutboxTab(effectiveState, action.outcome),
          failure_reason: action.outcome === 'failed' ? (ev?.reason ?? null) : null,
          linked_record,
        }
      })

      const counts: OutboxCounts = {
        scheduled: mapped.filter((m) => m.tab === 'scheduled').length,
        queue: mapped.filter((m) => m.tab === 'queue').length,
        done: mapped.filter((m) => m.tab === 'done').length,
        total: mapped.length,
      }

      const filtered = tab === 'all' ? mapped : mapped.filter((m) => m.tab === tab)
      const page = paginateStandIn(filtered, limit, params.cursor)

      return {
        tab,
        counts,
        items: page.items,
        next_cursor: page.next_cursor,
      }
    },
  }
}
