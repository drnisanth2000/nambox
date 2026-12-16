// D5: Folder clean-up rule (Indian financial years, April to March).
// Each folder keeps 1 or 2 Indian financial years by file-name date. NamBox proposes older
// files *it filed* (verified against succeeded pdf.file helper receipts) as one pending
// `file.cleanup` action proposal naming every file. Files NamBox did not file are never
// listed or touched, and nothing is deleted without owner approval.
import type { Sql } from 'postgres';
import type { ActionProposal } from '../../../web/src/api/contract.js';
import { withTenant } from '../db/tenant.js';
import type { ServerApi } from '../records/ServerApi.js';

export interface CleanupCandidate {
  path: string;
  filed_by_action_id: string;
  file_date: string;
  financial_year_start: number;
}

export interface FolderCleanupRule {
  folder: string;
  /** Number of Indian financial years (April–March) to keep: 1 or 2. */
  keepFinancialYears: 1 | 2;
}

export interface ProposeCleanupOptions {
  sql: Sql;
  tenantId: string;
  records: ServerApi;
  rule: FolderCleanupRule;
  /** Optional list of file paths currently present on disk; if omitted, all succeeded receipts in the folder are checked. */
  diskFiles?: readonly string[];
  now?: Date;
  idempotencyKey: string;
}

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:[^0-9]|$)/;

/**
 * Returns the starting calendar year of the Indian financial year (1 April – 31 March)
 * containing `(year, month 1..12, day)`.
 * Example: 2025-03-31 -> 2024 (FY 2024-25); 2025-04-01 -> 2025 (FY 2025-26).
 */
export function indianFinancialYearStart(year: number, month: number): number {
  return month >= 4 ? year : year - 1;
}

/**
 * Extracts a validated leading ISO date (`YYYY-MM-DD`) from a file path's basename.
 * Returns null if the basename does not start with a valid calendar date.
 */
export function parseFileNameDate(filePath: string): { year: number; month: number; day: number; iso: string } | null {
  const normalized = filePath.replaceAll('\\', '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const match = ISO_DATE_PREFIX.exec(base);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, iso: `${match[1]}-${match[2]}-${match[3]}` };
}

/**
 * Determines whether a file-name date is older than the retention window of `keepFinancialYears`
 * Indian financial years (April–March) relative to `now`.
 */
export function isOlderThanFinancialYears(
  fileDate: { year: number; month: number },
  keepFinancialYears: 1 | 2,
  now: Date,
): boolean {
  const currentFy = indianFinancialYearStart(now.getUTCFullYear(), now.getUTCMonth() + 1);
  const oldestKeptFy = currentFy - (keepFinancialYears - 1);
  const fileFy = indianFinancialYearStart(fileDate.year, fileDate.month);
  return fileFy < oldestKeptFy;
}

function normalizeFolderPrefix(folder: string): string {
  return folder.replaceAll('\\', '/').trim().replace(/^\/+|\/+$/g, '');
}

/**
 * Finds older files in `rule.folder` that NamBox itself filed (confirmed by a succeeded
 * `pdf.file` helper job receipt) and creates ONE pending `file.cleanup` action proposal
 * listing every file by name. Returns `null` when nothing is eligible.
 */
export async function proposeFolderCleanup(
  opts: ProposeCleanupOptions,
): Promise<{ proposal: ActionProposal | null; candidates: CleanupCandidate[] }> {
  const now = opts.now ?? new Date();
  const folder = normalizeFolderPrefix(opts.rule.folder);
  if (!folder) {
    throw new Error('Folder clean-up requires a non-empty folder path');
  }
  if (opts.rule.keepFinancialYears !== 1 && opts.rule.keepFinancialYears !== 2) {
    throw new Error('keepFinancialYears must be 1 or 2');
  }

  // Query ONLY files that NamBox itself filed and verified (succeeded pdf.file jobs).
  const filedRows = await withTenant(opts.sql, opts.tenantId, (tx) => tx<{
    action_proposal_id: string;
    saved_path: string;
  }[]>`
    SELECT action_proposal_id, receipt->>'path' AS saved_path
      FROM helper_jobs
     WHERE action_type = 'pdf.file'
       AND state = 'succeeded'
       AND (receipt->>'saved')::boolean = true
       AND receipt->>'path' IS NOT NULL
     ORDER BY created_at ASC, id ASC
  `);

  const diskSet = opts.diskFiles
    ? new Set(opts.diskFiles.map((p) => p.replaceAll('\\', '/').replace(/^\/+/, '')))
    : null;

  const folderPrefix = `${folder}/`;
  const seenPaths = new Set<string>();
  const candidates: CleanupCandidate[] = [];

  for (const row of filedRows) {
    const savedPath = row.saved_path.replaceAll('\\', '/').replace(/^\/+/, '');
    if (!savedPath.startsWith(folderPrefix)) continue;
    // Stay directly inside this folder (no accidental nested subfolder sweep)
    const relative = savedPath.slice(folderPrefix.length);
    if (!relative || relative.includes('/')) continue;
    if (diskSet !== null && !diskSet.has(savedPath)) continue;
    if (seenPaths.has(savedPath)) continue;

    const parsed = parseFileNameDate(relative);
    if (!parsed) continue;
    if (!isOlderThanFinancialYears(parsed, opts.rule.keepFinancialYears, now)) continue;

    seenPaths.add(savedPath);
    candidates.push({
      path: relative,
      filed_by_action_id: row.action_proposal_id,
      file_date: parsed.iso,
      financial_year_start: indianFinancialYearStart(parsed.year, parsed.month),
    });
  }

  if (candidates.length === 0) {
    return { proposal: null, candidates: [] };
  }

  const namesList = candidates.map((c) => c.path).join(', ');
  const yearsLabel = opts.rule.keepFinancialYears === 1
    ? '1 Indian financial year'
    : '2 Indian financial years';
  const rationale = `Clean up ${candidates.length} older PDF(s) NamBox filed in "${folder}" `
    + `(keeping ${yearsLabel}, April–March): ${namesList}`;

  const proposal = await opts.records.createActionProposal(
    'file.cleanup',
    {
      folder,
      files: candidates.map((c) => ({
        path: c.path,
        filed_by_action_id: c.filed_by_action_id,
      })),
    },
    rationale,
    null,
    opts.idempotencyKey,
  );

  return { proposal, candidates };
}
