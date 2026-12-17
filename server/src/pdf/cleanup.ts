// D5: Folder clean-up rule (Indian financial years, April to March in IST UTC+05:30).
// Each folder keeps 1 or 2 Indian financial years by file-name date. NamBox proposes older
// files *it filed* (verified against succeeded pdf.file helper receipts that have not already
// been cleaned up) as one pending `file.cleanup` action proposal naming every file. Files
// NamBox did not file are never listed or touched, and nothing is deleted without owner approval.
import type { Sql } from 'postgres';
import type { ActionProposal } from '../../../web/src/api/contract.js';
import { withTenant } from '../db/tenant.js';
import type { ServerApi } from '../records/ServerApi.js';

export interface CleanupCandidate {
  path: string;
  filed_by_action_id: string;
  sha256: string;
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
  /** Optional active Mac helper device ID to scope clean-up candidates to a specific Mac. */
  deviceId?: string;
  /** Optional list of file paths currently present on disk; if omitted, all succeeded receipts in the folder are checked. */
  diskFiles?: readonly string[];
  /** Optional map of normalized path -> current on-disk SHA-256 hex; mismatched files are treated as not filed by NamBox. */
  diskFileHashes?: Readonly<Record<string, string>>;
  now?: Date;
  idempotencyKey: string;
}

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:[^0-9]|$)/;
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;
const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (India Standard Time)

/**
 * Returns the starting calendar year of the Indian financial year (1 April – 31 March)
 * containing `(year, month 1..12)`.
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
 * Indian financial years (April–March, evaluated in IST UTC+05:30) relative to `now`.
 */
export function isOlderThanFinancialYears(
  fileDate: { year: number; month: number },
  keepFinancialYears: 1 | 2,
  now: Date,
): boolean {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const currentFy = indianFinancialYearStart(ist.getUTCFullYear(), ist.getUTCMonth() + 1);
  const oldestKeptFy = currentFy - (keepFinancialYears - 1);
  const fileFy = indianFinancialYearStart(fileDate.year, fileDate.month);
  return fileFy < oldestKeptFy;
}

function normalizeAndValidateFolder(folder: string): string {
  if (typeof folder !== 'string' || CONTROL_OR_NULL.test(folder)) {
    throw new Error('Folder clean-up path is invalid');
  }
  const cleaned = folder.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  const normalizedSlashes = cleaned.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const segments = normalizedSlashes.split('/').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Folder clean-up requires a non-empty folder path');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) {
      throw new Error('Downloads, Desktop, and traversal segments are never allowed for folder clean-up');
    }
  }
  return segments.join('/');
}

/**
 * Finds older files in `rule.folder` that NamBox itself filed (confirmed by a succeeded
 * `pdf.file` helper job receipt with a verified SHA-256 that has not already been cleaned up)
 * on an active paired Mac and creates ONE pending `file.cleanup` action proposal listing every
 * file by name and hash, targeted to that Mac. Returns `null` when nothing is eligible.
 */
