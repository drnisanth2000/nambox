// R3-22 (D19): Self-Improving Pure-TypeScript Template Parser.
// - Pure TypeScript (<1 ms runtime matching, $0, zero external calls, zero Python RAM).
// - Stored in canonical `records`/`record_versions` (`kind = 'parser_template'`) under tenant RLS (§11.5).
// - Bound to composite 3-signal fingerprint (`D16`, `compositeFingerprint.ts`).
// - Synthesis requires >= 2 owner-approved non-PHI examples in the same cluster,
//   strict C3 `checkLeak(..., { strict: true })` pass (fail-closed), AND 100% back-test pass.
// - Self-healing drift demotion: `DRIFT_CONSECUTIVE_TRIGGER = 2` consecutive overrides
//   (or extraction mismatch) automatically demotes `status: 'demoted'` via audited `changeRecord`.
// - Strictly proposal-only (Rule 3): NEVER auto-executes actions.
import type { Sql, TransactionSql } from 'postgres';
import { checkLeak, type HitKind } from '../ai/leak/leak.js';
import { PhiLocalOnlyError } from '../ai/live/liveIntelligence.js';
import type { Json } from '../db/canonical.js';
import {
  changeRecord,
  createRecord,
  type Actor,
  type VersionContent,
} from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  computeCompositeFingerprint,
  isDestructiveRuleAction,
  type CompositeAttachmentLike,
  type CompositeFingerprint,
} from '../guards/compositeFingerprint.js';
import {
  extractAmountsInr,
  extractReferenceNumbers,
  isStoredRecordPhiOrProtected,
} from '../stories/storyService.js';

export const PARSER_TEMPLATE_KIND = 'parser_template' as const;
export const MIN_EXAMPLES_TO_SYNTHESIZE = 2;
export const DRIFT_CONSECUTIVE_TRIGGER = 2;
export const TEMPLATE_MATCH_CONFIDENCE = 0.92;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_DISPOSITIONS = new Set(['keep', 'archive', 'bin', 'unsubscribe'] as const);
const INDIA_FY_RE = /\bFY\s*\d{4}-\d{2}\b/gi;

const MONTHS_RE =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

const ISO_DATE_RE = /\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g;
const DMY_DATE_RE = /\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g;
const DAY_MONTH_DATE_RE = new RegExp(
  `\\b(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[\\s/-]+${MONTHS_RE}\\.?(?:[\\s,/-]+'?\\d{2,4})?\\b`,
  'gi',
);
const MONTH_DAY_DATE_RE = new RegExp(
  `\\b${MONTHS_RE}\\.?[\\s/-]+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:[\\s,/-]+'?\\d{2,4})?\\b`,
  'gi',
);
const MONTH_YEAR_DATE_RE = new RegExp(
  `\\b${MONTHS_RE}\\.?(?:[\\s,/-]+\\d{4}|[\\s,/-]*['’]\\d{2})\\b`,
  'gi',
);
const CURRENCY_AMT_RE = /(?:rs\.?|inr|₹|\$|€|£)\s*\d[\d,]*(?:\.\d{1,2})?/gi;
const UUID_TOKEN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ALPHANUM_ID_RE = /\b[A-Z]{2,6}[-/#]\d[A-Z0-9/-]{1,20}\b/gi;
const DIGITS_RE = /\b\d[\d,]*(?:\.\d+)?\b/g;

export type TemplateDisposition = 'keep' | 'archive' | 'bin' | 'unsubscribe';
export type TemplateStatus = 'pending' | 'active' | 'demoted';

export class TemplateNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;
  constructor(message = 'Template or mail record not found') {
    super(message);
    this.name = 'TemplateNotFoundError';
  }
}

export class TemplateValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'TemplateValidationError';
  }
}

export class TemplateLeakBlockedError extends Error {
  readonly status = 422 as const;
  readonly code = 'leak_blocked' as const;
  readonly hits: readonly HitKind[];
  constructor(hits: readonly HitKind[], message = 'Synthesized template failed strict C3 PII leak check and was not saved.') {
    super(message);
    this.name = 'TemplateLeakBlockedError';
    this.hits = hits;
  }
}

export interface StoredTemplateExample {
  record_id: string;
  generalized_subject: string;
  generalized_body: string;
  disposition: TemplateDisposition;
  workspaces: string[];
  tags: string[];
  filing_folder_pattern: string | null;
}

export interface ParserTemplateRecord {
  id: string;
  version_id: string;
  status: TemplateStatus;
  fingerprint_key: string;
  sender_domain: string;
  mail_category: CompositeFingerprint['mail_category'];
  has_attachment: boolean;
  attachment_exts: string[];
  subject_pattern: string;
  body_pattern: string;
  disposition: TemplateDisposition;
  workspaces: string[];
  tags: string[];
  filing_folder: string | null;
  example_count: number;
  examples: StoredTemplateExample[];
  consecutive_overrides: number;
  backtest_passed: boolean;
  created_at: string;
  updated_at: string;
  demoted_at: string | null;
}

export interface TemplateMailInput {
  sender: string;
  subject: string;
  body: string;
  fields?: Record<string, unknown>;
  list_id?: string | null;
  list_unsubscribe?: boolean;
  attachments?: ReadonlyArray<CompositeAttachmentLike | string>;
  has_attachment?: boolean;
  attachment_exts?: readonly string[];
  occurred_at?: string | Date | null;
}

