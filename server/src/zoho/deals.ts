// GB10 (V2-27, V2-25): 4-stage canonical Zoho reseller deal tracker.
// Single source of truth: every deal is stored strictly as a canonical `records` / `record_versions`
// row (`kind: 'deal'`, `record_kind: 'deal'`, tags including `'deal'`) satisfying `v_lifemap_deals`
// in 0009_v2_canonical_graph_and_views.sql — zero duplicate tables, zero DB migrations.
// Every Zoho write is strictly §11 approval-gated (`zoho.file_deal` ActionProposal).
import type { Sql } from 'postgres';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import { assertValidAuditAction } from '../db/audit.js';
import { type Json, uuidv7 } from '../db/canonical.js';
import { changeRecord, contentHash, createRecord, RecordConflict } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

export const DEAL_STAGES = [
  'payment_received',
  'vendor_purchase',
  'cost_receipt',
  'approved_zoho_filing',
] as const;

export type DealStage = (typeof DEAL_STAGES)[number];

const NEXT_STAGE: Record<DealStage, DealStage | null> = {
  payment_received: 'vendor_purchase',
  vendor_purchase: 'cost_receipt',
  cost_receipt: 'approved_zoho_filing',
  approved_zoho_filing: null,
};

const STAGE_WAITING_ON: Record<DealStage, string | null> = {
  payment_received: 'Vendor Purchase',
  vendor_purchase: 'Vendor Cost Receipt',
  cost_receipt: 'Owner Approval for Zoho Filing',
  approved_zoho_filing: null,
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ZohoDealError extends Error {
  readonly status: 400 | 404 | 409 | 422;
  readonly code: string;

  constructor(status: 400 | 404 | 409 | 422, code: string, message: string) {
    super(message);
    this.name = 'ZohoDealError';
    this.status = status;
    this.code = code;
  }
}

export interface DealMarginSummary {
  currency: 'INR';
  sale_amount_paise: number;
  vendor_cost_paise: number;
  gst_fees_paise: number;
  net_margin_paise: number;
  /** Margin percentage in basis points (100 bps = 1.00%). Exact integer rounding. */
  margin_percent_bps: number;
  formatted_margin_inr: string;
}

export interface PhoneContextEvaluation {
  needs_phone_context: boolean;
  phone_context_prompt: string | null;
}

export type ZohoFilingState =
  | 'not_proposed'
  | 'pending_approval'
  | 'approved_ready_to_file'
  | 'approved_filed';

export interface DealRecordView {
  record_id: string;
  version_id: string;
  content_hash: string;
  kind: 'deal';
  record_kind: 'deal';
  title: string;
  customer_name: string;
  workspace: string;
  stage: DealStage;
  margin: DealMarginSummary;
  invoice_number: string | null;
  po_number: string | null;
  phone_context_note: string | null;
  needs_phone_context: boolean;
  phone_context_prompt: string | null;
  zoho_filing_proposal_id: string | null;
  zoho_filing_state: ZohoFilingState;
  zoho_filing_receipt: string | null;
  waiting_on: string | null;
  occurred_at: string;
  completed_at: string | null;
  notes: string;
}

export interface CreateDealInput {
  title?: string;
  customer_name: string;
  sale_amount_paise: number;
  vendor_cost_paise?: number;
  gst_fees_paise?: number;
  invoice_number?: string | null;
  po_number?: string | null;
  phone_context_note?: string | null;
  notes?: string;
  workspace?: string;
}

export interface AdvanceDealInput {
  target_stage: DealStage;
  vendor_cost_paise?: number;
  gst_fees_paise?: number;
  invoice_number?: string | null;
  po_number?: string | null;
  phone_context_note?: string | null;
  notes?: string;
  /** Required when target_stage === 'approved_zoho_filing': ID of an APPROVED §11 `zoho.file_deal` proposal. */
  approved_action_proposal_id?: string;
}

function assertNonNegativePaise(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ZohoDealError(
      422,
      'invalid_params',
      `${fieldName} must be a non-negative integer in paise (no floating-point rupees)`,
    );
  }
  return value;
}

