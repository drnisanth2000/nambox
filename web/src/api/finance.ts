// W2-D3 (PR W2-5): Typed HTTP client for the Finance screen (`/finance`).
// Strictly uses shared `namboxFetch` from `./http/transport` (same-origin, manual redirect, CF re-auth).
// Never caches decrypted PDF bytes or blobs in SWR or localStorage (`V2-25`).
import { CF_REAUTH_EVENT, namboxFetch } from './http/transport'

/** All V2-25 wipe events that must immediately clear Finance state and transient PDF blobs. */
export const FINANCE_WIPE_EVENTS: readonly string[] = [
  'nambox:logout',
  'nambox:unauthorized',
  CF_REAUTH_EVENT,
  'nambox:record-erased',
  'nambox:device-revoked',
]

export type AccountingProvider = 'zoho_books' | 'odoo' | 'tally_prime'

export interface AccountingConnectorMetadata {
  provider: AccountingProvider
  display_name: string
  status: 'ready' | 'stub'
  supports_approval_flow: boolean
}

export interface ParsedInvoiceLineItem {
  description: string
  hsn_sac?: string | null
  quantity: number
  unit_price_paise: number
  discount_paise: number
  line_net_paise: number
  tax_rate_bps?: number
  tax_paise?: number
}

export interface ParsedInvoice {
  vendor_name: string
  vendor_gstin?: string | null
  buyer_name?: string | null
  buyer_gstin?: string | null
  invoice_number: string
  invoice_date: string
  due_date?: string | null
  po_number?: string | null
  currency: 'INR'
  line_items: ParsedInvoiceLineItem[]
  subtotal_paise: number
  cgst_paise?: number
  sgst_paise?: number
  igst_paise?: number
  total_tax_paise: number
  grand_total_paise: number
  notes?: string | null
}

export interface ParsedStatementRow {
  date: string
  description: string
  reference?: string | null
  debit_paise: number
  credit_paise: number
  balance_paise?: number | null
}

export interface ParsedStatement {
  bank_name: string
  account_mask?: string | null
  currency: 'INR'
  period_start: string
  period_end: string
  opening_balance_paise: number
  closing_balance_paise: number
  total_debit_paise: number
  total_credit_paise: number
  row_count: number
  rows: ParsedStatementRow[]
}

export interface ZohoDealMargin {
  sale_amount_paise: number
  vendor_cost_paise: number
  gst_fees_paise: number
  net_margin_paise: number
  margin_percent_bps: number
}

export interface ZohoDealItem {
  record_id: string
  version_id: string
  title: string
  customer_name: string
  stage: string
  margin: ZohoDealMargin
  invoice_number: string | null
  po_number: string | null
  phone_context_note: string | null
  zoho_filing_proposal_id: string | null
  zoho_filing_state: 'not_proposed' | 'pending_approval' | 'approved_filed'
  zoho_filing_receipt: string | null
  completed_at: string | null
  notes: string
  workspace: string | null
  occurred_at?: string | null
  updated_at?: string
}

export interface ZohoDealsListResponse {
  deals: ZohoDealItem[]
  has_more: boolean
  stages: string[]
}

export interface ProposeZohoFilingResponse {
  deal: ZohoDealItem
  action_proposal: {
    id: string
    action_type: string
    state: string
  }
}

export type ImprintRecipeStatus = 'active' | 'demoted'

export interface StoredImprintRecipe {
  id: string
  version_id: string
  subtype: string
  recipe_name: string
  vendor_name: string
  status: ImprintRecipeStatus
  recipe?: {
    recipe_name?: string
    vendor_fingerprint?: {
      vendor_name?: string
      gstin?: string
    }
    schema_version?: number
  }
  consecutive_overrides: number
  last_override_reason: string | null
  created_at: string
  updated_at: string
  demoted_at: string | null
}

export interface BankStatementReconcileRowInput {
  row_id: string
  date: string
  amount_paise: number
  direction: 'debit' | 'credit'
  description: string
  reference_no: string | null
  workspace?: string
}

export interface RecordedTransactionItem {
  record_id: string
  date: string
  amount_paise: number
  direction: 'debit' | 'credit'
  counterparty: string
  reference_no: string | null
  record_kind: string
  workspace: string
  title: string
}

export interface MatchedReconciliationItem {
  statement_row: BankStatementReconcileRowInput
  recorded: RecordedTransactionItem
  score: number
  date_diff_days: number
  reason: string
}

export interface UnmatchedStatementItem {
  statement_row: BankStatementReconcileRowInput
  reason: string
}

export interface UnmatchedRecordedItem {
  recorded: RecordedTransactionItem
  reason: string
}

export interface ReconciliationSummary {
  workspace: string
  fy: string | null
  truncated: boolean
  date_window_days: number
  unexplained_threshold_paise: number
  statement_row_count: number
  skipped_out_of_fy_count: number
  recorded_count: number
  matched_count: number
  matched_total_paise: number
  missing_receipt_count: number
  missing_receipt_total_paise: number
  unexplained_debit_count: number
  unexplained_debit_total_paise: number
  unmatched_recorded_count: number
  unmatched_recorded_total_paise: number
  statement_total_paise: number
}

