// V2-17: 3-layer 90-day History-Aware Dedup & Repeat-Reminder Guard.
// Layer 1: Exact PDF SHA-256 + thread/anchor/period keys (consecutive monthly statements like
//          2026-11 vs 2026-12 are never falsely deduped; repeated reminders match).
// Layer 2: Pure-TS local TF-IDF cosine similarity (zero new runtime dependencies).
// Layer 3: Optional borderline Decision Model tie-breaker hook (skipped for PHI records).
// Offers 3 explicit owner choices: Delete only / Update existing / Not a duplicate.
// Never auto-deletes without an approved §11 proposal.
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import { type Json, sha256Canonical, uuidv7 } from '../db/canonical.js';
import { contentHash, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEDUP_LOOKBACK_DAYS = 90;
export const TFIDF_HIGH_THRESHOLD = 0.82;
export const TFIDF_BORDERLINE_LOW = 0.55;
export const DEDUP_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

export type DedupChoiceId = 'delete_only' | 'update_and_delete' | 'not_duplicate';

export interface DedupChoiceOption {
  id: DedupChoiceId;
  label: string;
  description: string;
}

export const DEDUP_CHOICES: readonly DedupChoiceOption[] = [
  {
    id: 'delete_only',
    label: 'Delete only — already recorded',
    description: 'Create a Bin proposal for this repeat mail and keep the original record as-is.',
  },
  {
    id: 'update_and_delete',
    label: 'Update existing record & delete',
    description: 'Propose merging newer details into the original record, then move this mail to Bin.',
  },
  {
    id: 'not_duplicate',
    label: 'Not a duplicate',
    description: 'Keep this mail separate and continue normal triage.',
  },
] as const;

export type DedupLayer = 'l1_exact' | 'l2_tfidf' | 'l3_decision_model' | 'none';

export type DedupMatchKind =
  | 'exact_pdf_sha256'
  | 'thread_anchor_period'
  | 'repeat_reminder'
  | 'tfidf_similarity'
  | 'decision_model_tiebreak'
  | 'none';

export interface DedupMailInput {
  record_id?: string;
  subject: string;
  body_text?: string;
  sender: string;
  thread_id?: string | null;
  occurred_at: string;
  period_key?: string | null;
  anchor_keys?: readonly string[];
  attachment_hashes?: readonly string[];
  phi?: boolean;
}

export interface DedupHistoryCandidate {
  record_id: string;
  subject: string;
  body_text?: string;
  sender: string;
  thread_id?: string | null;
  occurred_at: string;
  period_key?: string | null;
  anchor_keys?: readonly string[];
  attachment_hashes?: readonly string[];
  phi?: boolean;
}

export interface DecisionModelTieBreakInput {
  incoming: {
    subject: string;
    sender_domain: string;
    period_key: string | null;
    anchor_keys: string[];
  };
  candidate: {
    record_id: string;
    subject: string;
    sender_domain: string;
    period_key: string | null;
    anchor_keys: string[];
  };
  tfidf_score: number;
}

export interface DecisionModelTieBreakOutput {
  is_duplicate: boolean;
  confidence: number;
  reason: string;
}

export type DecisionModelTieBreaker = (
  input: DecisionModelTieBreakInput,
) => Promise<DecisionModelTieBreakOutput>;

export interface DedupCheckOptions {
  lookbackDays?: number;
  now?: Date;
  tfidfHighThreshold?: number;
  tfidfBorderlineLow?: number;
  decisionModelTieBreaker?: DecisionModelTieBreaker;
}

export interface DedupResult {
  is_duplicate: boolean;
  layer: DedupLayer;
  match_kind: DedupMatchKind;
  confidence: number;
  matched_record_id: string | null;
  matched_subject: string | null;
  matched_occurred_at: string | null;
  period_conflict: boolean;
  incoming_period: string | null;
  matched_period: string | null;
  tfidf_score: number | null;
  l3_invoked: boolean;
  reason: string;
  choices: readonly DedupChoiceOption[];
}

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'in', 'is', 'it', 'of', 'on', 'or', 're', 'fwd', 'fw', 'that', 'the', 'this',
  'to', 'was', 'were', 'will', 'with', 'your', 'you', 'our', 'we', 'dear',
  'hi', 'hello', 'thanks', 'regards', 'please',
]);

const REMINDER_RE = /\b(reminder|2nd\s+reminder|second\s+reminder|final\s+reminder|follow[- ]?up|overdue|gentle\s+reminder|due\s+soon|re-?sent|copy)\b/i;

const SHA256_RE = /^[0-9a-f]{64}$/i;

/** Normalizes an email address or sender string to lowercase email. */
export function normalizeSenderEmail(raw: string): string {
  const angleMatch = raw.match(/<([^<>]+)>/);
  const email = (angleMatch ? angleMatch[1]! : raw).trim().toLowerCase();
  return email;
}

/** Extracts the lowercase domain portion of a sender email. */
export function extractSenderDomain(raw: string): string {
  const email = normalizeSenderEmail(raw);
  const at = email.lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1).trim() : email;
}