export function formatPaiseAsInr(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  const formattedRupees = rupees.toLocaleString('en-IN');
  return `${sign}₹${formattedRupees}.${String(rem).padStart(2, '0')}`;
}

/**
 * Exact integer-paise margin math: `sale_amount - vendor_cost - gst_fees`.
 * Zero floating-point drift; rejects fractional/negative inputs.
 */
export function computeDealMargin(input: {
  sale_amount_paise: number;
  vendor_cost_paise: number;
  gst_fees_paise?: number;
}): DealMarginSummary {
  const sale = assertNonNegativePaise(input.sale_amount_paise, 'sale_amount_paise');
  const cost = assertNonNegativePaise(input.vendor_cost_paise, 'vendor_cost_paise');
  const gst = assertNonNegativePaise(input.gst_fees_paise ?? 0, 'gst_fees_paise');
  const net = sale - cost - gst;
  const marginBps = sale > 0 ? Math.round((net * 10_000) / sale) : 0;
  return {
    currency: 'INR',
    sale_amount_paise: sale,
    vendor_cost_paise: cost,
    gst_fees_paise: gst,
    net_margin_paise: net,
    margin_percent_bps: marginBps,
    formatted_margin_inr: formatPaiseAsInr(net),
  };
}

/**
 * Missing-invoice phone-context prompt (`V2-27`):
 * Flags `needs_phone_context: true` whenever both invoice_number and po_number are absent.
 */
export function evaluatePhoneContextPrompt(input: {
  invoice_number?: string | null;
  po_number?: string | null;
  phone_context_note?: string | null;
}): PhoneContextEvaluation {
  const hasInvoice = typeof input.invoice_number === 'string' && input.invoice_number.trim().length > 0;
  const hasPo = typeof input.po_number === 'string' && input.po_number.trim().length > 0;
  if (hasInvoice || hasPo) {
    return { needs_phone_context: false, phone_context_prompt: null };
  }
  const hasNote = typeof input.phone_context_note === 'string' && input.phone_context_note.trim().length > 0;
  return {
    needs_phone_context: true,
    phone_context_prompt: hasNote
      ? 'Invoice/PO number is still missing (phone context note recorded). Confirm invoice reference before Zoho filing.'
      : 'Invoice or PO number is missing for this deal. Add the phone/WhatsApp context note or invoice reference before filing to Zoho.',
  };
}

export function assertValidStageTransition(current: DealStage, target: DealStage): void {
  if (!DEAL_STAGES.includes(target)) {
    throw new ZohoDealError(422, 'invalid_params', `Unknown deal stage "${String(target)}"`);
  }
  if (NEXT_STAGE[current] !== target) {
    throw new ZohoDealError(
      422,
      'invalid_stage_transition',
      `Cannot move deal from "${current}" directly to "${target}"; expected "${NEXT_STAGE[current] ?? 'terminal'}"`,
    );
  }
}

