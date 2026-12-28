// GB9 (V2-22, V2-25, V2-29, V2-09, V2-33): Read-only projection service strictly over the
// canonical WITH (security_invoker = true) SQL VIEWs (`v_lifemap_money`, `v_lifemap_subscriptions`,
// `v_lifemap_open_loops`, `v_lifemap_deals`, `v_current_records`, `v_outbox_ledger`).
// Zero duplicate tables; tenant isolation enforced via withTenant + Postgres RLS.
import type { Sql } from 'postgres';
import type { ActionType, ProposalState } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { withTenant } from '../db/tenant.js';
import { isTrustedSender, parseSenderHeader } from '../guards/mixedSender.js';
import { INTERNAL_RECORD_KINDS_PG } from '../records/internalKinds.js';
import type {
  BulkCleanupMailItem,
  BulkCleanupSenderGroup,
  BulkCleanupViewResponse,
  LifeMapHistoryResponse,
  LifeMapItem,
  LifeMapResponse,
  OutboxCounts,
  OutboxLedgerItem,
  OutboxLinkedRecord,
  OutboxTab,
  OutboxViewResponse,
  SnoozedMailItem,
  SnoozedViewResponse,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function isValidIsoTimestamp(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = ISO_TS_RE.exec(v);
  if (!m) return false;
  const [, yStr, moStr, dStr, hStr, miStr, sStr] = m;
  const y = Number(yStr);
  const mo = Number(moStr);
  const d = Number(dStr);
  const h = Number(hStr);
  const mi = Number(miStr);
  const s = Number(sStr);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return false;
  }
  return !Number.isNaN(Date.parse(v));
}

interface DescCursor {
  t: string;
  id: string;
}

interface DueCursor {
  d: string | null;
  v: string;
  id: string;
}

function parseLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
    throw new ApiError(422, 'invalid_params', `limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return raw;
}

function encodeCursor(payload: DescCursor | DueCursor): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeDescCursor(raw: string | undefined): DescCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (
      !isValidIsoTimestamp(parsed.t)
      || typeof parsed.id !== 'string'
      || !UUID_RE.test(parsed.id)
    ) {
      throw new Error('invalid');
    }
    return { t: parsed.t, id: parsed.id };
  } catch {
    throw new ApiError(422, 'invalid_params', 'The pagination cursor is invalid');
  }
}

function decodeDueCursor(raw: string | undefined): DueCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    const validDue = parsed.d === null || isValidIsoTimestamp(parsed.d);
    if (
      !validDue
      || !isValidIsoTimestamp(parsed.v)
      || typeof parsed.id !== 'string'
      || !UUID_RE.test(parsed.id)
    ) {
      throw new Error('invalid');
    }
    return { d: parsed.d as string | null, v: parsed.v, id: parsed.id };
  } catch {
    throw new ApiError(422, 'invalid_params', 'The pagination cursor is invalid');
  }
}

function iso(v: Date | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : v;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

function extractTitle(fields: Record<string, unknown>, recordKind: string | null): string {
  return (
    asNonEmptyString(fields.title)
    ?? asNonEmptyString(fields.subject)
    ?? asNonEmptyString(fields.upi_display_label)
    ?? asNonEmptyString(fields.subscription_service)
    ?? asNonEmptyString(fields.expected_merchant)
    ?? asNonEmptyString(fields.counterparty)
    ?? asNonEmptyString(fields.upi_merchant)
    ?? asNonEmptyString(fields.bank_name)
    ?? (recordKind ? recordKind.replace(/_/g, ' ') : 'Untitled record')
  );
}

function extractSummary(fields: Record<string, unknown>, waitingOn: string | null): string | null {
  return (
    asNonEmptyString(fields.kept_summary)
    ?? asNonEmptyString(fields.upi_note)
    ?? asNonEmptyString(fields.summary)
    ?? asNonEmptyString(fields.next_step)
    ?? waitingOn
  );
}

interface ViewRecordRow {
  id: string;
  kind: string;
  record_kind: string | null;
  current_version_id: string;
  content_hash: string;
  seq: number;
  fields: Record<string, unknown>;
  workspaces: string[];
  tags: string[];
  waiting_on: string | null;
  due_at: Date | null;
  completed_at: Date | null;
  occurred_at: Date | null;
  version_created_at: Date;
  cursor_ts?: string | null;
  cursor_due_ts?: string | null;
  cursor_ver_ts?: string | null;
}

function toLifeMapItem(row: ViewRecordRow): LifeMapItem {
  const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
  return {
    id: row.id,
    kind: row.kind,
    record_kind: row.record_kind,
    current_version_id: row.current_version_id,
    content_hash: row.content_hash,
    seq: Number(row.seq),
    title: extractTitle(fields, row.record_kind),
    summary: extractSummary(fields, row.waiting_on),
    workspaces: Array.isArray(row.workspaces) ? row.workspaces : [],
    tags: Array.isArray(row.tags) ? row.tags : [],
    waiting_on: row.waiting_on,
    due_at: iso(row.due_at),
    completed_at: iso(row.completed_at),
    occurred_at: iso(row.occurred_at),
    version_created_at: iso(row.version_created_at) ?? new Date(0).toISOString(),
    fields,
  };
}

interface OutboxJoinedRow {
  id: string;
  action_type: ActionType;
  params: Record<string, unknown>;
  action_hash: string;
  state: ProposalState;
  origin: 'rule' | 'agent' | 'owner';
  on_behalf_of: string | null;
  rationale: string;
  expires_at: Date;
  about_record_id: string | null;
  created_at: Date;
  decided_at: Date | null;
  outcome: 'committed' | 'failed' | null;
  receipt: Record<string, unknown> | null;
  owner_note: string | null;
  sort_ts: Date;
  sort_ts_cursor: string;
  audit_reason: string | null;
  audit_receipt: Record<string, unknown> | null;
  rec_id: string | null;
  rec_version_id: string | null;
  rec_content_hash: string | null;
  rec_seq: number | null;
  rec_record_kind: string | null;
  rec_fields: Record<string, unknown> | null;
  rec_trashed: boolean | null;
  rec_erased_at: Date | null;
  rec_sensitivity: string | null;
}

export function classifyOutboxTab(state: ProposalState, outcome: 'committed' | 'failed' | null): OutboxTab {
  if (outcome === 'committed' || outcome === 'failed') return 'done';
  if (state === 'pending') return 'scheduled';
  if (state === 'approved') return 'queue';
  return 'done';
}

export interface ViewsServiceOptions {
  sql: Sql;
  tenantId: string;
  clock?: { now: () => Date };
}

export interface GetLifeMapOptions {
  workspace?: string;
  limit?: number;
  money_cursor?: string;
  needs_note_cursor?: string;
  subscriptions_cursor?: string;
  open_loops_cursor?: string;
  deals_cursor?: string;
}

export interface GetLifeMapHistoryOptions {
  workspace?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}

export interface GetOutboxOptions {
  tab?: OutboxTab | 'all';
  limit?: number;
  cursor?: string;
}

export class ViewsService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly now: () => Date;

  constructor(opts: ViewsServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.now = opts.clock ? () => opts.clock!.now() : () => new Date();
  }

  async getLifeMap(opts: GetLifeMapOptions = {}): Promise<LifeMapResponse> {
    const limit = parseLimit(opts.limit);
    const workspace = asNonEmptyString(opts.workspace);
    const moneyCursor = decodeDescCursor(opts.money_cursor);
    const needsNoteCursor = decodeDescCursor(opts.needs_note_cursor);
    const subsCursor = decodeDueCursor(opts.subscriptions_cursor);
    const loopsCursor = decodeDueCursor(opts.open_loops_cursor);
    const dealsCursor = decodeDescCursor(opts.deals_cursor);
    const nowDate = this.now();
    const upcomingHorizon = new Date(nowDate.getTime() + 30 * 24 * 60 * 60 * 1000);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // 1. Money & UPI (`v_lifemap_money`) — excludes bank statement closing balances from transaction spend totals.
      const [moneyAgg] = await tx<{
        total_count: string;
        total_amount_inr: string;
        needs_note_count: string;
      }[]>`
        SELECT count(*)::text AS total_count,
               coalesce(sum(
                 CASE
                   WHEN (fields->>'upi_amount_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'upi_amount_inr')::numeric
                   WHEN (fields->>'netbanking_amount_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'netbanking_amount_inr')::numeric
                   WHEN (fields->>'amount_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'amount_inr')::numeric
                   ELSE 0
                 END
               ), 0)::text AS total_amount_inr,
               count(*) FILTER (
                 WHERE record_kind IN ('upi', 'upi_transaction')
                   AND coalesce(btrim(fields->>'upi_note'), '') = ''
               )::text AS needs_note_count
          FROM v_lifemap_money
         WHERE completed_at IS NULL
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
      `;

      const moneyRows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               to_char(coalesce(occurred_at, version_created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
          FROM v_lifemap_money
         WHERE completed_at IS NULL
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (${moneyCursor ? moneyCursor.t : null}::timestamptz IS NULL
                OR coalesce(occurred_at, version_created_at) < ${moneyCursor ? moneyCursor.t : null}::timestamptz
                OR (coalesce(occurred_at, version_created_at) = ${moneyCursor ? moneyCursor.t : null}::timestamptz
                    AND id < ${moneyCursor ? moneyCursor.id : null}::uuid))
         ORDER BY coalesce(occurred_at, version_created_at) DESC, id DESC
         LIMIT ${limit + 1}
      `;

      const needsNoteRows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               to_char(coalesce(occurred_at, version_created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
          FROM v_lifemap_money
         WHERE completed_at IS NULL
           AND record_kind IN ('upi', 'upi_transaction')
           AND coalesce(btrim(fields->>'upi_note'), '') = ''
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (${needsNoteCursor ? needsNoteCursor.t : null}::timestamptz IS NULL
                OR coalesce(occurred_at, version_created_at) < ${needsNoteCursor ? needsNoteCursor.t : null}::timestamptz
                OR (coalesce(occurred_at, version_created_at) = ${needsNoteCursor ? needsNoteCursor.t : null}::timestamptz
                    AND id < ${needsNoteCursor ? needsNoteCursor.id : null}::uuid))
         ORDER BY coalesce(occurred_at, version_created_at) DESC, id DESC
         LIMIT ${limit + 1}
      `;

      // 2. Subscriptions & Renewals (`v_lifemap_subscriptions`) — excludes Cancelled and normalizes cadence to monthly.
      const [subsAgg] = await tx<{
        active_count: string;
        upcoming_renewals_count: string;
        monthly_total_inr: string;
      }[]>`
        SELECT count(*)::text AS active_count,
               count(*) FILTER (
                 WHERE due_at IS NOT NULL
                   AND due_at >= ${nowDate}::timestamptz
                   AND due_at <= ${upcomingHorizon}::timestamptz
               )::text AS upcoming_renewals_count,
               coalesce(round(sum(
                 CASE
                   WHEN (fields->>'subscription_amount') ~ '^-?[0-9]+(\\.[0-9]+)?$'
                        AND upper(coalesce(fields->>'subscription_currency', 'INR')) = 'INR'
                   THEN CASE lower(btrim(coalesce(fields->>'subscription_cadence', 'monthly')))
                     WHEN '' THEN (fields->>'subscription_amount')::numeric
                     WHEN 'monthly' THEN (fields->>'subscription_amount')::numeric
                     WHEN 'yearly' THEN (fields->>'subscription_amount')::numeric / 12.0
                     WHEN 'annual' THEN (fields->>'subscription_amount')::numeric / 12.0
                     WHEN 'annually' THEN (fields->>'subscription_amount')::numeric / 12.0
                     WHEN 'quarterly' THEN (fields->>'subscription_amount')::numeric / 3.0
                     WHEN 'weekly' THEN (fields->>'subscription_amount')::numeric * 52.0 / 12.0
                     ELSE 0
                   END
                   ELSE 0
                 END
               ), 2), 0)::text AS monthly_total_inr
          FROM v_lifemap_subscriptions
         WHERE completed_at IS NULL
           AND lower(btrim(coalesce(fields->>'subscription_status', 'active'))) <> 'cancelled'
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
      `;

      const subsRows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               CASE WHEN due_at IS NOT NULL THEN to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END AS cursor_due_ts,
               to_char(version_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ver_ts
          FROM v_lifemap_subscriptions
         WHERE completed_at IS NULL
           AND lower(btrim(coalesce(fields->>'subscription_status', 'active'))) <> 'cancelled'
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (
             ${subsCursor === null}::boolean
             OR (
               ${subsCursor?.d !== null && subsCursor !== null}::boolean
               AND (
                 due_at IS NULL
                 OR due_at > ${subsCursor?.d ?? null}::timestamptz
                 OR (
                   due_at = ${subsCursor?.d ?? null}::timestamptz
                   AND (
                     version_created_at < ${subsCursor?.v ?? null}::timestamptz
                     OR (version_created_at = ${subsCursor?.v ?? null}::timestamptz AND id < ${subsCursor?.id ?? null}::uuid)
                   )
                 )
               )
             )
             OR (
               ${subsCursor !== null && subsCursor.d === null}::boolean
               AND due_at IS NULL
               AND (
                 version_created_at < ${subsCursor?.v ?? null}::timestamptz
                 OR (version_created_at = ${subsCursor?.v ?? null}::timestamptz AND id < ${subsCursor?.id ?? null}::uuid)
               )
             )
           )
         ORDER BY due_at ASC NULLS LAST, version_created_at DESC, id DESC
         LIMIT ${limit + 1}
      `;

      // 3. Open Loops & Waiting-On (`v_lifemap_open_loops` — already filters completed_at IS NULL)
      const [loopsAgg] = await tx<{
        open_count: string;
        overdue_count: string;
      }[]>`
        SELECT count(*)::text AS open_count,
               count(*) FILTER (WHERE due_at IS NOT NULL AND due_at < ${nowDate}::timestamptz)::text AS overdue_count
          FROM v_lifemap_open_loops
         WHERE (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
      `;

      const loopsRows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               CASE WHEN due_at IS NOT NULL THEN to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END AS cursor_due_ts,
               to_char(version_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ver_ts
          FROM v_lifemap_open_loops
         WHERE (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (
             ${loopsCursor === null}::boolean
             OR (
               ${loopsCursor?.d !== null && loopsCursor !== null}::boolean
               AND (
                 due_at IS NULL
                 OR due_at > ${loopsCursor?.d ?? null}::timestamptz
                 OR (
                   due_at = ${loopsCursor?.d ?? null}::timestamptz
                   AND (
                     version_created_at < ${loopsCursor?.v ?? null}::timestamptz
                     OR (version_created_at = ${loopsCursor?.v ?? null}::timestamptz AND id < ${loopsCursor?.id ?? null}::uuid)
                   )
                 )
               )
             )
             OR (
               ${loopsCursor !== null && loopsCursor.d === null}::boolean
               AND due_at IS NULL
               AND (
                 version_created_at < ${loopsCursor?.v ?? null}::timestamptz
                 OR (version_created_at = ${loopsCursor?.v ?? null}::timestamptz AND id < ${loopsCursor?.id ?? null}::uuid)
               )
             )
           )
         ORDER BY due_at ASC NULLS LAST, version_created_at DESC, id DESC
         LIMIT ${limit + 1}
      `;

      // 4. Orders, Deals, Travel & Credentials (`v_lifemap_deals`)
      const [dealsAgg] = await tx<{
        active_count: string;
        total_value_inr: string;
      }[]>`
        SELECT count(*)::text AS active_count,
               coalesce(sum(
                 CASE
                   WHEN (fields->>'expected_amount_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'expected_amount_inr')::numeric
                   WHEN (fields->>'deal_value_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'deal_value_inr')::numeric
                   WHEN (fields->>'amount_inr') ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN (fields->>'amount_inr')::numeric
                   ELSE 0
                 END
               ), 0)::text AS total_value_inr
          FROM v_lifemap_deals
         WHERE completed_at IS NULL
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
      `;

      const dealsRows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               to_char(coalesce(occurred_at, version_created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
          FROM v_lifemap_deals
         WHERE completed_at IS NULL
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (${dealsCursor ? dealsCursor.t : null}::timestamptz IS NULL
                OR coalesce(occurred_at, version_created_at) < ${dealsCursor ? dealsCursor.t : null}::timestamptz
                OR (coalesce(occurred_at, version_created_at) = ${dealsCursor ? dealsCursor.t : null}::timestamptz
                    AND id < ${dealsCursor ? dealsCursor.id : null}::uuid))
         ORDER BY coalesce(occurred_at, version_created_at) DESC, id DESC
         LIMIT ${limit + 1}
      `;

      const paginateDesc = (rows: ViewRecordRow[]) => {
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const next_cursor = hasMore && last
          ? encodeCursor({
              t: last.cursor_ts ?? iso(last.occurred_at ?? last.version_created_at) ?? new Date(0).toISOString(),
              id: last.id,
            })
          : null;
        return { items: page.map(toLifeMapItem), next_cursor };
      };

      const paginateDue = (rows: ViewRecordRow[]) => {
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const next_cursor = hasMore && last
          ? encodeCursor({
              d: last.cursor_due_ts ?? iso(last.due_at),
              v: last.cursor_ver_ts ?? iso(last.version_created_at) ?? new Date(0).toISOString(),
              id: last.id,
            })
          : null;
        return { items: page.map(toLifeMapItem), next_cursor };
      };

      const moneyPage = paginateDesc(moneyRows);
      const needsNotePage = paginateDesc(needsNoteRows);
      const subsPage = paginateDue(subsRows);
      const loopsPage = paginateDue(loopsRows);
      const dealsPage = paginateDesc(dealsRows);

      return {
        generated_at: nowDate.toISOString(),
        workspace,
        money: {
          kpi: {
            total_count: Number(moneyAgg?.total_count ?? 0),
            total_amount_inr: Number(moneyAgg?.total_amount_inr ?? 0),
            needs_note_count: Number(moneyAgg?.needs_note_count ?? 0),
          },
          items: moneyPage.items,
          needs_note_items: needsNotePage.items,
          needs_note_next_cursor: needsNotePage.next_cursor,
          next_cursor: moneyPage.next_cursor,
        },
        subscriptions: {
          kpi: {
            active_count: Number(subsAgg?.active_count ?? 0),
            upcoming_renewals_count: Number(subsAgg?.upcoming_renewals_count ?? 0),
            monthly_total_inr: Number(subsAgg?.monthly_total_inr ?? 0),
          },
          items: subsPage.items,
          next_cursor: subsPage.next_cursor,
        },
        open_loops: {
          kpi: {
            open_count: Number(loopsAgg?.open_count ?? 0),
            overdue_count: Number(loopsAgg?.overdue_count ?? 0),
          },
          items: loopsPage.items,
          next_cursor: loopsPage.next_cursor,
        },
        deals: {
          kpi: {
            active_count: Number(dealsAgg?.active_count ?? 0),
            total_value_inr: Number(dealsAgg?.total_value_inr ?? 0),
          },
          items: dealsPage.items,
          next_cursor: dealsPage.next_cursor,
        },
      };
    });
  }

  async getLifeMapHistory(opts: GetLifeMapHistoryOptions = {}): Promise<LifeMapHistoryResponse> {
    const limit = parseLimit(opts.limit);
    const workspace = asNonEmptyString(opts.workspace);
    const q = asNonEmptyString(opts.q);
    const pattern = q ? `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const cursor = decodeDescCursor(opts.cursor);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [agg] = await tx<{ total_count: string }[]>`
        SELECT count(*)::text AS total_count
          FROM v_current_records
         WHERE deleted_at IS NULL
           AND NOT trashed
           AND kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
           AND completed_at IS NOT NULL
           AND sensitivity NOT IN ('phi', 'vault')
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (${pattern}::text IS NULL
                OR coalesce(fields->>'title', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'subject', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'kept_summary', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'upi_note', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'expected_merchant', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'subscription_service', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'counterparty', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'upi_merchant', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(record_kind, '') ILIKE ${pattern}::text ESCAPE '\\')
      `;

      const rows = await tx<ViewRecordRow[]>`
        SELECT id, kind, record_kind, current_version_id, content_hash, seq,
               fields, workspaces, tags, waiting_on, due_at, completed_at,
               occurred_at, version_created_at,
               to_char(completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
          FROM v_current_records
         WHERE deleted_at IS NULL
           AND NOT trashed
           AND kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
           AND completed_at IS NOT NULL
           AND sensitivity NOT IN ('phi', 'vault')
           AND (${workspace}::text IS NULL OR EXISTS (
                 SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = lower(${workspace}::text)
               ))
           AND (${pattern}::text IS NULL
                OR coalesce(fields->>'title', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'subject', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'kept_summary', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'upi_note', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'expected_merchant', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'subscription_service', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'counterparty', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(fields->>'upi_merchant', '') ILIKE ${pattern}::text ESCAPE '\\'
                OR coalesce(record_kind, '') ILIKE ${pattern}::text ESCAPE '\\')
           AND (${cursor ? cursor.t : null}::timestamptz IS NULL
                OR completed_at < ${cursor ? cursor.t : null}::timestamptz
                OR (completed_at = ${cursor ? cursor.t : null}::timestamptz AND id < ${cursor ? cursor.id : null}::uuid))
         ORDER BY completed_at DESC, id DESC
         LIMIT ${limit + 1}
      `;

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const next_cursor = hasMore && last && last.completed_at
        ? encodeCursor({ t: last.cursor_ts ?? iso(last.completed_at)!, id: last.id })
        : null;

      return {
        workspace,
        q,
        total_count: Number(agg?.total_count ?? 0),
        items: page.map(toLifeMapItem),
        next_cursor,
      };
    });
  }

  async getOutbox(opts: GetOutboxOptions = {}): Promise<OutboxViewResponse> {
    const tab = opts.tab ?? 'all';
    if (tab !== 'all' && tab !== 'scheduled' && tab !== 'queue' && tab !== 'done') {
      throw new ApiError(422, 'invalid_params', 'tab must be one of scheduled, queue, done, or all');
    }
    const limit = parseLimit(opts.limit);
    const cursor = decodeDescCursor(opts.cursor);
    const nowDate = this.now();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [agg] = await tx<{
        scheduled: string;
        queue: string;
        done: string;
        total: string;
      }[]>`
        SELECT count(*) FILTER (
                 WHERE state = 'pending' AND outcome IS NULL AND expires_at > ${nowDate}::timestamptz
               )::text AS scheduled,
               count(*) FILTER (WHERE state = 'approved' AND outcome IS NULL)::text AS queue,
               count(*) FILTER (
                 WHERE outcome IN ('committed', 'failed')
                    OR state IN ('refused', 'expired', 'superseded')
                    OR (state = 'pending' AND outcome IS NULL AND expires_at <= ${nowDate}::timestamptz)
               )::text AS done,
               count(*)::text AS total
          FROM v_outbox_ledger
      `;

      const counts: OutboxCounts = {
        scheduled: Number(agg?.scheduled ?? 0),
        queue: Number(agg?.queue ?? 0),
        done: Number(agg?.done ?? 0),
        total: Number(agg?.total ?? 0),
      };

      const rows = await tx<OutboxJoinedRow[]>`
        SELECT ol.id,
               ol.action_type,
               ap.params,
               ap.action_hash,
               ol.state,
               ol.origin,
               ap.on_behalf_of,
               ol.rationale,
               ol.expires_at,
               ol.about_record_id,
               ol.created_at,
               ol.decided_at,
               ol.outcome,
               ap.receipt,
               ap.owner_note,
               coalesce(ol.decided_at, ol.created_at) AS sort_ts,
               to_char(coalesce(ol.decided_at, ol.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_ts_cursor,
               ae.reason AS audit_reason,
               ae.receipt AS audit_receipt,
               r.id AS rec_id,
               r.current_version_id AS rec_version_id,
               r.content_hash AS rec_content_hash,
               r.seq AS rec_seq,
               r.record_kind AS rec_record_kind,
               r.fields AS rec_fields,
               r.trashed AS rec_trashed,
               r.erased_at AS rec_erased_at,
               r.sensitivity AS rec_sensitivity
          FROM v_outbox_ledger ol
          JOIN action_proposals ap
            ON ap.id = ol.id AND ap.tenant_id = ol.tenant_id
          LEFT JOIN v_current_records r
            ON r.id = ol.about_record_id
           AND r.tenant_id = ol.tenant_id
           AND r.deleted_at IS NULL
           AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
          LEFT JOIN LATERAL (
            SELECT reason, receipt
              FROM audit_events
             WHERE detail->>'action_proposal_id' = ol.id::text
               AND tenant_id = ol.tenant_id
               AND outcome <> 'conflicted'
             ORDER BY at DESC, id DESC
             LIMIT 1
          ) ae ON true
         WHERE (
           ${tab === 'all'}::boolean
           OR (${tab === 'scheduled'}::boolean AND ol.state = 'pending' AND ol.outcome IS NULL AND ol.expires_at > ${nowDate}::timestamptz)
           OR (${tab === 'queue'}::boolean AND ol.state = 'approved' AND ol.outcome IS NULL)
           OR (${tab === 'done'}::boolean AND (
                ol.outcome IN ('committed', 'failed')
                OR ol.state IN ('refused', 'expired', 'superseded')
                OR (ol.state = 'pending' AND ol.outcome IS NULL AND ol.expires_at <= ${nowDate}::timestamptz)
              ))
         )
           AND (${cursor ? cursor.t : null}::timestamptz IS NULL
                OR coalesce(ol.decided_at, ol.created_at) < ${cursor ? cursor.t : null}::timestamptz
                OR (coalesce(ol.decided_at, ol.created_at) = ${cursor ? cursor.t : null}::timestamptz
                    AND ol.id < ${cursor ? cursor.id : null}::uuid))
         ORDER BY coalesce(ol.decided_at, ol.created_at) DESC, ol.id DESC
         LIMIT ${limit + 1}
      `;

      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const next_cursor = hasMore && last
        ? encodeCursor({ t: last.sort_ts_cursor ?? iso(last.sort_ts) ?? new Date(0).toISOString(), id: last.id })
        : null;

      const items: OutboxLedgerItem[] = page.map((row) => {
        const isEffectivelyExpired =
          row.state === 'pending' && row.outcome === null && row.expires_at.getTime() <= nowDate.getTime();
        const effectiveState: ProposalState = isEffectivelyExpired ? 'expired' : row.state;
        let linked_record: OutboxLinkedRecord | null = null;
        if (row.rec_id && row.rec_version_id && row.rec_content_hash) {
          const sens = row.rec_sensitivity ?? 'normal';
          const isRestricted = sens === 'phi' || sens === 'vault';
          const recFields = row.rec_fields && typeof row.rec_fields === 'object' ? row.rec_fields : {};
          linked_record = {
            id: row.rec_id,
            version_id: row.rec_version_id,
            content_hash: row.rec_content_hash,
            seq: Number(row.rec_seq ?? 1),
            title: isRestricted ? 'Held: possible patient mail' : extractTitle(recFields, row.rec_record_kind),
            kept_summary: isRestricted ? null : asNonEmptyString(recFields.kept_summary),
            can_edit: !isRestricted && !row.rec_trashed && row.rec_erased_at === null,
            sensitivity: sens,
          };
        }

        return {
          id: row.id,
          action_type: row.action_type,
          params: row.params && typeof row.params === 'object' ? row.params : {},
          action_hash: row.action_hash,
          state: effectiveState,
          origin: row.origin,
          on_behalf_of: row.on_behalf_of,
          rationale: row.rationale,
          expires_at: iso(row.expires_at) ?? new Date(0).toISOString(),
          about_record_id: row.about_record_id,
          created_at: iso(row.created_at) ?? new Date(0).toISOString(),
          decided_at: iso(row.decided_at),
          outcome: row.outcome,
          receipt: row.receipt ?? row.audit_receipt ?? null,
          owner_note: row.owner_note,
          tab: classifyOutboxTab(effectiveState, row.outcome),
          failure_reason: row.outcome === 'failed' ? row.audit_reason ?? null : null,
          linked_record,
        };
      });

      return {
        tab,
        counts,
        items,
        next_cursor,
      };
    });
  }

  /**
   * R3-15: Read-only canonical view of currently snoozed mail (`snoozed_until > now`).
   * Expired snoozes automatically drop out of this view and resurface in Inbox at read time.
   */
  async getSnoozed(opts: { limit?: number } = {}): Promise<SnoozedViewResponse> {
    const limit = parseLimit(opts.limit);
    const now = this.now();
    const nowIso = now.toISOString();
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<{
        id: string;
        current_version_id: string;
        content_hash: string;
        workspaces: string[] | null;
        tags: string[] | null;
        sensitivity: string;
        fields: Record<string, unknown> | null;
        total_count: number;
      }[]>`
        SELECT id, current_version_id, content_hash, workspaces, tags, sensitivity, fields,
               count(*) OVER()::int AS total_count
          FROM v_current_records
         WHERE kind = 'mail'
           AND NOT trashed
           AND deleted_at IS NULL
           AND coalesce(fields->'gmail_state'->>'location', '') NOT IN ('trash', 'trashed', 'gone')
           AND coalesce(fields->>'inbox_state', 'triage') = 'snoozed'
           AND CASE
             WHEN (fields->>'snoozed_until') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?Z$'
             THEN (fields->>'snoozed_until') > ${nowIso}
             ELSE false
           END
         ORDER BY (fields->>'snoozed_until') ASC, id ASC
         LIMIT ${limit}`;

      const items: SnoozedMailItem[] = rows.map((row) => {
        const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
        return {
          id: row.id,
          current_version_id: row.current_version_id,
          content_hash: row.content_hash,
          title: extractTitle(fields, null),
          sender: asNonEmptyString(fields.sender),
          snoozed_until: asNonEmptyString(fields.snoozed_until) ?? nowIso,
          snooze_note: asNonEmptyString(fields.snooze_note),
          workspaces: Array.isArray(row.workspaces) ? row.workspaces : [],
          tags: Array.isArray(row.tags) ? row.tags : [],
          sensitivity: row.sensitivity,
          fields,
        };
      });

      return {
        generated_at: nowIso,
        total_count: rows[0]?.total_count ?? 0,
        items,
      };
    });
  }

  /**
   * R3-14 (#16, D5, M2): Returns non-PHI, non-vault, non-held inbox mail proposed for
   * `bin` / `spam` / `unsubscribe`, grouped by normalized sender with `confidence`,
   * `has_attachments`, `trusted_sender` warning flags, and `proposal_reason`.
   */
  async getBulkCleanup(opts: { limit?: number } = {}): Promise<BulkCleanupViewResponse> {
    const limit = parseLimit(opts.limit ?? MAX_LIMIT);
    const now = this.now();
    const nowIso = now.toISOString();
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<{
        id: string;
        fields: Record<string, unknown> | null;
        occurred_at: Date | string | null;
        created_at: Date | string;
      }[]>`
        SELECT id, fields, occurred_at, created_at
          FROM v_current_records
         WHERE kind = 'mail'
           AND NOT trashed
           AND deleted_at IS NULL
           AND sensitivity NOT IN ('phi', 'vault')
           AND coalesce(fields->>'sensitivity', 'normal') <> 'phi'
           AND fields->>'held' IS NULL
           AND coalesce(fields->>'patient_classified', 'false') <> 'true'
           AND coalesce(lower(fields->>'disposition'), '') <> 'keep'
           AND coalesce(fields->>'inbox_state', 'triage') NOT IN ('triaged', 'archived', 'done')
           AND coalesce(fields->'gmail_state'->>'location', '') NOT IN ('trash', 'trashed', 'gone')
           AND (
             lower(coalesce(fields->>'proposed_action', '')) IN ('bin', 'trash', 'mail.trash', 'ignore_and_bin', 'spam', 'mark_spam', 'unsubscribe', 'mail.unsubscribe')
             OR lower(coalesce(fields->>'disposition', '')) IN ('bin', 'trash', 'mail.trash', 'ignore_and_bin', 'spam', 'mark_spam', 'unsubscribe', 'mail.unsubscribe')
             OR fields->>'ai_suggestion' ~* '"(action|proposed_action|disposition)"\\s*:\\s*"(bin|trash|mail\\.trash|ignore_and_bin|spam|mark_spam|unsubscribe|mail\\.unsubscribe)"'
             OR fields->>'decision_suggestion' ~* '"(action|proposed_action|disposition)"\\s*:\\s*"(bin|trash|mail\\.trash|ignore_and_bin|spam|mark_spam|unsubscribe|mail\\.unsubscribe)"'
             OR fields->>'ml_suggestion' ~* '"(action|proposed_action|disposition)"\\s*:\\s*"(bin|trash|mail\\.trash|ignore_and_bin|spam|mark_spam|unsubscribe|mail\\.unsubscribe)"'
             OR fields->>'rule_suggestion' ~* '"(action|proposed_action|disposition)"\\s*:\\s*"(bin|trash|mail\\.trash|ignore_and_bin|spam|mark_spam|unsubscribe|mail\\.unsubscribe)"'
           )
           AND NOT (
             coalesce(fields->>'inbox_state', 'triage') = 'snoozed'
             AND CASE
               WHEN (fields->>'snoozed_until') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?Z$'
               THEN (fields->>'snoozed_until') > ${nowIso}
               ELSE false
             END
           )
           AND NOT EXISTS (
             SELECT 1 FROM action_proposals ap
              WHERE ap.state = 'approved'
                AND ap.outcome IS DISTINCT FROM 'failed'
                AND (
                  (
                    ap.action_type IN ('mail.archive', 'mail.trash', 'mail.delete_forever', 'mail.unsubscribe')
                    AND (ap.about_record_id = v_current_records.id OR ap.params->>'mail_id' = v_current_records.id::text)
                  )
                  OR (
                    ap.action_type = 'mail.trash_batch'
                    AND ap.outcome IS NULL
                    AND ap.params->'mail_ids' ? v_current_records.id::text
                  )
                )
           )
         ORDER BY coalesce(occurred_at, created_at) DESC, id DESC
         LIMIT ${limit}`;

      const bySender = new Map<string, BulkCleanupMailItem[]>();
      let totalMails = 0;

      for (const row of rows) {
        if (totalMails >= limit) break;
        const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
        const proposal = extractCleanupProposal(fields);
        if (!proposal) continue;

        const rawSender = asNonEmptyString(fields.sender) ?? 'unknown@sender.invalid';
        const parsedSender = parseSenderHeader(rawSender);
        const sender = parsedSender.email || rawSender.toLowerCase();
        const senderDomain = parsedSender.domain || (sender.includes('@') ? sender.split('@')[1] ?? '' : '');
        const hasAttachments =
          fields.has_pdf_attachment === true
          || (Array.isArray(fields.attachments) && fields.attachments.length > 0);
        const trustedSender = isTrustedSender(rawSender);
        const canUnsubscribe = Boolean(
          asNonEmptyString(fields.list_unsubscribe_url) || asNonEmptyString(fields.list_unsubscribe_mailto),
        );
        const authDkim = asNonEmptyString(fields.auth_dkim);

        const item: BulkCleanupMailItem = {
          id: row.id,
          title: extractTitle(fields, null),
          sender,
          sender_domain: senderDomain,
          sent_at: asNonEmptyString(fields.sent_at) ?? iso(row.occurred_at) ?? iso(row.created_at),
          proposed_action: proposal.action,
          confidence: proposal.confidence,
          has_attachments: hasAttachments,
          trusted_sender: trustedSender,
          proposal_reason: proposal.reason,
          can_unsubscribe: canUnsubscribe,
          auth_dkim: authDkim,
        };
        const list = bySender.get(sender) ?? [];
        list.push(item);
        bySender.set(sender, list);
        totalMails += 1;
      }

      const groups: BulkCleanupSenderGroup[] = [...bySender.entries()]
        .map(([sender, items]) => {
          const hasAttachments = items.some((i) => i.has_attachments);
          const trustedSender = items.some((i) => i.trusted_sender);
          const confidences = items.map((i) => i.confidence);
          const warnings: string[] = [];
          if (trustedSender) warnings.push('Trusted sender — review carefully before binning');
          if (hasAttachments) warnings.push('Contains attachments');
          return {
            sender,
            sender_domain: items[0]!.sender_domain,
            count: items.length,
            max_confidence: Math.max(...confidences),
            min_confidence: Math.min(...confidences),
            has_attachments: hasAttachments,
            trusted_sender: trustedSender,
            warning: warnings.length > 0 ? warnings.join('; ') : null,
            proposal_reason: items[0]!.proposal_reason,
            mail_ids: items.map((i) => i.id),
            items,
          };
        })
        .sort((a, b) => (b.count - a.count) || a.sender.localeCompare(b.sender));

      return {
        generated_at: now.toISOString(),
        total_mails: totalMails,
        max_batch_size: 50,
        groups,
      };
    });
  }
}

function normalizeCleanupAction(raw: unknown): 'bin' | 'spam' | 'unsubscribe' | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'bin' || v === 'trash' || v === 'mail.trash' || v === 'ignore_and_bin') return 'bin';
  if (v === 'spam' || v === 'mark_spam') return 'spam';
  if (v === 'unsubscribe' || v === 'mail.unsubscribe') return 'unsubscribe';
  return null;
}

function extractCleanupProposal(
  fields: Record<string, unknown>,
): { action: 'bin' | 'spam' | 'unsubscribe'; confidence: number; reason: string } | null {
  // Finding #8: Honor owner's explicit Keep rescue BEFORE inspecting AI/ML/Rule suggestions.
  if (typeof fields.disposition === 'string' && fields.disposition.trim().toLowerCase() === 'keep') {
    return null;
  }

  for (const key of ['ai_suggestion', 'decision_suggestion', 'ml_suggestion', 'rule_suggestion'] as const) {
    const raw = fields[key];
    if (!raw) continue;
    let obj: Record<string, unknown> | null = null;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        continue;
      }
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      obj = raw as Record<string, unknown>;
    }
    if (!obj) continue;
    const action = normalizeCleanupAction(obj.action ?? obj.proposed_action ?? obj.disposition);
    if (!action) continue;
    const conf = typeof obj.confidence === 'number' && Number.isFinite(obj.confidence)
      ? Math.max(0, Math.min(1, obj.confidence))
      : 0.85;
    const reason = asNonEmptyString(obj.rationale)
      ?? asNonEmptyString(obj.reason)
      ?? asNonEmptyString(obj.summary)
      ?? `Proposed for ${action} by ${key.replace('_suggestion', '')}`;
    return { action, confidence: conf, reason };
  }

  const direct = normalizeCleanupAction(fields.proposed_action ?? fields.disposition);
  if (direct) {
    const conf = typeof fields.proposal_confidence === 'number' && Number.isFinite(fields.proposal_confidence)
      ? Math.max(0, Math.min(1, fields.proposal_confidence))
      : 0.85;
    const reason = asNonEmptyString(fields.proposal_reason) ?? `Proposed for ${direct}`;
    return { action: direct, confidence: conf, reason };
  }
  return null;
}
