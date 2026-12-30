// W2-3 (V2-21 Part 2, V2-25, D11): Pure-TS India Financial Year (Apr 1 – Mar 31)
// CA Export Pack generator (RFC 4180 CSV with formula-injection protection + pure-TS STORE ZIP).
// Read-only projection over canonical `v_current_records` / `record_versions` under `withTenant`.
// Zero new SQL migrations, zero duplicate tables, zero external runtime dependencies.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { withTenant } from '../db/tenant.js';
import { getIndiaFinancialYear, parseIsoCalendarDate } from '../filing/indiaFy.js';
import { INTERNAL_RECORD_KINDS, INTERNAL_RECORD_KINDS_PG } from '../records/internalKinds.js';

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30
const FY_RE = /^FY(\d{4})-(\d{2})$/i;
const WORKSPACE_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9 &/_-]{0,63}$/;
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const LEADING_WS_FORMULA_RE = /^\s+[=+\-@]/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
export const DEFAULT_FINANCE_DB_PAGE_SIZE = 2_000;
export const MAX_FINANCE_DB_RECORDS = 50_000;

export interface IndiaFyRange {
  label: string;
  startYear: number;
  endYear: number;
  startDate: string; // YYYY-04-01
  endDate: string;   // YYYY-03-31
}

export interface CaExportRowRecord {
  id: string;
  kind: string;
  record_kind: string | null;
  sensitivity: string;
  fields: Record<string, unknown>;
  fields_enc?: unknown;
  body_enc?: unknown;
  attachments: unknown[];
  workspaces: string[];
  tags: string[];
  created_at?: Date | string;
  source_date: Date | string | null;
  occurred_at: Date | string | null;
  version_created_at: Date | string;
}

export interface LoadedFinanceRecords {
  records: CaExportRowRecord[];
  truncated: boolean;
}

export interface PersonalUpiCsvRow {
  date: string;
  merchant: string;
  direction: 'debit' | 'credit';
  amount_paise: number;
  amount_inr: string;
  category: string;
  note: string;
  vpa: string;
  utr: string;
  workspace: string;
}

export interface CompanyNetBankingCsvRow {
  date: string;
  vendor: string;
  purpose: string;
  rail: string;
  direction: 'debit' | 'credit';
  amount_paise: number;
  amount_inr: string;
  taxable_paise: number;
  gst_paise: number;
  gst_rate_bps: number;
  gstin: string;
  invoice_number: string;
  reference_no: string;
  bank_name: string;
  account_last4: string;
  workspace: string;
}

export interface SubscriptionCsvRow {
  service_name: string;
  status: string;
  cadence: string;
  amount_paise: number;
  amount_inr: string;
  currency: string;
  next_renewal_date: string;
  manage_link: string;
  workspace: string;
}

export interface AccountingDealCsvRow {
  date: string;
  title: string;
  customer_name: string;
  stage: string;
  invoice_number: string;
  po_number: string;
  sale_amount_paise: number;
  sale_amount_inr: string;
  vendor_cost_paise: number;
  vendor_cost_inr: string;
  gst_fees_paise: number;
  gst_fees_inr: string;
  net_margin_paise: number;
  net_margin_inr: string;
  margin_percent_bps: number;
  zoho_filing_state: string;
  workspace: string;
}

export interface FileIndexCsvRow {
  document_date: string;
  filed_filename: string;
  category: string;
  workspace: string;
  source_title: string;
  sha256: string;
}

export interface CaExportManifest {
  schema_version: 1;
  fy: string;
  fy_start_date: string;
  fy_end_date: string;
  workspace: string;
  generated_at: string;
  truncated: boolean;
  row_counts: {
    personal_upi: number;
    company_netbanking: number;
    subscriptions: number;
    accounting_deals: number;
    file_index: number;
  };
  totals_paise: {
    personal_upi_debit_paise: number;
    personal_upi_credit_paise: number;
    company_netbanking_debit_paise: number;
    company_netbanking_credit_paise: number;
    company_gst_paise: number;
    subscriptions_inr_paise: number;
    deals_sale_paise: number;
    deals_vendor_cost_paise: number;
    deals_gst_fees_paise: number;
    deals_net_margin_paise: number;
  };
  checksums_sha256: Record<string, string>;
}

export interface CaExportPack {
  manifest: CaExportManifest;
  files: {
    'personal-upi.csv': string;
    'company-netbanking.csv': string;
    'subscriptions.csv': string;
    'accounting-deals.csv': string;
    'file-index.csv': string;
    'manifest.json': string;
  };
  rows: {
    personal_upi: PersonalUpiCsvRow[];
    company_netbanking: CompanyNetBankingCsvRow[];
    subscriptions: SubscriptionCsvRow[];
    accounting_deals: AccountingDealCsvRow[];
    file_index: FileIndexCsvRow[];
  };
}

export interface ZipEntry {
  name: string;
  content: Buffer | Uint8Array | string;
}

/**
 * Parses and validates an India Financial Year label such as `FY2026-27` (Apr 1 – Mar 31).
 */