export function buildDealCanonicalFields(deal: {
  title: string;
  customer_name: string;
  stage: DealStage;
  margin: DealMarginSummary;
  invoice_number: string | null;
  po_number: string | null;
  phone_context_note: string | null;
  phone_context: PhoneContextEvaluation;
  zoho_filing_proposal_id: string | null;
  zoho_filing_state: ZohoFilingState;
  zoho_filing_receipt: string | null;
  occurred_at: string;
  completed_at: string | null;
  workspace: string;
  /** Existing raw fields to preserve unrelated canonical metadata (CR #23). */
  existingFields?: Record<string, Json>;
}): { [key: string]: Json } {
  const base = deal.existingFields ? { ...deal.existingFields } : {};
  const existingWorkspaces = Array.isArray(base.workspaces)
    ? base.workspaces.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
    : [];
  const workspaces = [
    deal.workspace,
    ...existingWorkspaces.filter((w) => w !== deal.workspace),
  ];

  const existingTags = Array.isArray(base.tags)
    ? base.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && !t.startsWith('stage:'))
    : [];
  const tags = [...new Set(['deal', 'zoho', `stage:${deal.stage}`, ...existingTags])];

  return {
    ...base,
    title: deal.title,
    record_kind: 'deal',
    source_channel: 'zoho',
    customer_name: deal.customer_name,
    deal_stage: deal.stage,
    currency: deal.margin.currency,
    sale_amount_paise: deal.margin.sale_amount_paise,
    vendor_cost_paise: deal.margin.vendor_cost_paise,
    gst_fees_paise: deal.margin.gst_fees_paise,
    net_margin_paise: deal.margin.net_margin_paise,
    margin_percent_bps: deal.margin.margin_percent_bps,
    invoice_number: deal.invoice_number,
    po_number: deal.po_number,
    phone_context_note: deal.phone_context_note,
    needs_phone_context: deal.phone_context.needs_phone_context,
    phone_context_prompt: deal.phone_context.phone_context_prompt,
    zoho_filing_proposal_id: deal.zoho_filing_proposal_id,
    zoho_filing_state: deal.zoho_filing_state,
    zoho_filing_receipt: deal.zoho_filing_receipt,
    workspaces,
    tags,
    occurred_at: deal.occurred_at,
    waiting_on: STAGE_WAITING_ON[deal.stage],
    completed_at: deal.completed_at,
  };
}

export function cleanOptionalText(val: unknown, maxLen: number): string | null {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') {
    throw new ZohoDealError(422, 'invalid_params', 'Expected a string value');
  }
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new ZohoDealError(422, 'invalid_params', `Field exceeds maximum length of ${maxLen} characters`);
  }
  return trimmed;
}

export interface ListDealsOptions {
  limit?: number;
  offset?: number;
}

export interface ListDealsResult {
  deals: DealRecordView[];
  has_more: boolean;
}

export interface ZohoDealStore {
  listDeals(opts?: ListDealsOptions): Promise<ListDealsResult>;
  getDeal(recordId: string): Promise<DealRecordView | null>;
  createDeal(input: CreateDealInput, now: Date): Promise<DealRecordView>;
  updateDeal(
    recordId: string,
    expectedVersionId: string,
    next: {
      stage: DealStage;
      margin: DealMarginSummary;
      invoice_number: string | null;
      po_number: string | null;
      phone_context_note: string | null;
      zoho_filing_proposal_id: string | null;
      zoho_filing_state: ZohoFilingState;
      zoho_filing_receipt: string | null;
      completed_at: string | null;
      notes: string;
      action: string;
      auditDetail?: Record<string, Json>;
    },
  ): Promise<DealRecordView>;
}

function safeNonNegPaiseFromStored(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.round(raw);
}

