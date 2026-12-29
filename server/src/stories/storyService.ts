// R3-19 & R3-20 (D14): Canonical `story` Record & Multi-Sender Matcher.
// Stored strictly in canonical `records`/`record_versions` (`kind = 'story'`) + `record_relations`
// (`relation_type = 'part_of'`, from mail -> story) under tenant RLS (§11.5). Zero new DB tables.
//
// Invariants:
// - Strict PHI Isolation: rejects `phi`/`vault`/`held`/`patient_classified`/encrypted mail (403 phi_local_only).
// - OTP Auto-Skip: uses zero-AI `parseOtpOrSecurityAlert` so ephemeral OTP/security codes are NEVER matched.
// - Never silently auto-merges or auto-links: `suggestStoryForMail` is strictly read-only; linking and merging
//   only happen via explicit owner-confirmed mutations.
import type { Sql, TransactionSql } from 'postgres';
import { PhiLocalOnlyError } from '../ai/live/liveIntelligence.js';
import type { Json } from '../db/canonical.js';
import {
  changeRecord,
  createRecord,
  createRecordRelation,
  type Actor,
  type RelationType,
  type VersionContent,
} from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { parseOtpOrSecurityAlert } from '../extractors/otpSecurity.js';
import { parseSenderHeader } from '../guards/mixedSender.js';

export const STORY_KIND = 'story' as const;
export const STORY_RELATION_TYPE: RelationType = 'part_of';
export const STORY_ACTIVE_WINDOW_DAYS = 30;
export const STORY_AMOUNT_TOLERANCE = 0.01; // ±1%

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLINICAL_PHI_TAG_RE = /\b(patient|patients|clinical|clinic|medical|vault|phi)\b/i;

const GENERIC_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'yahoo.co.in',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'rediffmail.com',
  'aol.com',
]);

const REF_NO_RE =
  /\b(?:policy|invoice|inv|order|ord|ref(?:erence)?|claim|ticket|booking|awb|po|case|folio|application|receipt)\s*(?:no\.?|number|num|id|#)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]{3,24})\b/gi;
const AMOUNT_RE = /(?:rs\.?|inr|₹|\$|€|£)\s*([\d,]+(?:\.\d{1,2})?)/gi;

export class StoryNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;
  constructor(message = 'Story or mail record not found') {
    super(message);
    this.name = 'StoryNotFoundError';
  }
}

export class StoryValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'StoryValidationError';
  }
}

export interface StoryTimelineItem {
  id: string;
  title: string;
  sender: string;
  occurred_at: string;
  kept_summary: string;
  filing_folder: string | null;
}

export interface StorySummary {
  id: string;
  version_id: string;
  title: string;
  story_status: 'open' | 'closed';
  workspace: string | null;
  vendor: string | null;
  reference_no: string | null;
  filing_folder: string | null;
  story_summary: string;
  amount_inr: number | null;
  created_at: string;
  updated_at: string;
  items: StoryTimelineItem[];
}

export interface StorySuggestionResult {
  matched: boolean;
  story?: StorySummary;
  confidence: number;
  match_reasons: string[];
}

export interface OpenStoryHint {
  id: string;
  title: string;
  reference_no: string | null;
  vendor: string | null;
}

export interface CreateStoryInput {
  title: string;
  workspace?: string | null;
  vendor?: string | null;
  reference_no?: string | null;
  story_summary?: string | null;
  filing_folder?: string | null;
  amount_inr?: number | null;
  initial_mail_id?: string | null;
  idempotency_key?: string | null;
}

export interface LinkMailToStoryInput {
  mail_id: string;
  filing_folder?: string | null;
  summary_update?: string | null;
}

export interface StoryServiceOptions {
  sql: Sql;
  tenantId: string;
  actor?: Actor;
  now?: () => Date;
}

interface StoredRecordRow {
  record_id: string;
  version_id: string;
  kind: string;
  fields: Record<string, unknown>;
  body: string;
  sensitivity: string;
  has_fields_enc: boolean;
  has_body_enc: boolean;
  trashed: boolean;
  occurred_at: Date | string | null;
  created_at: Date | string;
}

interface LinkedMailRow extends StoredRecordRow {
  story_id: string;
  relation_created_at: Date | string;
}

function normalizeSensitivity(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().toLowerCase();
}

export function isStoredRecordPhiOrProtected(row: {
  sensitivity?: string;
  has_fields_enc?: boolean;
  has_body_enc?: boolean;
  fields?: Record<string, unknown>;
}): boolean {
  const sens = normalizeSensitivity(row.sensitivity);
  if (sens === 'phi' || sens === 'vault') return true;
  if (row.has_fields_enc === true || row.has_body_enc === true) return true;
  const f = row.fields ?? {};
  const fieldSens = normalizeSensitivity(f.sensitivity);
  if (fieldSens === 'phi' || fieldSens === 'vault') return true;
  if (f.patient_classified === true || f.is_phi === true || f.telemetry_excluded === true) return true;
  if (f.held === true || (typeof f.held === 'string' && f.held.trim() !== '')) return true;
  if (f.vault === true || (typeof f.vault === 'string' && f.vault.trim() !== '')) return true;
  const labels = [
    ...(Array.isArray(f.workspace_tags) ? f.workspace_tags : []),
    ...(Array.isArray(f.workspaces) ? f.workspaces : []),
    ...(Array.isArray(f.tags) ? f.tags : []),
    ...(Array.isArray(f.nb_labels) ? f.nb_labels : []),
  ];
  for (const label of labels) {
    if (typeof label === 'string' && CLINICAL_PHI_TAG_RE.test(label)) return true;
  }
  return false;
}