export function parseIndiaFy(raw: string): IndiaFyRange {
  if (typeof raw !== 'string') {
    throw new ApiError(422, 'invalid_params', 'fy must be a valid India Financial Year (e.g. FY2026-27)');
  }
  const trimmed = raw.trim();
  const match = FY_RE.exec(trimmed);
  if (!match) {
    throw new ApiError(422, 'invalid_params', `Invalid financial year "${raw}". Expected format FY2026-27.`);
  }
  const startYear = Number(match[1]);
  const endShort = Number(match[2]);
  if (startYear < 1990 || startYear > 2199) {
    throw new ApiError(422, 'invalid_params', `Financial year "${raw}" is out of supported range (1990–2199).`);
  }
  const endYear = startYear + 1;
  if (endShort !== endYear % 100) {
    throw new ApiError(
      422,
      'invalid_params',
      `Invalid financial year "${raw}". Expected FY${startYear}-${String(endYear % 100).padStart(2, '0')}.`,
    );
  }
  const label = `FY${startYear}-${String(endShort).padStart(2, '0')}`;
  return {
    label,
    startYear,
    endYear,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
  };
}

/**
 * Validates a workspace query parameter for CA export / reconciliation.
 */
export function validateCaWorkspace(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ApiError(422, 'invalid_params', 'workspace is required');
  }
  const trimmed = raw.trim();
  if (!trimmed || !WORKSPACE_SAFE_RE.test(trimmed) || trimmed.includes('..')) {
    throw new ApiError(422, 'invalid_params', 'workspace must be a valid workspace name');
  }
  return trimmed;
}

export type WorkspaceFamily = 'personal' | 'company' | 'other';

/**
 * Classifies a workspace name into strict isolation families (`personal` vs `company` vs `other`).
 * `Personal` / `Personal A/c` are never mixed with `Company` / `Company A/c`.
 */
export function classifyWorkspaceFamily(workspace: string): WorkspaceFamily {
  const norm = workspace.trim().toLowerCase().replace(/\s+/g, ' ');
  if (norm === 'personal' || norm === 'personal a/c' || norm === 'personal ac' || norm === 'personal account') {
    return 'personal';
  }
  if (norm === 'company' || norm === 'company a/c' || norm === 'company ac' || norm === 'company account') {
    return 'company';
  }
  return 'other';
}

/**
 * Returns true iff the record's workspaces strictly match the requested workspace without
 * cross-leaking between Personal and Company accounts.
 */
export function matchesStrictWorkspace(recordWorkspaces: readonly string[], requestedWorkspace: string): boolean {
  if (!Array.isArray(recordWorkspaces) || recordWorkspaces.length === 0) return false;
  const reqNorm = requestedWorkspace.trim().toLowerCase().replace(/\s+/g, ' ');
  const reqFamily = classifyWorkspaceFamily(requestedWorkspace);

  let hasMatch = false;
  for (const ws of recordWorkspaces) {
    if (typeof ws !== 'string' || !ws.trim()) continue;
    const wsNorm = ws.trim().toLowerCase().replace(/\s+/g, ' ');
    const wsFamily = classifyWorkspaceFamily(ws);

    // Hard fail-closed isolation: a record carrying the opposite Personal/Company family never matches.
    if (reqFamily === 'personal' && wsFamily === 'company') return false;
    if (reqFamily === 'company' && wsFamily === 'personal') return false;

    if (reqFamily === 'personal' && wsFamily === 'personal') {
      hasMatch = true;
    } else if (reqFamily === 'company' && wsFamily === 'company') {
      hasMatch = true;
    } else if (wsNorm === reqNorm) {
      hasMatch = true;
    }
  }
  return hasMatch;
}

/**
 * Formats an exact integer paise value as Indian Rupee text (e.g. `125050` -> `₹1,250.50`).
 */