function rowToDealView(row: {
  id: string;
  current_version_id: string;
  content_hash: string;
  fields: Record<string, unknown>;
  body: string;
}): DealRecordView {
  const f = row.fields;
  const stage = (typeof f.deal_stage === 'string' && DEAL_STAGES.includes(f.deal_stage as DealStage)
    ? f.deal_stage
    : 'payment_received') as DealStage;
  const margin = computeDealMargin({
    sale_amount_paise: safeNonNegPaiseFromStored(f.sale_amount_paise),
    vendor_cost_paise: safeNonNegPaiseFromStored(f.vendor_cost_paise),
    gst_fees_paise: safeNonNegPaiseFromStored(f.gst_fees_paise),
  });
  const invoiceNumber = typeof f.invoice_number === 'string' ? f.invoice_number : null;
  const poNumber = typeof f.po_number === 'string' ? f.po_number : null;
  const phoneNote = typeof f.phone_context_note === 'string' ? f.phone_context_note : null;
  const phoneCtx = evaluatePhoneContextPrompt({
    invoice_number: invoiceNumber,
    po_number: poNumber,
    phone_context_note: phoneNote,
  });
  const filingState: ZohoFilingState =
    f.zoho_filing_state === 'pending_approval'
    || f.zoho_filing_state === 'approved_ready_to_file'
    || f.zoho_filing_state === 'approved_filed'
      ? f.zoho_filing_state
      : 'not_proposed';
  const rawWorkspaces = Array.isArray(f.workspaces) ? f.workspaces : [];
  const workspace = typeof rawWorkspaces[0] === 'string' && rawWorkspaces[0].trim()
    ? rawWorkspaces[0].trim()
    : 'Company';

  return {
    record_id: row.id,
    version_id: row.current_version_id,
    content_hash: row.content_hash,
    kind: 'deal',
    record_kind: 'deal',
    title: typeof f.title === 'string' ? f.title : 'Reseller Deal',
    customer_name: typeof f.customer_name === 'string' ? f.customer_name : 'Unknown Customer',
    workspace,
    stage,
    margin,
    invoice_number: invoiceNumber,
    po_number: poNumber,
    phone_context_note: phoneNote,
    needs_phone_context: phoneCtx.needs_phone_context,
    phone_context_prompt: phoneCtx.phone_context_prompt,
    zoho_filing_proposal_id: typeof f.zoho_filing_proposal_id === 'string' ? f.zoho_filing_proposal_id : null,
    zoho_filing_state: filingState,
    zoho_filing_receipt: typeof f.zoho_filing_receipt === 'string' ? f.zoho_filing_receipt : null,
    waiting_on: STAGE_WAITING_ON[stage],
    occurred_at: typeof f.occurred_at === 'string' ? f.occurred_at : new Date(0).toISOString(),
    completed_at: typeof f.completed_at === 'string' ? f.completed_at : null,
    notes: row.body,
  };
}

/**
 * Production Postgres store: reads exclusively from `v_lifemap_deals` (`security_invoker = true`)
 * restricted to `kind = 'deal'` (Qodo #09 / CR #25) and writes exclusively to canonical
 * `records` / `record_versions` + `audit_events`.
 */