/** Normalizes a reference/invoice/policy/order number into uppercase alphanumeric form. */
export function normalizeReferenceNo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^#+/, '').replace(/[\s/_-]+/g, '').toUpperCase();
  if (cleaned.length < 4 || cleaned.length > 32) return null;
  if (!/\d/.test(cleaned)) return null;
  return cleaned;
}

/** Extracts normalized reference numbers from structured fields and subject/body text. */
export function extractReferenceNumbers(
  fields: Record<string, unknown>,
  subject: string,
  body: string,
): string[] {
  const found = new Set<string>();
  const directKeys = ['reference_no', 'invoice_number', 'po_number', 'reference_id', 'upi_utr'];
  for (const key of directKeys) {
    const norm = normalizeReferenceNo(fields[key]);
    if (norm) found.add(norm);
  }
  const combined = `${subject}\n${body.slice(0, 4000)}`;
  REF_NO_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REF_NO_RE.exec(combined)) !== null) {
    const norm = normalizeReferenceNo(match[1]);
    if (norm) found.add(norm);
  }
  return [...found];
}

/** Extracts domain root (e.g., `acmeinsurance.example` -> `acmeinsurance`) for non-generic domains. */
export function extractDomainRoot(domain: string | null | undefined): string | null {
  if (!domain) return null;
  const lower = domain.trim().toLowerCase();
  if (!lower || GENERIC_EMAIL_DOMAINS.has(lower)) return null;
  const parts = lower.split('.').filter(Boolean);
  if (parts.length === 0) return null;
  // Strip common mail subdomains like mail., alerts., billing., notifications.
  const ignoredSubdomains = new Set([
    'mail', 'email', 'alerts', 'alert', 'billing', 'noreply', 'no-reply',
    'notifications', 'notify', 'support', 'service', 'updates', 'info', 'www',
  ]);
  let candidate = parts[0]!;
  if (parts.length >= 3 && ignoredSubdomains.has(candidate)) {
    candidate = parts[1]!;
  }
  const clean = candidate.replace(/[^a-z0-9]/g, '');
  return clean.length >= 3 ? clean : null;
}

export function normalizeVendorToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/\b(?:pvt|ltd|limited|inc|llc|corp|india|co|private|services|solutions)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (clean.length < 3) return null;
  return clean;
}

export function extractVendorSignals(
  fields: Record<string, unknown>,
  sender: string,
): { vendor: string | null; domain: string | null; tokens: Set<string> } {
  const tokens = new Set<string>();
  const parsed = parseSenderHeader(sender);
  const domain = parsed.domain && !GENERIC_EMAIL_DOMAINS.has(parsed.domain) ? parsed.domain : null;
  const domainRoot = extractDomainRoot(domain);
  if (domainRoot) tokens.add(domainRoot);

  const candidateFields = [
    fields.vendor,
    fields.upi_merchant,
    fields.subscription_service,
    fields.counterparty,
    fields.expected_merchant,
    fields.issuer,
    parsed.displayName,
  ];
  let primaryVendor: string | null = null;
  for (const val of candidateFields) {
    const norm = normalizeVendorToken(val);
    if (norm) {
      if (!primaryVendor && typeof val === 'string') primaryVendor = val.trim();
      tokens.add(norm);
      const compact = norm.replace(/\s+/g, '');
      if (compact.length >= 3) tokens.add(compact);
      for (const word of norm.split(/\s+/)) {
        if (word.length >= 4) tokens.add(word);
      }
    }
  }
  return { vendor: primaryVendor, domain, tokens };
}

/** Extracts positive numeric amounts from canonical mail fields and currency patterns in text. */
export function extractAmountsInr(
  fields: Record<string, unknown>,
  subject: string,
  body: string,
): number[] {
  const amounts: number[] = [];
  const pushAmount = (val: unknown, divisor = 1) => {
    const n = typeof val === 'number' ? val : (typeof val === 'string' ? Number(val.replace(/,/g, '')) : NaN);
    if (Number.isFinite(n) && n > 0) {
      const scaled = Number((n / divisor).toFixed(2));
      if (scaled > 0 && !amounts.includes(scaled)) amounts.push(scaled);
    }
  };
  pushAmount(fields.amount_inr);
  pushAmount(fields.upi_amount_inr);
  pushAmount(fields.netbanking_amount_inr);
  pushAmount(fields.subscription_amount);
  pushAmount(fields.expected_amount_inr);
  pushAmount(fields.sale_amount_paise, 100);

  const combined = `${subject}\n${body.slice(0, 4000)}`;
  AMOUNT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AMOUNT_RE.exec(combined)) !== null) {
    pushAmount(match[1]);
  }
  return amounts;
}

export function amountsMatchWithinTolerance(
  a: number,
  b: number,
  tolerance = STORY_AMOUNT_TOLERANCE,
): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return false;
  if (a === b) return true;
  const maxVal = Math.max(a, b);
  return Math.abs(a - b) / maxVal <= tolerance;
}

