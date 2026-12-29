// W2-3 (V2-21 Part 2, V2-25): Line-by-line bank statement <-> recorded UPI/bill/receipt matcher.
// Exact integer paise arithmetic, ±3 calendar day window, reference & counterparty similarity scoring,
// 1-to-1 greedy best-score bipartite matching, and strict Personal vs Company workspace isolation.
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { parseIsoCalendarDate } from '../filing/indiaFy.js';
import {
  type CaExportRowRecord,
  classifyWorkspaceFamily,
  formatPaiseAsInr,
  type IndiaFyRange,
  isDateInIndiaFy,
  isExcludedFromCaExport,
  loadCanonicalFinanceRecordsFromDb,
  matchesStrictWorkspace,
  parseIndiaFy,
  resolvePaiseField,
  resolveRecordIsoDate,
  sumPaiseSafe,
  validateCaWorkspace,
} from './caExport.js';

export const MAX_RECONCILE_STATEMENT_ROWS = 2000;
export const MAX_CANDIDATES_PER_ROW = 16;
const EXACT_PAIRWISE_BUCKET_PRODUCT_LIMIT = 4096;
export const DEFAULT_DATE_WINDOW_DAYS = 3;
export const MAX_DATE_WINDOW_DAYS = 30;
/** Default threshold above which an unmatched bank debit is flagged as `unexplained_debit` (₹10,000.00). */
export const DEFAULT_UNEXPLAINED_DEBIT_THRESHOLD_PAISE = 1_000_000;

export type TransactionDirection = 'debit' | 'credit';

export interface BankStatementRow {
  row_id: string;
  date: string; // YYYY-MM-DD
  amount_paise: number;
  direction: TransactionDirection;
  description: string;
  reference_no: string | null;
  workspace?: string;
}

export interface RecordedTransaction {
  record_id: string;
  date: string; // YYYY-MM-DD
  amount_paise: number;
  direction: TransactionDirection;
  counterparty: string;
  reference_no: string | null;
  record_kind: string;
  workspace: string;
  title: string;
}

export interface MatchedReconciliationItem {
  statement_row: BankStatementRow;
  recorded: RecordedTransaction;
  score: number;
  date_diff_days: number;
  reason: string;
}

export interface UnmatchedStatementItem {
  statement_row: BankStatementRow;
  reason: string;
}

export interface UnmatchedRecordedItem {
  recorded: RecordedTransaction;
  reason: string;
}

export interface ReconciliationSummary {
  workspace: string;
  fy: string | null;
  truncated: boolean;
  date_window_days: number;
  unexplained_threshold_paise: number;
  statement_row_count: number;
  skipped_out_of_fy_count: number;
  recorded_count: number;
  matched_count: number;
  matched_total_paise: number;
  missing_receipt_count: number;
  missing_receipt_total_paise: number;
  unexplained_debit_count: number;
  unexplained_debit_total_paise: number;
  unmatched_recorded_count: number;
  unmatched_recorded_total_paise: number;
  statement_total_paise: number;
}

export interface ReconciliationResult {
  matched: MatchedReconciliationItem[];
  missing_receipt: UnmatchedStatementItem[];
  unexplained_debit: UnmatchedStatementItem[];
  unmatched_recorded: UnmatchedRecordedItem[];
  summary: ReconciliationSummary;
}

const GENERIC_NARRATION_WORDS = new Set([
  'debit', 'credit', 'cash', 'wdl', 'atm', 'withdrawal', 'transfer', 'misc',
  'unknown', 'chq', 'cheque', 'neft', 'rtgs', 'imps', 'upi', 'pos', 'txn',
  'payment', 'purchase', 'charge', 'fee', 'unverified', 'other', 'general',
  'self', 'narration', 'entry', 'line', 'item', 'bank', 'card', 'online', 'dr', 'cr',
]);
const STOP_WORDS = new Set([
  'upi', 'neft', 'rtgs', 'imps', 'pos', 'txn', 'ref', 'utr', 'paid', 'to', 'from',
  'by', 'via', 'payment', 'transfer', 'debit', 'credit', 'bank', 'pvt', 'ltd', 'india',
]);

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function normalizeReference(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function tokenizeCounterparty(text: string): Set<string> {
  const cleaned = text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 3 || STOP_WORDS.has(part)) continue;
    tokens.add(part);
  }
  return tokens;
}