export interface TemplateMatchResult {
  amount: number | null;
  reference_no: string | null;
  filing_folder: string | null;
  workspaces: string[];
  tags: string[];
  disposition: TemplateDisposition;
  confidence: number;
  template_id: string;
}

export interface LearnTemplateExampleInput {
  record_id: string;
  workspace?: string | null;
  workspaces?: string[] | null;
  tags?: string[] | null;
  disposition: TemplateDisposition;
  filing_folder?: string | null;
  known_names?: string[] | null;
}

export interface LearnTemplateResult {
  template: ParserTemplateRecord;
  synthesized: boolean;
  backtest_passed: boolean;
}

export interface TemplateParserServiceOptions {
  sql: Sql;
  tenantId: string;
  actor?: Actor;
  now?: () => Date;
}

interface StoredRow {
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

/**
 * Pure-TS structural generalization: replaces dates -> `<DATE>`, currency amounts -> `<AMT>`,
 * and IDs/numbers -> `<NUM>` while collapsing whitespace. Deterministic and <0.1 ms.
 */
export function generalizeStructure(text: string, maxChars = 240): string {
  if (!text) return '';
  const slice = text.slice(0, maxChars);
  return slice
    .replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/i, '')
    .replace(ISO_DATE_RE, '<DATE>')
    .replace(DMY_DATE_RE, '<DATE>')
    .replace(DAY_MONTH_DATE_RE, '<DATE>')
    .replace(MONTH_DAY_DATE_RE, '<DATE>')
    .replace(MONTH_YEAR_DATE_RE, '<DATE>')
    .replace(CURRENCY_AMT_RE, '<AMT>')
    .replace(UUID_TOKEN_RE, '<NUM>')
    .replace(ALPHANUM_ID_RE, '<NUM>')
    .replace(DIGITS_RE, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Computes India FY label (`FY2026-27`) for a given date (April–March). */
export function formatIndiaFy(date: Date): string {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1; // 1..12
  const startYear = month >= 4 ? year : year - 1;
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return `FY${startYear}-${endShort}`;
}

/** Normalizes `FY2026-27` segments in a filing folder path to `<FY>` so templates remain year-agnostic and C3-clean. */
export function normalizeFilingFolderPattern(folder: string | null | undefined): string | null {
  if (typeof folder !== 'string') return null;
  const trimmed = folder.trim();
  if (!trimmed) return null;
  return trimmed.replace(INDIA_FY_RE, '<FY>');
}

/** Expands `<FY>` in a template filing folder pattern to the mail's India FY. */
export function resolveFilingFolderPattern(pattern: string | null, date: Date): string | null {
  if (!pattern) return null;
  return pattern.replace(/<FY>/g, formatIndiaFy(date));
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a.map((s) => s.toLowerCase()));
  for (const item of b) {
    if (!setA.has(item.toLowerCase())) return false;
  }
  return true;
}

export const MAX_TEMPLATE_EXAMPLES = 10;
const MAX_OVERRIDE_IDEMPOTENCY_KEYS = 50;
const ERASURE_OR_TRASH_ACTION_TYPES = [
  'mail.ignore_and_bin',
  'mail.delete_forever',
  'mail.trash',
  'trash.move',
  'record.erase',
] as const;

function tokenizeStructure(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9<>]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  return new Set(tokens);
}

/**
 * Pure-TS structural body compatibility check: requires exact match or >= 60% token Jaccard
 * similarity on generalized body structure so same-subject mails with unrelated bodies never match.
 */
export function bodyStructuresCompatible(patternA: string, patternB: string): boolean {
  const a = patternA.trim();
  const b = patternB.trim();
  if (a === b) return true;
  if (!a || !b) return false;
  const setA = tokenizeStructure(a);
  const setB = tokenizeStructure(b);
  if (setA.size === 0 || setB.size === 0) return setA.size === setB.size;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 && intersection / union >= 0.6;
}

/**
 * Derives attachment presence and normalized extensions from BOTH boolean flags
 * (`has_attachment`, `has_pdf`, `has_pdf_attachment`) AND `fields.attachments` arrays
 * so imported mail with attachments never matches bare-mail templates.
 */