export interface ReconciliationResult {
  matched: MatchedReconciliationItem[]
  missing_receipt: UnmatchedStatementItem[]
  unexplained_debit: UnmatchedStatementItem[]
  unmatched_recorded: UnmatchedRecordedItem[]
  summary: ReconciliationSummary
}

export interface CaExportManifest {
  schema_version: 1
  fy: string
  fy_start_date: string
  fy_end_date: string
  workspace: string
  generated_at: string
  truncated: boolean
  row_counts: {
    personal_upi: number
    company_netbanking: number
    subscriptions: number
    accounting_deals: number
    file_index: number
  }
  totals_paise?: Record<string, number>
}

export interface CaExportJsonResponse {
  manifest: CaExportManifest
  previews: {
    personal_upi: Array<Record<string, unknown>>
    company_netbanking: Array<Record<string, unknown>>
    subscriptions: Array<Record<string, unknown>>
    accounting_deals: Array<Record<string, unknown>>
    file_index: Array<Record<string, unknown>>
  }
  files: Array<{ name: string; size_bytes?: number; sha256?: string }>
}

export interface PdfUnlockSettingsResponse {
  allow_server_pdf_unlock: boolean
  sealed_keys?: string[]
}

export interface FinanceRequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  silent401?: boolean
  idempotencyKey?: string
}

export class FinanceApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'FinanceApiError'
    this.status = status
    this.code = code
  }

  /** True when the backend endpoint is optional/unconfigured (404, 501, 503). */
  get isUnavailable(): boolean {
    return this.status === 404 || this.status === 501 || this.status === 503
  }
}

function resolveUrl(path: string, baseUrl?: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '')
  return `${base}${path}`
}

async function parseJsonResponse<T>(res: Response, opts: FinanceRequestOptions = {}): Promise<T> {
  if (res.ok) {
    return (await res.json()) as T
  }
  if (res.status === 401 && !opts.silent401 && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
  let code = `http_${res.status}`
  let message = `Request failed (${res.status})`
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown }
    if (typeof body.code === 'string' && body.code.trim()) code = body.code
    if (typeof body.message === 'string' && body.message.trim()) message = body.message
  } catch {
    // non-JSON response
  }
  throw new FinanceApiError(res.status, code, message)
}

/**
 * Exact integer paise -> Indian Rupee formatting (zero floating-point drift).
 * Example: 12345678 -> "₹1,23,456.78", -50000 -> "-₹500.00".
 */
export function formatPaiseInr(paise: number): string {
  if (!Number.isSafeInteger(paise)) return '₹0.00'
  const negative = paise < 0
  const abs = Math.abs(paise)
  const rupees = Math.floor(abs / 100)
  const rem = abs % 100
  const rupeesStr = String(rupees)
  let grouped = rupeesStr
  if (rupeesStr.length > 3) {
    const last3 = rupeesStr.slice(-3)
    const rest = rupeesStr.slice(0, -3)
    const restGrouped = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')
    grouped = `${restGrouped},${last3}`
  }
  const paiseStr = String(rem).padStart(2, '0')
  return `${negative ? '-' : ''}₹${grouped}.${paiseStr}`
}

const UUID_OR_HEX_RE = /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64})\b/gi

/** Strips raw machine hashes/UUIDs so people only ever read human-readable recipe names (Rule 4). */
export function humanizeImprintRecipeName(recipe: Pick<StoredImprintRecipe, 'recipe_name' | 'vendor_name'>): string {
  const cleaned = (recipe.recipe_name || '')
    .replace(/_+/g, ' ')
    .replace(UUID_OR_HEX_RE, '')
    .replace(/[-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length >= 2) return cleaned
  const vendor = (recipe.vendor_name || '').replace(/_+/g, ' ').replace(UUID_OR_HEX_RE, '').trim()
  return vendor ? `${vendor} Invoice Layout` : 'Learned Vendor Layout'
}

export async function listAccountingConnectors(
  opts: FinanceRequestOptions = {},
): Promise<AccountingConnectorMetadata[]> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/accounting/connectors', opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  const data = await parseJsonResponse<{ connectors: AccountingConnectorMetadata[] }>(res, opts)
  return Array.isArray(data.connectors) ? data.connectors : []
}

export async function listImprintRecipes(
  opts: FinanceRequestOptions = {},
): Promise<StoredImprintRecipe[]> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/finance/imprint/recipes', opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  const data = await parseJsonResponse<{ recipes: StoredImprintRecipe[] }>(res, opts)
  return Array.isArray(data.recipes) ? data.recipes : []
}

export async function demoteImprintRecipe(
  id: string,
  reason = 'owner_reset_from_finance_tab',
  opts: FinanceRequestOptions = {},
): Promise<StoredImprintRecipe> {
  const res = await namboxFetch(
    resolveUrl(`/api/v1/finance/imprint/recipes/${encodeURIComponent(id)}/demote`, opts.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ reason }),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  const data = await parseJsonResponse<{ recipe: StoredImprintRecipe }>(res, opts)
  return data.recipe
}