export function formatPaiseAsInr(paise: number): string {
  if (!Number.isSafeInteger(paise)) {
    throw new RangeError(`Expected safe integer paise, got ${String(paise)}`);
  }
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${sign}₹${rupees.toLocaleString('en-IN')}.${String(rem).padStart(2, '0')}`;
}

/**
 * Converts a rupee amount (number or numeric string) into exact integer paise without float drift.
 * Returns null if the input is missing or not a finite number.
 */
export function rupeesToExactPaise(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    // Convert via fixed-2 string to avoid IEEE 754 drift (e.g. 19.99 * 100 = 1998.9999999999998).
    return parseDecimalRupeesString(raw.toFixed(2));
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/[₹,\s]/g, '');
    if (!cleaned) return null;
    return parseDecimalRupeesString(cleaned);
  }
  return null;
}

function parseDecimalRupeesString(cleaned: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const neg = m[1] === '-';
  const whole = Number(m[2]);
  const fracRaw = m[3] ?? '';
  let paiseFrac = 0;
  if (fracRaw.length === 0) {
    paiseFrac = 0;
  } else if (fracRaw.length === 1) {
    paiseFrac = Number(fracRaw) * 10;
  } else {
    const firstTwo = Number(fracRaw.slice(0, 2));
    const third = fracRaw.length >= 3 ? Number(fracRaw[2]) : 0;
    paiseFrac = firstTwo + (third >= 5 ? 1 : 0);
  }
  const total = whole * 100 + paiseFrac;
  const signed = neg ? -total : total;
  return Number.isSafeInteger(signed) ? signed : null;
}

/**
 * Reads an exact integer paise field if present, otherwise converts a fallback rupee field.
 */
export function resolvePaiseField(
  fields: Record<string, unknown>,
  paiseKeys: readonly string[],
  rupeeKeys: readonly string[],
): number {
  for (const key of paiseKeys) {
    const v = fields[key];
    if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
  }
  for (const key of rupeeKeys) {
    const parsed = rupeesToExactPaise(fields[key]);
    if (parsed !== null) return parsed;
  }
  return 0;
}

/**
 * Sums exact integer paise values using BigInt and throws RangeError if the aggregate
 * exceeds Number.MAX_SAFE_INTEGER / Number.MIN_SAFE_INTEGER.
 */
export function sumPaiseSafe(values: Iterable<number>): number {
  let acc = 0n;
  for (const v of values) {
    if (!Number.isSafeInteger(v)) {
      throw new RangeError(`Expected safe integer paise, got ${String(v)}`);
    }
    acc += BigInt(v);
  }
  if (acc > BigInt(Number.MAX_SAFE_INTEGER) || acc < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError('Aggregate paise total exceeds safe integer range');
  }
  return Number(acc);
}

function isTruthyFlag(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === 'string' && v.trim().toLowerCase() === 'true') return true;
  return false;
}

/**
 * Defense-in-depth exclusion of PHI, Patient, Vault, Held, Classified, Encrypted, and Internal records.
 */
export function isExcludedFromCaExport(row: CaExportRowRecord): boolean {
  if (row.fields_enc !== undefined && row.fields_enc !== null) return true;
  if (row.body_enc !== undefined && row.body_enc !== null) return true;

  const kind = (row.kind ?? '').trim().toLowerCase();
  const recKind = (row.record_kind ?? '').trim().toLowerCase();
  const sens = (row.sensitivity ?? 'normal').trim().toLowerCase();

  if (sens === 'phi' || sens === 'vault') return true;
  if (kind === 'patient' || kind === 'vault' || kind === 'phi') return true;
  if (recKind === 'patient' || recKind === 'vault' || recKind === 'phi') return true;
  if (INTERNAL_RECORD_KINDS.has(kind) || INTERNAL_RECORD_KINDS.has(recKind)) return true;

  const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
  const fieldSens = typeof fields.sensitivity === 'string' ? fields.sensitivity.trim().toLowerCase() : 'normal';
  if (fieldSens === 'phi' || fieldSens === 'vault') return true;
  if (fields.held === true || (typeof fields.held === 'string' && fields.held.trim().length > 0)) return true;
  if (
    isTruthyFlag(fields.patient_mode)
    || isTruthyFlag(fields.is_patient)
    || isTruthyFlag(fields.patient_classified)
    || isTruthyFlag(fields.telemetry_excluded)
    || isTruthyFlag(fields.classified)
  ) {
    return true;
  }

  for (const t of row.tags ?? []) {
    if (typeof t !== 'string') continue;
    const tl = t.trim().toLowerCase();
    if (tl === 'patient' || tl === 'phi' || tl === 'vault' || tl === 'classified') return true;
  }
  for (const w of row.workspaces ?? []) {
    if (typeof w !== 'string') continue;
    const wl = w.trim().toLowerCase();
    if (wl === 'patient' || wl === 'vault') return true;
  }
  return false;
}

/**
 * Converts a Date or ISO timestamp into an India calendar date (`YYYY-MM-DD`, UTC+05:30).
 */
export function toIndiaIsoDate(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      try {
        return parseIsoCalendarDate(trimmed).iso;
      } catch {
        return null;
      }
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    return dateToIstIso(parsed);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return dateToIstIso(value);
  }
  return null;
}

function dateToIstIso(d: Date): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Resolves the canonical document/transaction calendar date for FY filtering.
 */
export function resolveRecordIsoDate(row: CaExportRowRecord): string | null {
  const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
  return (
    toIndiaIsoDate(row.source_date)
    ?? toIndiaIsoDate(fields.source_date as string | undefined)
    ?? toIndiaIsoDate(fields.document_date as string | undefined)
    ?? toIndiaIsoDate(fields.transaction_date as string | undefined)
    ?? toIndiaIsoDate(row.occurred_at)
    ?? toIndiaIsoDate(fields.occurred_at as string | undefined)
    ?? toIndiaIsoDate(row.version_created_at)
  );
}

/**
 * Returns true iff `isoDate` falls inside the India FY range (`Apr 1` to `Mar 31`, inclusive).
 */
export function isDateInIndiaFy(isoDate: string | null, fy: IndiaFyRange): boolean {
  if (!isoDate) return false;
  try {
    const fyOfDate = getIndiaFinancialYear(isoDate);
    return fyOfDate.label === fy.label;
  } catch {
    return false;
  }
}

/**
 * Neutralizes CSV formula-injection payloads (`=`, `+`, `-`, `@`, `\t`, `\r`) for untrusted text
 * cells and encodes per RFC 4180. Safe integer numbers are emitted directly without quoting.
 */
export function formatCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  let text = value.replace(/\0/g, '');
  if (FORMULA_TRIGGER_RE.test(text) || LEADING_WS_FORMULA_RE.test(text)) {
    text = `'${text}`;
  }
  if (text.includes(',') || text.includes('"') || text.includes('\n') || text.includes('\r')) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Serializes a header row and data rows into RFC 4180 CSV (`\r\n` line endings).
 */