export function deriveAttachmentSignals(
  fields: Record<string, unknown> = {},
  explicit: {
    attachments?: ReadonlyArray<CompositeAttachmentLike | string>;
    has_attachment?: boolean;
    attachment_exts?: readonly string[];
  } = {},
): {
  attachments: CompositeAttachmentLike[];
  has_attachment: boolean;
  attachment_exts: string[];
} {
  const attachments: CompositeAttachmentLike[] = [];
  const exts = new Set<string>();

  for (const att of explicit.attachments ?? []) {
    if (typeof att === 'string') {
      if (att.trim()) attachments.push({ name: att.trim() });
    } else if (att && typeof att === 'object') {
      attachments.push(att);
    }
  }

  if (Array.isArray(fields.attachments)) {
    for (const raw of fields.attachments) {
      if (typeof raw === 'string' && raw.trim()) {
        attachments.push({ name: raw.trim() });
      } else if (raw && typeof raw === 'object') {
        const o = raw as Record<string, unknown>;
        const name = typeof o.name === 'string'
          ? o.name
          : (typeof o.filename === 'string' ? o.filename : '');
        const type = typeof o.type === 'string'
          ? o.type
          : (typeof o.mime === 'string'
            ? o.mime
            : (typeof o.contentType === 'string' ? o.contentType : ''));
        if (name || type) {
          attachments.push({ name, type });
        }
        if (/\.pdf$/i.test(name) || /pdf/i.test(type)) {
          exts.add('pdf');
        }
      }
    }
  }

  for (const rawExt of explicit.attachment_exts ?? []) {
    const norm = rawExt.trim().replace(/^\./, '').toLowerCase();
    if (norm) exts.add(norm);
  }

  const hasPdf = fields.has_pdf_attachment === true || fields.has_pdf === true || exts.has('pdf');
  if (hasPdf) exts.add('pdf');

  const hasAttachment =
    explicit.has_attachment === true
    || hasPdf
    || fields.has_attachment === true
    || attachments.length > 0
    || exts.size > 0;

  return {
    attachments,
    has_attachment: hasAttachment,
    attachment_exts: [...exts].sort(),
  };
}

/**
 * Pure-TS strict C3 leak check for a synthesized template payload (CWE-212).
 * Runs `checkLeak(..., { strict: true })` on ALL persisted template fields including examples.
 */
export function checkTemplatePayloadLeak(
  payload: {
    subject_pattern: string;
    body_pattern: string;
    filing_folder: string | null;
    workspaces: readonly string[];
    tags: readonly string[];
    disposition: string;
    examples?: readonly StoredTemplateExample[];
  },
  knownNames: readonly string[] = [],
): { ok: true } | { ok: false; hits: HitKind[] } {
  return checkLeak(
    {
      subject_pattern: payload.subject_pattern,
      body_pattern: payload.body_pattern,
      filing_folder: payload.filing_folder ?? '',
      workspaces: payload.workspaces,
      tags: payload.tags,
      disposition: payload.disposition,
      examples: (payload.examples ?? []).map((ex) => ({
        generalized_subject: ex.generalized_subject,
        generalized_body: ex.generalized_body,
        disposition: ex.disposition,
        workspaces: ex.workspaces,
        tags: ex.tags,
        filing_folder_pattern: ex.filing_folder_pattern ?? '',
      })),
    },
    {
      names: knownNames,
      addresses: [],
      strict: true,
    },
  );
}

/**
 * Pure-TS back-test gate: verifies 100% of prior approved examples in the cluster match
 * the candidate template's structural subject AND body patterns and agree on disposition,
 * workspaces, tags, and filing folder.
 */
export function backTestTemplateCluster(
  candidate: {
    subject_pattern: string;
    body_pattern?: string;
    disposition: TemplateDisposition;
    workspaces: readonly string[];
    tags: readonly string[];
    filing_folder: string | null;
  },
  examples: readonly StoredTemplateExample[],
): boolean {
  if (examples.length < MIN_EXAMPLES_TO_SYNTHESIZE) return false;
  for (const ex of examples) {
    if (ex.generalized_subject !== candidate.subject_pattern) return false;
    if (candidate.body_pattern !== undefined && !bodyStructuresCompatible(candidate.body_pattern, ex.generalized_body)) {
      return false;
    }
    if (ex.disposition !== candidate.disposition) return false;
    if (!sameStringSet(ex.workspaces, candidate.workspaces)) return false;
    if (!sameStringSet(ex.tags, candidate.tags)) return false;
    if ((ex.filing_folder_pattern ?? null) !== (candidate.filing_folder ?? null)) return false;
  }
  return true;
}

/**
 * Pure-TS runtime matcher (<1 ms, $0, zero external calls).
 * Matches a non-PHI mail against active templates using date-normalized composite 3-signal fingerprint
 * + generalized structural subject & body patterns + D16 destructive hard-breakout guard.
 */
