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

/**
 * Extracts a canonical billing/statement period key from text or an explicit period_key.
 * Priority order prevents generation dates like "generated 2026-12-01" from masking the
 * actual billing month ("Statement for November 2026"):
 *  1. Explicit `period_key`
 *  2. Month name + 4-digit year ("November 2026", "Nov 2026", "Nov-2026") or 4-digit year + month name
 *  3. Month name + 2-digit year ("Nov'26", "Nov-26", "Nov 26")
 *  4. MM/YYYY or MM-YYYY ("11/2026", "12-2026") not preceded by a day component
 *  5. Standalone ISO YYYY-MM (strictly NOT followed by -DD or /DD)
 *  6. Quarter ("Q3 2026") and India FY ("FY2026-27")
 */
export function extractPeriodKey(text: string, explicit?: string | null): string | null {
  if (explicit && explicit.trim()) {
    return normalizePeriodString(explicit.trim());
  }

  const monthNameYear4 = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)[,.\s-]+(20\d{2})\b/i,
  );
  if (monthNameYear4) {
    const mm = MONTH_MAP[monthNameYear4[1]!.toLowerCase()];
    if (mm) return `${monthNameYear4[2]}-${mm}`;
  }

  const year4MonthName = text.match(
    /\b(20\d{2})[,.\s-]+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i,
  );
  if (year4MonthName) {
    const mm = MONTH_MAP[year4MonthName[2]!.toLowerCase()];
    if (mm) return `${year4MonthName[1]}-${mm}`;
  }

  const monthNameYear2 = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:['’]|[-/\s]+)(\d{2})\b/i,
  );
  if (monthNameYear2) {
    const mm = MONTH_MAP[monthNameYear2[1]!.toLowerCase()];
    if (mm) return `20${monthNameYear2[2]}-${mm}`;
  }

  const monthSlashYear = text.match(/(?<![\d/-])\b(0[1-9]|1[0-2])[-/](20\d{2})\b/);
  if (monthSlashYear) {
    return `${monthSlashYear[2]}-${monthSlashYear[1]}`;
  }

  const isoYearMonth = text.match(/\b(20\d{2})[-/](0[1-9]|1[0-2])\b(?![-/]\d{1,2}\b)/);
  if (isoYearMonth) {
    return `${isoYearMonth[1]}-${isoYearMonth[2]}`;
  }

  const quarter = text.match(/\bQ([1-4])[\s-]*(20\d{2})\b/i);
  if (quarter) {
    return `${quarter[2]}-Q${quarter[1]}`;
  }

  const fy = text.match(/\bFY[\s-]*(20\d{2})[-/](\d{2})\b/i);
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
    const samePeriod =
      incomingPeriod !== null && candPeriod !== null && incomingPeriod === candPeriod;
    const sameDomain = incomingDomain !== '' && incomingDomain === candDomain;
    const sameSubjectCore =
      incomingSubjectCore.length >= 6 && incomingSubjectCore === normalizeSubjectCore(candidate.subject);

    if (sameThread && (samePeriod || sharedAnchors.length > 0 || incomingIsReminder)) {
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

    // L1c: Same sender domain + shared anchor (invoice/bill/ref/order) + no period conflict
    if (sameDomain && sharedAnchors.length > 0 && (samePeriod || incomingIsReminder || sameSubjectCore)) {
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
          ? `Repeat reminder from ${incomingDomain} sharing reference ${sharedAnchors[0]}.`
          : `Matching sender (${incomingDomain}), reference (${sharedAnchors[0]}), and period.`,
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
       ORDER BY v.created_at DESC
       LIMIT 500`;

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
      const attachmentHashes = Array.isArray(row.attachments)
        ? row.attachments
          .map((a) => (typeof a?.blob_sha256 === 'string' ? a.blob_sha256 : ''))
          .filter((h) => SHA256_RE.test(h))
        : [];
      const phi = f.phi === true || f.sensitivity === 'phi' || Boolean(f.held);

      return {
        record_id: row.record_id,
        subject,
        body_text: phi ? '' : (row.body ?? ''),
        sender,
        thread_id: threadId,
        occurred_at: occurredAt,
        period_key: periodKey,
        attachment_hashes: attachmentHashes,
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
  state: 'pending_approval' | 'kept_separate';
  audit_event_id: string;
}

/**
 * Records the owner's 3-option dedup decision onto canonical `action_proposals` + `audit_events`.
 * Never auto-deletes: `delete_only` and `update_and_delete` create a PENDING §11 `mail.trash`
 * proposal whose `params` strictly match `checkActionParams('mail.trash', ...)` (`{ mail_id }`),
 * storing dedup choice & original record reference in `rationale` and `audit_events.detail`.
 */
export async function recordDedupDecisionInDb(
  sql: Sql,
  tenantId: string,
  input: RecordDedupDecisionInput,
): Promise<RecordDedupDecisionResult> {
  if (!UUID_RE.test(input.incoming_record_id) || !UUID_RE.test(input.matched_record_id)) {
    throw new ApiError(422, 'invalid_params', 'incoming_record_id and matched_record_id must be valid UUIDs');
  }
  const actor = input.actor ?? { id: tenantId, kind: 'owner' as ActorKind };

  return withTenant(sql, tenantId, async (tx) => {
    let actionProposalId: string | null = null;
    let actionHashHex: string | null = null;

    if (input.choice === 'delete_only' || input.choice === 'update_and_delete') {
      const params: { [key: string]: Json } = {
        mail_id: input.incoming_record_id,
      };
      actionProposalId = uuidv7();
      actionHashHex = sha256Canonical({ action_type: 'mail.trash', params });
      const now = new Date();
      const expiresAt = new Date(now.getTime() + DEDUP_PROPOSAL_TTL_MS);
      const rationale = input.choice === 'delete_only'
        ? `History Dedup Guard (${input.choice}): move duplicate mail to Bin (original record ${input.matched_record_id})`
        : `History Dedup Guard (${input.choice}): update original record ${input.matched_record_id} and move duplicate mail to Bin`;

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
      },
    });

    return {
      choice: input.choice,
      action_proposal_id: actionProposalId,
      action_hash: actionHashHex,
      state: actionProposalId ? 'pending_approval' : 'kept_separate',
      audit_event_id: auditEventId,
    };
  });
}