export async function fetchCaExportPreview(
  params: { fy: string; workspace: string },
  opts: FinanceRequestOptions = {},
): Promise<CaExportJsonResponse> {
  const qs = new URLSearchParams({
    fy: params.fy,
    workspace: params.workspace,
    format: 'json',
  })
  const res = await namboxFetch(
    resolveUrl(`/api/v1/finance/ca-export?${qs.toString()}`, opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<CaExportJsonResponse>(res, opts)
}

export async function downloadCaExportZip(
  params: { fy: string; workspace: string },
  opts: FinanceRequestOptions = {},
): Promise<{ blob: Blob; filename: string }> {
  const qs = new URLSearchParams({
    fy: params.fy,
    workspace: params.workspace,
    format: 'zip',
  })
  const res = await namboxFetch(
    resolveUrl(`/api/v1/finance/ca-export?${qs.toString()}`, opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/zip' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  if (!res.ok) {
    await parseJsonResponse<never>(res, opts)
  }
  const cd = res.headers.get('Content-Disposition') ?? ''
  const match = cd.match(/filename="([^"]+)"/)
  const slug = params.workspace.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'workspace'
  const filename = match?.[1] ?? `nambox-ca-${params.fy}-${slug}.zip`
  const blob = await res.blob()
  return { blob, filename }
}

export async function runBankReconciliation(
  input: {
    workspace: string
    fy?: string
    statement_rows: BankStatementReconcileRowInput[]
    date_window_days?: number
    unexplained_threshold_paise?: number
  },
  opts: FinanceRequestOptions = {},
): Promise<ReconciliationResult> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/finance/reconcile', opts.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(input),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<ReconciliationResult>(res, opts)
}

export async function listZohoDeals(
  params: { limit?: number; offset?: number } = {},
  opts: FinanceRequestOptions = {},
): Promise<ZohoDealsListResponse> {
  const qs = new URLSearchParams()
  if (typeof params.limit === 'number') qs.set('limit', String(params.limit))
  if (typeof params.offset === 'number' && params.offset > 0) qs.set('offset', String(params.offset))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await namboxFetch(
    resolveUrl(`/api/v1/zoho/deals${suffix}`, opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<ZohoDealsListResponse>(res, opts)
}

export async function listAllZohoDeals(
  opts: FinanceRequestOptions & { maxPages?: number } = {},
): Promise<ZohoDealItem[]> {
  const PAGE_SIZE = 100
  const maxPages = opts.maxPages ?? 20
  const all: ZohoDealItem[] = []
  let offset = 0
  for (let page = 0; page < maxPages; page += 1) {
    const res = await listZohoDeals({ limit: PAGE_SIZE, offset }, opts)
    all.push(...res.deals)
    if (!res.has_more || res.deals.length < PAGE_SIZE) break
    offset += res.deals.length
  }
  return all
}

export interface CreateZohoDealInput {
  title?: string
  customer_name: string
  sale_amount_paise: number
  vendor_cost_paise?: number
  gst_fees_paise?: number
  invoice_number?: string | null
  po_number?: string | null
  phone_context_note?: string | null
  notes?: string
  workspace?: string
}

export async function createZohoDeal(
  input: CreateZohoDealInput,
  opts: FinanceRequestOptions = {},
): Promise<ZohoDealItem> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }
  const res = await namboxFetch(
    resolveUrl('/api/v1/zoho/deals', opts.baseUrl),
    {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<ZohoDealItem>(res, opts)
}

export async function advanceZohoDealStage(
  dealId: string,
  targetStage: 'vendor_purchase' | 'cost_receipt',
  opts: FinanceRequestOptions & { phoneContextNote?: string } = {},
): Promise<ZohoDealItem> {
  const payload: Record<string, unknown> = { target_stage: targetStage }
  if (opts.phoneContextNote) {
    payload.phone_context_note = opts.phoneContextNote
  }
  const res = await namboxFetch(
    resolveUrl(`/api/v1/zoho/deals/${encodeURIComponent(dealId)}/advance`, opts.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<ZohoDealItem>(res, opts)
}

export async function proposeZohoDealFiling(
  dealId: string,
  opts: FinanceRequestOptions = {},
): Promise<ProposeZohoFilingResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }
  const res = await namboxFetch(
    resolveUrl(`/api/v1/zoho/deals/${encodeURIComponent(dealId)}/propose-filing`, opts.baseUrl),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<ProposeZohoFilingResponse>(res, opts)
}

export function humanizeOverrideReason(reason: string): string {
  const trimmed = reason.trim()
  if (!trimmed) return ''
  if (!trimmed.includes('_')) return trimmed
  const spaced = trimmed.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

export async function getPdfUnlockSettings(
  opts: FinanceRequestOptions = {},
): Promise<PdfUnlockSettingsResponse> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/settings/pdf-unlock', opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseJsonResponse<PdfUnlockSettingsResponse>(res, opts)
}