export function matchTemplate(
  mail: TemplateMailInput,
  templates: readonly ParserTemplateRecord[],
  now: Date = new Date(),
): TemplateMatchResult | null {
  if (templates.length === 0) return null;
  const generalizedSubject = generalizeStructure(mail.subject);
  const generalizedBody = generalizeStructure(mail.body, 240);
  const attSignals = deriveAttachmentSignals(mail.fields ?? {}, {
    ...(mail.attachments !== undefined ? { attachments: mail.attachments } : {}),
    ...(mail.has_attachment !== undefined ? { has_attachment: mail.has_attachment } : {}),
    ...(mail.attachment_exts !== undefined ? { attachment_exts: mail.attachment_exts } : {}),
  });

  // Pass date/amount/id-generalized subject so calendar date variants (e.g. "01 Dec 2026" vs "02 Jan 2027")
  // always produce the exact same composite fingerprint key.
  const fp = computeCompositeFingerprint({
    sender: mail.sender,
    subject: generalizedSubject,
    body_text: mail.body,
    ...(mail.list_id !== undefined ? { list_id: mail.list_id } : {}),
    ...(mail.list_unsubscribe !== undefined ? { list_unsubscribe: mail.list_unsubscribe } : {}),
    attachments: attSignals.attachments,
    has_attachment: attSignals.has_attachment,
    attachment_exts: attSignals.attachment_exts,
  });

  for (const tpl of templates) {
    if (tpl.status !== 'active') continue;
    if (tpl.fingerprint_key !== fp.fingerprint_key) continue;
    if (tpl.subject_pattern !== generalizedSubject) continue;
    if (!bodyStructuresCompatible(tpl.body_pattern, generalizedBody)) continue;

    // D16 hard breakout guard: never let a destructive template match a protected doc or transactional mail
    // unless the template itself was explicitly learned on that transactional/document category.
    if (
      isDestructiveRuleAction(tpl.disposition)
      && (fp.has_protected_document || fp.has_transactional_signal)
      && tpl.mail_category === 'promo'
    ) {
      continue;
    }

    const fields = mail.fields ?? {};
    const amounts = extractAmountsInr(fields, mail.subject, mail.body);
    const refs = extractReferenceNumbers(fields, mail.subject, mail.body);
    const refDate = mail.occurred_at ? new Date(mail.occurred_at) : now;
    const validDate = Number.isNaN(refDate.getTime()) ? now : refDate;

    return {
      amount: amounts[0] ?? null,
      reference_no: refs[0] ?? null,
      filing_folder: resolveFilingFolderPattern(tpl.filing_folder, validDate),
      workspaces: [...tpl.workspaces],
      tags: [...tpl.tags],
      disposition: tpl.disposition,
      confidence: TEMPLATE_MATCH_CONFIDENCE,
      template_id: tpl.id,
    };
  }
  return null;
}