export function buildCsv(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>): string {
  const lines: string[] = [headers.map((h) => formatCsvCell(h)).join(',')];
  for (const row of rows) {
    lines.push(row.map((cell) => formatCsvCell(cell)).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

// --- Pure-TS CRC-32 & Uncompressed (STORE) ZIP Archive Builder (zero external dependencies) ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function validateZipEntryName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new Error(`Unsafe ZIP entry name: "${name}"`);
  }
  return trimmed;
}

/**
 * Builds a standards-compliant PKZIP uncompressed (STORE) archive in pure Node/TypeScript.
 * Includes IEEE CRC-32, UTF-8 filename flag (0x0800), Local File Headers, Central Directory, and EOCD.
 */
export function buildZipArchive(entries: readonly ZipEntry[], timestamp: Date = new Date('2026-04-01T00:00:00.000Z')): Buffer {
  const { dosTime, dosDate } = toDosDateTime(timestamp);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const safeName = validateZipEntryName(entry.name);
    const nameBuf = Buffer.from(safeName, 'utf8');
    const dataBuf = typeof entry.content === 'string'
      ? Buffer.from(entry.content, 'utf8')
      : Buffer.from(entry.content);
    const checksum = crc32(dataBuf);
    const size = dataBuf.length;

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);         // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6);     // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8);          // method 0 = STORE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(size, 18);      // compressed size
    localHeader.writeUInt32LE(size, 22);      // uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // extra field length

    localParts.push(localHeader, nameBuf, dataBuf);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // signature
    centralHeader.writeUInt16LE(20, 4);         // version made by
    centralHeader.writeUInt16LE(20, 6);         // version needed
    centralHeader.writeUInt16LE(0x0800, 8);     // UTF-8 filename flag
    centralHeader.writeUInt16LE(0, 10);         // method 0 = STORE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(size, 20);      // compressed size
    centralHeader.writeUInt32LE(size, 24);      // uncompressed size
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);         // extra length
    centralHeader.writeUInt16LE(0, 32);         // comment length
    centralHeader.writeUInt16LE(0, 34);         // disk number start
    centralHeader.writeUInt16LE(0, 36);         // internal attrs
    centralHeader.writeUInt32LE(0, 38);         // external attrs
    centralHeader.writeUInt32LE(offset, 42);    // local header offset

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);          // EOCD signature
  eocd.writeUInt16LE(0, 4);                   // disk number
  eocd.writeUInt16LE(0, 6);                   // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);      // entries on disk
  eocd.writeUInt16LE(entries.length, 10);     // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);             // central dir offset
  eocd.writeUInt16LE(0, 20);                  // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

// --- Pure-TS CA Export Pack Projection ---

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v.trim() : fallback;
}