export function createDbZohoDealStore(sql: Sql, tenantId: string): ZohoDealStore {
  return {
    async listDeals(opts: ListDealsOptions = {}) {
      const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 50)));
      const offset = Math.max(0, Math.floor(opts.offset ?? 0));
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<Array<{
          id: string;
          current_version_id: string;
          content_hash: string;
          fields: Record<string, unknown>;
          body: string;
        }>>`
          SELECT v.id, v.current_version_id, v.content_hash, v.fields, rv.body
            FROM v_lifemap_deals v
            JOIN record_versions rv ON rv.id = v.current_version_id AND rv.tenant_id = v.tenant_id
           WHERE v.kind = 'deal'
           ORDER BY v.occurred_at DESC NULLS LAST, v.id DESC
           LIMIT ${limit + 1}
           OFFSET ${offset}`;
        const hasMore = rows.length > limit;
        return {
          deals: rows.slice(0, limit).map(rowToDealView),
          has_more: hasMore,
        };
      });
    },

    async getDeal(recordId: string) {
      if (!UUID_RE.test(recordId)) {
        throw new ZohoDealError(422, 'invalid_params', 'Deal record ID must be a valid UUID');
      }
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<Array<{
          id: string;
          current_version_id: string;
          content_hash: string;
          fields: Record<string, unknown>;
          body: string;
        }>>`
          SELECT v.id, v.current_version_id, v.content_hash, v.fields, rv.body
            FROM v_lifemap_deals v
            JOIN record_versions rv ON rv.id = v.current_version_id AND rv.tenant_id = v.tenant_id
           WHERE v.id = ${recordId}
             AND v.kind = 'deal'`;
        return row ? rowToDealView(row) : null;
      });
    },

    async createDeal(input: CreateDealInput, now: Date) {
      const customerName = cleanOptionalText(input.customer_name, 160);
      if (!customerName) {
        throw new ZohoDealError(422, 'invalid_params', 'customer_name is required');
      }
      const title = cleanOptionalText(input.title, 200) ?? `Zoho Deal · ${customerName}`;
      const workspace = cleanOptionalText(input.workspace, 80) ?? 'Company';
      const invoiceNumber = cleanOptionalText(input.invoice_number, 80);
      const poNumber = cleanOptionalText(input.po_number, 80);
      const phoneNote = cleanOptionalText(input.phone_context_note, 500);
      const notes = cleanOptionalText(input.notes, 4_000) ?? '';
      const margin = computeDealMargin({
        sale_amount_paise: input.sale_amount_paise,
        vendor_cost_paise: input.vendor_cost_paise ?? 0,
        gst_fees_paise: input.gst_fees_paise ?? 0,
      });
      const phoneCtx = evaluatePhoneContextPrompt({
        invoice_number: invoiceNumber,
        po_number: poNumber,
        phone_context_note: phoneNote,
      });
      const occurredAt = now.toISOString();
      const fields = buildDealCanonicalFields({
        title,
        customer_name: customerName,
        stage: 'payment_received',
        margin,
        invoice_number: invoiceNumber,
        po_number: poNumber,
        phone_context_note: phoneNote,
        phone_context: phoneCtx,
        zoho_filing_proposal_id: null,
        zoho_filing_state: 'not_proposed',
        zoho_filing_receipt: null,
        occurred_at: occurredAt,
        completed_at: null,
        workspace,
      });
      const content = { fields, body: notes, attachments: [], trashed: false };
      const created = await withTenant(sql, tenantId, (tx) =>
        createRecord(tx, tenantId, {
          kind: 'deal',
          content,
          actor: { id: tenantId, kind: 'owner' },
          source: 'create',
          action: 'zoho.deal_create',
        }),
      );
      const hash = contentHash(created.recordId, 'deal', content);
      return rowToDealView({
        id: created.recordId,
        current_version_id: created.versionId,
        content_hash: hash,
        fields,
        body: notes,
      });
    },

    async updateDeal(recordId, expectedVersionId, next) {
      if (!UUID_RE.test(recordId)) {
        throw new ZohoDealError(422, 'invalid_params', 'Deal record ID must be a valid UUID');
      }
      try {
        return await withTenant(sql, tenantId, async (tx) => {
          const [rawRow] = await tx<Array<{
            id: string;
            current_version_id: string;
            content_hash: string;
            fields: Record<string, Json>;
            body: string;
          }>>`
            SELECT v.id, v.current_version_id, v.content_hash, v.fields, rv.body
              FROM v_lifemap_deals v
              JOIN record_versions rv ON rv.id = v.current_version_id AND rv.tenant_id = v.tenant_id
             WHERE v.id = ${recordId}
               AND v.kind = 'deal'`;
          if (!rawRow) throw new ZohoDealError(404, 'not_found', 'Deal record not found');
          const existing = rowToDealView(rawRow);
          const phoneCtx = evaluatePhoneContextPrompt({
            invoice_number: next.invoice_number,
            po_number: next.po_number,
            phone_context_note: next.phone_context_note,
          });
          const fields = buildDealCanonicalFields({
            title: existing.title,
            customer_name: existing.customer_name,
            stage: next.stage,
            margin: next.margin,
            invoice_number: next.invoice_number,
            po_number: next.po_number,
            phone_context_note: next.phone_context_note,
            phone_context: phoneCtx,
            zoho_filing_proposal_id: next.zoho_filing_proposal_id,
            zoho_filing_state: next.zoho_filing_state,
            zoho_filing_receipt: next.zoho_filing_receipt,
            occurred_at: existing.occurred_at,
            completed_at: next.completed_at,
            workspace: existing.workspace,
            existingFields: rawRow.fields,
          });
          const content = { fields, body: next.notes, attachments: [], trashed: false };
          const changed = await changeRecord(tx, tenantId, {
            recordId,
            baseVersionId: expectedVersionId,
            content,
            actor: { id: tenantId, kind: 'owner' },
            source: 'owner_edit',
            action: next.action,
            ...(next.auditDetail ? { audit: { detail: next.auditDetail } } : {}),
          });
          const hash = contentHash(recordId, 'deal', content);
          return rowToDealView({
            id: recordId,
            current_version_id: changed.versionId,
            content_hash: hash,
            fields,
            body: next.notes,
          });
        });
      } catch (err) {
        if (err instanceof RecordConflict) {
          throw new ZohoDealError(409, 'deal_conflict', 'Deal record changed since it was read');
        }
        throw err;
      }
    },
  };
}