function toIso(val: Date | string | null | undefined, fallback: string): string {
  if (!val) return fallback;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

function parseExamples(raw: unknown): StoredTemplateExample[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredTemplateExample[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const disp = typeof o.disposition === 'string' && ALLOWED_DISPOSITIONS.has(o.disposition as TemplateDisposition)
      ? (o.disposition as TemplateDisposition)
      : 'keep';
    out.push({
      record_id: typeof o.record_id === 'string' ? o.record_id : '',
      generalized_subject: typeof o.generalized_subject === 'string' ? o.generalized_subject : '',
      generalized_body: typeof o.generalized_body === 'string' ? o.generalized_body : '',
      disposition: disp,
      workspaces: parseStringArray(o.workspaces),
      tags: parseStringArray(o.tags),
      filing_folder_pattern: typeof o.filing_folder_pattern === 'string' && o.filing_folder_pattern.trim()
        ? o.filing_folder_pattern.trim()
        : null,
    });
  }
  return out;
}

function rowToTemplateRecord(row: StoredRow): ParserTemplateRecord {
  const f = row.fields ?? {};
  const fallbackIso = toIso(row.created_at, new Date(0).toISOString());
  const rawStatus = f.status;
  const status: TemplateStatus =
    rawStatus === 'active' || rawStatus === 'demoted' || rawStatus === 'pending'
      ? rawStatus
      : 'pending';
  const rawDisp = f.disposition;
  const disposition: TemplateDisposition =
    typeof rawDisp === 'string' && ALLOWED_DISPOSITIONS.has(rawDisp as TemplateDisposition)
      ? (rawDisp as TemplateDisposition)
      : 'keep';
  const examples = parseExamples(f.examples);

  return {
    id: row.record_id,
    version_id: row.version_id,
    status,
    fingerprint_key: typeof f.fingerprint_key === 'string' ? f.fingerprint_key : '',
    sender_domain: typeof f.sender_domain === 'string' ? f.sender_domain : '',
    mail_category: (typeof f.mail_category === 'string' ? f.mail_category : 'personal') as CompositeFingerprint['mail_category'],
    has_attachment: f.has_attachment === true,
    attachment_exts: parseStringArray(f.attachment_exts),
    subject_pattern: typeof f.subject_pattern === 'string' ? f.subject_pattern : '',
    body_pattern: typeof f.body_pattern === 'string' ? f.body_pattern : '',
    disposition,
    workspaces: parseStringArray(f.workspaces),
    tags: parseStringArray(f.tags),
    filing_folder: typeof f.filing_folder === 'string' && f.filing_folder.trim() ? f.filing_folder.trim() : null,
    example_count: typeof f.example_count === 'number' ? f.example_count : examples.length,
    examples,
    consecutive_overrides: typeof f.consecutive_overrides === 'number' ? f.consecutive_overrides : 0,
    backtest_passed: f.backtest_passed === true,
    created_at: toIso(typeof f.template_created_at === 'string' ? f.template_created_at : null, fallbackIso),
    updated_at: fallbackIso,
    demoted_at: typeof f.demoted_at === 'string' ? f.demoted_at : null,
  };
}

function assertUuid(id: string, fieldName: string): void {
  if (!UUID_RE.test(id)) {
    throw new TemplateValidationError(`${fieldName} must be a valid UUID`);
  }
}

export class TemplateParserService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly actor: Actor;
  private readonly nowFn: () => Date;

  constructor(opts: TemplateParserServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.actor = opts.actor ?? { id: opts.tenantId, kind: 'owner' };
    this.nowFn = opts.now ?? (() => new Date());
  }

  private async loadTemplateRow(tx: TransactionSql, id: string): Promise<StoredRow | null> {
    const [row] = await tx<StoredRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
             v.sensitivity,
             (v.fields_enc IS NOT NULL) AS has_fields_enc,
             (v.body_enc IS NOT NULL) AS has_body_enc,
             v.trashed, v.occurred_at, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${id}
         AND r.kind = ${PARSER_TEMPLATE_KIND}
         AND v.trashed = false
         AND coalesce(v.fields->>'subtype', '') <> 'imprint_pdf_recipe'
    `;
    return row ?? null;
  }

  private async loadMailRow(
    tx: TransactionSql,
    id: string,
  ): Promise<(StoredRow & { version_source: string }) | null> {
    const [row] = await tx<(StoredRow & { version_source: string })[]>`
      SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
             v.sensitivity,
             (v.fields_enc IS NOT NULL) AS has_fields_enc,
             (v.body_enc IS NOT NULL) AS has_body_enc,
             v.trashed, v.occurred_at, v.created_at,
             v.source AS version_source
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${id}
         AND r.kind = 'mail'
    `;
    return row ?? null;
  }

  /**
   * Requires explicit owner approval/edit — NEVER treats automated scoring
   * (`version_source = 'system'` or `'ai'`) or unverified `inbox_state` as owner approval.
   */
  private async isMailApprovedOrTriaged(
    tx: TransactionSql,
    mailRow: StoredRow & { version_source: string },
  ): Promise<boolean> {
    if (mailRow.version_source === 'approval' || mailRow.version_source === 'owner_edit') {
      return true;
    }
    const f = mailRow.fields ?? {};
    if (f.owner_approved === true) return true;
    const [approvedProposal] = await tx<{ found: number }[]>`
      SELECT 1 AS found
        FROM proposal_items pi
        JOIN proposals p ON p.id = pi.proposal_id
       WHERE pi.record_id = ${mailRow.record_id}
         AND p.state = 'approved'
       LIMIT 1
    `;
    if (approvedProposal) return true;
    const [approvedAction] = await tx<{ found: number }[]>`
      SELECT 1 AS found
        FROM action_proposals ap
       WHERE ap.about_record_id = ${mailRow.record_id}
         AND ap.state = 'approved'
       LIMIT 1
    `;
    return Boolean(approvedAction);
  }

  private async hasErasureOrTrashAction(
    tx: TransactionSql,
    mailRow: StoredRow,
  ): Promise<boolean> {
    if (mailRow.trashed) return true;
    const f = mailRow.fields ?? {};
    if (f.retention_choice === 'ignore_and_bin' || f.disposition === 'ignore_and_bin') {
      return true;
    }
    const [actionRow] = await tx<{ found: number }[]>`
      SELECT 1 AS found
        FROM action_proposals ap
       WHERE ap.about_record_id = ${mailRow.record_id}
         AND ap.action_type = ANY(${[...ERASURE_OR_TRASH_ACTION_TYPES]}::text[])
         AND ap.state IN ('pending', 'approved')
       LIMIT 1
    `;
    if (actionRow) return true;
    const [erasedAudit] = await tx<{ found: number }[]>`
      SELECT 1 AS found
        FROM audit_events ae
       WHERE ae.record_id = ${mailRow.record_id}
         AND ae.action = 'record.erase'
       LIMIT 1
    `;
    return Boolean(erasedAudit);
  }

  async listTemplates(): Promise<ParserTemplateRecord[]> {
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${PARSER_TEMPLATE_KIND}
           AND v.trashed = false
           AND coalesce(v.fields->>'subtype', '') <> 'imprint_pdf_recipe'
         ORDER BY v.created_at DESC, r.id DESC
      `;
      return rows.map(rowToTemplateRecord);
    });
  }

  /**
   * Loads active templates for the tenant and runs `<1 ms` pure-TS `matchTemplate`.
   * Strictly proposal-only: never executes actions or modifies records.
   */
  async matchMail(mail: TemplateMailInput): Promise<TemplateMatchResult | null> {
    if (mail.fields && isStoredRecordPhiOrProtected({ fields: mail.fields })) {
      return null;
    }
    const activeTemplates = await withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${PARSER_TEMPLATE_KIND}
           AND v.trashed = false
           AND v.fields->>'status' = 'active'
           AND coalesce(v.fields->>'subtype', '') <> 'imprint_pdf_recipe'
         ORDER BY v.created_at DESC, r.id DESC
      `;
      return rows.map(rowToTemplateRecord);
    });
    return matchTemplate(mail, activeTemplates, this.nowFn());
  }

  /**
   * Records an owner-approved non-PHI example.
   * - Rejects `ignore_and_bin`, trashed/erased mail, or mail with pending/approved trash/erasure actions (422).
   * - Rejects unapproved/automated-only mail (422 TemplateValidationError).
   * - Rejects PHI/vault/held/encrypted mail with 403 PhiLocalOnlyError.
   * - Serializes per `(tenantId, fingerprint_key)` via `pg_advisory_xact_lock`.
   * - Caps `examples` to a bounded sliding window (`MAX_TEMPLATE_EXAMPLES = 10`).
   * - Runs strict C3 `checkLeak(..., { strict: true })` on ALL persisted fields including `examples`.
   * - Synthesizes and activates (`status: 'active'`) only when >= 2 examples pass 100% back-test.
   */
  async learnFromApprovedExample(input: LearnTemplateExampleInput): Promise<LearnTemplateResult> {
    assertUuid(input.record_id, 'record_id');
    if (String(input.disposition) === 'ignore_and_bin') {
      throw new TemplateValidationError('ignore_and_bin mail cannot train the template parser');
    }
    if (!ALLOWED_DISPOSITIONS.has(input.disposition)) {
      throw new TemplateValidationError('disposition must be one of keep, archive, bin, unsubscribe');
    }

    const workspaces = [
      ...(Array.isArray(input.workspaces) ? input.workspaces : []),
      ...(typeof input.workspace === 'string' && input.workspace.trim() ? [input.workspace.trim()] : []),
    ]
      .map((w) => w.trim())
      .filter(Boolean);
    const uniqueWorkspaces = [...new Set(workspaces)];
    const uniqueTags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    const filingFolderPattern = normalizeFilingFolderPattern(input.filing_folder);
    const knownNames = (input.known_names ?? []).map((n) => n.trim()).filter(Boolean);

    const nowIso = this.nowFn().toISOString();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const mailRow = await this.loadMailRow(tx, input.record_id);
      if (!mailRow) throw new TemplateNotFoundError('Mail record not found');
      if (isStoredRecordPhiOrProtected(mailRow)) {
        throw new PhiLocalOnlyError('Patient / Classified or protected mail cannot be used for template learning.');
      }
      if (await this.hasErasureOrTrashAction(tx, mailRow)) {
        throw new TemplateValidationError('Trashed, erased, or ignore_and_bin mail cannot train the template parser');
      }
      const approved = await this.isMailApprovedOrTriaged(tx, mailRow);
      if (!approved) {
        throw new TemplateValidationError('Only owner-approved or owner-edited mail can train the template parser');
      }

      const subject = typeof mailRow.fields.title === 'string' ? mailRow.fields.title : '';
      const sender = typeof mailRow.fields.sender === 'string'
        ? mailRow.fields.sender
        : (typeof mailRow.fields.from === 'string' ? mailRow.fields.from : '');
      const body = mailRow.body ?? '';
      const generalizedSubject = generalizeStructure(subject);
      const generalizedBody = generalizeStructure(body, 240);
      const attSignals = deriveAttachmentSignals(mailRow.fields);
      const listId = typeof mailRow.fields.list_id === 'string' ? mailRow.fields.list_id : null;
      const listUnsubscribe = Boolean(
        mailRow.fields.list_unsubscribe_url || mailRow.fields.list_unsubscribe_mailto,
      );

      // Use date-generalized subject so calendar date variants map to the same composite fingerprint
      const fp = computeCompositeFingerprint({
        sender,
        subject: generalizedSubject,
        body_text: body,
        list_id: listId,
        list_unsubscribe: listUnsubscribe,
        attachments: attSignals.attachments,
        has_attachment: attSignals.has_attachment,
        attachment_exts: attSignals.attachment_exts,
      });

      const newExample: StoredTemplateExample = {
        record_id: mailRow.record_id,
        generalized_subject: generalizedSubject,
        generalized_body: generalizedBody,
        disposition: input.disposition,
        workspaces: uniqueWorkspaces,
        tags: uniqueTags,
        filing_folder_pattern: filingFolderPattern,
      };

      // Serialize first-template creation / cluster updates per (tenantId, fingerprint_key)
      await tx`SELECT pg_advisory_xact_lock(72519, hashtext(${`${this.tenantId}:${fp.fingerprint_key}`}))`;

      // Check for an existing non-trashed template for this composite fingerprint
      const [existingRow] = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${PARSER_TEMPLATE_KIND}
           AND v.trashed = false
           AND v.fields->>'fingerprint_key' = ${fp.fingerprint_key}
         ORDER BY v.created_at DESC
         LIMIT 1
      `;

      let examples: StoredTemplateExample[] = [];
      if (existingRow) {
        const existingParsed = rowToTemplateRecord(existingRow);
        // If previously demoted, start fresh cluster re-learning from new approvals
        const priorExamples = existingParsed.status === 'demoted' ? [] : existingParsed.examples;
        examples = [
          ...priorExamples.filter((ex) => ex.record_id !== newExample.record_id),
          newExample,
        ].slice(-MAX_TEMPLATE_EXAMPLES);
      } else {
        examples = [newExample];
      }

      // Fail-closed strict C3 leak check across ALL persisted fields including bounded `examples` (CWE-212)
      const leakCheck = checkTemplatePayloadLeak(
        {
          subject_pattern: generalizedSubject,
          body_pattern: generalizedBody,
          filing_folder: filingFolderPattern,
          workspaces: uniqueWorkspaces,
          tags: uniqueTags,
          disposition: input.disposition,
          examples,
        },
        knownNames,
      );
      if (!leakCheck.ok) {
        throw new TemplateLeakBlockedError(leakCheck.hits);
      }

      const candidate = {
        subject_pattern: generalizedSubject,
        body_pattern: generalizedBody,
        disposition: input.disposition,
        workspaces: uniqueWorkspaces,
        tags: uniqueTags,
        filing_folder: filingFolderPattern,
      };

      const backtestPassed = backTestTemplateCluster(candidate, examples);
      const nextStatus: TemplateStatus =
        examples.length >= MIN_EXAMPLES_TO_SYNTHESIZE && backtestPassed ? 'active' : 'pending';

      const fields: Record<string, Json> = {
        title: `Template: ${fp.sender_domain || 'sender'} (${fp.mail_category})`,
        status: nextStatus,
        fingerprint_key: fp.fingerprint_key,
        sender_domain: fp.sender_domain,
        mail_category: fp.mail_category,
        has_attachment: fp.has_attachment,
        attachment_exts: fp.attachment_exts,
        subject_pattern: generalizedSubject,
        body_pattern: generalizedBody,
        disposition: input.disposition,
        workspaces: uniqueWorkspaces,
        tags: uniqueTags,
        ...(filingFolderPattern ? { filing_folder: filingFolderPattern } : {}),
        example_count: examples.length,
        examples: examples as unknown as Json,
        consecutive_overrides: 0,
        backtest_passed: backtestPassed,
        template_created_at: existingRow && typeof existingRow.fields.template_created_at === 'string'
          ? existingRow.fields.template_created_at
          : nowIso,
      };

      const content: VersionContent = {
        fields,
        body: generalizedSubject,
        attachments: [],
        trashed: false,
      };

      let targetId: string;
      if (existingRow) {
        await changeRecord(tx, this.tenantId, {
          recordId: existingRow.record_id,
          baseVersionId: existingRow.version_id,
          content,
          actor: this.actor,
          source: 'owner_edit',
          action: nextStatus === 'active' ? 'parser_template.activate' : 'parser_template.learn',
        });
        targetId = existingRow.record_id;
      } else {
        const created = await createRecord(tx, this.tenantId, {
          kind: PARSER_TEMPLATE_KIND,
          content,
          actor: this.actor,
          source: 'create',
          action: 'parser_template.create',
        });
        targetId = created.recordId;
      }

      const fresh = await this.loadTemplateRow(tx, targetId);
      return {
        template: rowToTemplateRecord(fresh!),
        synthesized: nextStatus === 'active',
        backtest_passed: backtestPassed,
      };
    });
  }

  /**
   * Records an owner override on a template (deduplicated by `idempotency_key` if provided).
   * Increments `consecutive_overrides`; at `>= DRIFT_CONSECUTIVE_TRIGGER` (2) or on
   * `extraction_mismatch: true`, automatically demotes `status: 'demoted'` via audited `changeRecord`.
   */
  async recordTemplateOverride(
    templateId: string,
    opts: { reason?: string; extraction_mismatch?: boolean; idempotency_key?: string | null } = {},
  ): Promise<{ template: ParserTemplateRecord; demoted: boolean; deduplicated?: boolean }> {
    assertUuid(templateId, 'template_id');
    const nowIso = this.nowFn().toISOString();
    const idempotencyKey = typeof opts.idempotency_key === 'string' && opts.idempotency_key.trim()
      ? opts.idempotency_key.trim().slice(0, 128)
      : null;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`
        SELECT id
          FROM records
         WHERE id = ${templateId}
         FOR NO KEY UPDATE
      `;
      const row = await this.loadTemplateRow(tx, templateId);
      if (!row) throw new TemplateNotFoundError('Template not found');

      const parsed = rowToTemplateRecord(row);
      const prevKeys = parseStringArray(row.fields.override_idempotency_keys);
      if (idempotencyKey && prevKeys.includes(idempotencyKey)) {
        return {
          template: parsed,
          demoted: parsed.status === 'demoted',
          deduplicated: true,
        };
      }

      const nextOverrides = parsed.consecutive_overrides + 1;
      const shouldDemote =
        opts.extraction_mismatch === true || nextOverrides >= DRIFT_CONSECUTIVE_TRIGGER;
      const nextKeys = idempotencyKey
        ? [...prevKeys, idempotencyKey].slice(-MAX_OVERRIDE_IDEMPOTENCY_KEYS)
        : prevKeys;

      const nextFields: Record<string, Json> = {
        ...(row.fields as Record<string, Json>),
        consecutive_overrides: nextOverrides,
        status: shouldDemote ? 'demoted' : parsed.status,
        ...(nextKeys.length > 0 ? { override_idempotency_keys: nextKeys } : {}),
        ...(shouldDemote ? { demoted_at: nowIso, backtest_passed: false } : {}),
      };

      await changeRecord(tx, this.tenantId, {
        recordId: templateId,
        baseVersionId: row.version_id,
        content: {
          fields: nextFields,
          body: row.body,
          attachments: [],
          trashed: false,
        },
        actor: this.actor,
        source: 'owner_edit',
        action: shouldDemote ? 'parser_template.demote' : 'parser_template.override',
        audit: {
          detail: {
            consecutive_overrides: nextOverrides,
            demoted: shouldDemote,
            ...(opts.extraction_mismatch ? { extraction_mismatch: true } : {}),
            ...(opts.reason ? { reason: opts.reason } : {}),
            ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
          },
        },
      });

      const fresh = await this.loadTemplateRow(tx, templateId);
      return {
        template: rowToTemplateRecord(fresh!),
        demoted: shouldDemote,
      };
    });
  }

  /** Soft-trashes a parser template via audited `changeRecord`. */
  async deleteTemplate(templateId: string): Promise<{ deleted: true; id: string }> {
    assertUuid(templateId, 'template_id');
    return withTenant(this.sql, this.tenantId, async (tx) => {
      const row = await this.loadTemplateRow(tx, templateId);
      if (!row) throw new TemplateNotFoundError('Template not found');

      await changeRecord(tx, this.tenantId, {
        recordId: templateId,
        baseVersionId: row.version_id,
        content: {
          fields: row.fields as Record<string, Json>,
          body: row.body,
          attachments: [],
          trashed: true,
        },
        actor: this.actor,
        source: 'owner_edit',
        action: 'parser_template.delete',
      });
      return { deleted: true, id: templateId };
    });
  }

  /**
   * Purges an erased mail record from all `parser_template` records for the tenant (`record.erase`).
   * Removes any `examples` referencing `erasedRecordId`; if remaining examples < MIN_EXAMPLES_TO_SYNTHESIZE (2),
   * clears `subject_pattern`, `body_pattern`, `examples`, and marks the template `demoted` + trashed
   * so zero mail-derived template content survives erasure.
   */
  async purgeMailFromTemplates(
    tenantId: string,
    erasedRecordId: string,
  ): Promise<{ purged_templates: number }> {
    if (tenantId !== this.tenantId || !UUID_RE.test(erasedRecordId)) {
      return { purged_templates: 0 };
    }
    const nowIso = this.nowFn().toISOString();

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, r.kind, v.fields, v.body,
               v.sensitivity,
               (v.fields_enc IS NOT NULL) AS has_fields_enc,
               (v.body_enc IS NOT NULL) AS has_body_enc,
               v.trashed, v.occurred_at, v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${PARSER_TEMPLATE_KIND}
           AND v.trashed = false
           AND coalesce(v.fields->>'subtype', '') <> 'imprint_pdf_recipe'
      `;

      let purgedCount = 0;
      for (const candidateRow of rows) {
        const parsed = rowToTemplateRecord(candidateRow);
        if (!parsed.examples.some((ex) => ex.record_id === erasedRecordId)) continue;

        await tx`
          SELECT id
            FROM records
           WHERE id = ${candidateRow.record_id}
           FOR NO KEY UPDATE
        `;
        const freshRow = await this.loadTemplateRow(tx, candidateRow.record_id);
        if (!freshRow) continue;
        const freshParsed = rowToTemplateRecord(freshRow);
        const remaining = freshParsed.examples.filter((ex) => ex.record_id !== erasedRecordId);
        if (remaining.length === freshParsed.examples.length) continue;

        const insufficient = remaining.length < MIN_EXAMPLES_TO_SYNTHESIZE;
        if (insufficient) {
          const clearedFields: Record<string, Json> = {
            ...(freshRow.fields as Record<string, Json>),
            status: 'demoted',
            subject_pattern: '',
            body_pattern: '',
            example_count: 0,
            examples: [],
            backtest_passed: false,
            demoted_at: nowIso,
          };
          delete clearedFields.filing_folder;

          await changeRecord(tx, this.tenantId, {
            recordId: freshRow.record_id,
            baseVersionId: freshRow.version_id,
            content: {
              fields: clearedFields,
              body: '',
              attachments: [],
              trashed: true,
            },
            actor: { id: null, kind: 'system' },
            source: 'system',
            action: 'parser_template.erasure_purge',
            audit: {
              detail: {
                erased_record_id: erasedRecordId,
                remaining_examples: 0,
                cleared_and_trashed: true,
              },
            },
          });
        } else {
          const backtestPassed = backTestTemplateCluster(
            {
              subject_pattern: freshParsed.subject_pattern,
              body_pattern: freshParsed.body_pattern,
              disposition: freshParsed.disposition,
              workspaces: freshParsed.workspaces,
              tags: freshParsed.tags,
              filing_folder: freshParsed.filing_folder,
            },
            remaining,
          );
          const nextStatus: TemplateStatus = backtestPassed ? freshParsed.status : 'demoted';
          const updatedFields: Record<string, Json> = {
            ...(freshRow.fields as Record<string, Json>),
            status: nextStatus,
            example_count: remaining.length,
            examples: remaining as unknown as Json,
            backtest_passed: backtestPassed,
            ...(!backtestPassed ? { demoted_at: nowIso } : {}),
          };
          await changeRecord(tx, this.tenantId, {
            recordId: freshRow.record_id,
            baseVersionId: freshRow.version_id,
            content: {
              fields: updatedFields,
              body: freshRow.body,
              attachments: [],
              trashed: false,
            },
            actor: { id: null, kind: 'system' },
            source: 'system',
            action: 'parser_template.erasure_purge',
            audit: {
              detail: {
                erased_record_id: erasedRecordId,
                remaining_examples: remaining.length,
                cleared_and_trashed: false,
              },
            },
          });
        }
        purgedCount += 1;
      }

      return { purged_templates: purgedCount };
    });
  }
}