function buildCanonicalFileIndexName(docDate: string, rawName: string, fallbackWord: string): string {
  const cleanedRaw = rawName.replace(UUID_RE, '').replace(/[<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (/^\d{4}-\d{2}-\d{2}\s+\S/.test(cleanedRaw)) {
    return cleanedRaw;
  }
  const dotIdx = cleanedRaw.lastIndexOf('.');
  const ext = dotIdx > 0 && dotIdx < cleanedRaw.length - 1
    ? cleanedRaw.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10)
    : 'pdf';
  const stem = (dotIdx > 0 ? cleanedRaw.slice(0, dotIdx) : cleanedRaw).trim();
  const mainWord = (stem || fallbackWord)
    .replace(UUID_RE, '')
    .replace(/[^A-Za-z0-9 -]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'Document';
  return `${docDate} ${mainWord}.${ext || 'pdf'}`;
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Projects canonical non-PHI records into a workspace-isolated India FY CA Export Pack.
 * Pure function — usable directly in unit tests and backed by Postgres in `generateCaExportPackFromDb`.
 */
export function buildCaExportPack(input: {
  fy: string;
  workspace: string;
  records: readonly CaExportRowRecord[];
  generatedAt?: Date;
  truncated?: boolean;
}): CaExportPack {
  const fyRange = parseIndiaFy(input.fy);
  const workspace = validateCaWorkspace(input.workspace);
  const wsFamily = classifyWorkspaceFamily(workspace);
  const generatedAt = (input.generatedAt ?? new Date()).toISOString();
  const truncated = input.truncated === true;

  const personalUpiRows: PersonalUpiCsvRow[] = [];
  const companyNetBankingRows: CompanyNetBankingCsvRow[] = [];
  const subscriptionRows: SubscriptionCsvRow[] = [];
  const dealRows: AccountingDealCsvRow[] = [];
  const fileIndexRows: FileIndexCsvRow[] = [];

  for (const row of input.records) {
    if (isExcludedFromCaExport(row)) continue;
    if (!matchesStrictWorkspace(row.workspaces, workspace)) continue;

    const fields = row.fields && typeof row.fields === 'object' ? row.fields : {};
    const recDate = resolveRecordIsoDate(row);
    const kind = (row.kind ?? '').trim().toLowerCase();
    const recKind = (row.record_kind ?? str(fields.record_kind)).trim().toLowerCase();
    const tagsLower = new Set((row.tags ?? []).map((t) => String(t).trim().toLowerCase()));

    // Subscriptions: include if active/trial/cancelled in workspace and either renewal date or record date is in FY.
    const isSubscription = recKind === 'subscription' || tagsLower.has('subscription') || tagsLower.has('subscriptions');
    let isFinancialOrFiled = false;
    let fileIndexDate: string | null = null;

    if (isSubscription) {
      const renewalDate = toIndiaIsoDate(fields.next_renewal_date as string | undefined);
      const inFy = isDateInIndiaFy(recDate, fyRange) || isDateInIndiaFy(renewalDate, fyRange);
      if (inFy) {
        const amountPaise = resolvePaiseField(
          fields,
          ['subscription_amount_paise', 'amount_paise'],
          ['subscription_amount', 'amount_inr'],
        );
        const currency = str(fields.subscription_currency, 'INR').toUpperCase();
        subscriptionRows.push({
          service_name: str(fields.subscription_service) || str(fields.title, 'Subscription'),
          status: str(fields.subscription_status, 'Active'),
          cadence: str(fields.subscription_cadence, 'unknown'),
          amount_paise: amountPaise,
          amount_inr: currency === 'INR' ? formatPaiseAsInr(amountPaise) : `${currency} ${(amountPaise / 100).toFixed(2)}`,
          currency,
          next_renewal_date: renewalDate ?? '',
          manage_link: str(fields.manage_link),
          workspace,
        });
        isFinancialOrFiled = true;
        // Only index subscription attachments when the document's actual date falls in the FY;
        // never substitute `next_renewal_date` as `document_date`.
        fileIndexDate = isDateInIndiaFy(recDate, fyRange) ? recDate : null;
      }
    } else if (isDateInIndiaFy(recDate, fyRange) && recDate) {
      fileIndexDate = recDate;

      // 1. Canonical Accounting Deals (`kind = 'deal'` or `record_kind = 'deal'`)
      if (kind === 'deal' || recKind === 'deal') {
        const salePaise = resolvePaiseField(fields, ['sale_amount_paise'], ['sale_amount_inr']);
        const costPaise = resolvePaiseField(fields, ['vendor_cost_paise'], ['vendor_cost_inr']);
        const gstPaise = resolvePaiseField(fields, ['gst_fees_paise'], ['gst_fees_inr']);
        const netMarginPaise = salePaise - costPaise - gstPaise;
        const marginBps = salePaise > 0 ? Math.round((netMarginPaise * 10_000) / salePaise) : 0;

        dealRows.push({
          date: recDate,
          title: str(fields.title, 'Deal'),
          customer_name: str(fields.customer_name, 'Customer'),
          stage: str(fields.deal_stage, 'payment_received'),
          invoice_number: str(fields.invoice_number),
          po_number: str(fields.po_number),
          sale_amount_paise: salePaise,
          sale_amount_inr: formatPaiseAsInr(salePaise),
          vendor_cost_paise: costPaise,
          vendor_cost_inr: formatPaiseAsInr(costPaise),
          gst_fees_paise: gstPaise,
          gst_fees_inr: formatPaiseAsInr(gstPaise),
          net_margin_paise: netMarginPaise,
          net_margin_inr: formatPaiseAsInr(netMarginPaise),
          margin_percent_bps: marginBps,
          zoho_filing_state: str(fields.zoho_filing_state, 'not_proposed'),
          workspace,
        });
        isFinancialOrFiled = true;
      }

      // 2. Personal UPI (`personal-upi.csv`) — strictly Personal workspace family only!
      const isUpi = recKind === 'upi_transaction' || recKind === 'upi';
      if (isUpi && wsFamily === 'personal') {
        const amountPaise = resolvePaiseField(
          fields,
          ['upi_amount_paise', 'amount_paise'],
          ['upi_amount_inr', 'amount_inr'],
        );
        const direction = str(fields.upi_direction, 'debit').toLowerCase() === 'credit' ? 'credit' : 'debit';
        personalUpiRows.push({
          date: recDate,
          merchant: str(fields.upi_merchant) || str(fields.counterparty) || str(fields.title, 'UPI Merchant'),
          direction,
          amount_paise: amountPaise,
          amount_inr: formatPaiseAsInr(amountPaise),
          category: str(fields.upi_category, 'Other'),
          note: str(fields.upi_note) || str(fields.kept_summary),
          vpa: str(fields.upi_vpa),
          utr: str(fields.upi_utr) || str(fields.reference_no),
          workspace,
        });
        isFinancialOrFiled = true;
      }

      // 3. Company NetBanking / Vendor Bills (`company-netbanking.csv`) — strictly Company workspace family only!
      const isCompanyMoney =
        !isUpi
        && kind !== 'deal'
        && recKind !== 'deal'
        && (
          recKind === 'company_netbanking'
          || recKind === 'invoice'
          || recKind === 'bill'
          || recKind === 'receipt'
          || recKind === 'payment'
          || tagsLower.has('bank-and-gst')
        );
      if (isCompanyMoney && wsFamily === 'company') {
        const amountPaise = resolvePaiseField(
          fields,
          ['netbanking_amount_paise', 'total_amount_paise', 'amount_paise'],
          ['netbanking_amount_inr', 'total_amount_inr', 'amount_inr'],
        );
        const gstPaise = resolvePaiseField(
          fields,
          ['gst_paise', 'gst_amount_paise', 'tax_paise'],
          ['gst_inr', 'gst_amount_inr', 'tax_inr'],
        );
        const explicitTaxable = resolvePaiseField(
          fields,
          ['taxable_paise', 'subtotal_paise'],
          ['taxable_inr', 'subtotal_inr'],
        );
        const taxablePaise = explicitTaxable > 0
          ? explicitTaxable
          : Math.max(0, amountPaise - gstPaise);
        const gstRateBps = typeof fields.gst_rate_bps === 'number' && Number.isSafeInteger(fields.gst_rate_bps)
          ? fields.gst_rate_bps
          : (taxablePaise > 0 && gstPaise > 0 ? Math.round((gstPaise * 10_000) / taxablePaise) : 0);
        const direction = str(fields.netbanking_direction, 'debit').toLowerCase() === 'credit' ? 'credit' : 'debit';

        companyNetBankingRows.push({
          date: recDate,
          vendor: str(fields.vendor) || str(fields.counterparty) || str(fields.title, 'Vendor'),
          purpose: str(fields.purpose) || str(fields.kept_summary) || str(fields.title),
          rail: str(fields.netbanking_rail, 'NETBANKING').toUpperCase(),
          direction,
          amount_paise: amountPaise,
          amount_inr: formatPaiseAsInr(amountPaise),
          taxable_paise: taxablePaise,
          gst_paise: gstPaise,
          gst_rate_bps: gstRateBps,
          gstin: str(fields.vendor_gstin) || str(fields.gstin),
          invoice_number: str(fields.invoice_number),
          reference_no: str(fields.reference_no),
          bank_name: str(fields.bank_name),
          account_last4: str(fields.account_last4),
          workspace,
        });
        isFinancialOrFiled = true;
      }

      // Also mark generic financial receipts/invoices/bills in any workspace as eligible for file-index
      if (
        !isFinancialOrFiled
        && (
          recKind === 'receipt'
          || recKind === 'invoice'
          || recKind === 'bill'
          || recKind === 'payment'
          || tagsLower.has('money')
          || tagsLower.has('bank-and-gst')
        )
      ) {
        isFinancialOrFiled = true;
      }
    }

    // 4. File Index (`file-index.csv`): `YYYY-MM-DD <MainWord>` index for financial or explicitly filed documents in FY
    const explicitFiledName = str(fields.filed_filename) || str(fields.filing_path);
    if (!fileIndexDate || (!isFinancialOrFiled && !explicitFiledName)) continue;

    const fieldAttachments = Array.isArray(fields.attachments) ? fields.attachments : [];
    const rowAttachments = Array.isArray(row.attachments) ? row.attachments : [];
    const attachments = fieldAttachments.length > 0 ? fieldAttachments : rowAttachments;
    const sourceTitle = str(fields.title) || str(fields.subject) || str(fields.counterparty) || str(fields.upi_merchant) || 'Document';
    const category = str(fields.ca_category) || str(fields.filing_category) || 'Invoices & Receipts';

    if (attachments.length > 0) {
      for (const att of attachments) {
        if (!att || typeof att !== 'object') continue;
        const a = att as Record<string, unknown>;
        const rawName = str(a.filed_filename) || str(a.name) || str(a.filename) || explicitFiledName;
        // Never synthesize a fictitious filename when an attachment has no actual name or filed_filename
        if (!rawName) continue;
        const filedName = buildCanonicalFileIndexName(fileIndexDate, rawName, sourceTitle);
        fileIndexRows.push({
          document_date: fileIndexDate,
          filed_filename: filedName,
          category,
          workspace,
          source_title: sourceTitle,
          sha256: str(a.blob_sha256) || str(a.sha256) || str(a.hash),
        });
      }
    } else if (explicitFiledName) {
      fileIndexRows.push({
        document_date: fileIndexDate,
        filed_filename: buildCanonicalFileIndexName(fileIndexDate, explicitFiledName, sourceTitle),
        category,
        workspace,
        source_title: sourceTitle,
        sha256: str(fields.attachment_sha256),
      });
    }
  }

  // Deterministic chronological sorting
  personalUpiRows.sort((a, b) => a.date.localeCompare(b.date) || a.merchant.localeCompare(b.merchant));
  companyNetBankingRows.sort((a, b) => a.date.localeCompare(b.date) || a.vendor.localeCompare(b.vendor));
  subscriptionRows.sort((a, b) => a.service_name.localeCompare(b.service_name));
  dealRows.sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
  fileIndexRows.sort((a, b) => a.document_date.localeCompare(b.document_date) || a.filed_filename.localeCompare(b.filed_filename));

  // Build CSVs
  const personalUpiCsv = buildCsv(
    ['date', 'merchant', 'direction', 'amount_paise', 'amount_inr', 'category', 'note', 'vpa', 'utr', 'workspace'],
    personalUpiRows.map((r) => [
      r.date, r.merchant, r.direction, r.amount_paise, r.amount_inr,
      r.category, r.note, r.vpa, r.utr, r.workspace,
    ]),
  );

  const companyNetBankingCsv = buildCsv(
    [
      'date', 'vendor', 'purpose', 'rail', 'direction', 'amount_paise', 'amount_inr',
      'taxable_paise', 'gst_paise', 'gst_rate_bps', 'gstin', 'invoice_number',
      'reference_no', 'bank_name', 'account_last4', 'workspace',
    ],
    companyNetBankingRows.map((r) => [
      r.date, r.vendor, r.purpose, r.rail, r.direction, r.amount_paise, r.amount_inr,
      r.taxable_paise, r.gst_paise, r.gst_rate_bps, r.gstin, r.invoice_number,
      r.reference_no, r.bank_name, r.account_last4, r.workspace,
    ]),
  );

  const subscriptionsCsv = buildCsv(
    ['service_name', 'status', 'cadence', 'amount_paise', 'amount_inr', 'currency', 'next_renewal_date', 'manage_link', 'workspace'],
    subscriptionRows.map((r) => [
      r.service_name, r.status, r.cadence, r.amount_paise, r.amount_inr,
      r.currency, r.next_renewal_date, r.manage_link, r.workspace,
    ]),
  );

  const accountingDealsCsv = buildCsv(
    [
      'date', 'title', 'customer_name', 'stage', 'invoice_number', 'po_number',
      'sale_amount_paise', 'sale_amount_inr', 'vendor_cost_paise', 'vendor_cost_inr',
      'gst_fees_paise', 'gst_fees_inr', 'net_margin_paise', 'net_margin_inr',
      'margin_percent_bps', 'zoho_filing_state', 'workspace',
    ],
    dealRows.map((r) => [
      r.date, r.title, r.customer_name, r.stage, r.invoice_number, r.po_number,
      r.sale_amount_paise, r.sale_amount_inr, r.vendor_cost_paise, r.vendor_cost_inr,
      r.gst_fees_paise, r.gst_fees_inr, r.net_margin_paise, r.net_margin_inr,
      r.margin_percent_bps, r.zoho_filing_state, r.workspace,
    ]),
  );

  const fileIndexCsv = buildCsv(
    ['document_date', 'filed_filename', 'category', 'workspace', 'source_title', 'sha256'],
    fileIndexRows.map((r) => [
      r.document_date, r.filed_filename, r.category, r.workspace, r.source_title, r.sha256,
    ]),
  );

  // Exact integer paise totals (BigInt-backed overflow-safe aggregation)
  const personalUpiDebit = sumPaiseSafe(
    personalUpiRows.filter((r) => r.direction !== 'credit').map((r) => r.amount_paise),
  );
  const personalUpiCredit = sumPaiseSafe(
    personalUpiRows.filter((r) => r.direction === 'credit').map((r) => r.amount_paise),
  );
  const companyDebit = sumPaiseSafe(
    companyNetBankingRows.filter((r) => r.direction !== 'credit').map((r) => r.amount_paise),
  );
  const companyCredit = sumPaiseSafe(
    companyNetBankingRows.filter((r) => r.direction === 'credit').map((r) => r.amount_paise),
  );
  const companyGst = sumPaiseSafe(companyNetBankingRows.map((r) => r.gst_paise));
  const subscriptionsInrPaise = sumPaiseSafe(
    subscriptionRows
      .filter((r) => r.currency === 'INR' && r.status.toLowerCase() !== 'cancelled')
      .map((r) => r.amount_paise),
  );
  const dealsSale = sumPaiseSafe(dealRows.map((r) => r.sale_amount_paise));
  const dealsCost = sumPaiseSafe(dealRows.map((r) => r.vendor_cost_paise));
  const dealsGst = sumPaiseSafe(dealRows.map((r) => r.gst_fees_paise));
  const dealsMargin = sumPaiseSafe(dealRows.map((r) => r.net_margin_paise));

  const manifest: CaExportManifest = {
    schema_version: 1,
    fy: fyRange.label,
    fy_start_date: fyRange.startDate,
    fy_end_date: fyRange.endDate,
    workspace,
    generated_at: generatedAt,
    truncated,
    row_counts: {
      personal_upi: personalUpiRows.length,
      company_netbanking: companyNetBankingRows.length,
      subscriptions: subscriptionRows.length,
      accounting_deals: dealRows.length,
      file_index: fileIndexRows.length,
    },
    totals_paise: {
      personal_upi_debit_paise: personalUpiDebit,
      personal_upi_credit_paise: personalUpiCredit,
      company_netbanking_debit_paise: companyDebit,
      company_netbanking_credit_paise: companyCredit,
      company_gst_paise: companyGst,
      subscriptions_inr_paise: subscriptionsInrPaise,
      deals_sale_paise: dealsSale,
      deals_vendor_cost_paise: dealsCost,
      deals_gst_fees_paise: dealsGst,
      deals_net_margin_paise: dealsMargin,
    },
    checksums_sha256: {
      'personal-upi.csv': sha256Hex(personalUpiCsv),
      'company-netbanking.csv': sha256Hex(companyNetBankingCsv),
      'subscriptions.csv': sha256Hex(subscriptionsCsv),
      'accounting-deals.csv': sha256Hex(accountingDealsCsv),
      'file-index.csv': sha256Hex(fileIndexCsv),
    },
  };

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  return {
    manifest,
    files: {
      'personal-upi.csv': personalUpiCsv,
      'company-netbanking.csv': companyNetBankingCsv,
      'subscriptions.csv': subscriptionsCsv,
      'accounting-deals.csv': accountingDealsCsv,
      'file-index.csv': fileIndexCsv,
      'manifest.json': manifestJson,
    },
    rows: {
      personal_upi: personalUpiRows,
      company_netbanking: companyNetBankingRows,
      subscriptions: subscriptionRows,
      accounting_deals: dealRows,
      file_index: fileIndexRows,
    },
  };
}

/**
 * Packages a `CaExportPack` into a standards-compliant ZIP archive buffer.
 */
export function buildCaExportZip(pack: CaExportPack): Buffer {
  const ts = new Date(pack.manifest.generated_at);
  const entries: ZipEntry[] = [
    { name: 'manifest.json', content: pack.files['manifest.json'] },
    { name: 'personal-upi.csv', content: pack.files['personal-upi.csv'] },
    { name: 'company-netbanking.csv', content: pack.files['company-netbanking.csv'] },
    { name: 'subscriptions.csv', content: pack.files['subscriptions.csv'] },
    { name: 'accounting-deals.csv', content: pack.files['accounting-deals.csv'] },
    { name: 'file-index.csv', content: pack.files['file-index.csv'] },
  ];
  return buildZipArchive(entries, Number.isNaN(ts.getTime()) ? new Date('2026-04-01T00:00:00.000Z') : ts);
}

/**
 * Loads non-PHI, non-vault canonical records from Postgres under `withTenant` (RLS-enforced).
 * Uses `v_current_records` (security_invoker = true) + explicit `fields_enc IS NULL AND body_enc IS NULL`,
 * held/classified/telemetry_excluded exclusions, newest-first ordering (`created_at DESC, id DESC`),
 * keyset pagination in batches, and `limit + 1` truncation detection.
 */
export async function loadCanonicalFinanceRecordsFromDb(
  sql: Sql,
  tenantId: string,
  opts: { maxRecords?: number; pageSize?: number } = {},
): Promise<LoadedFinanceRecords> {
  const maxRecords = Math.min(
    MAX_FINANCE_DB_RECORDS,
    Math.max(1, Math.trunc(opts.maxRecords ?? MAX_FINANCE_DB_RECORDS)),
  );
  const pageSize = Math.min(
    DEFAULT_FINANCE_DB_PAGE_SIZE,
    Math.max(1, Math.trunc(opts.pageSize ?? DEFAULT_FINANCE_DB_PAGE_SIZE)),
  );

  type DbFinanceRow = CaExportRowRecord & { cursor_created_at: string };

  return withTenant(sql, tenantId, async (tx) => {
    const collected: CaExportRowRecord[] = [];
    let truncated = false;
    let cursorCreatedAt: string | null = null;
    let cursorId: string | null = null;

    while (collected.length < maxRecords) {
      const remaining = maxRecords - collected.length;
      const batchTarget = Math.min(pageSize, remaining);
      const fetchLimit = batchTarget + 1;

      const batch: DbFinanceRow[] = cursorCreatedAt !== null && cursorId !== null
        ? await tx<DbFinanceRow[]>`
            SELECT v.id,
                   v.kind,
                   v.record_kind,
                   v.sensitivity,
                   v.fields,
                   v.attachments,
                   v.workspaces,
                   v.tags,
                   v.created_at,
                   to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                   v.source_date,
                   v.occurred_at,
                   v.version_created_at
              FROM v_current_records v
              JOIN record_versions rv
                ON rv.id = v.current_version_id
               AND rv.tenant_id = v.tenant_id
             WHERE v.deleted_at IS NULL
               AND NOT v.trashed
               AND v.erased_at IS NULL
               AND v.sensitivity NOT IN ('phi', 'vault')
               AND rv.sensitivity NOT IN ('phi', 'vault')
               AND rv.fields_enc IS NULL
               AND rv.body_enc IS NULL
               AND v.fields->'held' IS DISTINCT FROM 'true'::jsonb
               AND NOT coalesce(jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '', false)
               AND lower(btrim(coalesce(v.fields->>'patient_classified', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'telemetry_excluded', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'classified', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'patient_mode', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'is_patient', 'false'))) <> 'true'
               AND lower(coalesce(v.kind, '')) NOT IN ('patient', 'vault', 'phi')
               AND lower(coalesce(v.record_kind, '')) NOT IN ('patient', 'vault', 'phi')
               AND NOT (v.kind = ANY(${INTERNAL_RECORD_KINDS_PG}::text[]))
               AND (v.created_at, v.id) < (${cursorCreatedAt}::timestamptz, ${cursorId}::uuid)
             ORDER BY v.created_at DESC, v.id DESC
             LIMIT ${fetchLimit}
          `
        : await tx<DbFinanceRow[]>`
            SELECT v.id,
                   v.kind,
                   v.record_kind,
                   v.sensitivity,
                   v.fields,
                   v.attachments,
                   v.workspaces,
                   v.tags,
                   v.created_at,
                   to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                   v.source_date,
                   v.occurred_at,
                   v.version_created_at
              FROM v_current_records v
              JOIN record_versions rv
                ON rv.id = v.current_version_id
               AND rv.tenant_id = v.tenant_id
             WHERE v.deleted_at IS NULL
               AND NOT v.trashed
               AND v.erased_at IS NULL
               AND v.sensitivity NOT IN ('phi', 'vault')
               AND rv.sensitivity NOT IN ('phi', 'vault')
               AND rv.fields_enc IS NULL
               AND rv.body_enc IS NULL
               AND v.fields->'held' IS DISTINCT FROM 'true'::jsonb
               AND NOT coalesce(jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '', false)
               AND lower(btrim(coalesce(v.fields->>'patient_classified', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'telemetry_excluded', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'classified', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'patient_mode', 'false'))) <> 'true'
               AND lower(btrim(coalesce(v.fields->>'is_patient', 'false'))) <> 'true'
               AND lower(coalesce(v.kind, '')) NOT IN ('patient', 'vault', 'phi')
               AND lower(coalesce(v.record_kind, '')) NOT IN ('patient', 'vault', 'phi')
               AND NOT (v.kind = ANY(${INTERNAL_RECORD_KINDS_PG}::text[]))
             ORDER BY v.created_at DESC, v.id DESC
             LIMIT ${fetchLimit}
          `;

      const hasMore = batch.length > batchTarget;
      const page = hasMore ? batch.slice(0, batchTarget) : batch;
      collected.push(...page);

      if (!hasMore) {
        break;
      }
      if (collected.length >= maxRecords) {
        truncated = true;
        break;
      }
      const last = page[page.length - 1]!;
      cursorCreatedAt = last.cursor_created_at;
      cursorId = last.id;
    }

    return { records: collected, truncated };
  }, { isolationLevel: 'REPEATABLE READ', readOnly: true });
}

/**
 * Generates a full workspace-isolated India FY CA Export Pack directly from canonical Postgres views.
 */
export async function generateCaExportPackFromDb(opts: {
  sql: Sql;
  tenantId: string;
  fy: string;
  workspace: string;
  now?: Date;
}): Promise<CaExportPack> {
  // Validate inputs before touching the database.
  parseIndiaFy(opts.fy);
  validateCaWorkspace(opts.workspace);
  const { records, truncated } = await loadCanonicalFinanceRecordsFromDb(opts.sql, opts.tenantId);
  return buildCaExportPack({
    fy: opts.fy,
    workspace: opts.workspace,
    records,
    generatedAt: opts.now ?? new Date(),
    truncated,
  });
}