const GENERATION_OR_DUE_DATE_RE =
  /\b(?:generated|issued|printed|created|sent|due)\s+(?:on\s+|by\s+)?(?:\d{1,2}[-/\s]+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[-/\s]+(?:20\d{2}|\d{2})|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*20\d{2})?|20\d{2}[-/]\d{2}[-/]\d{2}|\d{1,2}[-/]\d{1,2}[-/]20\d{2})\b/gi;

/**
 * Extracts a canonical billing/statement period key from text or an explicit period_key.
 * Priority order prevents generation/due dates ("generated on 01 December 2026", "due Dec 05")
 * from masking the actual billing month ("Statement 11/2026", "Statement for November 2026"):
 *  1. Explicit `period_key`
 *  2. Strip generation/due date clauses before matching
 *  3. MM/YYYY or MM-YYYY ("11/2026", "12-2026")
 *  4. Standalone ISO YYYY-MM (strictly NOT followed by -DD or /DD)
 *  5. Month name + 4-digit year ("November 2026", not preceded by a day-of-month like "01 December 2026")
 *  6. Month name + 2-digit year ONLY with apostrophe ("Nov'26") or hyphen+year>=24 ("Nov-26"), NEVER "Dec 05" / "Nov 15"
 *  7. Quarter ("Q3 2026") and India FY ("FY2026-27")
 */
export function extractPeriodKey(text: string, explicit?: string | null): string | null {
  if (explicit && explicit.trim()) {
    return normalizePeriodString(explicit.trim());
  }

  const cleaned = text.replace(GENERATION_OR_DUE_DATE_RE, ' ');

  // 1. Numeric billing month MM/YYYY or MM-YYYY (e.g. "Statement 11/2026")
  const monthSlashYear = cleaned.match(/(?<![\d/-])\b(0[1-9]|1[0-2])[-/](20\d{2})\b/);
  if (monthSlashYear) {
    return `${monthSlashYear[2]}-${monthSlashYear[1]}`;
  }

  // 2. Standalone ISO YYYY-MM (never full YYYY-MM-DD dates)
  const isoYearMonth = cleaned.match(/\b(20\d{2})[-/](0[1-9]|1[0-2])\b(?![-/]\d{1,2}\b)/);
  if (isoYearMonth) {
    return `${isoYearMonth[1]}-${isoYearMonth[2]}`;
  }

  // 3. Month name + 4-digit year (ignore full "DD Month YYYY" dates when not a billing month)
  const monthNameYear4 = cleaned.match(
    /(?<!\b\d{1,2}[\s-])\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[,.\s-]+(20\d{2})\b/i,
  );
  if (monthNameYear4) {
    const mm = MONTH_MAP[monthNameYear4[1]!.toLowerCase()];
    if (mm) return `${monthNameYear4[2]}-${mm}`;
  }

  const year4MonthName = cleaned.match(
    /\b(20\d{2})[,.\s-]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i,
  );
  if (year4MonthName) {
    const mm = MONTH_MAP[year4MonthName[2]!.toLowerCase()];
    if (mm) return `${year4MonthName[1]}-${mm}`;
  }

  // 4. Month name + 2-digit year: require apostrophe ("Nov'26") or hyphen with year >= 24 ("Nov-26").
  //    Never treat "due Dec 05" or "Nov 15" (day of month) as a year!
  const monthNameApostropheYear2 = cleaned.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*['’]\s*(\d{2})\b/i,
  );
  if (monthNameApostropheYear2) {
    const mm = MONTH_MAP[monthNameApostropheYear2[1]!.toLowerCase()];
    if (mm) return `20${monthNameApostropheYear2[2]}-${mm}`;
  }

  const monthNameHyphenYear2 = cleaned.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)-(2[4-9]|[3-9]\d)\b/i,
  );
  if (monthNameHyphenYear2) {
    const mm = MONTH_MAP[monthNameHyphenYear2[1]!.toLowerCase()];
    if (mm) return `20${monthNameHyphenYear2[2]}-${mm}`;
  }

  const quarter = cleaned.match(/\bQ([1-4])[\s-]*(20\d{2})\b/i);
  if (quarter) {
    return `${quarter[2]}-Q${quarter[1]}`;
  }

  const fy = cleaned.match(/\bFY[\s-]*(20\d{2})[-/](\d{2})\b/i);
  if (fy) {
    return `FY${fy[1]}-${fy[2]}`;
  }

  return null;
}