/** In-memory canonical deal store for unit/HTTP tests without Postgres. */
export function createMemoryZohoDealStore(): ZohoDealStore & {
  clear(): void;
  /** Test helper to inspect raw stored canonical fields. */
  getRawFields(recordId: string): Record<string, Json> | null;
  /** Test helper to simulate a canonical edit to custom fields/tags/workspaces. */
  patchRawFields(recordId: string, patch: Record<string, Json>): void;
} {
  const deals = new Map<string, { view: DealRecordView; rawFields: Record<string, Json> }>();

  return {
    clear() {
      deals.clear();
    },
    getRawFields(recordId: string) {
      return deals.get(recordId)?.rawFields ?? null;
    },
    patchRawFields(recordId: string, patch: Record<string, Json>) {
      const entry = deals.get(recordId);
      if (!entry) return;
      const merged = { ...entry.rawFields, ...patch };
      const view = rowToDealView({
        id: entry.view.record_id,
        current_version_id: entry.view.version_id,
        content_hash: entry.view.content_hash,
        fields: merged,
        body: entry.view.notes,
      });
      deals.set(recordId, { view, rawFields: merged });
    },
    async listDeals(opts: ListDealsOptions = {}) {
      const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 50)));
      const offset = Math.max(0, Math.floor(opts.offset ?? 0));
      const all = [...deals.values()].map((e) => e.view);
      const slice = all.slice(offset, offset + limit);
      return { deals: slice, has_more: offset + limit < all.length };
    },
    async getDeal(recordId: string) {
      if (!UUID_RE.test(recordId)) {
        throw new ZohoDealError(422, 'invalid_params', 'Deal record ID must be a valid UUID');
      }
      return deals.get(recordId)?.view ?? null;
    },
    async createDeal(input: CreateDealInput, now: Date) {
      const customerName = cleanOptionalText(input.customer_name, 160);
      if (!customerName) {
        throw new ZohoDealError(422, 'invalid_params', 'customer_name is required');
      }
      const title = cleanOptionalText(input.title, 200) ?? `Zoho Deal · ${customerName}`;
      const workspace = cleanOptionalText(input.workspace, 80) ?? 'Company';
      const invoiceNumber = cleanOptionalText(input.invoice_number, 80);
      const poNumber = cleanOptionalText(input.po_number, 80);
      const phoneNote = cleanOptionalText(input.phone_context_note, 500);
      const notes = cleanOptionalText(input.notes, 4_000) ?? '';
      const margin = computeDealMargin({
        sale_amount_paise: input.sale_amount_paise,
        vendor_cost_paise: input.vendor_cost_paise ?? 0,
        gst_fees_paise: input.gst_fees_paise ?? 0,
      });
      const phoneCtx = evaluatePhoneContextPrompt({
        invoice_number: invoiceNumber,
        po_number: poNumber,
        phone_context_note: phoneNote,
      });
      const occurredAt = now.toISOString();
      const recordId = uuidv7();
      const versionId = uuidv7();
      const fields = buildDealCanonicalFields({
        title,
        customer_name: customerName,
        stage: 'payment_received',
        margin,
        invoice_number: invoiceNumber,
        po_number: poNumber,
        phone_context_note: phoneNote,
        phone_context: phoneCtx,
        zoho_filing_proposal_id: null,
        zoho_filing_state: 'not_proposed',
        zoho_filing_receipt: null,
        occurred_at: occurredAt,
        completed_at: null,
        workspace,
      });
      const hash = contentHash(recordId, 'deal', { fields, body: notes, attachments: [], trashed: false });
      const view = rowToDealView({
        id: recordId,
        current_version_id: versionId,
        content_hash: hash,
        fields,
        body: notes,
      });
      deals.set(recordId, { view, rawFields: fields });
      return view;
    },
    async updateDeal(recordId, expectedVersionId, next) {
      assertValidAuditAction(next.action);
      const entry = deals.get(recordId);
      if (!entry) throw new ZohoDealError(404, 'not_found', 'Deal record not found');
      const existing = entry.view;
      if (existing.version_id !== expectedVersionId) {
        throw new ZohoDealError(409, 'deal_conflict', 'Deal record changed since it was read');
      }
      const phoneCtx = evaluatePhoneContextPrompt({
        invoice_number: next.invoice_number,
        po_number: next.po_number,
        phone_context_note: next.phone_context_note,
      });
      const fields = buildDealCanonicalFields({
        title: existing.title,
        customer_name: existing.customer_name,
        stage: next.stage,
        margin: next.margin,
        invoice_number: next.invoice_number,
        po_number: next.po_number,
        phone_context_note: next.phone_context_note,
        phone_context: phoneCtx,
        zoho_filing_proposal_id: next.zoho_filing_proposal_id,
        zoho_filing_state: next.zoho_filing_state,
        zoho_filing_receipt: next.zoho_filing_receipt,
        occurred_at: existing.occurred_at,
        completed_at: next.completed_at,
        workspace: existing.workspace,
        existingFields: entry.rawFields,
      });
      const versionId = uuidv7();
      const hash = contentHash(recordId, 'deal', { fields, body: next.notes, attachments: [], trashed: false });
      const view = rowToDealView({
        id: recordId,
        current_version_id: versionId,
        content_hash: hash,
        fields,
        body: next.notes,
      });
      deals.set(recordId, { view, rawFields: fields });
      return view;
    },
  };
}