export async function proposeFolderCleanup(
  opts: ProposeCleanupOptions,
): Promise<{ proposal: ActionProposal | null; candidates: CleanupCandidate[] }> {
  const now = opts.now ?? new Date();
  const folder = normalizeAndValidateFolder(opts.rule.folder);
  if (opts.rule.keepFinancialYears !== 1 && opts.rule.keepFinancialYears !== 2) {
    throw new Error('keepFinancialYears must be 1 or 2');
  }
  const requestedDeviceId = opts.deviceId?.trim().toLowerCase() || null;

  // Query ONLY files that NamBox itself filed on an ACTIVE paired Mac (INNER JOIN helper_devices
  // with revoked_at IS NULL — never falls back to an untargeted cleanup job) AND have not already
  // been removed/reported missing by a terminal file.cleanup job explicitly authorized for that
  // exact path and filing action_proposal_id.
  const filedRows = await withTenant(opts.sql, opts.tenantId, (tx) => tx<{
    action_proposal_id: string;
    filed_by_device_id: string;
    saved_path: string;
    saved_sha256: string;
  }[]>`
    SELECT f.action_proposal_id,
           d.id AS filed_by_device_id,
           ltrim(replace(f.receipt->>'path', '\', '/'), '/') AS saved_path,
           lower(f.receipt->>'sha256') AS saved_sha256
      FROM helper_jobs f
      INNER JOIN helper_devices d
        ON d.id = f.claimed_by_device_id
       AND d.revoked_at IS NULL
     WHERE f.action_type = 'pdf.file'
       AND f.state = 'succeeded'
       AND f.receipt->'saved' = 'true'::jsonb
       AND f.receipt->>'path' IS NOT NULL
       AND lower(COALESCE(f.receipt->>'sha256', '')) ~ '^[0-9a-f]{64}$'
       AND NOT EXISTS (
         SELECT 1
           FROM helper_jobs c
          WHERE c.action_type = 'file.cleanup'
            AND c.state IN ('succeeded', 'failed')
            AND EXISTS (
              SELECT 1
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(c.params->'files') = 'array' THEN c.params->'files' ELSE '[]'::jsonb END
                ) AS elem
               WHERE ltrim(replace(COALESCE(c.params->>'folder', ''), '\', '/'), '/') || '/' || COALESCE(elem->>'path', '')
                     = ltrim(replace(f.receipt->>'path', '\', '/'), '/')
                 AND elem->>'filed_by_action_id' = f.action_proposal_id::text
            )
            AND (
              (jsonb_typeof(c.receipt->'removed') = 'array'
                AND (c.receipt->'removed') ? ltrim(replace(f.receipt->>'path', '\', '/'), '/'))
              OR (jsonb_typeof(c.receipt->'missing') = 'array'
                AND (c.receipt->'missing') ? ltrim(replace(f.receipt->>'path', '\', '/'), '/'))
            )
       )
     ORDER BY COALESCE(f.completed_at, f.created_at) DESC, f.id DESC
  `);

  const diskSet = opts.diskFiles
    ? new Set(opts.diskFiles.map((p) => p.replaceAll('\\', '/').replace(/^\/+/, '')))
    : null;
  const diskHashes = opts.diskFileHashes
    ? new Map(
      Object.entries(opts.diskFileHashes).map(([k, v]) => [
        k.replaceAll('\\', '/').replace(/^\/+/, ''),
        v.toLowerCase(),
      ]),
    )
    : null;

  const folderPrefix = `${folder}/`;
  // Deduplicate per (deviceId, savedPath) so one Mac's receipt never masks another Mac's receipt.
  const seenDevicePaths = new Set<string>();
  const matched: Array<{ candidate: CleanupCandidate; deviceId: string }> = [];

  for (const row of filedRows) {
    const devId = row.filed_by_device_id.toLowerCase();
    if (requestedDeviceId !== null && devId !== requestedDeviceId) continue;
    const savedPath = row.saved_path;
    if (!savedPath.startsWith(folderPrefix)) continue;
    // Stay directly inside this folder (no accidental nested subfolder sweep)
    const relative = savedPath.slice(folderPrefix.length);
    if (!relative || relative.includes('/')) continue;
    if (diskSet !== null && !diskSet.has(savedPath)) continue;
    if (diskHashes !== null && diskHashes.get(savedPath) !== row.saved_sha256) continue;
    const dedupKey = `${devId}:${savedPath}`;
    if (seenDevicePaths.has(dedupKey)) continue;

    const parsed = parseFileNameDate(relative);
    if (!parsed) continue;
    if (!isOlderThanFinancialYears(parsed, opts.rule.keepFinancialYears, now)) continue;

    seenDevicePaths.add(dedupKey);
    matched.push({
      deviceId: devId,
      candidate: {
        path: relative,
        filed_by_action_id: row.action_proposal_id,
        sha256: row.saved_sha256,
        file_date: parsed.iso,
        financial_year_start: indianFinancialYearStart(parsed.year, parsed.month),
      },
    });
  }

  // Scope each proposal to a single active filing device (explicit opts.deviceId or deterministic first).
  const activeDeviceIds = [...new Set(matched.map((m) => m.deviceId))].sort();
  const targetDeviceId = activeDeviceIds[0];
  if (!targetDeviceId) {
    return { proposal: null, candidates: [] };
  }
  const candidates = matched
    .filter((m) => m.deviceId === targetDeviceId)
    .map((m) => m.candidate);

  candidates.sort((a, b) => a.path.localeCompare(b.path));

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
        sha256: c.sha256,
      })),
      device_id: targetDeviceId,
    },
    rationale,
    null,
    opts.idempotencyKey,
  );

  return { proposal, candidates };
}