function toIso(val: Date | string | null | undefined, fallback: string): string {
  if (!val) return fallback;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
}

function rowToTimelineItem(row: LinkedMailRow): StoryTimelineItem {
  const f = row.fields ?? {};
  const created = toIso(row.created_at, new Date(0).toISOString());
  const occurred = toIso(row.occurred_at ?? (typeof f.occurred_at === 'string' ? f.occurred_at : null), created);
  return {
    id: row.record_id,
    title: typeof f.title === 'string' && f.title.trim() ? f.title.trim() : '(Untitled mail)',
    sender: typeof f.sender === 'string' ? f.sender : (typeof f.from === 'string' ? f.from : ''),
    occurred_at: occurred,
    kept_summary: typeof f.kept_summary === 'string' ? f.kept_summary : '',
    filing_folder: typeof f.filing_folder === 'string' && f.filing_folder.trim() ? f.filing_folder.trim() : null,
  };
}

function rowToStorySummary(row: StoredRecordRow, items: StoryTimelineItem[]): StorySummary {
  const f = row.fields ?? {};
  const nowFallback = toIso(row.created_at, new Date(0).toISOString());
  const status = f.story_status === 'closed' ? 'closed' : 'open';
  const amountRaw = f.amount_inr;
  const amountInr =
    typeof amountRaw === 'number' && Number.isFinite(amountRaw) && amountRaw > 0
      ? amountRaw
      : null;
  const workspaceRaw = typeof f.workspace === 'string' && f.workspace.trim()
    ? f.workspace.trim()
    : (Array.isArray(f.workspaces) && typeof f.workspaces[0] === 'string' && f.workspaces[0].trim()
      ? f.workspaces[0].trim()
      : null);
  return {
    id: row.record_id,
    version_id: row.version_id,
    title: typeof f.title === 'string' && f.title.trim() ? f.title.trim() : 'Untitled Story',
    story_status: status,
    workspace: workspaceRaw,
    vendor: typeof f.vendor === 'string' && f.vendor.trim() ? f.vendor.trim() : null,
    reference_no: typeof f.reference_no === 'string' && f.reference_no.trim() ? f.reference_no.trim() : null,
    filing_folder: typeof f.filing_folder === 'string' && f.filing_folder.trim() ? f.filing_folder.trim() : null,
    story_summary: typeof f.story_summary === 'string' ? f.story_summary : '',
    amount_inr: amountInr,
    created_at: toIso(typeof f.story_created_at === 'string' ? f.story_created_at : null, nowFallback),
    updated_at: nowFallback,
    items,
  };
}

function assertUuid(id: string, fieldName: string): void {
  if (!UUID_RE.test(id)) {
    throw new StoryValidationError(`${fieldName} must be a valid UUID`);
  }
}

