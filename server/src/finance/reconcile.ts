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
  isDateInIndiaFy,
  isExcludedFromCaExport,
  loadCanonicalFinanceRecordsFromDb,
  matchesStrictWorkspace,
  parseIndiaFy,
  resolvePaiseField,
  resolveRecordIsoDate,
  validateCaWorkspace,
} from './caExport.js';

export const MAX_RECONCILE_STATEMENT_ROWS = 2000;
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
  date_window_days: number;
  unexplained_threshold_paise: number;
  statement_row_count: number;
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

const GENERIC_NARRATION_RE = /^(?:debit|credit|cash\s*wdl|atm\s*wdl|withdrawal|transfer|misc|unknown|chq|cheque|neft|rtgs|imps|upi|pos|txn|payment)?$/i;
const STOP_WORDS = new Set([
  'upi', 'neft', 'rtgs', 'imps', 'pos', 'txn', 'ref', 'utr', 'paid', 'to', 'from',
  'by', 'via', 'payment', 'transfer', 'debit', 'credit', 'bank', 'pvt', 'ltd', 'india',
]);

function normalizeReference(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function tokenizeCounterparty(text: string): Set<string> {
  const cleaned = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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

function isUnexplainedBankDebit(row: BankStatementRow, thresholdPaise: number): { unexplained: boolean; reason: string } {
  if (row.direction !== 'debit') {
    return { unexplained: false, reason: '' };
  }
  const descTrimmed = row.description.trim();
  const tokens = tokenizeCounterparty(descTrimmed);
  if (!descTrimmed || GENERIC_NARRATION_RE.test(descTrimmed) || tokens.size === 0) {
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
 * Enforces PHI/vault exclusion, strict workspace isolation, and optional India FY scoping.
 */
export function extractRecordedTransactions(opts: {
  records: readonly CaExportRowRecord[];
  workspace: string;
  fy?: string;
}): RecordedTransaction[] {
  const workspace = validateCaWorkspace(opts.workspace);
  const fyRange = opts.fy ? parseIndiaFy(opts.fy) : null;
  const wsFamily = classifyWorkspaceFamily(workspace);
  const out: RecordedTransaction[] = [];

  for (const row of opts.records) {
    if (isExcludedFromCaExport(row)) continue;
    if (!matchesStrictWorkspace(row.workspaces, workspace)) continue;

    const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
    const recDate = resolveRecordIsoDate(row);
    if (!recDate) continue;
    if (fyRange && !isDateInIndiaFy(recDate, fyRange)) continue;

    const recKind = (row.record_kind ?? (typeof fields.record_kind === 'string' ? fields.record_kind : '')).trim().toLowerCase();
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

    const rawDir = String(fields.upi_direction ?? fields.netbanking_direction ?? fields.direction ?? 'debit').toLowerCase();
    const direction: TransactionDirection = rawDir === 'credit' ? 'credit' : 'debit';

    const counterparty = String(
      fields.upi_merchant
      ?? fields.vendor
      ?? fields.counterparty
      ?? fields.title
      ?? 'Unknown',
    ).trim();

    const refRaw = fields.upi_utr ?? fields.reference_no ?? fields.invoice_number;
    const referenceNo = typeof refRaw === 'string' && refRaw.trim() ? refRaw.trim() : null;
    const title = String(fields.title ?? fields.upi_display_label ?? counterparty).trim();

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
 * Pure 1-to-1 best-score greedy bipartite bank statement reconciliation engine.
 * Guarantees no receipt double-matches two bank debits and strict Personal vs Company isolation.
 */
export function reconcileBankStatement(opts: {
  workspace: string;
  fy?: string;
  statementRows: readonly BankStatementRow[];
  recordedTransactions: readonly RecordedTransaction[];
  dateWindowDays?: number;
  unexplainedThresholdPaise?: number;
}): ReconciliationResult {
  const workspace = validateCaWorkspace(opts.workspace);
  const fyLabel = opts.fy ? parseIndiaFy(opts.fy).label : null;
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

  // Filter recorded transactions strictly to the requested workspace (defense-in-depth).
  const eligibleRecorded = opts.recordedTransactions.filter((rec) =>
    matchesStrictWorkspace([rec.workspace], workspace),
  );

  // Build all valid candidate edges (exact integer paise, same direction, within ±dateWindowDays).
  interface Edge {
    bankIdx: number;
    recIdx: number;
    score: number;
    dateDiffDays: number;
    reason: string;
  }
  const edges: Edge[] = [];

  for (let b = 0; b < opts.statementRows.length; b += 1) {
    const bankRow = opts.statementRows[b]!;
    for (let r = 0; r < eligibleRecorded.length; r += 1) {
      const rec = eligibleRecorded[r]!;
      if (bankRow.direction !== rec.direction) continue;
      if (bankRow.amount_paise !== rec.amount_paise) continue;

      const diff = calendarDaysDiff(bankRow.date, rec.date);
      if (diff > dateWindowDays) continue;

      const { score, reason } = scoreMatchCandidate(bankRow, rec, diff);
      edges.push({ bankIdx: b, recIdx: r, score, dateDiffDays: diff, reason });
    }
  }

  // Deterministic best-score greedy 1-to-1 bipartite matching.
  edges.sort((a, b) =>
    (b.score - a.score)
    || (a.dateDiffDays - b.dateDiffDays)
    || (a.bankIdx - b.bankIdx)
    || (a.recIdx - b.recIdx),
  );

  const matchedBank = new Set<number>();
  const matchedRec = new Set<number>();
  const matched: MatchedReconciliationItem[] = [];

  for (const edge of edges) {
    if (matchedBank.has(edge.bankIdx) || matchedRec.has(edge.recIdx)) continue;
    matchedBank.add(edge.bankIdx);
    matchedRec.add(edge.recIdx);
    matched.push({
      statement_row: opts.statementRows[edge.bankIdx]!,
      recorded: eligibleRecorded[edge.recIdx]!,
      score: edge.score,
      date_diff_days: edge.dateDiffDays,
      reason: edge.reason,
    });
  }

  const missingReceipt: UnmatchedStatementItem[] = [];
  const unexplainedDebit: UnmatchedStatementItem[] = [];

  for (let b = 0; b < opts.statementRows.length; b += 1) {
    if (matchedBank.has(b)) continue;
    const row = opts.statementRows[b]!;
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

  const unmatchedRecorded: UnmatchedRecordedItem[] = [];
  for (let r = 0; r < eligibleRecorded.length; r += 1) {
    if (matchedRec.has(r)) continue;
    unmatchedRecorded.push({
      recorded: eligibleRecorded[r]!,
      reason: 'Recorded transaction has no matching bank statement line',
    });
  }

  // Exact integer paise totals (conservation: matched + missing_receipt + unexplained_debit === statement_total)
  const matchedTotal = matched.reduce((acc, m) => acc + m.statement_row.amount_paise, 0);
  const missingTotal = missingReceipt.reduce((acc, m) => acc + m.statement_row.amount_paise, 0);
  const unexplainedTotal = unexplainedDebit.reduce((acc, m) => acc + m.statement_row.amount_paise, 0);
  const unmatchedRecTotal = unmatchedRecorded.reduce((acc, m) => acc + m.recorded.amount_paise, 0);
  const statementTotal = matchedTotal + missingTotal + unexplainedTotal;

  return {
    matched,
    missing_receipt: missingReceipt,
    unexplained_debit: unexplainedDebit,
    unmatched_recorded: unmatchedRecorded,
    summary: {
      workspace,
      fy: fyLabel,
      date_window_days: dateWindowDays,
      unexplained_threshold_paise: unexplainedThresholdPaise,
      statement_row_count: opts.statementRows.length,
      recorded_count: eligibleRecorded.length,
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

  const records = await loadCanonicalFinanceRecordsFromDb(opts.sql, opts.tenantId);
  const recorded = extractRecordedTransactions({
    records,
    workspace,
    ...(opts.fy ? { fy: opts.fy } : {}),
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
  });
}