function normalizePeriodString(raw: string): string {
  const iso = raw.match(/^(20\d{2})[-/](0[1-9]|1[0-2])$/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const extracted = extractPeriodKey(raw);
  return extracted ?? raw.toUpperCase();
}

/**
 * Extracts normalized reference/invoice/order/policy/account anchor keys from subject + body.
 */
export function extractAnchorKeys(text: string, explicit?: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of explicit ?? []) {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned) found.add(cleaned);
  }

  const patterns: [string, RegExp][] = [
    ['inv', /\b(?:invoice|inv)\s*(?:no\.?|#|id)?\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{2,24})\b/gi],
    ['ord', /\b(?:order|ord)\s*(?:no\.?|#|id)?\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{2,24})\b/gi],
    ['ref', /\b(?:ref|reference)\s*(?:no\.?|#|id)?\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{2,24})\b/gi],
    ['bill', /\b(?:bill|receipt)\s*(?:no\.?|#|id)?\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{2,24})\b/gi],
    ['folio', /\bfolio\s*(?:no\.?|#)?\s*[:#-]?\s*([a-z0-9][a-z0-9/-]{2,24})\b/gi],
    ['acct', /\b(?:a\/c|account|card)\s*(?:no\.?|ending|xx|\*{2,4})?\s*(?:in\s+)?(?:x{2,4}|\*{2,4})?(\d{4})\b/gi],
  ];

  for (const [prefix, re] of patterns) {
    for (const m of text.matchAll(re)) {
      const val = m[1]?.trim().toLowerCase();
      if (val && /\d/.test(val)) {
        found.add(`${prefix}:${val}`);
      }
    }
  }

  return [...found].sort();
}

/** Strips reminder prefixes ("Re:", "Reminder:", "Final Reminder:") for clean subject comparison. */
export function normalizeSubjectCore(subject: string): string {
  return subject
    .replace(/^\s*((re|fwd|fw)\s*:\s*)+/gi, '')
    .replace(/^\s*((final|2nd|second|gentle)\s+)?reminder\s*[:\-–—]\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Tokenizes text for local pure-TS TF-IDF cosine similarity. */
export function tokenizeForTfIdf(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9₹]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

/**
 * Computes pure-TS TF-IDF cosine similarity between `queryText` and each document in `corpusTexts`.
 * Returns an array of cosine scores in [0, 1] aligned 1:1 with `corpusTexts`.
 */
export function computeTfIdfCosineScores(
  queryText: string,
  corpusTexts: readonly string[],
): number[] {
  if (corpusTexts.length === 0) return [];
  const queryTokens = tokenizeForTfIdf(queryText);
  if (queryTokens.length === 0) return corpusTexts.map(() => 0);

  const docTokenLists = corpusTexts.map((t) => tokenizeForTfIdf(t));
  const allDocs = [queryTokens, ...docTokenLists];
  const totalDocs = allDocs.length;

  const df = new Map<string, number>();
  for (const tokens of allDocs) {
    const unique = new Set(tokens);
    for (const tok of unique) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }

  const toVector = (tokens: string[]): { map: Map<string, number>; norm: number } => {
    const tf = new Map<string, number>();
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    const vec = new Map<string, number>();
    let sumSq = 0;
    const len = tokens.length || 1;
    for (const [tok, count] of tf) {
      const idf = Math.log((totalDocs + 1) / ((df.get(tok) ?? 0) + 1)) + 1;
      const weight = (count / len) * idf;
      vec.set(tok, weight);
      sumSq += weight * weight;
    }
    return { map: vec, norm: Math.sqrt(sumSq) };
  };

  const qVec = toVector(queryTokens);
  if (qVec.norm === 0) return corpusTexts.map(() => 0);

  return docTokenLists.map((tokens) => {
    const dVec = toVector(tokens);
    if (dVec.norm === 0) return 0;
    let dot = 0;
    for (const [tok, qWeight] of qVec.map) {
      const dWeight = dVec.map.get(tok);
      if (dWeight !== undefined) {
        dot += qWeight * dWeight;
      }
    }
    const cosine = dot / (qVec.norm * dVec.norm);
    return Math.max(0, Math.min(1, Number(cosine.toFixed(4))));
  });
}

function normalizeHashes(hashes: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of hashes ?? []) {
    const cleaned = raw.trim().toLowerCase();
    if (SHA256_RE.test(cleaned)) out.add(cleaned);
  }
  return out;
}

function isWithinLookbackWindow(
  candidateOccurredAt: string,
  referenceMs: number,
  lookbackDays: number,
): boolean {
  const candMs = Date.parse(candidateOccurredAt);
  if (!Number.isFinite(candMs)) return false;
  const windowMs = lookbackDays * 24 * 60 * 60 * 1000;
  const diff = referenceMs - candMs;
  // Include candidates up to `lookbackDays` in the past (and tolerate minor clock skew up to 24h).
  return diff >= -24 * 60 * 60 * 1000 && diff <= windowMs;
}

/**
 * Runs the 3-layer 90-day History-Aware Dedup & Repeat-Reminder Guard (`V2-17`).
 */
export async function checkHistoryDedup(
  incoming: DedupMailInput,
  history: readonly DedupHistoryCandidate[],
  opts: DedupCheckOptions = {},
): Promise<DedupResult> {
  const lookbackDays = opts.lookbackDays ?? DEDUP_LOOKBACK_DAYS;
  const highThreshold = opts.tfidfHighThreshold ?? TFIDF_HIGH_THRESHOLD;
  const borderlineLow = opts.tfidfBorderlineLow ?? TFIDF_BORDERLINE_LOW;

  const incomingMs = Number.isFinite(Date.parse(incoming.occurred_at))
    ? Date.parse(incoming.occurred_at)
    : (opts.now ?? new Date()).getTime();

  const incomingText = `${incoming.subject}\n${incoming.body_text ?? ''}`;
  const incomingPeriod = extractPeriodKey(incomingText, incoming.period_key);
  const incomingAnchors = extractAnchorKeys(incomingText, incoming.anchor_keys);
  const incomingAnchorSet = new Set(incomingAnchors);
  const incomingHashes = normalizeHashes(incoming.attachment_hashes);
  const incomingDomain = extractSenderDomain(incoming.sender);
  const incomingSubjectCore = normalizeSubjectCore(incoming.subject);
  const incomingIsReminder = REMINDER_RE.test(incoming.subject) || REMINDER_RE.test(incoming.body_text ?? '');

  // Filter out self and records outside the 90-day lookback window.
  const inWindow = history.filter((c) => {
    if (incoming.record_id && c.record_id === incoming.record_id) return false;
    return isWithinLookbackWindow(c.occurred_at, incomingMs, lookbackDays);
  });

  if (inWindow.length === 0) {
    return noMatchResult(incomingPeriod, false, 'No matching mail found in the 90-day history window.');
  }

  let sawPeriodConflict = false;
  let periodConflictCandidate: { candidate: DedupHistoryCandidate; period: string } | null = null;
  const eligibleForSimilarity: {
    candidate: DedupHistoryCandidate;
    period: string | null;
    anchors: string[];
    domain: string;
  }[] = [];

  // --- Layer 1: Exact PDF SHA-256 + thread/anchor/period keys ---
  for (const candidate of inWindow) {
    const candText = `${candidate.subject}\n${candidate.body_text ?? ''}`;
    const candPeriod = extractPeriodKey(candText, candidate.period_key);
    const candAnchors = extractAnchorKeys(candText, candidate.anchor_keys);
    const candDomain = extractSenderDomain(candidate.sender);
    const candHashes = normalizeHashes(candidate.attachment_hashes);

    // Consecutive monthly statements protection: if both have explicit/extracted periods and
    // they differ (e.g. 2026-11 vs 2026-12), NEVER falsely dedup.
    const hasPeriodConflict =
      incomingPeriod !== null && candPeriod !== null && incomingPeriod !== candPeriod;
    if (hasPeriodConflict) {
      sawPeriodConflict = true;
      if (!periodConflictCandidate && candDomain === incomingDomain) {
        periodConflictCandidate = { candidate, period: candPeriod };
      }
      continue;
    }

    // CR #18 / Qodo #13: Conflicting specific transactional IDs (e.g. inv:1001 vs inv:1002,
    // ord:A vs ord:B, bill:1 vs bill:2) are distinct transactions even on the same account/month.
    const SPECIFIC_PREFIXES = ['inv:', 'ord:', 'bill:', 'ref:'] as const;
    const hasConflictingSpecificId = SPECIFIC_PREFIXES.some((prefix) => {
      const incIds = incomingAnchors.filter((a) => a.startsWith(prefix));
      const candIds = candAnchors.filter((a) => a.startsWith(prefix));
      if (incIds.length === 0 || candIds.length === 0) return false;
      return !incIds.some((id) => candIds.includes(id));
    });
    if (hasConflictingSpecificId) {
      continue;
    }

    // L1a: Exact PDF / attachment SHA-256 match
    if (incomingHashes.size > 0 && candHashes.size > 0) {
      for (const h of incomingHashes) {
        if (candHashes.has(h)) {
          return {
            is_duplicate: true,
            layer: 'l1_exact',
            match_kind: 'exact_pdf_sha256',
            confidence: 0.99,
            matched_record_id: candidate.record_id,
            matched_subject: candidate.subject,
            matched_occurred_at: candidate.occurred_at,
            period_conflict: false,
            incoming_period: incomingPeriod,
            matched_period: candPeriod,
            tfidf_score: null,
            l3_invoked: false,
            reason: 'Exact attachment SHA-256 matches a record already saved within the last 90 days.',
            choices: DEDUP_CHOICES,
          };
        }
      }
    }

    // L1b: Same thread + same period (or repeated reminder on same thread)
    const sameThread =
      Boolean(incoming.thread_id)
      && Boolean(candidate.thread_id)
      && incoming.thread_id === candidate.thread_id;

    const sharedAnchors = candAnchors.filter((a) => incomingAnchorSet.has(a));
    // Qodo #13: Account/card last-4 identifies the account, NOT a unique transaction or invoice.
    const sharedSpecificAnchors = sharedAnchors.filter((a) => !a.startsWith('acct:'));
    const samePeriod =
      incomingPeriod !== null && candPeriod !== null && incomingPeriod === candPeriod;
    const sameDomain = incomingDomain !== '' && incomingDomain === candDomain;
    const sameSubjectCore =
      incomingSubjectCore.length >= 6 && incomingSubjectCore === normalizeSubjectCore(candidate.subject);

    if (sameThread && (samePeriod || sharedSpecificAnchors.length > 0 || incomingIsReminder)) {
      return {
        is_duplicate: true,
        layer: 'l1_exact',
        match_kind: incomingIsReminder ? 'repeat_reminder' : 'thread_anchor_period',
        confidence: 0.96,
        matched_record_id: candidate.record_id,
        matched_subject: candidate.subject,
        matched_occurred_at: candidate.occurred_at,
        period_conflict: false,
        incoming_period: incomingPeriod,
        matched_period: candPeriod,
        tfidf_score: null,
        l3_invoked: false,
        reason: incomingIsReminder
          ? 'Repeat reminder in the same thread as a record already captured within 90 days.'
          : 'Same thread and matching reference/period as an existing 90-day record.',
        choices: DEDUP_CHOICES,
      };
    }

    // L1c: Same sender domain + shared specific anchor (invoice/bill/ref/order/folio, NEVER acct alone) + no period conflict
    if (sameDomain && sharedSpecificAnchors.length > 0 && (samePeriod || incomingIsReminder || sameSubjectCore)) {
      return {
        is_duplicate: true,
        layer: 'l1_exact',
        match_kind: incomingIsReminder ? 'repeat_reminder' : 'thread_anchor_period',
        confidence: 0.95,
        matched_record_id: candidate.record_id,
        matched_subject: candidate.subject,
        matched_occurred_at: candidate.occurred_at,
        period_conflict: false,
        incoming_period: incomingPeriod,
        matched_period: candPeriod,
        tfidf_score: null,
        l3_invoked: false,
        reason: incomingIsReminder
          ? `Repeat reminder from ${incomingDomain} sharing reference ${sharedSpecificAnchors[0]}.`
          : `Matching sender (${incomingDomain}), reference (${sharedSpecificAnchors[0]}), and period.`,
        choices: DEDUP_CHOICES,
      };
    }

    eligibleForSimilarity.push({
      candidate,
      period: candPeriod,
      anchors: candAnchors,
      domain: candDomain,
    });
  }

  if (eligibleForSimilarity.length === 0) {
    return {
      is_duplicate: false,
      layer: 'none',
      match_kind: 'none',
      confidence: 0,
      matched_record_id: null,
      matched_subject: null,
      matched_occurred_at: null,
      period_conflict: sawPeriodConflict,
      incoming_period: incomingPeriod,
      matched_period: periodConflictCandidate?.period ?? null,
      tfidf_score: null,
      l3_invoked: false,
      reason: sawPeriodConflict
        ? `Different billing period (${incomingPeriod} vs ${periodConflictCandidate?.period ?? 'earlier'}) — treated as a new statement, not a duplicate.`
        : 'No matching mail found in the 90-day history window.',
      choices: [],
    };
  }

  // --- Layer 2: Pure-TS local TF-IDF cosine similarity ---
  const queryDoc = `${normalizeSubjectCore(incoming.subject)} ${incoming.body_text ?? ''}`;
  const candidateDocs = eligibleForSimilarity.map(
    (entry) => `${normalizeSubjectCore(entry.candidate.subject)} ${entry.candidate.body_text ?? ''}`,
  );
  const scores = computeTfIdfCosineScores(queryDoc, candidateDocs);

  let bestIdx = -1;
  let bestScore = -1;
  for (let i = 0; i < scores.length; i += 1) {
    const score = scores[i]!;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const best = bestIdx >= 0 ? eligibleForSimilarity[bestIdx]! : null;
  if (!best || bestScore < borderlineLow) {
    return {
      is_duplicate: false,
      layer: 'l2_tfidf',
      match_kind: 'none',
      confidence: bestScore > 0 ? bestScore : 0,
      matched_record_id: null,
      matched_subject: null,
      matched_occurred_at: null,
      period_conflict: sawPeriodConflict,
      incoming_period: incomingPeriod,
      matched_period: periodConflictCandidate?.period ?? null,
      tfidf_score: bestScore >= 0 ? bestScore : 0,
      l3_invoked: false,
      reason: sawPeriodConflict
        ? `Different billing period (${incomingPeriod} vs ${periodConflictCandidate?.period ?? 'earlier'}) — not a duplicate.`
        : 'No duplicate match above the local similarity threshold.',
      choices: [],
    };
  }

  if (bestScore >= highThreshold) {
    return {
      is_duplicate: true,
      layer: 'l2_tfidf',
      match_kind: 'tfidf_similarity',
      confidence: bestScore,
      matched_record_id: best.candidate.record_id,
      matched_subject: best.candidate.subject,
      matched_occurred_at: best.candidate.occurred_at,
      period_conflict: false,
      incoming_period: incomingPeriod,
      matched_period: best.period,
      tfidf_score: bestScore,
      l3_invoked: false,
      reason: `High local TF-IDF similarity (${Math.round(bestScore * 100)}%) with a record from the last 90 days.`,
      choices: DEDUP_CHOICES,
    };
  }

  // --- Layer 3: Optional borderline Decision Model tie-breaker (NEVER for PHI records) ---
  const isPhi = incoming.phi === true || best.candidate.phi === true;
  if (opts.decisionModelTieBreaker && !isPhi) {
    try {
      const tieBreak = await opts.decisionModelTieBreaker({
        incoming: {
          subject: incoming.subject,
          sender_domain: incomingDomain,
          period_key: incomingPeriod,
          anchor_keys: incomingAnchors,
        },
        candidate: {
          record_id: best.candidate.record_id,
          subject: best.candidate.subject,
          sender_domain: best.domain,
          period_key: best.period,
          anchor_keys: best.anchors,
        },
        tfidf_score: bestScore,
      });
      if (tieBreak.is_duplicate) {
        return {
          is_duplicate: true,
          layer: 'l3_decision_model',
          match_kind: 'decision_model_tiebreak',
          confidence: Math.max(0, Math.min(1, tieBreak.confidence)),
          matched_record_id: best.candidate.record_id,
          matched_subject: best.candidate.subject,
          matched_occurred_at: best.candidate.occurred_at,
          period_conflict: false,
          incoming_period: incomingPeriod,
          matched_period: best.period,
          tfidf_score: bestScore,
          l3_invoked: true,
          reason: tieBreak.reason || 'Borderline duplicate confirmed by Decision Model tie-breaker.',
          choices: DEDUP_CHOICES,
        };
      }
      return {
        is_duplicate: false,
        layer: 'l3_decision_model',
        match_kind: 'none',
        confidence: Math.max(0, Math.min(1, tieBreak.confidence)),
        matched_record_id: null,
        matched_subject: null,
        matched_occurred_at: null,
        period_conflict: false,
        incoming_period: incomingPeriod,
        matched_period: best.period,
        tfidf_score: bestScore,
        l3_invoked: true,
        reason: tieBreak.reason || 'Borderline match cleared as not a duplicate by Decision Model tie-breaker.',
        choices: [],
      };
    } catch {
      // Fail-safe: never falsely dedup if the optional tie-breaker errors.
    }
  }

  return {
    is_duplicate: false,
    layer: 'l2_tfidf',
    match_kind: 'none',
    confidence: bestScore,
    matched_record_id: null,
    matched_subject: null,
    matched_occurred_at: null,
    period_conflict: false,
    incoming_period: incomingPeriod,
    matched_period: best.period,
    tfidf_score: bestScore,
    l3_invoked: false,
    reason: isPhi
      ? 'Borderline match kept separate (Decision Model tie-breaker skipped for PHI record).'
      : 'Borderline similarity without tie-breaker confirmation; kept separate.',
    choices: [],
  };
}

function noMatchResult(
  incomingPeriod: string | null,
  periodConflict: boolean,
  reason: string,
): DedupResult {
  return {
    is_duplicate: false,
    layer: 'none',
    match_kind: 'none',
    confidence: 0,
    matched_record_id: null,
    matched_subject: null,
    matched_occurred_at: null,
    period_conflict: periodConflict,
    incoming_period: incomingPeriod,
    matched_period: null,
    tfidf_score: null,
    l3_invoked: false,
    reason,
    choices: [],
  };
}

/**
 * Queries canonical `records` + `record_versions` for mail records within the 90-day lookback window.
 * Zero duplicate tables (V2-25); respects tenant RLS via `withTenant`.
 */
export async function loadRecentMailCandidatesFromDb(
  sql: Sql,
  tenantId: string,
  lookbackDays = DEDUP_LOOKBACK_DAYS,
): Promise<DedupHistoryCandidate[]> {
  return withTenant(sql, tenantId, async (tx) => {
    const rows = await tx<{
      record_id: string;
      fields: Record<string, unknown>;
      body: string;
      attachments: { attachment_id: string; blob_sha256: string }[];
      created_at: Date | string;
    }[]>`
      SELECT r.id AS record_id,
             v.fields,
             v.body,
             v.attachments,
             v.created_at
        FROM records r
        JOIN record_versions v
          ON v.id = r.current_version_id
         AND v.tenant_id = r.tenant_id
       WHERE r.kind = 'mail'
         AND r.deleted_at IS NULL
         AND v.trashed = false
         AND v.created_at >= now() - (${lookbackDays}::int * interval '1 day')
       ORDER BY v.created_at DESC`;

    // CR #20: Also harvest PDF SHA-256 hashes populated by the `pdf.file` proposal workflow
    // (server/src/pdf/propose.ts stores computed attachment_hash in action_proposals.params).
    const pdfHashRows = await tx<{ mail_id: string; attachment_hash: string }[]>`
      SELECT params ->> 'mail_id' AS mail_id,
             params ->> 'attachment_hash' AS attachment_hash
        FROM action_proposals
       WHERE action_type = 'pdf.file'
         AND created_at >= now() - (${lookbackDays}::int * interval '1 day')
         AND params ->> 'mail_id' IS NOT NULL
         AND params ->> 'attachment_hash' IS NOT NULL`;

    const pdfHashesByMailId = new Map<string, Set<string>>();
    for (const row of pdfHashRows) {
      if (!row.mail_id || !row.attachment_hash) continue;
      const hash = row.attachment_hash.trim().toLowerCase();
      if (!SHA256_RE.test(hash)) continue;
      let set = pdfHashesByMailId.get(row.mail_id);
      if (!set) {
        set = new Set<string>();
        pdfHashesByMailId.set(row.mail_id, set);
      }
      set.add(hash);
    }

    return rows.map((row) => {
      const f = row.fields ?? {};
      const subject = typeof f.title === 'string' && f.title.trim()
        ? f.title
        : (typeof f.subject === 'string' ? f.subject : '');
      const sender = typeof f.sender === 'string' && f.sender.trim()
        ? f.sender
        : (typeof f.from === 'string' ? f.from : '');
      const threadId = typeof f.thread_id === 'string' ? f.thread_id : null;
      const periodKey = typeof f.period_key === 'string' ? f.period_key : null;
      const occurredAt = typeof f.sent_at === 'string' && f.sent_at.trim()
        ? f.sent_at
        : (typeof f.occurred_at === 'string' && f.occurred_at.trim()
          ? f.occurred_at
          : (typeof f.received_at === 'string' && f.received_at.trim()
            ? f.received_at
            : (row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at))));

      const hashSet = new Set<string>();
      if (Array.isArray(row.attachments)) {
        for (const a of row.attachments) {
          const h = typeof a?.blob_sha256 === 'string' ? a.blob_sha256.trim().toLowerCase() : '';
          if (SHA256_RE.test(h)) hashSet.add(h);
        }
      }
      if (Array.isArray(f.attachments)) {
        for (const a of f.attachments as Array<Record<string, unknown>>) {
          const h = typeof a?.sha256 === 'string'
            ? a.sha256.trim().toLowerCase()
            : (typeof a?.blob_sha256 === 'string' ? a.blob_sha256.trim().toLowerCase() : '');
          if (SHA256_RE.test(h)) hashSet.add(h);
        }
      }
      const fromProposals = pdfHashesByMailId.get(row.record_id);
      if (fromProposals) {
        for (const h of fromProposals) hashSet.add(h);
      }

      const phi = f.phi === true || f.sensitivity === 'phi' || Boolean(f.held);

      return {
        record_id: row.record_id,
        subject,
        body_text: phi ? '' : (row.body ?? ''),
        sender,
        thread_id: threadId,
        occurred_at: occurredAt,
        period_key: periodKey,
        attachment_hashes: [...hashSet],
        phi,
      };
    });
  });
}

export interface RecordDedupDecisionInput {
  incoming_record_id: string;
  matched_record_id: string;
  choice: DedupChoiceId;
  actor?: { id: string | null; kind: ActorKind };
}

export interface RecordDedupDecisionResult {
  choice: DedupChoiceId;
  action_proposal_id: string | null;
  action_hash: string | null;
  /** Present when choice === 'update_and_delete': pending §11 record update proposal for matched_record_id. */
  update_proposal_id: string | null;
  state: 'pending_approval' | 'kept_separate';
  audit_event_id: string;
}

/**
 * Records the owner's 3-option dedup decision onto canonical `proposals`, `action_proposals`, and `audit_events`.
 * - Validates BOTH `incoming_record_id` and `matched_record_id` exist as tenant-owned mail records (Qodo #05).
 * - Deduplicates repeated clicks by reusing an existing live pending `mail.trash` proposal (Qodo #15).
 * - For `update_and_delete` (Qodo #14 / CR #21), creates a pending §11 `proposals` + `proposal_items` update
 *   on `matched_record_id` (merging dedup linkage/metadata onto its current version) alongside the pending
 *   `mail.trash` proposal for `incoming_record_id`. Never auto-deletes or auto-updates without approval.
 */
export async function recordDedupDecisionInDb(
  sql: Sql,
  tenantId: string,
  input: RecordDedupDecisionInput,
): Promise<RecordDedupDecisionResult> {
  if (!UUID_RE.test(input.incoming_record_id) || !UUID_RE.test(input.matched_record_id)) {
    throw new ApiError(422, 'invalid_params', 'incoming_record_id and matched_record_id must be valid UUIDs');
  }
  if (input.incoming_record_id === input.matched_record_id) {
    throw new ApiError(422, 'invalid_params', 'incoming_record_id and matched_record_id must refer to distinct records');
  }
  const actor = input.actor ?? { id: tenantId, kind: 'owner' as ActorKind };

  return withTenant(sql, tenantId, async (tx) => {
    // Qodo #05: Verify BOTH incoming and matched records exist in this tenant (RLS-enforced).
    const foundRecords = await tx<{
      record_id: string;
      version_id: string;
      kind: string;
      fields: { [key: string]: Json };
      body: string;
      attachments: VersionContent['attachments'];
      trashed: boolean;
      content_hash: string;
    }[]>`
      SELECT r.id AS record_id,
             v.id AS version_id,
             r.kind,
             v.fields,
             v.body,
             v.attachments,
             v.trashed,
             v.content_hash
        FROM records r
        JOIN record_versions v
          ON v.id = r.current_version_id
         AND v.tenant_id = r.tenant_id
       WHERE r.id IN (${input.incoming_record_id}::uuid, ${input.matched_record_id}::uuid)
         AND r.kind = 'mail'
         AND r.deleted_at IS NULL`;

    const incomingRow = foundRecords.find((r) => r.record_id === input.incoming_record_id);
    const matchedRow = foundRecords.find((r) => r.record_id === input.matched_record_id);
    if (!incomingRow || !matchedRow) {
      throw new ApiError(404, 'not_found', 'Incoming or matched mail record was not found in this workspace');
    }

    let actionProposalId: string | null = null;
    let actionHashHex: string | null = null;
    let updateProposalId: string | null = null;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + DEDUP_PROPOSAL_TTL_MS);

    if (input.choice === 'update_and_delete') {
      // Qodo #14 / CR #21: Create a canonical pending §11 proposal updating the matched original record.
      const prevMerged = Array.isArray(matchedRow.fields.dedup_merged_from)
        ? (matchedRow.fields.dedup_merged_from as Json[])
        : [];
      const mergedIds = prevMerged.includes(input.incoming_record_id)
        ? prevMerged
        : [...prevMerged, input.incoming_record_id];

      const nextFields: { [key: string]: Json } = {
        ...matchedRow.fields,
        dedup_merged_from: mergedIds,
        dedup_last_merged_at: now.toISOString(),
      };
      const nextContent: VersionContent = {
        fields: nextFields,
        body: matchedRow.body,
        attachments: matchedRow.attachments,
        trashed: matchedRow.trashed,
      };
      const nextHash = contentHash(matchedRow.record_id, matchedRow.kind, nextContent);

      // Idempotency: reuse an existing pending update proposal for the same target & hash if present.
      const [existingUpdate] = await tx<{ proposal_id: string }[]>`
        SELECT pi.proposal_id
          FROM proposal_items pi
          JOIN proposals p ON p.id = pi.proposal_id AND p.tenant_id = pi.tenant_id
         WHERE pi.record_id = ${matchedRow.record_id}::uuid
           AND pi.content_hash = ${nextHash}
           AND p.state = 'pending'
           AND p.expires_at > now()
         LIMIT 1`;

      if (existingUpdate) {
        updateProposalId = existingUpdate.proposal_id;
      } else {
        updateProposalId = uuidv7();
        const updateRationale = `History Dedup Guard (update_and_delete): record duplicate linkage from ${input.incoming_record_id} onto original record`;
        const changes = [
          { facet: 'dedup_merged_from', old: matchedRow.fields.dedup_merged_from ?? null, new: mergedIds },
          { facet: 'dedup_last_merged_at', old: matchedRow.fields.dedup_last_merged_at ?? null, new: now.toISOString() },
        ];
        await tx`
          INSERT INTO proposals (
            id, tenant_id, state, origin, on_behalf_of, rationale, expires_at, created_at
          ) VALUES (
            ${updateProposalId}, ${tenantId}, 'pending', 'rule', null,
            ${updateRationale}, ${expiresAt.toISOString()}, ${now.toISOString()}
          )`;
        await tx`
          INSERT INTO proposal_items (
            proposal_id, tenant_id, position, record_id, kind,
            base_version_id, base_content_hash, fields, body, attachments, trashed,
            content_hash, changes
          ) VALUES (
            ${updateProposalId}, ${tenantId}, 0, ${matchedRow.record_id}::uuid, ${matchedRow.kind},
            ${matchedRow.version_id}::uuid, ${matchedRow.content_hash},
            ${JSON.stringify(nextFields)}::text::jsonb, ${matchedRow.body},
            ${JSON.stringify(matchedRow.attachments)}::text::jsonb, ${matchedRow.trashed},
            ${nextHash}, ${JSON.stringify(changes)}::text::jsonb
          )`;
      }
    }

    if (input.choice === 'delete_only' || input.choice === 'update_and_delete') {
      const params: { [key: string]: Json } = {
        mail_id: input.incoming_record_id,
      };
      actionHashHex = sha256Canonical({ action_type: 'mail.trash', params });

      // Qodo #15: Reuse existing live pending mail.trash proposal with same hash instead of duplicating.
      const [existingTrash] = await tx<{ id: string; action_hash: string }[]>`
        SELECT id, action_hash
          FROM action_proposals
         WHERE action_type = 'mail.trash'
           AND action_hash = ${actionHashHex}
           AND state = 'pending'
           AND expires_at > now()
         LIMIT 1`;

      if (existingTrash) {
        actionProposalId = existingTrash.id;
        actionHashHex = existingTrash.action_hash;
      } else {
        actionProposalId = uuidv7();
        const rationale = input.choice === 'delete_only'
          ? `History Dedup Guard (${input.choice}): move duplicate mail to Bin (original record ${input.matched_record_id})`
          : `History Dedup Guard (${input.choice}): update original record ${input.matched_record_id} (proposal ${updateProposalId}) and move duplicate mail to Bin`;

        await tx`
          INSERT INTO action_proposals (
            id, tenant_id, action_type, params, action_hash, state, origin,
            on_behalf_of, rationale, expires_at, about_record_id, created_at
          ) VALUES (
            ${actionProposalId}, ${tenantId}, 'mail.trash',
            ${JSON.stringify(params)}::text::jsonb,
            ${actionHashHex}, 'pending', 'owner',
            null, ${rationale}, ${expiresAt.toISOString()},
            ${input.incoming_record_id}, ${now.toISOString()}
          )`;
      }
    }

    const auditEventId = await appendAuditEvent(tx, tenantId, {
      actorId: actor.kind === 'system' ? null : (actor.id ?? tenantId),
      actorKind: actor.kind,
      action: 'guard.dedup_choice',
      outcome: 'committed',
      recordId: input.incoming_record_id,
      contentHash: actionHashHex,
      detail: {
        choice: input.choice,
        matched_record_id: input.matched_record_id,
        action_proposal_id: actionProposalId,
        update_proposal_id: updateProposalId,
      },
    });

    return {
      choice: input.choice,
      action_proposal_id: actionProposalId,
      action_hash: actionHashHex,
      update_proposal_id: updateProposalId,
      state: actionProposalId ? 'pending_approval' : 'kept_separate',
      audit_event_id: auditEventId,
    };
  });
}