export interface ZohoApprovalVerifier {
  /** Returns the action proposal by ID (to verify `state === 'approved'`, `action_type === 'zoho.file_deal'`, binding, expiry, and params). */
  getActionProposal(
    proposalId: string,
  ): Promise<Pick<ActionProposal, 'id' | 'action_type' | 'state' | 'about_record_id' | 'params' | 'expires_at'> | null>;
}

/**
 * Approval-gated §11 Zoho filing helper: creates a pending `zoho.file_deal` ActionProposal.
 * NEVER writes to Zoho directly.
 */
export async function proposeZohoFiling(params: {
  deal: DealRecordView;
  records: Pick<NamBoxApi, 'createActionProposal'>;
  idempotencyKey?: string;
}): Promise<ActionProposal> {
  const { deal, records } = params;
  if (deal.stage !== 'cost_receipt') {
    throw new ZohoDealError(
      422,
      'invalid_stage_for_filing',
      `Deal must reach "cost_receipt" stage before proposing Zoho filing (currently "${deal.stage}")`,
    );
  }
  if (deal.needs_phone_context && !deal.phone_context_note) {
    throw new ZohoDealError(
      422,
      'needs_phone_context',
      deal.phone_context_prompt ?? 'Add invoice/PO number or phone context note before proposing Zoho filing',
    );
  }

  const actionParams: ActionParamsByType['zoho.file_deal'] = {
    deal_record_id: deal.record_id,
    deal_title: deal.title,
    customer_name: deal.customer_name,
    sale_amount_paise: deal.margin.sale_amount_paise,
    vendor_cost_paise: deal.margin.vendor_cost_paise,
    gst_fees_paise: deal.margin.gst_fees_paise,
    net_margin_paise: deal.margin.net_margin_paise,
    currency: 'INR',
    ...(deal.invoice_number ? { invoice_number: deal.invoice_number } : {}),
    ...(deal.po_number ? { po_number: deal.po_number } : {}),
    ...(deal.phone_context_note ? { phone_context_note: deal.phone_context_note } : {}),
  };

  return records.createActionProposal(
    'zoho.file_deal',
    actionParams,
    `File Zoho reseller deal "${deal.title}" for ${deal.customer_name} (net margin ${deal.margin.formatted_margin_inr})`,
    deal.record_id,
    params.idempotencyKey ?? `zoho-file-${deal.record_id}-${deal.version_id}`,
  );
}