export class StoryService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly actor: Actor;
  private readonly nowFn: () => Date;

  constructor(opts: StoryServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.actor = opts.actor ?? { id: opts.tenantId, kind: 'owner' };
    this.nowFn = opts.now ?? (() => new Date());
  }

  private async loadStoryRow(tx: TransactionSql, storyId: string): Promise<StoredRecordRow | null> {
    const [row] = await tx<StoredRecordRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
             v.sensitivity,
             (v.fields_enc IS NOT NULL) AS has_fields_enc,
             (v.body_enc IS NOT NULL) AS has_body_enc,
             v.trashed, v.occurred_at, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${storyId}
         AND r.kind = ${STORY_KIND}
         AND v.trashed = false
    `;
    return row ?? null;
  }

  private async loadMailRow(tx: TransactionSql, mailId: string): Promise<StoredRecordRow | null> {
    const [row] = await tx<StoredRecordRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
             v.sensitivity,
             (v.fields_enc IS NOT NULL) AS has_fields_enc,
             (v.body_enc IS NOT NULL) AS has_body_enc,
             v.trashed, v.occurred_at, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${mailId}
         AND r.kind = 'mail'
         AND v.trashed = false
    `;
    return row ?? null;
  }

  private async loadLinkedItemsByStory(
    tx: TransactionSql,
    storyIds: readonly string[],
  ): Promise<Map<string, LinkedMailRow[]>> {
    const byStory = new Map<string, LinkedMailRow[]>();
    if (storyIds.length === 0) return byStory;

    const rows = await tx<LinkedMailRow[]>`
      SELECT rr.to_record_id AS story_id,
             rr.created_at AS relation_created_at,
             r.id AS record_id,
             v.id AS version_id,
             r.kind,
             v.fields,
             v.body,
             v.sensitivity,
             (v.fields_enc IS NOT NULL) AS has_fields_enc,
             (v.body_enc IS NOT NULL) AS has_body_enc,
             v.trashed,
             v.occurred_at,
             v.created_at
        FROM record_relations rr
        JOIN records r ON r.id = rr.from_record_id
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE rr.to_record_id = ANY(${storyIds as string[]}::uuid[])
         AND rr.relation_type = ${STORY_RELATION_TYPE}
         AND v.trashed = false
         AND v.sensitivity NOT IN ('phi', 'vault')
         AND v.fields_enc IS NULL
         AND v.body_enc IS NULL
       ORDER BY COALESCE(v.occurred_at, v.created_at) ASC, r.id ASC
    `;

    for (const row of rows) {
      if (isStoredRecordPhiOrProtected(row)) continue;
      const list = byStory.get(row.story_id) ?? [];
      list.push(row);
      byStory.set(row.story_id, list);
    }
    return byStory;
  }

  async listStories(opts: { q?: string; limit?: number } = {}): Promise<StorySummary[]> {
    const q = opts.q?.trim().toLowerCase() ?? '';
    const requestedLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.trunc(opts.limit)
      : 50;
    const boundedLimit = Math.max(1, Math.min(requestedLimit, 200));
    const sqlLimit = q ? 200 : boundedLimit;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const storyRows = await tx<StoredRecordRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${STORY_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
         ORDER BY v.created_at DESC, r.id DESC
         LIMIT ${sqlLimit}
      `;

      const safeRows = storyRows.filter((r) => !isStoredRecordPhiOrProtected(r));
      const linkedMap = await this.loadLinkedItemsByStory(
        tx,
        safeRows.map((r) => r.record_id),
      );

      const summaries = safeRows.map((row) =>
        rowToStorySummary(row, (linkedMap.get(row.record_id) ?? []).map(rowToTimelineItem)),
      );

      if (!q) return summaries.slice(0, boundedLimit);
      return summaries
        .filter((s) => {
          const haystack = [
            s.title,
            s.workspace ?? '',
            s.vendor ?? '',
            s.reference_no ?? '',
            s.story_summary,
            s.filing_folder ?? '',
            ...s.items.flatMap((i) => [i.title, i.sender, i.kept_summary]),
          ]
            .join(' ')
            .toLowerCase();
          return haystack.includes(q);
        })
        .slice(0, boundedLimit);
    });
  }

  /**
   * Returns compact 30-day active open story hints (titles + ref numbers + vendor only, strictly non-PHI)
   * for injection into AI triage prompts. Recency uses GREATEST(story version created_at, latest linked mail).
   */
  async listOpenStoryHints(limit = 15): Promise<OpenStoryHint[]> {
    const cutoff = new Date(this.nowFn().getTime() - STORY_ACTIVE_WINDOW_DAYS * 86_400_000);
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredRecordRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${STORY_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
           AND COALESCE(v.fields->>'story_status', 'open') <> 'closed'
           AND GREATEST(
             v.created_at,
             COALESCE(
               (SELECT MAX(rr.created_at)
                  FROM record_relations rr
                 WHERE rr.to_record_id = r.id
                   AND rr.relation_type = ${STORY_RELATION_TYPE}),
               v.created_at
             )
           ) >= ${cutoff}
         ORDER BY GREATEST(
             v.created_at,
             COALESCE(
               (SELECT MAX(rr.created_at)
                  FROM record_relations rr
                 WHERE rr.to_record_id = r.id
                   AND rr.relation_type = ${STORY_RELATION_TYPE}),
               v.created_at
             )
           ) DESC, r.id DESC
         LIMIT ${Math.max(1, Math.min(limit, 30))}
      `;
      return rows
        .filter((r) => !isStoredRecordPhiOrProtected(r))
        .map((r) => ({
          id: r.record_id,
          title: typeof r.fields.title === 'string' ? r.fields.title.trim() : 'Untitled Story',
          reference_no: typeof r.fields.reference_no === 'string' && r.fields.reference_no.trim()
            ? r.fields.reference_no.trim()
            : null,
          vendor: typeof r.fields.vendor === 'string' && r.fields.vendor.trim()
            ? r.fields.vendor.trim()
            : null,
        }));
    });
  }

  /**
   * Read-only multi-sender matcher against 30-day active open stories.
   * Rejects PHI/vault/held/encrypted mail with 403 PhiLocalOnlyError.
   * Skips ephemeral OTP/security codes via zero-AI extractor.
   * Never auto-links or auto-merges.
   */
  async suggestStoryForMail(mailId: string): Promise<StorySuggestionResult> {
    assertUuid(mailId, 'mail_id');
    const cutoff = new Date(this.nowFn().getTime() - STORY_ACTIVE_WINDOW_DAYS * 86_400_000);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const mailRow = await this.loadMailRow(tx, mailId);
      if (!mailRow) throw new StoryNotFoundError('Mail record not found');
      if (isStoredRecordPhiOrProtected(mailRow)) {
        throw new PhiLocalOnlyError('Patient / Classified or protected mail cannot be matched to stories.');
      }

      const subject = typeof mailRow.fields.title === 'string' ? mailRow.fields.title : '';
      const sender = typeof mailRow.fields.sender === 'string'
        ? mailRow.fields.sender
        : (typeof mailRow.fields.from === 'string' ? mailRow.fields.from : '');
      const body = mailRow.body ?? '';

      // OTP / Security Code Auto-Skip (zero-AI)
      const otpOrSecurity = parseOtpOrSecurityAlert({ subject, body, sender });
      if (otpOrSecurity !== null) {
        return { matched: false, confidence: 0, match_reasons: [] };
      }

      // Already linked story IDs for this mail (do not suggest a story it already belongs to)
      const existingLinks = await tx<{ to_record_id: string }[]>`
        SELECT to_record_id
          FROM record_relations
         WHERE from_record_id = ${mailId}
           AND relation_type = ${STORY_RELATION_TYPE}
      `;
      const alreadyLinkedStoryIds = new Set(existingLinks.map((r) => r.to_record_id));

      const openStories = await tx<StoredRecordRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${STORY_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
           AND COALESCE(v.fields->>'story_status', 'open') <> 'closed'
           AND GREATEST(
             v.created_at,
             COALESCE(
               (SELECT MAX(rr.created_at)
                  FROM record_relations rr
                 WHERE rr.to_record_id = r.id
                   AND rr.relation_type = ${STORY_RELATION_TYPE}),
               v.created_at
             )
           ) >= ${cutoff}
         ORDER BY GREATEST(
             v.created_at,
             COALESCE(
               (SELECT MAX(rr.created_at)
                  FROM record_relations rr
                 WHERE rr.to_record_id = r.id
                   AND rr.relation_type = ${STORY_RELATION_TYPE}),
               v.created_at
             )
           ) DESC, r.id DESC
         LIMIT 50
      `;

      const eligibleStories = openStories.filter(
        (s) => !alreadyLinkedStoryIds.has(s.record_id) && !isStoredRecordPhiOrProtected(s),
      );
      if (eligibleStories.length === 0) {
        return { matched: false, confidence: 0, match_reasons: [] };
      }

      const linkedMap = await this.loadLinkedItemsByStory(
        tx,
        eligibleStories.map((s) => s.record_id),
      );

      const mailRefs = new Set(extractReferenceNumbers(mailRow.fields, subject, body));
      const mailVendor = extractVendorSignals(mailRow.fields, sender);
      const mailAmounts = extractAmountsInr(mailRow.fields, subject, body);
      const mailTextLower = `${subject}\n${sender}\n${body.slice(0, 2000)}`.toLowerCase();

      let best: { story: StorySummary; confidence: number; reasons: string[] } | null = null;

      for (const storyRow of eligibleStories) {
        const linkedItems = linkedMap.get(storyRow.record_id) ?? [];
        const storyTitle = typeof storyRow.fields.title === 'string' ? storyRow.fields.title : '';
        const storySummaryText = typeof storyRow.fields.story_summary === 'string' ? storyRow.fields.story_summary : '';

        // Collect story signals from story record + its linked mail items
        const storyRefs = new Set<string>(
          extractReferenceNumbers(storyRow.fields, storyTitle, storySummaryText),
        );
        const storyVendorTokens = new Set<string>();
        const storyDomains = new Set<string>();
        const storyAmounts: number[] = extractAmountsInr(storyRow.fields, storyTitle, storySummaryText);

        const storyDirectVendor = normalizeVendorToken(storyRow.fields.vendor);
        if (storyDirectVendor) {
          storyVendorTokens.add(storyDirectVendor);
          storyVendorTokens.add(storyDirectVendor.replace(/\s+/g, ''));
          for (const w of storyDirectVendor.split(/\s+/)) {
            if (w.length >= 4) storyVendorTokens.add(w);
          }
        }

        for (const item of linkedItems) {
          const itemSubject = typeof item.fields.title === 'string' ? item.fields.title : '';
          const itemSender = typeof item.fields.sender === 'string'
            ? item.fields.sender
            : (typeof item.fields.from === 'string' ? item.fields.from : '');
          for (const ref of extractReferenceNumbers(item.fields, itemSubject, item.body ?? '')) {
            storyRefs.add(ref);
          }
          const itemVendor = extractVendorSignals(item.fields, itemSender);
          if (itemVendor.domain) storyDomains.add(itemVendor.domain);
          for (const tok of itemVendor.tokens) storyVendorTokens.add(tok);
          for (const amt of extractAmountsInr(item.fields, itemSubject, item.body ?? '')) {
            if (!storyAmounts.includes(amt)) storyAmounts.push(amt);
          }
        }

        let score = 0;
        const reasons: string[] = [];

        // 1. Normalized reference number match
        let matchedRef: string | null = null;
        for (const ref of mailRefs) {
          if (storyRefs.has(ref)) {
            matchedRef = ref;
            break;
          }
        }
        if (matchedRef) {
          score += 0.65;
          reasons.push(`reference_no:${matchedRef}`);
        }

        // 2. Vendor / sender domain match
        let vendorMatched = false;
        if (mailVendor.domain && storyDomains.has(mailVendor.domain)) {
          vendorMatched = true;
          reasons.push(`sender_domain:${mailVendor.domain}`);
        } else {
          for (const tok of mailVendor.tokens) {
            if (storyVendorTokens.has(tok)) {
              vendorMatched = true;
              reasons.push(`vendor:${tok}`);
              break;
            }
          }
          if (!vendorMatched && storyDirectVendor && mailTextLower.includes(storyDirectVendor)) {
            vendorMatched = true;
            reasons.push(`vendor:${storyDirectVendor}`);
          }
        }
        if (vendorMatched) {
          score += 0.35;
        }

        // 3. Amount match (exact or within ±1%)
        let matchedAmount = false;
        for (const ma of mailAmounts) {
          for (const sa of storyAmounts) {
            if (amountsMatchWithinTolerance(ma, sa, STORY_AMOUNT_TOLERANCE)) {
              matchedAmount = true;
              break;
            }
          }
          if (matchedAmount) break;
        }
        if (matchedAmount) {
          score += 0.30;
          reasons.push('amount');
        }

        const confidence = Number(Math.min(0.98, score).toFixed(2));
        if (confidence >= 0.55) {
          if (!best || confidence > best.confidence) {
            best = {
              story: rowToStorySummary(storyRow, linkedItems.map(rowToTimelineItem)),
              confidence,
              reasons,
            };
          }
        }
      }

      if (!best) {
        return { matched: false, confidence: 0, match_reasons: [] };
      }
      return {
        matched: true,
        story: best.story,
        confidence: best.confidence,
        match_reasons: best.reasons,
      };
    });
  }

  async createStory(input: CreateStoryInput): Promise<StorySummary> {
    const title = input.title?.trim() ?? '';
    if (!title || title.length > 200) {
      throw new StoryValidationError('title must be between 1 and 200 characters');
    }
    if (input.initial_mail_id) {
      assertUuid(input.initial_mail_id, 'initial_mail_id');
    }
    const workspace = typeof input.workspace === 'string' && input.workspace.trim()
      ? input.workspace.trim()
      : null;
    if (workspace && CLINICAL_PHI_TAG_RE.test(workspace)) {
      throw new PhiLocalOnlyError('Protected clinical/vault workspaces cannot create external stories.');
    }
    const idempotencyKey = typeof input.idempotency_key === 'string' && input.idempotency_key.trim()
      ? input.idempotency_key.trim().slice(0, 128)
      : null;

    const nowIso = this.nowFn().toISOString();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      if (idempotencyKey) {
        await tx`SELECT pg_advisory_xact_lock(72517, hashtext(${`${this.tenantId}:${idempotencyKey}`}))`;
        const [existingByKey] = await tx<StoredRecordRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
                 v.sensitivity,
                 (v.fields_enc IS NOT NULL) AS has_fields_enc,
                 (v.body_enc IS NOT NULL) AS has_body_enc,
                 v.trashed, v.occurred_at, v.created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.kind = ${STORY_KIND}
             AND v.trashed = false
             AND v.fields->>'idempotency_key' = ${idempotencyKey}
           ORDER BY v.created_at DESC
           LIMIT 1
        `;
        if (existingByKey) {
          const linkedMap = await this.loadLinkedItemsByStory(tx, [existingByKey.record_id]);
          return rowToStorySummary(
            existingByKey,
            (linkedMap.get(existingByKey.record_id) ?? []).map(rowToTimelineItem),
          );
        }
      }

      let initialMail: StoredRecordRow | null = null;
      if (input.initial_mail_id) {
        initialMail = await this.loadMailRow(tx, input.initial_mail_id);
        if (!initialMail) throw new StoryNotFoundError('Initial mail record not found');
        if (isStoredRecordPhiOrProtected(initialMail)) {
          throw new PhiLocalOnlyError('Patient / Classified or protected mail cannot be added to a story.');
        }
      }

      const initialMailSubject = initialMail && typeof initialMail.fields.title === 'string'
        ? initialMail.fields.title
        : '';
      const initialMailSender = initialMail && typeof initialMail.fields.sender === 'string'
        ? initialMail.fields.sender
        : (initialMail && typeof initialMail.fields.from === 'string' ? initialMail.fields.from : '');
      const inferredRefs = initialMail
        ? extractReferenceNumbers(initialMail.fields, initialMailSubject, initialMail.body ?? '')
        : [];
      const inferredVendor = initialMail
        ? extractVendorSignals(initialMail.fields, initialMailSender).vendor
        : null;
      const inferredAmounts = initialMail
        ? extractAmountsInr(initialMail.fields, initialMailSubject, initialMail.body ?? '')
        : [];

      const vendor = input.vendor?.trim() || inferredVendor || null;
      const referenceNo = input.reference_no?.trim() || inferredRefs[0] || null;
      const filingFolder = input.filing_folder?.trim() || null;
      const storySummary = input.story_summary?.trim() || '';
      const amountInr =
        typeof input.amount_inr === 'number' && Number.isFinite(input.amount_inr) && input.amount_inr > 0
          ? input.amount_inr
          : (inferredAmounts[0] ?? null);

      const fields: Record<string, Json> = {
        title,
        story_status: 'open',
        story_summary: storySummary,
        story_created_at: nowIso,
        ...(workspace ? { workspace, workspaces: [workspace] } : {}),
        ...(vendor ? { vendor } : {}),
        ...(referenceNo ? { reference_no: referenceNo } : {}),
        ...(filingFolder ? { filing_folder: filingFolder } : {}),
        ...(amountInr !== null ? { amount_inr: amountInr } : {}),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      };

      const content: VersionContent = {
        fields,
        body: storySummary,
        attachments: [],
        trashed: false,
      };

      const created = await createRecord(tx, this.tenantId, {
        kind: STORY_KIND,
        content,
        actor: this.actor,
        source: 'create',
        action: 'story.create',
      });

      if (initialMail) {
        await createRecordRelation(tx, this.tenantId, {
          fromRecordId: initialMail.record_id,
          toRecordId: created.recordId,
          relationType: STORY_RELATION_TYPE,
          actor: this.actor,
        });
      }

      const freshRow = await this.loadStoryRow(tx, created.recordId);
      const linkedMap = await this.loadLinkedItemsByStory(tx, [created.recordId]);
      return rowToStorySummary(
        freshRow!,
        (linkedMap.get(created.recordId) ?? []).map(rowToTimelineItem),
      );
    });
  }

  /**
   * Owner-confirmed 1-click link of a non-PHI mail into a story (idempotent if already linked).
   * Locks target story row (`FOR NO KEY UPDATE`) before reading relations or inserting edges
   * so concurrent merges cannot lose newly linked items.
   * Updates `story_summary` / `filing_folder` via audited `changeRecord` when provided.
   */
  async linkMailToStory(
    storyId: string,
    input: LinkMailToStoryInput,
  ): Promise<{ story: StorySummary; already_linked: boolean }> {
    assertUuid(storyId, 'story_id');
    assertUuid(input.mail_id, 'mail_id');

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // Lock story record before reading relations or inserting link (ordered consistently with mergeStories).
      await tx`
        SELECT id
          FROM records
         WHERE id = ANY(${[storyId]}::uuid[])
         ORDER BY id ASC
         FOR NO KEY UPDATE
      `;

      const storyRow = await this.loadStoryRow(tx, storyId);
      if (!storyRow) throw new StoryNotFoundError('Story not found');
      if (isStoredRecordPhiOrProtected(storyRow)) {
        throw new PhiLocalOnlyError('Protected story cannot be linked.');
      }

      const mailRow = await this.loadMailRow(tx, input.mail_id);
      if (!mailRow) throw new StoryNotFoundError('Mail record not found');
      if (isStoredRecordPhiOrProtected(mailRow)) {
        throw new PhiLocalOnlyError('Patient / Classified or protected mail cannot be linked to a story.');
      }

      const [existingEdge] = await tx<{ id: string }[]>`
        SELECT id
          FROM record_relations
         WHERE from_record_id = ${input.mail_id}
           AND to_record_id = ${storyId}
           AND relation_type = ${STORY_RELATION_TYPE}
         LIMIT 1
      `;

      let alreadyLinked = Boolean(existingEdge);
      if (!alreadyLinked) {
        try {
          await tx.savepoint(async (sp) => {
            await createRecordRelation(sp, this.tenantId, {
              fromRecordId: input.mail_id,
              toRecordId: storyId,
              relationType: STORY_RELATION_TYPE,
              actor: this.actor,
            });
          });
        } catch (err) {
          if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
            alreadyLinked = true;
          } else {
            throw err;
          }
        }
      }

      const summaryUpdate = typeof input.summary_update === 'string' ? input.summary_update.trim() : '';
      const folderUpdate = typeof input.filing_folder === 'string' ? input.filing_folder.trim() : '';

      const nextFields: Record<string, Json> = { ...(storyRow.fields as Record<string, Json>) };
      let needsUpdate = false;
      if (summaryUpdate) {
        const prevSummary = typeof nextFields.story_summary === 'string' ? nextFields.story_summary.trim() : '';
        if (!prevSummary) {
          nextFields.story_summary = summaryUpdate;
          needsUpdate = true;
        } else if (!prevSummary.includes(summaryUpdate)) {
          nextFields.story_summary = `${prevSummary}\n${summaryUpdate}`;
          needsUpdate = true;
        }
        // If prevSummary already contains summaryUpdate, preserve full prevSummary unchanged.
      }
      if (folderUpdate && nextFields.filing_folder !== folderUpdate) {
        nextFields.filing_folder = folderUpdate;
        needsUpdate = true;
      }

      if (needsUpdate) {
        await changeRecord(tx, this.tenantId, {
          recordId: storyId,
          baseVersionId: storyRow.version_id,
          content: {
            fields: nextFields,
            body: typeof nextFields.story_summary === 'string' ? nextFields.story_summary : storyRow.body,
            attachments: [],
            trashed: false,
          },
          actor: this.actor,
          source: 'owner_edit',
          action: 'story.link_update',
        });
      }

      const freshStory = await this.loadStoryRow(tx, storyId);
      const linkedMap = await this.loadLinkedItemsByStory(tx, [storyId]);
      return {
        story: rowToStorySummary(
          freshStory!,
          (linkedMap.get(storyId) ?? []).map(rowToTimelineItem),
        ),
        already_linked: alreadyLinked,
      };
    });
  }

  /**
   * Owner-confirmed manual merge: locks both target and source story records (`FOR NO KEY UPDATE`,
   * ordered by `id` to prevent deadlocks), moves all linked mail relations from `sourceStoryId`
   * into `targetStoryId`, and soft-trashes `sourceStoryId` via audited `changeRecord`.
   */
  async mergeStories(
    targetStoryId: string,
    sourceStoryId: string,
  ): Promise<{ story: StorySummary; merged_items_count: number }> {
    assertUuid(targetStoryId, 'target_story_id');
    assertUuid(sourceStoryId, 'source_story_id');
    if (targetStoryId === sourceStoryId) {
      throw new StoryValidationError('Cannot merge a story into itself');
    }

    const lockIds = [targetStoryId, sourceStoryId].sort();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      // Lock both story rows in deterministic id order before reading relations to prevent lost links or deadlocks.
      await tx`
        SELECT id
          FROM records
         WHERE id = ANY(${lockIds}::uuid[])
         ORDER BY id ASC
         FOR NO KEY UPDATE
      `;

      const targetRow = await this.loadStoryRow(tx, targetStoryId);
      if (!targetRow) throw new StoryNotFoundError('Target story not found');
      if (isStoredRecordPhiOrProtected(targetRow)) {
        throw new PhiLocalOnlyError('Protected story cannot be merged.');
      }
      const sourceRow = await this.loadStoryRow(tx, sourceStoryId);
      if (!sourceRow) throw new StoryNotFoundError('Source story not found');
      if (isStoredRecordPhiOrProtected(sourceRow)) {
        throw new PhiLocalOnlyError('Protected story cannot be merged.');
      }

      const sourceEdges = await tx<{ from_record_id: string }[]>`
        SELECT from_record_id
          FROM record_relations
         WHERE to_record_id = ${sourceStoryId}
           AND relation_type = ${STORY_RELATION_TYPE}
      `;
      const targetEdges = await tx<{ from_record_id: string }[]>`
        SELECT from_record_id
          FROM record_relations
         WHERE to_record_id = ${targetStoryId}
           AND relation_type = ${STORY_RELATION_TYPE}
      `;
      const existingTargetMailIds = new Set(targetEdges.map((e) => e.from_record_id));

      let mergedCount = 0;
      for (const edge of sourceEdges) {
        if (edge.from_record_id === targetStoryId) continue;
        if (existingTargetMailIds.has(edge.from_record_id)) continue;
        try {
          await tx.savepoint(async (sp) => {
            await createRecordRelation(sp, this.tenantId, {
              fromRecordId: edge.from_record_id,
              toRecordId: targetStoryId,
              relationType: STORY_RELATION_TYPE,
              actor: this.actor,
            });
          });
          existingTargetMailIds.add(edge.from_record_id);
          mergedCount += 1;
        } catch (err) {
          if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
            existingTargetMailIds.add(edge.from_record_id);
          } else {
            throw err;
          }
        }
      }

      // Enrich target story summary/metadata with any missing fields from source
      const nextTargetFields: Record<string, Json> = { ...(targetRow.fields as Record<string, Json>) };
      const srcFields = sourceRow.fields;
      let targetChanged = false;
      if (!nextTargetFields.workspace && typeof srcFields.workspace === 'string' && srcFields.workspace.trim()) {
        nextTargetFields.workspace = srcFields.workspace.trim();
        nextTargetFields.workspaces = [srcFields.workspace.trim()];
        targetChanged = true;
      }
      if (!nextTargetFields.vendor && typeof srcFields.vendor === 'string' && srcFields.vendor.trim()) {
        nextTargetFields.vendor = srcFields.vendor.trim();
        targetChanged = true;
      }
      if (!nextTargetFields.reference_no && typeof srcFields.reference_no === 'string' && srcFields.reference_no.trim()) {
        nextTargetFields.reference_no = srcFields.reference_no.trim();
        targetChanged = true;
      }
      if (!nextTargetFields.filing_folder && typeof srcFields.filing_folder === 'string' && srcFields.filing_folder.trim()) {
        nextTargetFields.filing_folder = srcFields.filing_folder.trim();
        targetChanged = true;
      }
      const srcSummary = typeof srcFields.story_summary === 'string' ? srcFields.story_summary.trim() : '';
      if (srcSummary) {
        const tgtSummary = typeof nextTargetFields.story_summary === 'string' ? nextTargetFields.story_summary.trim() : '';
        if (!tgtSummary) {
          nextTargetFields.story_summary = srcSummary;
          targetChanged = true;
        } else if (!tgtSummary.includes(srcSummary)) {
          nextTargetFields.story_summary = `${tgtSummary}\n${srcSummary}`;
          targetChanged = true;
        }
      }

      if (targetChanged) {
        await changeRecord(tx, this.tenantId, {
          recordId: targetStoryId,
          baseVersionId: targetRow.version_id,
          content: {
            fields: nextTargetFields,
            body: typeof nextTargetFields.story_summary === 'string' ? nextTargetFields.story_summary : targetRow.body,
            attachments: [],
            trashed: false,
          },
          actor: this.actor,
          source: 'owner_edit',
          action: 'story.merge_target',
          audit: { detail: { merged_from_story_id: sourceStoryId, merged_items_count: mergedCount } },
        });
      }

      // Soft-trash source story via audited changeRecord
      await changeRecord(tx, this.tenantId, {
        recordId: sourceStoryId,
        baseVersionId: sourceRow.version_id,
        content: {
          fields: {
            ...(sourceRow.fields as Record<string, Json>),
            story_status: 'closed',
            merged_into_story_id: targetStoryId,
          },
          body: sourceRow.body,
          attachments: [],
          trashed: true,
        },
        actor: this.actor,
        source: 'owner_edit',
        action: 'story.merge_source_trash',
        audit: { detail: { merged_into_story_id: targetStoryId } },
      });

      const freshTarget = await this.loadStoryRow(tx, targetStoryId);
      const linkedMap = await this.loadLinkedItemsByStory(tx, [targetStoryId]);
      return {
        story: rowToStorySummary(
          freshTarget!,
          (linkedMap.get(targetStoryId) ?? []).map(rowToTimelineItem),
        ),
        merged_items_count: mergedCount,
      };
    });
  }
}