function isoDateToEpochDays(iso: string): number {
  const { year, month, day } = parseIsoCalendarDate(iso);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

export function calendarDaysDiff(isoA: string, isoB: string): number {
  return Math.abs(isoDateToEpochDays(isoA) - isoDateToEpochDays(isoB));
}

function isDateInIndiaFyWithBuffer(isoDate: string, fy: IndiaFyRange, bufferDays: number): boolean {
  try {
    const day = isoDateToEpochDays(isoDate);
    const start = isoDateToEpochDays(fy.startDate) - bufferDays;
    const end = isoDateToEpochDays(fy.endDate) + bufferDays;
    return day >= start && day <= end;
  } catch {
    return false;
  }
}

function computeCounterpartySimilarity(desc: string, counterparty: string, title: string): number {
  const aTokens = tokenizeCounterparty(desc);
  const bTokens = tokenizeCounterparty(`${counterparty} ${title}`);
  if (aTokens.size === 0 || bTokens.size === 0) return 0;

  let overlap = 0;
  for (const t of aTokens) {
    if (bTokens.has(t)) {
      overlap += 1;
    } else {
      for (const bt of bTokens) {
        if ((t.length >= 4 && bt.includes(t)) || (bt.length >= 4 && t.includes(bt))) {
          overlap += 0.75;
          break;
        }
      }
    }
  }
  const union = new Set([...aTokens, ...bTokens]).size;
  return union > 0 ? Math.min(1, overlap / Math.min(aTokens.size, bTokens.size)) : 0;
}

function scoreMatchCandidate(
  row: BankStatementRow,
  rec: RecordedTransaction,
  dateDiffDays: number,
): { score: number; reason: string } {
  // Base score for exact integer paise + same direction within window
  let score = 40;
  const reasons: string[] = [`Exact amount ${formatPaiseAsInr(row.amount_paise)}`];

  if (dateDiffDays === 0) {
    score += 30;
    reasons.push('same day');
  } else if (dateDiffDays === 1) {
    score += 24;
    reasons.push('1d apart');
  } else if (dateDiffDays === 2) {
    score += 18;
    reasons.push('2d apart');
  } else if (dateDiffDays === 3) {
    score += 12;
    reasons.push('3d apart');
  } else {
    score += 6;
    reasons.push(`${dateDiffDays}d apart`);
  }

  const rowRef = normalizeReference(row.reference_no);
  const recRef = normalizeReference(rec.reference_no);
  const descNorm = normalizeReference(row.description);

  const exactRefMatch =
    (rowRef.length >= 6 && recRef.length >= 6 && (rowRef === recRef || rowRef.includes(recRef) || recRef.includes(rowRef)))
    || (recRef.length >= 6 && descNorm.includes(recRef));

  if (exactRefMatch) {
    score += 25;
    reasons.push('reference match');
  }

  const cpSim = computeCounterpartySimilarity(row.description, rec.counterparty, rec.title);
  if (cpSim >= 0.6) {
    score += 15;
    reasons.push('counterparty match');
  } else if (cpSim >= 0.25) {
    score += 8;
    reasons.push('partial counterparty match');
  }

  return {
    score: Math.min(100, score),
    reason: reasons.join(', '),
  };
}

function isGenericNarration(description: string): boolean {
  const cleaned = description.trim().normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  if (!cleaned) return true;
  const words = cleaned.split(/\s+/).filter((w) => w.length >= 2);
  if (words.length === 0) return true;
  return words.every((w) => GENERIC_NARRATION_WORDS.has(w) || /^\p{N}+$/u.test(w));
}

function isUnexplainedBankDebit(row: BankStatementRow, thresholdPaise: number): { unexplained: boolean; reason: string } {
  if (row.direction !== 'debit') {
    return { unexplained: false, reason: '' };
  }
  const descTrimmed = row.description.trim();
  if (!descTrimmed || isGenericNarration(descTrimmed)) {
    return {
      unexplained: true,
      reason: 'Unexplained bank debit with missing or generic narration and no matching record',
    };
  }
  if (row.amount_paise >= thresholdPaise) {
    return {
      unexplained: true,
      reason: `High-value unexplained bank debit (>= ${formatPaiseAsInr(thresholdPaise)}) with no matching record`,
    };
  }
  return { unexplained: false, reason: '' };
}

/**
 * Validates and normalizes incoming bank statement rows from an API payload.
 * Enforces strict integer paise (>0), ISO calendar dates, max row cap, and workspace isolation.
 */
export function validateStatementRows(
  rawRows: unknown,
  requestedWorkspace: string,
): BankStatementRow[] {
  if (!Array.isArray(rawRows)) {
    throw new ApiError(422, 'invalid_params', 'statement_rows must be an array');
  }
  if (rawRows.length > MAX_RECONCILE_STATEMENT_ROWS) {
    throw new ApiError(
      422,
      'invalid_params',
      `statement_rows exceeds maximum limit of ${MAX_RECONCILE_STATEMENT_ROWS} rows`,
    );
  }

  const reqFamily = classifyWorkspaceFamily(requestedWorkspace);
  const reqNorm = requestedWorkspace.trim().toLowerCase().replace(/\s+/g, ' ');
  const out: BankStatementRow[] = [];

  for (let i = 0; i < rawRows.length; i += 1) {
    const item = rawRows[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ApiError(422, 'invalid_params', `statement_rows[${i}] must be an object`);
    }
    const obj = item as Record<string, unknown>;

    if (typeof obj.date !== 'string') {
      throw new ApiError(422, 'invalid_params', `statement_rows[${i}].date must be a YYYY-MM-DD string`);
    }
    let isoDate: string;
    try {
      isoDate = parseIsoCalendarDate(obj.date).iso;
    } catch {
      throw new ApiError(422, 'invalid_params', `statement_rows[${i}].date is not a valid YYYY-MM-DD calendar date`);
    }

    if (typeof obj.amount_paise !== 'number' || !Number.isSafeInteger(obj.amount_paise) || obj.amount_paise <= 0) {
      throw new ApiError(
        422,
        'invalid_params',
        `statement_rows[${i}].amount_paise must be a positive integer in paise`,
      );
    }

    let direction: TransactionDirection = 'debit';
    if (obj.direction !== undefined) {
      if (obj.direction !== 'debit' && obj.direction !== 'credit') {
        throw new ApiError(422, 'invalid_params', `statement_rows[${i}].direction must be "debit" or "credit"`);
      }
      direction = obj.direction;
    }

    if (typeof obj.description !== 'string' || obj.description.length > 500) {
      throw new ApiError(422, 'invalid_params', `statement_rows[${i}].description must be a string (<= 500 chars)`);
    }

    let referenceNo: string | null = null;
    if (obj.reference_no !== undefined && obj.reference_no !== null) {
      if (typeof obj.reference_no !== 'string' || obj.reference_no.length > 100) {
        throw new ApiError(422, 'invalid_params', `statement_rows[${i}].reference_no must be a string (<= 100 chars)`);
      }
      referenceNo = obj.reference_no.trim() || null;
    }

    let rowId = `row-${i + 1}`;
    if (obj.row_id !== undefined && obj.row_id !== null) {
      if (typeof obj.row_id !== 'string' || !obj.row_id.trim() || obj.row_id.length > 100) {
        throw new ApiError(422, 'invalid_params', `statement_rows[${i}].row_id must be a non-empty string (<= 100 chars)`);
      }
      rowId = obj.row_id.trim();
    }

    if (obj.workspace !== undefined && obj.workspace !== null) {
      if (typeof obj.workspace !== 'string' || !obj.workspace.trim()) {
        throw new ApiError(422, 'invalid_params', `statement_rows[${i}].workspace must be a non-empty string`);
      }
      const rowWsNorm = obj.workspace.trim().toLowerCase().replace(/\s+/g, ' ');
      const rowWsFamily = classifyWorkspaceFamily(obj.workspace);
      const matches =
        (reqFamily === 'personal' && rowWsFamily === 'personal')
        || (reqFamily === 'company' && rowWsFamily === 'company')
        || (reqFamily === 'other' && rowWsNorm === reqNorm);
      if (!matches) {
        throw new ApiError(
          422,
          'invalid_params',
          `statement_rows[${i}].workspace ("${obj.workspace}") does not match requested workspace "${requestedWorkspace}"`,
        );
      }
    }

    out.push({
      row_id: rowId,
      date: isoDate,
      amount_paise: obj.amount_paise,
      direction,
      description: obj.description.trim(),
      reference_no: referenceNo,
      workspace: requestedWorkspace,
    });
  }

  return out;
}

/**
 * Extracts canonical financial transactions eligible for bank reconciliation in a given workspace.
 * Enforces PHI/vault exclusion, strict workspace isolation, and optional India FY scoping
 * (widened by `±dateWindowDays` so FY-boundary bank lines can match adjacent-FY receipts).
 */
export function extractRecordedTransactions(opts: {
  records: readonly CaExportRowRecord[];
  workspace: string;
  fy?: string;
  dateWindowDays?: number;
}): RecordedTransaction[] {
  const workspace = validateCaWorkspace(opts.workspace);
  const fyRange = opts.fy ? parseIndiaFy(opts.fy) : null;
  const bufferDays = opts.dateWindowDays ?? DEFAULT_DATE_WINDOW_DAYS;
  const wsFamily = classifyWorkspaceFamily(workspace);
  const out: RecordedTransaction[] = [];

  for (const row of opts.records) {
    if (isExcludedFromCaExport(row)) continue;
    if (!matchesStrictWorkspace(row.workspaces, workspace)) continue;

    const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
    const recDate = resolveRecordIsoDate(row);
    if (!recDate) continue;
    if (fyRange && !isDateInIndiaFyWithBuffer(recDate, fyRange, bufferDays)) continue;

    const recKind = (firstNonEmptyString(row.record_kind, fields.record_kind) ?? '').toLowerCase();
    const tagsLower = new Set((row.tags ?? []).map((t) => String(t).trim().toLowerCase()));

    const isUpi = recKind === 'upi_transaction' || recKind === 'upi';
    const isCompanyNb = recKind === 'company_netbanking';
    const isBillOrReceipt =
      recKind === 'receipt'
      || recKind === 'invoice'
      || recKind === 'bill'
      || recKind === 'payment'
      || tagsLower.has('money')
      || tagsLower.has('bank-and-gst');

    if (!isUpi && !isCompanyNb && !isBillOrReceipt) continue;

    // Extra isolation guard: never pull Personal UPI into Company recon or Company NetBanking into Personal recon.
    if (wsFamily === 'company' && isUpi) continue;
    if (wsFamily === 'personal' && isCompanyNb) continue;

    const amountPaise = resolvePaiseField(
      fields,
      ['upi_amount_paise', 'netbanking_amount_paise', 'total_amount_paise', 'amount_paise'],
      ['upi_amount_inr', 'netbanking_amount_inr', 'total_amount_inr', 'amount_inr'],
    );
    if (amountPaise <= 0) continue;

    const rawDir = (
      firstNonEmptyString(fields.upi_direction, fields.netbanking_direction, fields.direction) ?? 'debit'
    ).toLowerCase();
    const direction: TransactionDirection = rawDir === 'credit' ? 'credit' : 'debit';

    const counterparty = firstNonEmptyString(
      fields.upi_merchant,
      fields.vendor,
      fields.counterparty,
      fields.title,
    ) ?? 'Unknown';

    const referenceNo = firstNonEmptyString(
      fields.upi_utr,
      fields.reference_no,
      fields.invoice_number,
    );
    const title = firstNonEmptyString(fields.title, fields.upi_display_label) ?? counterparty;

    out.push({
      record_id: row.id,
      date: recDate,
      amount_paise: amountPaise,
      direction,
      counterparty,
      reference_no: referenceNo,
      record_kind: recKind || 'receipt',
      workspace,
      title,
    });
  }

  return out;
}

/**
 * Pure 1-to-1 best-score bipartite bank statement reconciliation engine.
 * Decomposes independently by `(direction, amount_paise)` bucket:
 * - Small/medium buckets (`B * R <= 4096`): exact pairwise scoring with degree-1 tie-breaking.
 * - Large buckets (`B * R > 4096`, e.g. 500+ identical-amount same-day lines): O(N log N)
 *   tiered pointer-based matching (exact ref -> exact counterparty key + date diff -> date diff)
 *   so every valid 1-to-1 match succeeds with zero truncation and zero O(N²) blowup.
 */
export function reconcileBankStatement(opts: {
  workspace: string;
  fy?: string;
  statementRows: readonly BankStatementRow[];
  recordedTransactions: readonly RecordedTransaction[];
  dateWindowDays?: number;
  unexplainedThresholdPaise?: number;
  truncated?: boolean;
}): ReconciliationResult {
  const workspace = validateCaWorkspace(opts.workspace);
  const fyRange = opts.fy ? parseIndiaFy(opts.fy) : null;
  const fyLabel = fyRange ? fyRange.label : null;
  const truncated = opts.truncated === true;
  const dateWindowDays = opts.dateWindowDays ?? DEFAULT_DATE_WINDOW_DAYS;
  if (!Number.isInteger(dateWindowDays) || dateWindowDays < 0 || dateWindowDays > MAX_DATE_WINDOW_DAYS) {
    throw new ApiError(
      422,
      'invalid_params',
      `date_window_days must be an integer between 0 and ${MAX_DATE_WINDOW_DAYS}`,
    );
  }
  const unexplainedThresholdPaise = opts.unexplainedThresholdPaise ?? DEFAULT_UNEXPLAINED_DEBIT_THRESHOLD_PAISE;
  if (!Number.isSafeInteger(unexplainedThresholdPaise) || unexplainedThresholdPaise < 1) {
    throw new ApiError(422, 'invalid_params', 'unexplained_threshold_paise must be a positive integer');
  }

  // When `fy` is specified, scope statement rows strictly to the requested India FY so cross-year
  // lines do not become false `missing_receipt` items.
  const scopedStatementRows = fyRange
    ? opts.statementRows.filter((row) => isDateInIndiaFy(row.date, fyRange))
    : opts.statementRows;
  const skippedOutOfFyCount = opts.statementRows.length - scopedStatementRows.length;

  // Widen recorded matching pool by ±dateWindowDays around FY boundaries so a bank line on Apr 1
  // can match a receipt dated Mar 31; unmatched out-of-FY receipts are excluded from `unmatched_recorded`.
  const eligibleRecorded = opts.recordedTransactions.filter((rec) =>
    matchesStrictWorkspace([rec.workspace], workspace)
    && (!fyRange || isDateInIndiaFyWithBuffer(rec.date, fyRange, dateWindowDays)),
  );

  // Precompute per-row features once (O(N + M)) and partition into `(direction, amount_paise)` buckets.
  const bankEpochDays = new Int32Array(scopedStatementRows.length);
  const bankRefNorm: string[] = new Array(scopedStatementRows.length);
  const bankDescNorm: string[] = new Array(scopedStatementRows.length);
  const bankTokens: Array<readonly string[]> = new Array(scopedStatementRows.length);
  const bankTokenKey: string[] = new Array(scopedStatementRows.length);
  const bankBuckets = new Map<string, number[]>();

  for (let b = 0; b < scopedStatementRows.length; b += 1) {
    const row = scopedStatementRows[b]!;
    bankEpochDays[b] = isoDateToEpochDays(row.date);
    bankRefNorm[b] = normalizeReference(row.reference_no);
    bankDescNorm[b] = normalizeReference(row.description);
    const toks = [...tokenizeCounterparty(row.description)].sort();
    bankTokens[b] = toks;
    bankTokenKey[b] = toks.join(' ');

    const key = `${row.direction}:${row.amount_paise}`;
    let list = bankBuckets.get(key);
    if (!list) {
      list = [];
      bankBuckets.set(key, list);
    }
    list.push(b);
  }

  const recEpochDays = new Int32Array(eligibleRecorded.length);
  const recRefNorm: string[] = new Array(eligibleRecorded.length);
  const recTokenSets: Array<Set<string>> = new Array(eligibleRecorded.length);
  const recTokenArrs: Array<readonly string[]> = new Array(eligibleRecorded.length);
  const recTokenKey: string[] = new Array(eligibleRecorded.length);
  const recBuckets = new Map<string, number[]>();

  for (let r = 0; r < eligibleRecorded.length; r += 1) {
    const rec = eligibleRecorded[r]!;
    recEpochDays[r] = isoDateToEpochDays(rec.date);
    recRefNorm[r] = normalizeReference(rec.reference_no);
    const tSet = tokenizeCounterparty(`${rec.counterparty} ${rec.title}`);
    recTokenSets[r] = tSet;
    const sortedToks = [...tSet].sort();
    recTokenArrs[r] = sortedToks;
    recTokenKey[r] = sortedToks.join(' ');

    const key = `${rec.direction}:${rec.amount_paise}`;
    let list = recBuckets.get(key);
    if (!list) {
      list = [];
      recBuckets.set(key, list);
    }
    list.push(r);
  }

  const matchedBank = new Set<number>();
  const matchedRec = new Set<number>();
  const matched: MatchedReconciliationItem[] = [];

  const recordMatch = (b: number, r: number, diff: number) => {
    matchedBank.add(b);
    matchedRec.add(r);
    const bankRow = scopedStatementRows[b]!;
    const rec = eligibleRecorded[r]!;
    const { score, reason } = scoreMatchCandidate(bankRow, rec, diff);
    matched.push({
      statement_row: bankRow,
      recorded: rec,
      score,
      date_diff_days: diff,
      reason,
    });
  };

  interface PairEdge {
    bankIdx: number;
    recIdx: number;
    score: number;
    dateDiffDays: number;
  }

  for (const [bucketKey, bankIndices] of bankBuckets) {
    const recIndices = recBuckets.get(bucketKey);
    if (!recIndices || recIndices.length === 0) continue;

    if (bankIndices.length * recIndices.length <= EXACT_PAIRWISE_BUCKET_PRODUCT_LIMIT) {
      // Case A: Exact pairwise matching with degree-1 tie-breaking (zero truncation).
      const edges: PairEdge[] = [];
      const bankDegree = new Map<number, number>();
      const recDegree = new Map<number, number>();

      for (const b of bankIndices) {
        const bDay = bankEpochDays[b]!;
        const bRef = bankRefNorm[b]!;
        const bDescNorm = bankDescNorm[b]!;
        const bToks = bankTokens[b]!;

        for (const r of recIndices) {
          const diff = Math.abs(bDay - recEpochDays[r]!);
          if (diff > dateWindowDays) continue;

          let score = 40;
          if (diff === 0) score += 30;
          else if (diff === 1) score += 24;
          else if (diff === 2) score += 18;
          else if (diff === 3) score += 12;
          else score += 6;

          const rRef = recRefNorm[r]!;
          const exactRefMatch =
            (bRef.length >= 6 && rRef.length >= 6 && (bRef === rRef || bRef.includes(rRef) || rRef.includes(bRef)))
            || (rRef.length >= 6 && bDescNorm.includes(rRef));
          if (exactRefMatch) score += 25;

          const rTokSet = recTokenSets[r]!;
          const rTokArr = recTokenArrs[r]!;
          let cpSim = 0;
          if (bToks.length > 0 && rTokArr.length > 0) {
            let overlap = 0;
            for (let i = 0; i < bToks.length; i += 1) {
              const t = bToks[i]!;
              if (rTokSet.has(t)) {
                overlap += 1;
              } else if (t.length >= 4) {
                for (let j = 0; j < rTokArr.length; j += 1) {
                  const bt = rTokArr[j]!;
                  if (bt.includes(t) || (bt.length >= 4 && t.includes(bt))) {
                    overlap += 0.75;
                    break;
                  }
                }
              }
            }
            cpSim = Math.min(1, overlap / Math.min(bToks.length, rTokArr.length));
          }
          if (cpSim >= 0.6) score += 15;
          else if (cpSim >= 0.25) score += 8;

          edges.push({
            bankIdx: b,
            recIdx: r,
            score: Math.min(100, score),
            dateDiffDays: diff,
          });
          bankDegree.set(b, (bankDegree.get(b) ?? 0) + 1);
          recDegree.set(r, (recDegree.get(r) ?? 0) + 1);
        }
      }

      edges.sort((a, x) =>
        (x.score - a.score)
        || (a.dateDiffDays - x.dateDiffDays)
        || ((bankDegree.get(a.bankIdx) ?? 0) - (bankDegree.get(x.bankIdx) ?? 0))
        || ((recDegree.get(a.recIdx) ?? 0) - (recDegree.get(x.recIdx) ?? 0))
        || (a.bankIdx - x.bankIdx)
        || (a.recIdx - x.recIdx),
      );

      for (const edge of edges) {
        if (matchedBank.has(edge.bankIdx) || matchedRec.has(edge.recIdx)) continue;
        recordMatch(edge.bankIdx, edge.recIdx, edge.dateDiffDays);
      }
      continue;
    }

    // Case B: Large bucket (B * R > 4096) — O(N log N) strict score-ordered matching with
    // constrained-row (lowest available window degree, then earliest date) priority.
    type BucketQueue = { list: number[]; head: number };
    const pushQueue = <K>(map: Map<K, BucketQueue>, key: K, r: number) => {
      let q = map.get(key);
      if (!q) {
        q = { list: [], head: 0 };
        map.set(key, q);
      }
      q.list.push(r);
    };
    const hasUnused = (q: BucketQueue | undefined): boolean => {
      if (!q) return false;
      while (q.head < q.list.length && matchedRec.has(q.list[q.head]!)) {
        q.head += 1;
      }
      return q.head < q.list.length;
    };
    const remainingCount = (q: BucketQueue | undefined): number => {
      if (!q) return 0;
      while (q.head < q.list.length && matchedRec.has(q.list[q.head]!)) {
        q.head += 1;
      }
      return q.list.length - q.head;
    };
    const popUnused = (q: BucketQueue | undefined): number => {
      if (!q) return -1;
      while (q.head < q.list.length) {
        const candidate = q.list[q.head]!;
        q.head += 1;
        if (!matchedRec.has(candidate)) return candidate;
      }
      return -1;
    };

    // Build O(1) lookup indices for all 4 score classes:
    //   1. ref + counterparty + day
    //   2. ref + day
    //   3. counterparty + day
    //   4. day
    const recByRefKeyDay = new Map<string, BucketQueue>();
    const recByRefDay = new Map<string, BucketQueue>();
    const recByKeyDay = new Map<string, BucketQueue>();
    const recByDay = new Map<number, BucketQueue>();

    for (const r of recIndices) {
      const day = recEpochDays[r]!;
      const ref = recRefNorm[r]!;
      const tKey = recTokenKey[r]!;
      pushQueue(recByDay, day, r);
      if (tKey) pushQueue(recByKeyDay, `${tKey}\0${day}`, r);
      if (ref.length >= 6) {
        pushQueue(recByRefDay, `${ref}\0${day}`, r);
        if (tKey) pushQueue(recByRefKeyDay, `${ref}\0${tKey}\0${day}`, r);
      }
    }

    const dateBonus = (diff: number): number => {
      if (diff === 0) return 30;
      if (diff === 1) return 24;
      if (diff === 2) return 18;
      if (diff === 3) return 12;
      return 6;
    };

    type TierKind = 'ref_and_cp' | 'ref_only' | 'cp_only' | 'date_only';
    const kindRank: Record<TierKind, number> = {
      ref_and_cp: 0,
      ref_only: 1,
      cp_only: 2,
      date_only: 3,
    };
    const tiers: Array<{ kind: TierKind; diff: number; score: number }> = [];
    for (let diff = 0; diff <= dateWindowDays; diff += 1) {
      const db = dateBonus(diff);
      tiers.push({ kind: 'ref_and_cp', diff, score: Math.min(100, 40 + db + 25 + 15) });
      tiers.push({ kind: 'ref_only', diff, score: Math.min(100, 40 + db + 25) });
      tiers.push({ kind: 'cp_only', diff, score: Math.min(100, 40 + db + 15) });
      tiers.push({ kind: 'date_only', diff, score: Math.min(100, 40 + db) });
    }
    // Strictly descending actual score, then closest date delta, then richer signal class
    tiers.sort((a, x) => (x.score - a.score) || (a.diff - x.diff) || (kindRank[a.kind] - kindRank[x.kind]));

    const lookupQueue = (kind: TierKind, b: number, day: number): BucketQueue | undefined => {
      if (kind === 'ref_and_cp') {
        const ref = bankRefNorm[b]!;
        const tKey = bankTokenKey[b]!;
        return ref.length >= 6 && tKey ? recByRefKeyDay.get(`${ref}\0${tKey}\0${day}`) : undefined;
      }
      if (kind === 'ref_only') {
        const ref = bankRefNorm[b]!;
        return ref.length >= 6 ? recByRefDay.get(`${ref}\0${day}`) : undefined;
      }
      if (kind === 'cp_only') {
        const tKey = bankTokenKey[b]!;
        return tKey ? recByKeyDay.get(`${tKey}\0${day}`) : undefined;
      }
      return recByDay.get(day);
    };

    const countAvailableInWindow = (kind: TierKind, b: number): number => {
      const bDay = bankEpochDays[b]!;
      let total = 0;
      for (let d = bDay - dateWindowDays; d <= bDay + dateWindowDays; d += 1) {
        total += remainingCount(lookupQueue(kind, b, d));
      }
      return total;
    };

    for (const tier of tiers) {
      const active: number[] = [];
      for (const b of bankIndices) {
        if (matchedBank.has(b)) continue;
        const bDay = bankEpochDays[b]!;
        if (
          hasUnused(lookupQueue(tier.kind, b, bDay - tier.diff))
          || (tier.diff > 0 && hasUnused(lookupQueue(tier.kind, b, bDay + tier.diff)))
        ) {
          active.push(b);
        }
      }
      if (active.length === 0) continue;

      if (active.length > 1) {
        const avail = new Map<number, number>();
        for (const b of active) {
          avail.set(b, countAvailableInWindow(tier.kind, b));
        }
        // Constrained-row (lowest available window receipts) first, then earliest statement date, then input index
        active.sort((a, x) =>
          ((avail.get(a) ?? 0) - (avail.get(x) ?? 0))
          || (bankEpochDays[a]! - bankEpochDays[x]!)
          || (a - x),
        );
      }

      for (const b of active) {
        if (matchedBank.has(b)) continue;
        const bDay = bankEpochDays[b]!;
        let picked = popUnused(lookupQueue(tier.kind, b, bDay - tier.diff));
        if (picked === -1 && tier.diff > 0) {
          picked = popUnused(lookupQueue(tier.kind, b, bDay + tier.diff));
        }
        if (picked !== -1) {
          recordMatch(b, picked, tier.diff);
        }
      }
    }
  }

  // Deterministic ordering of final matches by score DESC, date diff ASC, statement row order
  const bankOrder = new Map<string, number>();
  for (let b = 0; b < scopedStatementRows.length; b += 1) {
    bankOrder.set(scopedStatementRows[b]!.row_id, b);
  }
  matched.sort((a, b) =>
    (b.score - a.score)
    || (a.date_diff_days - b.date_diff_days)
    || ((bankOrder.get(a.statement_row.row_id) ?? 0) - (bankOrder.get(b.statement_row.row_id) ?? 0)),
  );

  const missingReceipt: UnmatchedStatementItem[] = [];
  const unexplainedDebit: UnmatchedStatementItem[] = [];

  for (let b = 0; b < scopedStatementRows.length; b += 1) {
    if (matchedBank.has(b)) continue;
    const row = scopedStatementRows[b]!;
    const check = isUnexplainedBankDebit(row, unexplainedThresholdPaise);
    if (check.unexplained) {
      unexplainedDebit.push({ statement_row: row, reason: check.reason });
    } else {
      missingReceipt.push({
        statement_row: row,
        reason: `No matching recorded transaction in ${workspace} within ±${dateWindowDays}d`,
      });
    }
  }

  // Filter `unmatched_recorded` strictly back to the requested FY so adjacent-FY buffer receipts
  // that did not match an in-FY bank line do not leak into the FY report.
  const unmatchedRecorded: UnmatchedRecordedItem[] = [];
  for (let r = 0; r < eligibleRecorded.length; r += 1) {
    if (matchedRec.has(r)) continue;
    const rec = eligibleRecorded[r]!;
    if (fyRange && !isDateInIndiaFy(rec.date, fyRange)) continue;
    unmatchedRecorded.push({
      recorded: rec,
      reason: 'Recorded transaction has no matching bank statement line',
    });
  }

  // Exact integer paise totals (BigInt overflow-safe; conservation: matched + missing_receipt + unexplained_debit === statement_total)
  const matchedTotal = sumPaiseSafe(matched.map((m) => m.statement_row.amount_paise));
  const missingTotal = sumPaiseSafe(missingReceipt.map((m) => m.statement_row.amount_paise));
  const unexplainedTotal = sumPaiseSafe(unexplainedDebit.map((m) => m.statement_row.amount_paise));
  const unmatchedRecTotal = sumPaiseSafe(unmatchedRecorded.map((m) => m.recorded.amount_paise));
  const statementTotal = sumPaiseSafe([matchedTotal, missingTotal, unexplainedTotal]);

  return {
    matched,
    missing_receipt: missingReceipt,
    unexplained_debit: unexplainedDebit,
    unmatched_recorded: unmatchedRecorded,
    summary: {
      workspace,
      fy: fyLabel,
      truncated,
      date_window_days: dateWindowDays,
      unexplained_threshold_paise: unexplainedThresholdPaise,
      statement_row_count: scopedStatementRows.length,
      skipped_out_of_fy_count: skippedOutOfFyCount,
      recorded_count: matched.length + unmatchedRecorded.length,
      matched_count: matched.length,
      matched_total_paise: matchedTotal,
      missing_receipt_count: missingReceipt.length,
      missing_receipt_total_paise: missingTotal,
      unexplained_debit_count: unexplainedDebit.length,
      unexplained_debit_total_paise: unexplainedTotal,
      unmatched_recorded_count: unmatchedRecorded.length,
      unmatched_recorded_total_paise: unmatchedRecTotal,
      statement_total_paise: statementTotal,
    },
  };
}

/**
 * Runs workspace-isolated bank statement reconciliation directly against canonical Postgres records.
 */
export async function reconcileBankStatementFromDb(opts: {
  sql: Sql;
  tenantId: string;
  workspace: string;
  fy?: string;
  statementRows: readonly BankStatementRow[];
  dateWindowDays?: number;
  unexplainedThresholdPaise?: number;
}): Promise<ReconciliationResult> {
  const workspace = validateCaWorkspace(opts.workspace);
  if (opts.fy) parseIndiaFy(opts.fy);

  const { records, truncated } = await loadCanonicalFinanceRecordsFromDb(opts.sql, opts.tenantId);
  const recorded = extractRecordedTransactions({
    records,
    workspace,
    ...(opts.fy ? { fy: opts.fy } : {}),
    ...(opts.dateWindowDays !== undefined ? { dateWindowDays: opts.dateWindowDays } : {}),
  });

  return reconcileBankStatement({
    workspace,
    ...(opts.fy ? { fy: opts.fy } : {}),
    statementRows: opts.statementRows,
    recordedTransactions: recorded,
    ...(opts.dateWindowDays !== undefined ? { dateWindowDays: opts.dateWindowDays } : {}),
    ...(opts.unexplainedThresholdPaise !== undefined
      ? { unexplainedThresholdPaise: opts.unexplainedThresholdPaise }
      : {}),
    truncated,
  });
}