/**
 * Verifies a §11 `zoho.file_deal` proposal is strictly `approved`, bound to this exact deal
 * (`about_record_id` AND `params.deal_record_id`), and matches the COMPLETE approved deal payload
 * (customer, title, financial amounts, invoice/PO, and phone_context_note) before allowing
 * finalization. Fails closed on any mismatch (CR #26, Qodo #02).
 */
export async function assertApprovedZohoProposal(params: {
  dealRecordId: string;
  expectedDeal: {
    title: string;
    customer_name: string;
    margin: DealMarginSummary;
    invoice_number: string | null;
    po_number: string | null;
    phone_context_note: string | null;
  };
  proposalId: string | undefined;
  verifier: ZohoApprovalVerifier | undefined;
}): Promise<string> {
  const proposalId = params.proposalId?.trim() ?? '';
  if (!proposalId) {
    throw new ZohoDealError(
      409,
      'not_approved',
      'Zoho filing requires an approved §11 action proposal (zoho.file_deal)',
    );
  }
  if (!params.verifier) {
    throw new ZohoDealError(
      409,
      'not_approved',
      'Approval verifier is not configured; refusing unverified Zoho filing',
    );
  }
  const proposal = await params.verifier.getActionProposal(proposalId);
  if (!proposal || proposal.action_type !== 'zoho.file_deal') {
    throw new ZohoDealError(
      409,
      'not_approved',
      'No matching zoho.file_deal action proposal found',
    );
  }
  if (proposal.state !== 'approved') {
    throw new ZohoDealError(
      409,
      'not_approved',
      `Zoho filing proposal is "${proposal.state}", not "approved" — nothing leaves without owner approval`,
    );
  }
  const targetId = params.dealRecordId.toLowerCase();
  if (!proposal.about_record_id || proposal.about_record_id.toLowerCase() !== targetId) {
    throw new ZohoDealError(
      409,
      'not_approved',
      'The approved Zoho filing proposal is missing or bound to a different deal record',
    );
  }
  const p = proposal.params ?? {};
  const paramDealId = typeof p.deal_record_id === 'string' ? p.deal_record_id.toLowerCase() : '';
  if (!paramDealId || paramDealId !== targetId) {
    throw new ZohoDealError(
      409,
      'not_approved',
      'Approved Zoho filing proposal params.deal_record_id does not match this deal record',
    );
  }
  const normOpt = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  if (
    normOpt(p.customer_name) !== normOpt(params.expectedDeal.customer_name)
    || (p.deal_title !== undefined && normOpt(p.deal_title) !== normOpt(params.expectedDeal.title))
    || p.sale_amount_paise !== params.expectedDeal.margin.sale_amount_paise
    || p.vendor_cost_paise !== params.expectedDeal.margin.vendor_cost_paise
    || p.gst_fees_paise !== params.expectedDeal.margin.gst_fees_paise
    || p.net_margin_paise !== params.expectedDeal.margin.net_margin_paise
    || normOpt(p.invoice_number) !== normOpt(params.expectedDeal.invoice_number)
    || normOpt(p.po_number) !== normOpt(params.expectedDeal.po_number)
    || normOpt(p.phone_context_note) !== normOpt(params.expectedDeal.phone_context_note)
  ) {
    throw new ZohoDealError(
      409,
      'approval_mismatch',
      'Deal customer, financials, invoice/PO, or phone context diverge from the approved Zoho filing proposal',
    );
  }
  return proposal.id;
}
