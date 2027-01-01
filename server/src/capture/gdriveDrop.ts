// W2-D7 (V2-37, V2-25): Google Drive `Inbox-Drop` 24/7 cloud-first ingestion & OCR -> Doc proposal/execution service.
// - Works 24/7 on the server even when the owner's laptop is closed (uses existing `drive.file` OAuth token).
// - Zero new external dependencies, zero new SQL tables: writes canonical `records` (`kind = 'capture'`,
//   `source_channel = 'gdrive_drop'`) + `record_versions` + `audit_events`.
// - Deduplicates by `fields.gdrive_file_id` across canonical records with both in-process single-flight
//   lock and Postgres `pg_advisory_xact_lock` inside `createDropRecord`.
// - Extracts plain text directly for `.txt`/`.md`/`.csv`, PDF text via opt-in RAM-only `serverPdfUnlocker`
//   when enabled, or a clean filename/metadata stub for other binaries (<= 15 MiB hard cap).
// - Runs a deterministic zero-AI flyer/date/amount extractor (`extractDropHints`).
// - OCR -> Doc export (`proposeOcrDocExport`) creates a pending §11 `doc.export_gdrive` action proposal
//   (zero silent uploads, zero AI calls). Actual Drive upload happens ONLY after owner approval via
//   `executeApprovedDocExport` (`POST /api/v1/inbox-drop/exports/:proposalId/execute`), which enforces
//   Kill Switch (423), `state === 'approved'`, `outcome === null`, cryptographic `action_hash` binding,
//   and non-PHI re-verification before uploading and settling `outcome = 'committed'` with a real receipt.
import type { Sql } from 'postgres';
import type { ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { actionHash } from '../../../web/src/api/hash.js';
import { appendAuditEvent } from '../db/audit.js';
import { type Json, uuidv7 } from '../db/canonical.js';
import { contentHash, createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  assertAllowedFilingPath,
  type CaCategory,
  GDRIVE_REQUIRED_SCOPE,
  GDriveApiError,
  type GDriveClient,
  type GDriveListedFile,
  hasDriveReadonlyScope,
  hashPdfBytes,
  MAX_GDRIVE_DROP_FILE_BYTES,
  sanitizePathSegment,
  type ServerPdfUnlocker,
  wipeBuffer,
} from '../filing/index.js';
import { INTERNAL_RECORD_KINDS_PG } from '../records/internalKinds.js';
import type { ServerApi } from '../records/ServerApi.js';

export const INBOX_DROP_FOLDER_PATH = 'NamBox/Inbox-Drop' as const;
export const INBOX_DROP_EXPORT_FOLDER = 'NamBox/Inbox-Drop/Exports' as const;
export const GDRIVE_DROP_SOURCE_CHANNEL = 'gdrive_drop' as const;
export const MAX_DROP_OCR_TEXT_CHARS = 32_000;
export const DEFAULT_DROP_PAGE_SIZE = 50;
export const DEFAULT_DROP_POLL_INTERVAL_MS = 5 * 60_000;

export class GDriveDropError extends Error {
  constructor(
    readonly status: 403 | 404 | 409 | 412 | 422 | 423 | 501,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GDriveDropError';
  }
}

export type DropDocExportFormat = 'markdown' | 'docx' | 'google_doc';

export type DropDocumentType = 'invoice' | 'receipt' | 'statement' | 'flyer' | 'note' | 'document';

export interface ExtractedAmountHint {
  raw: string;
  amount_paise: number;
  currency: 'INR';
}

export interface DropExtractedHints {
  dates: string[];
  amounts_inr: ExtractedAmountHint[];
  emails: string[];
  urls: string[];
  suggested_category: CaCategory;
  document_type: DropDocumentType;
}

export interface DropRecordReceipt {
  record_id: string;
  version_id: string;
  event_id: string;
  content_hash: string;
  title: string;
  kind: 'note';
  record_kind: 'capture';
  source_channel: typeof GDRIVE_DROP_SOURCE_CHANNEL;
  gdrive_file_id: string;
  drop_filename: string;
  created_at: string;
  deduplicated?: boolean;
}

export interface StoredDropRecord {
  record_id: string;
  kind: string;
  title: string;
  body: string;
  gdrive_file_id: string | null;
  drop_filename: string | null;
  drop_mime_type: string | null;
  ocr_text: string;
  extracted_hints: DropExtractedHints | null;
  sensitivity: string;
  has_encrypted_content: boolean;
  is_protected: boolean;
  created_at: string;
}

export interface CreateDropRecordInput {
  title: string;
  body: string;
  gdrive_file_id: string;
  drop_filename: string;
  drop_mime_type: string;
  drop_size_bytes: number | null;
  drop_modified_time: string | null;
  ocr_text: string;
  text_extraction_method: 'direct_text' | 'server_pdf_unlock' | 'metadata_stub';
  extracted_hints: DropExtractedHints;
  now: Date;
}

export interface ProposeDocExportInput {
  source_record_id: string;
  title: string;
  format: DropDocExportFormat;
  folder: string;
  file_name: string;
  markdown_body: string;
  gdrive_source_file_id?: string;
  suggested_category?: string;
  rationale: string;
  idempotency_key: string;
  now: Date;
}

export interface DocExportExecutionReceipt {
  provider: 'gdrive';
  gdrive_file_id: string;
  folder_path: string;
  file_name: string;
  format: DropDocExportFormat;
  sha256: string;
  size_bytes: number;
  web_view_link?: string;
  at: string;
}

export interface GDriveDropStore {
  findExistingByGDriveFileId(gdriveFileId: string): Promise<{ record_id: string } | null>;
  createDropRecord(input: CreateDropRecordInput): Promise<DropRecordReceipt>;
  getDropRecord(recordId: string): Promise<StoredDropRecord | null>;
  countSyncedRecords(): Promise<{ count: number; last_imported_at: string | null }>;
  createDocExportProposal(input: ProposeDocExportInput): Promise<ActionProposal>;
  getDocExportProposal(proposalId: string): Promise<ActionProposal | null>;
  isKillSwitchOn(): Promise<boolean>;
  claimDocExportProposal(proposalId: string): Promise<boolean>;
  releaseDocExportClaim(proposalId: string): Promise<void>;
  settleDocExportProposal(proposalId: string, receipt: DocExportExecutionReceipt): Promise<boolean>;
}

export interface GDriveDropSyncResult {
  folder_id: string;
  folder_path: string;
  scanned: number;
  imported: number;
  skipped_existing: number;
  skipped_oversized: number;
  failed: number;
  records: DropRecordReceipt[];
  synced_at: string;
}

export interface GDriveDropStatus {
  connected: boolean;
  folder_path: string;
  folder_id: string | null;
  last_sync_at: string | null;
  last_sync_result: Omit<GDriveDropSyncResult, 'records'> | null;
  synced_count: number;
  pdf_text_extraction_enabled: boolean;
  allow_gdrive_readonly: boolean;
  has_readonly_scope: boolean;
  scope: string;
}

const MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1990 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseRupeeStringToPaise(rawNum: string): number | null {
  const cleaned = rawNum.replace(/,/g, '').trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return null;
  const rupees = Number(m[1]);
  const paiseStr = (m[2] ?? '').padEnd(2, '0');
  const paise = Number(paiseStr);
  if (!Number.isSafeInteger(rupees) || !Number.isSafeInteger(paise)) return null;
  const total = rupees * 100 + paise;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

/**
 * Deterministic zero-AI extractor for dates, INR amounts, emails, URLs,
 * document type, and India CA filing category from Inbox-Drop text + filename.
 */
export function extractDropHints(text: string, filename: string): DropExtractedHints {
  const combined = `${filename}\n${text}`;
  const dates: string[] = [];
  const seenDates = new Set<string>();
  const addDate = (y: number, m: number, d: number) => {
    if (seenDates.size >= 10 || !isValidCalendarDate(y, m, d)) return;
    const iso = formatIsoDate(y, m, d);
    if (!seenDates.has(iso)) {
      seenDates.add(iso);
      dates.push(iso);
    }
  };

  for (const m of combined.matchAll(/\b(20\d{2}|19\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g)) {
    addDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  for (const m of combined.matchAll(/\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-](20\d{2})\b/g)) {
    addDate(Number(m[3]), Number(m[2]), Number(m[1]));
  }
  for (const m of combined.matchAll(/\b(0?[1-9]|[12]\d|3[01])\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s*,?\s*(20\d{2})\b/gi)) {
    const mon = MONTH_MAP[m[2]!.toLowerCase()];
    if (mon) addDate(Number(m[3]), mon, Number(m[1]));
  }
  for (const m of combined.matchAll(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(0?[1-9]|[12]\d|3[01])\s*,\s*(20\d{2})\b/gi)) {
    const mon = MONTH_MAP[m[1]!.toLowerCase()];
    if (mon) addDate(Number(m[3]), mon, Number(m[2]));
  }

  const amounts: ExtractedAmountHint[] = [];
  const seenAmounts = new Set<number>();
  for (const m of combined.matchAll(/(?:₹|Rs\.?|INR)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/gi)) {
    if (amounts.length >= 10) break;
    const paise = parseRupeeStringToPaise(m[1]!);
    if (paise !== null && !seenAmounts.has(paise)) {
      seenAmounts.add(paise);
      amounts.push({ raw: m[0].trim(), amount_paise: paise, currency: 'INR' });
    }
  }

  const emails: string[] = [];
  const seenEmails = new Set<string>();
  for (const m of combined.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)) {
    if (emails.length >= 5) break;
    const addr = m[0].toLowerCase();
    if (!seenEmails.has(addr)) {
      seenEmails.add(addr);
      emails.push(addr);
    }
  }

  const urls: string[] = [];
  const seenUrls = new Set<string>();
  for (const m of combined.matchAll(/\bhttps?:\/\/[^\s<>"')]+/gi)) {
    if (urls.length >= 5) break;
    const u = m[0].replace(/[.,;:]+$/, '');
    if (!seenUrls.has(u)) {
      seenUrls.add(u);
      urls.push(u);
    }
  }

  const lower = combined.toLowerCase();
  let document_type: DropDocumentType = 'document';
  let suggested_category: CaCategory = 'General';

  if (/\b(gstin|gstr|tds|itr|challan|income tax|form 16|form 26as)\b/.test(lower)) {
    suggested_category = 'Tax & GST';
    document_type = 'invoice';
  } else if (/\b(bank statement|account statement|closing balance|opening balance|ifsc|neft|rtgs|imps)\b/.test(lower)) {
    suggested_category = 'Bank Statements';
    document_type = 'statement';
  } else if (/\b(policy|premium|insurance|sum insured|mediclaim)\b/.test(lower)) {
    suggested_category = 'Insurance';
    document_type = 'receipt';
  } else if (/\b(invoice|tax invoice|bill no|subtotal|grand total|receipt|payment received)\b/.test(lower)) {
    suggested_category = 'Invoices & Receipts';
    document_type = /\breceipt\b/.test(lower) ? 'receipt' : 'invoice';
  } else if (/\b(flyer|workshop|conference|webinar|seminar|registration|rsvp|venue|agenda|keynote|cme)\b/.test(lower)) {
    suggested_category = 'Education';
    document_type = 'flyer';
  } else if (/\b(clinic|equipment|supplier|pharmacy|consumables|amc)\b/.test(lower)) {
    suggested_category = 'Clinic Ops';
    document_type = 'document';
  } else if (/\.(md|txt)$/i.test(filename)) {
    document_type = 'note';
  }

  return {
    dates,
    amounts_inr: amounts,
    emails,
    urls,
    suggested_category,
    document_type,
  };
}

function isPlainTextFile(file: GDriveListedFile): boolean {
  const mime = file.mimeType.toLowerCase();
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') {
    return true;
  }
  return /\.(txt|md|markdown|csv|tsv|json|log)$/i.test(file.name);
}

function isPdfFile(file: GDriveListedFile): boolean {
  return file.mimeType.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.name);
}

function sanitizeExtractedText(raw: string): string {
  const cleaned = raw
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (cleaned.length <= MAX_DROP_OCR_TEXT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_DROP_OCR_TEXT_CHARS - 3).trimEnd()}...`;
}

function deriveDropTitle(filename: string): string {
  const base = filename
    .replace(/\.[^./\\]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return 'Drive Inbox-Drop Item';
  return base.length > 140 ? `${base.slice(0, 137)}...` : base;
}

function sanitizeExportFileName(title: string, format: DropDocExportFormat): string {
  const base = sanitizePathSegment(title, 'Document', 96);
  const ext = format === 'docx' ? 'docx' : format === 'markdown' ? 'md' : 'gdoc';
  return `${base}.${ext}`;
}

function isRecordProtected(record: StoredDropRecord): boolean {
  const sens = record.sensitivity.trim().toLowerCase();
  const kindLower = record.kind.trim().toLowerCase();
  return (
    record.is_protected
    || record.has_encrypted_content
    || sens === 'phi'
    || sens === 'vault'
    || kindLower === 'patient'
    || kindLower === 'vault'
    || kindLower === 'phi'
  );
}

export function buildOcrDocMarkdown(record: StoredDropRecord, titleOverride?: string): string {
  const title = (titleOverride?.trim() || record.title || 'Inbox-Drop Document').slice(0, 160);
  const lines: string[] = [
    `# ${title}`,
    '',
    `- **Source:** Google Drive Inbox-Drop${record.drop_filename ? ` (\`${record.drop_filename}\`)` : ''}`,
    `- **Captured:** ${record.created_at}`,
  ];
  const hints = record.extracted_hints;
  if (hints) {
    lines.push(`- **Type:** ${hints.document_type}`);
    lines.push(`- **Suggested category:** ${hints.suggested_category}`);
    if (hints.dates.length > 0) {
      lines.push(`- **Dates detected:** ${hints.dates.join(', ')}`);
    }
    if (hints.amounts_inr.length > 0) {
      const formatted = hints.amounts_inr.map((a) => `INR ${(a.amount_paise / 100).toFixed(2)}`);
      lines.push(`- **Amounts detected:** ${formatted.join(', ')}`);
    }
    if (hints.emails.length > 0) {
      lines.push(`- **Contacts:** ${hints.emails.join(', ')}`);
    }
    if (hints.urls.length > 0) {
      lines.push(`- **Links:** ${hints.urls.join(', ')}`);
    }
  }
  lines.push('', '## Extracted Text', '', record.ocr_text.trim() || record.body.trim() || '_No text extracted._', '');
  return lines.join('\n');
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function buildStoreOnlyZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const sum = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
    localHeader.writeUInt16LE(20, 4); // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // store (no compression)
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0, 12); // mod date
    localHeader.writeUInt32LE(sum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra length
    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(0, 10); // store
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0, 14); // mod date
    centralHeader.writeUInt32LE(sum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // central dir start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Packages plain/Markdown text into a minimal valid store-only OOXML `.docx` ZIP archive
 * in pure TypeScript with zero external dependencies.
 */
export function buildMinimalDocxBuffer(markdownBody: string): Buffer {
  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>';

  const relsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>';

  const paragraphs = markdownBody
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`)
    .join('');

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${paragraphs}<w:sectPr/></w:body>`
    + '</w:document>';

  return buildStoreOnlyZip([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

export interface GDriveInboxDropServiceOptions {
  gdrive: GDriveClient;
  store: GDriveDropStore;
  isConnected: () => Promise<boolean>;
  folderPath?: string;
  serverPdfUnlocker?: ServerPdfUnlocker;
  allowServerPdfUnlock?: () => Promise<boolean>;
  allowGDriveReadonly?: () => Promise<boolean>;
  getConnectedScope?: () => Promise<string | null>;
  onRecordChanged?: (recordId: string) => void;
  onActionProposalCreated?: () => void;
  now?: () => Date;
}

export class GDriveInboxDropService {
  private readonly gdrive: GDriveClient;
  private readonly store: GDriveDropStore;
  private readonly isConnectedFn: () => Promise<boolean>;
  private readonly folderPath: string;
  private readonly serverPdfUnlocker: ServerPdfUnlocker | undefined;
  private readonly allowServerPdfUnlock: (() => Promise<boolean>) | undefined;
  private readonly allowGDriveReadonly: (() => Promise<boolean>) | undefined;
  private readonly getConnectedScope: (() => Promise<string | null>) | undefined;
  private readonly onRecordChanged: ((recordId: string) => void) | undefined;
  private readonly onActionProposalCreated: (() => void) | undefined;
  private readonly now: () => Date;

  private syncInFlight = false;
  private readonly executingProposalIds = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastFolderId: string | null = null;
  private lastSyncAt: string | null = null;
  private lastSyncResult: Omit<GDriveDropSyncResult, 'records'> | null = null;

  constructor(opts: GDriveInboxDropServiceOptions) {
    this.gdrive = opts.gdrive;
    this.store = opts.store;
    this.isConnectedFn = opts.isConnected;
    this.folderPath = assertAllowedFilingPath(opts.folderPath ?? INBOX_DROP_FOLDER_PATH);
    this.serverPdfUnlocker = opts.serverPdfUnlocker;
    this.allowServerPdfUnlock = opts.allowServerPdfUnlock;
    this.allowGDriveReadonly = opts.allowGDriveReadonly;
    this.getConnectedScope = opts.getConnectedScope;
    this.onRecordChanged = opts.onRecordChanged;
    this.onActionProposalCreated = opts.onActionProposalCreated;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Starts lightweight 24/7 cloud-first background polling (default every 5 minutes).
   * Silently skips when Google Drive is not connected or a sync is already in flight.
   * Unref'd so it never blocks graceful server shutdown.
   */
  startPolling(intervalMs = DEFAULT_DROP_POLL_INTERVAL_MS): void {
    if (this.pollTimer) return;
    const boundedMs = Math.max(15_000, Math.floor(intervalMs));
    this.pollTimer = setInterval(() => {
      if (this.syncInFlight) return;
      void this.isConnectedFn()
        .then((connected) => {
          if (!connected || this.syncInFlight) return;
          return this.syncNow().catch(() => {});
        })
        .catch(() => {});
    }, boundedMs);
    this.pollTimer.unref?.();
  }

  /** Stops the background polling timer cleanly on server shutdown. */
  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async getStatus(): Promise<GDriveDropStatus> {
    const connected = await this.isConnectedFn().catch(() => false);
    const stats = await this.store.countSyncedRecords();
    const pdfEnabled = Boolean(
      this.serverPdfUnlocker && (await this.allowServerPdfUnlock?.().catch(() => false)),
    );
    const allowReadonly = Boolean(await this.allowGDriveReadonly?.().catch(() => false));
    const connectedScope = connected
      ? (await this.getConnectedScope?.().catch(() => null)) || this.gdrive.getStatus().scope || GDRIVE_REQUIRED_SCOPE
      : GDRIVE_REQUIRED_SCOPE;
    const hasReadonlyScope = connected && hasDriveReadonlyScope(connectedScope);
    return {
      connected,
      folder_path: this.folderPath,
      folder_id: connected ? this.lastFolderId : null,
      last_sync_at: this.lastSyncAt ?? stats.last_imported_at,
      last_sync_result: this.lastSyncResult,
      synced_count: stats.count,
      pdf_text_extraction_enabled: pdfEnabled,
      allow_gdrive_readonly: allowReadonly,
      has_readonly_scope: hasReadonlyScope,
      scope: connectedScope,
    };
  }

  async syncNow(opts: { pageSize?: number } = {}): Promise<GDriveDropSyncResult> {
    if (this.syncInFlight) {
      throw new GDriveDropError(409, 'sync_in_progress', 'An Inbox-Drop sync is already running');
    }
    this.syncInFlight = true;
    try {
      const connected = await this.isConnectedFn().catch(() => false);
      if (!connected) {
        throw new GDriveDropError(412, 'gdrive_not_connected', 'Connect Google Drive first in Settings before syncing Inbox-Drop');
      }
      if (typeof this.gdrive.listFolderFiles !== 'function' || typeof this.gdrive.downloadFileBytes !== 'function') {
        throw new GDriveDropError(501, 'not_built', 'Google Drive folder listing is not available on this client');
      }

      const { folderId, folderPath } = await this.gdrive.ensureFolderPath(this.folderPath);
      this.lastFolderId = folderId;

      const files = await this.gdrive.listFolderFiles(folderId, {
        pageSize: opts.pageSize ?? DEFAULT_DROP_PAGE_SIZE,
      });

      let imported = 0;
      let skippedExisting = 0;
      let skippedOversized = 0;
      let failed = 0;
      const records: DropRecordReceipt[] = [];
      const pdfUnlockAllowed = Boolean(
        this.serverPdfUnlocker && (await this.allowServerPdfUnlock?.().catch(() => false)),
      );

      for (const file of files) {
        const existing = await this.store.findExistingByGDriveFileId(file.fileId);
        if (existing) {
          skippedExisting += 1;
          continue;
        }
        if (file.sizeBytes !== undefined && file.sizeBytes > MAX_GDRIVE_DROP_FILE_BYTES) {
          skippedOversized += 1;
          continue;
        }

        try {
          let ocrText = '';
          let method: 'direct_text' | 'server_pdf_unlock' | 'metadata_stub' = 'metadata_stub';

          if (isPlainTextFile(file)) {
            ocrText = await this.gdrive.downloadFileBytes(
              file.fileId,
              async (bytes) => sanitizeExtractedText(bytes.toString('utf8')),
              { maxBytes: MAX_GDRIVE_DROP_FILE_BYTES },
            );
            method = 'direct_text';
          } else if (isPdfFile(file) && pdfUnlockAllowed && this.serverPdfUnlocker) {
            try {
              const unlocker = this.serverPdfUnlocker;
              ocrText = await this.gdrive.downloadFileBytes(
                file.fileId,
                async (bytes) => {
                  const res = await unlocker.unlockInMemory({
                    encryptedBytes: bytes,
                    returnUnlockedPdf: false,
                  });
                  return sanitizeExtractedText(res.pagesText.join('\n\n'));
                },
                { maxBytes: MAX_GDRIVE_DROP_FILE_BYTES },
              );
              method = ocrText.length > 0 ? 'server_pdf_unlock' : 'metadata_stub';
            } catch (pdfErr) {
              // Auth expiry (401) and oversized downloads (413) must propagate to outer handling;
              // do NOT silently turn them into metadata stubs.
              if (pdfErr instanceof GDriveApiError && (pdfErr.status === 401 || pdfErr.status === 413)) {
                throw pdfErr;
              }
              // Encrypted or unreadable PDF falls back cleanly to metadata stub without failing sync.
              ocrText = '';
              method = 'metadata_stub';
            }
          }

          const hints = extractDropHints(ocrText, file.name);
          const title = deriveDropTitle(file.name);
          const stubSummary = [
            `Dropped file: ${file.name}`,
            `MIME type: ${file.mimeType}`,
            ...(file.sizeBytes !== undefined ? [`Size: ${file.sizeBytes} bytes`] : []),
            `Suggested category: ${hints.suggested_category}`,
          ].join('\n');
          const body = ocrText.length > 0 ? ocrText : stubSummary;

          const receipt = await this.store.createDropRecord({
            title,
            body,
            gdrive_file_id: file.fileId,
            drop_filename: file.name,
            drop_mime_type: file.mimeType,
            drop_size_bytes: file.sizeBytes ?? null,
            drop_modified_time: file.modifiedTime ?? null,
            ocr_text: ocrText,
            text_extraction_method: method,
            extracted_hints: hints,
            now: this.now(),
          });
          if (receipt.deduplicated) {
            skippedExisting += 1;
            continue;
          }
          imported += 1;
          records.push(receipt);
          this.onRecordChanged?.(receipt.record_id);
        } catch (err) {
          if (err instanceof GDriveApiError && err.status === 401) {
            // Abort immediately on Drive auth expiry/revocation so caller receives 412.
            throw err;
          }
          if (err instanceof GDriveApiError && err.status === 413) {
            skippedOversized += 1;
            continue;
          }
          failed += 1;
        }
      }

      const syncedAt = this.now().toISOString();
      const summary: Omit<GDriveDropSyncResult, 'records'> = {
        folder_id: folderId,
        folder_path: folderPath,
        scanned: files.length,
        imported,
        skipped_existing: skippedExisting,
        skipped_oversized: skippedOversized,
        failed,
        synced_at: syncedAt,
      };
      this.lastSyncAt = syncedAt;
      this.lastSyncResult = summary;

      return {
        ...summary,
        records,
      };
    } finally {
      this.syncInFlight = false;
    }
  }

  /**
   * OCR -> Doc export: creates a pending approval-gated §11 `doc.export_gdrive` ActionProposal.
   * Never uploads silently and never invokes AI during proposal/approval.
   */
  async proposeOcrDocExport(
    recordId: string,
    opts: { format?: DropDocExportFormat; folder?: string; title?: string; idempotencyKey?: string } = {},
  ): Promise<{ proposal: ActionProposal; preview_markdown: string }> {
    const record = await this.store.getDropRecord(recordId);
    if (!record) {
      throw new ApiError(404, 'not_found', 'Inbox-Drop record not found');
    }
    if (isRecordProtected(record)) {
      throw new GDriveDropError(403, 'phi_export_blocked', 'Protected or patient records cannot be exported to Google Drive');
    }

    const format: DropDocExportFormat = opts.format ?? 'google_doc';
    if (format !== 'markdown' && format !== 'docx' && format !== 'google_doc') {
      throw new ApiError(422, 'invalid_params', 'format must be markdown, docx, or google_doc');
    }

    const folder = assertAllowedFilingPath(opts.folder?.trim() || INBOX_DROP_EXPORT_FOLDER);
    const title = (opts.title?.trim() || record.title || 'Inbox-Drop Document').slice(0, 160);
    const fileName = sanitizeExportFileName(title, format);
    const markdownBody = buildOcrDocMarkdown(record, title);
    const idempotencyKey = opts.idempotencyKey?.trim() || `doc-export:${uuidv7()}`;

    const proposal = await this.store.createDocExportProposal({
      source_record_id: record.record_id,
      title,
      format,
      folder,
      file_name: fileName,
      markdown_body: markdownBody,
      ...(record.gdrive_file_id ? { gdrive_source_file_id: record.gdrive_file_id } : {}),
      ...(record.extracted_hints?.suggested_category
        ? { suggested_category: record.extracted_hints.suggested_category }
        : {}),
      rationale: `Export "${title}" as ${format} into ${folder} (approval required before upload).`,
      idempotency_key: idempotencyKey,
      now: this.now(),
    });
    this.onActionProposalCreated?.();
    return { proposal, preview_markdown: markdownBody };
  }

  /**
   * Executes an owner-approved §11 `doc.export_gdrive` proposal against Google Drive.
   * Enforces Kill Switch (423), `state === 'approved'`, `outcome === null` (rejecting double-execute
   * with 409), cryptographic `action_hash` binding, and non-PHI source record re-verification.
   */
  async executeApprovedDocExport(proposalId: string): Promise<{
    proposal_id: string;
    outcome: 'committed';
    receipt: DocExportExecutionReceipt;
  }> {
    if (this.executingProposalIds.has(proposalId)) {
      throw new GDriveDropError(409, 'execution_in_progress', 'This document export is already being executed');
    }
    this.executingProposalIds.add(proposalId);
    try {
      if (await this.store.isKillSwitchOn()) {
        throw new GDriveDropError(423, 'kill_switch_on', 'Kill switch is on — external Google Drive exports are paused');
      }

      const proposal = await this.store.getDocExportProposal(proposalId);
      if (!proposal) {
        throw new GDriveDropError(404, 'not_found', 'Document export proposal not found');
      }
      if (proposal.action_type !== 'doc.export_gdrive') {
        throw new GDriveDropError(409, 'wrong_action_type', 'Proposal is not a Google Drive document export');
      }
      if (proposal.state !== 'approved') {
        throw new GDriveDropError(409, 'not_approved', 'Document export requires owner approval before uploading to Google Drive');
      }
      if (proposal.outcome !== null) {
        throw new GDriveDropError(409, 'already_executed', 'This approved document export has already been executed');
      }

      const expectedHash = await actionHash('doc.export_gdrive', proposal.params);
      if (proposal.action_hash !== expectedHash) {
        throw new GDriveDropError(409, 'action_hash_mismatch', 'Approved document export payload no longer matches its signed hash');
      }

      const sourceRecordId = typeof proposal.params.source_record_id === 'string' ? proposal.params.source_record_id : '';
      const folder = typeof proposal.params.folder === 'string' ? assertAllowedFilingPath(proposal.params.folder) : '';
      const fileName = typeof proposal.params.file_name === 'string' ? proposal.params.file_name.trim() : '';
      const markdownBody = typeof proposal.params.markdown_body === 'string' ? proposal.params.markdown_body : '';
      const format = proposal.params.format as DropDocExportFormat;
      if (!sourceRecordId || !folder || !fileName || !markdownBody || (format !== 'markdown' && format !== 'docx' && format !== 'google_doc')) {
        throw new GDriveDropError(422, 'invalid_params', 'Approved document export proposal is missing required fields');
      }

      // Re-verify source record is still non-PHI / non-held / non-trashed before egress!
      const sourceRecord = await this.store.getDropRecord(sourceRecordId);
      if (!sourceRecord) {
        throw new GDriveDropError(404, 'not_found', 'Source Inbox-Drop record no longer exists or was trashed');
      }
      if (isRecordProtected(sourceRecord)) {
        throw new GDriveDropError(403, 'phi_export_blocked', 'Protected or patient records cannot be exported to Google Drive');
      }

      const connected = await this.isConnectedFn().catch(() => false);
      if (!connected) {
        throw new GDriveDropError(412, 'gdrive_not_connected', 'Connect Google Drive first before executing document export');
      }
      if (typeof this.gdrive.uploadDocument !== 'function') {
        throw new GDriveDropError(501, 'not_built', 'Google Drive document upload is not available on this client');
      }

      // Atomically claim the approved proposal in Postgres BEFORE starting Drive egress so
      // concurrent cancellation and execution are mutually exclusive.
      const claimed = await this.store.claimDocExportProposal(proposal.id);
      if (!claimed) {
        throw new GDriveDropError(409, 'already_executed', 'This approved document export is already running, cancelled, or settled');
      }

      try {
        const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        const uploadMimeType = format === 'docx' ? DOCX_MIME : 'text/markdown; charset=UTF-8';
        const targetMimeType =
          format === 'google_doc'
            ? 'application/vnd.google-apps.document'
            : format === 'docx'
              ? DOCX_MIME
              : 'text/markdown';

        // Reconcile interrupted retries: if a previous attempt already uploaded this proposal_id
        // to Google Drive before DB settlement failed, reuse that file instead of uploading a duplicate.
        let uploaded = typeof this.gdrive.findFileByAppProperty === 'function'
          ? await this.gdrive.findFileByAppProperty('nambox_proposal_id', proposal.id)
          : null;

        let localBytes: Buffer | null = format === 'docx'
          ? buildMinimalDocxBuffer(markdownBody)
          : Buffer.from(markdownBody, 'utf8');
        let payloadSha256 = '';
        let payloadSizeBytes = 0;
        try {
          payloadSha256 = hashPdfBytes(localBytes);
          payloadSizeBytes = localBytes.byteLength;
          if (!uploaded) {
            // Re-check Kill Switch right before external Drive egress in case it was engaged
            // while findFileByAppProperty was in flight.
            if (await this.store.isKillSwitchOn()) {
              throw new GDriveDropError(423, 'kill_switch_on', 'Kill switch is on — external Google Drive exports are paused');
            }
            uploaded = await this.gdrive.uploadDocument({
              folderPath: folder,
              fileName,
              mimeType: uploadMimeType,
              targetMimeType,
              bytes: localBytes,
              appProperties: { nambox_proposal_id: proposal.id },
            });
          }
        } finally {
          wipeBuffer(localBytes);
          localBytes = null;
        }

        // Preserve the approved subfolder path unless Drive returned an explicit subfolder path,
        // and fall back to the locally computed SHA-256 digest for native Google Docs that omit checksums.
        const resolvedFolderPath =
          uploaded.folderPath && uploaded.folderPath.includes('/')
            ? uploaded.folderPath
            : folder;
        const resolvedSha256 = uploaded.sha256 || payloadSha256;
        const resolvedSizeBytes = uploaded.sizeBytes > 0 ? uploaded.sizeBytes : payloadSizeBytes;

        const receipt: DocExportExecutionReceipt = {
          provider: 'gdrive',
          gdrive_file_id: uploaded.fileId,
          folder_path: resolvedFolderPath,
          file_name: uploaded.name || fileName,
          format,
          sha256: resolvedSha256,
          size_bytes: resolvedSizeBytes,
          ...(uploaded.webViewLink ? { web_view_link: uploaded.webViewLink } : {}),
          at: this.now().toISOString(),
        };

        const settled = await this.store.settleDocExportProposal(proposal.id, receipt);
        if (!settled) {
          throw new GDriveDropError(409, 'already_executed', 'This approved document export was already settled');
        }
        this.onActionProposalCreated?.();
        return {
          proposal_id: proposal.id,
          outcome: 'committed',
          receipt,
        };
      } catch (err) {
        // Release the executing claim so retries can reconcile cleanly if settlement did not commit.
        await this.store.releaseDocExportClaim(proposal.id).catch(() => {});
        throw err;
      }
    } finally {
      this.executingProposalIds.delete(proposalId);
    }
  }
}

/**
 * Production Postgres store: writes directly to canonical `records` / `record_versions` + `audit_events`
 * under tenant RLS, and delegates §11 export proposals & settlement to `ServerApi`.
 */
export function createDbGDriveDropStore(
  sql: Sql,
  tenantId: string,
  recordsApi: Pick<NamBoxApi, 'createActionProposal' | 'getKillSwitch'> & Pick<ServerApi, 'settleDocExportAction'>,
): GDriveDropStore {
  return {
    async findExistingByGDriveFileId(gdriveFileId: string) {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ id: string }[]>`
          SELECT r.id
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.kind = 'note'
             AND v.fields->>'source_channel' = ${GDRIVE_DROP_SOURCE_CHANNEL}
             AND v.fields->>'gdrive_file_id' = ${gdriveFileId}
           LIMIT 1`;
        return row ? { record_id: row.id } : null;
      });
    },

    async createDropRecord(input: CreateDropRecordInput) {
      const nowIso = input.now.toISOString();
      return withTenant(sql, tenantId, async (tx) => {
        // Serialize concurrent sync workers on the same tenant + gdrive_file_id to prevent duplicate records.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:gdrive_drop:${input.gdrive_file_id}`}, 0))`;
        const [existing] = await tx<{
          id: string;
          current_version_id: string;
          content_hash: string;
          created_at: Date;
          title: string | null;
        }[]>`
          SELECT r.id,
                 r.current_version_id,
                 v.content_hash,
                 r.created_at,
                 v.fields->>'title' AS title
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.kind = 'note'
             AND v.fields->>'source_channel' = ${GDRIVE_DROP_SOURCE_CHANNEL}
             AND v.fields->>'gdrive_file_id' = ${input.gdrive_file_id}
           LIMIT 1`;
        if (existing) {
          return {
            record_id: existing.id,
            version_id: existing.current_version_id,
            event_id: '',
            content_hash: existing.content_hash,
            title: existing.title || input.title,
            kind: 'note' as const,
            record_kind: 'capture' as const,
            source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
            gdrive_file_id: input.gdrive_file_id,
            drop_filename: input.drop_filename,
            created_at: existing.created_at.toISOString(),
            deduplicated: true,
          };
        }

        const fields: { [key: string]: Json } = {
          title: input.title,
          record_kind: 'capture',
          source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
          inbox_state: 'triage',
          occurred_at: input.drop_modified_time ?? nowIso,
          media_types: [input.drop_mime_type],
          tags: ['capture', 'inbox-drop'],
          gdrive_file_id: input.gdrive_file_id,
          drop_filename: input.drop_filename,
          drop_mime_type: input.drop_mime_type,
          ...(input.drop_size_bytes !== null ? { drop_size_bytes: input.drop_size_bytes } : {}),
          ocr_text: input.ocr_text,
          text_extraction_method: input.text_extraction_method,
          extracted_hints: input.extracted_hints as unknown as Json,
        };
        const content = { fields, body: input.body, attachments: [], trashed: false };
        const created = await createRecord(tx, tenantId, {
          kind: 'note',
          content,
          actor: { id: null, kind: 'system' },
          source: 'import',
          action: 'gdrive_drop.import',
          audit: {
            detail: {
              source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
              gdrive_file_id: input.gdrive_file_id,
              drop_filename: input.drop_filename,
              text_extraction_method: input.text_extraction_method,
            },
          },
        });
        const hash = contentHash(created.recordId, 'note', content);
        return {
          record_id: created.recordId,
          version_id: created.versionId,
          event_id: created.eventId,
          content_hash: hash,
          title: input.title,
          kind: 'note' as const,
          record_kind: 'capture' as const,
          source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
          gdrive_file_id: input.gdrive_file_id,
          drop_filename: input.drop_filename,
          created_at: nowIso,
        };
      });
    },

    async getDropRecord(recordId: string) {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{
          id: string;
          kind: string;
          fields: Record<string, unknown>;
          body: string;
          sensitivity: string;
          has_enc: boolean;
          is_protected: boolean;
          created_at: Date;
        }[]>`
          SELECT r.id,
                 r.kind,
                 v.fields,
                 v.body,
                 v.sensitivity,
                 (v.fields_enc IS NOT NULL OR v.body_enc IS NOT NULL) AS has_enc,
                 (
                   v.sensitivity IN ('phi', 'vault')
                   OR v.fields_enc IS NOT NULL
                   OR v.body_enc IS NOT NULL
                   OR NOT (v.fields->'held' IS DISTINCT FROM 'true'::jsonb)
                   OR coalesce(jsonb_typeof(v.fields->'held') = 'string' AND btrim(v.fields->>'held') <> '', false)
                   OR lower(btrim(coalesce(v.fields->>'sensitivity', 'normal'))) IN ('phi', 'vault')
                   OR lower(btrim(coalesce(v.fields->>'patient_classified', 'false'))) = 'true'
                   OR lower(btrim(coalesce(v.fields->>'is_phi', 'false'))) = 'true'
                   OR lower(btrim(coalesce(v.fields->>'telemetry_excluded', 'false'))) = 'true'
                   OR lower(btrim(coalesce(v.fields->>'classified', 'false'))) = 'true'
                   OR lower(btrim(coalesce(v.fields->>'patient_mode', 'false'))) = 'true'
                   OR lower(btrim(coalesce(v.fields->>'is_patient', 'false'))) = 'true'
                   OR lower(coalesce(r.kind, '')) IN ('patient', 'vault', 'phi')
                   OR lower(coalesce(v.record_kind, '')) IN ('patient', 'vault', 'phi')
                 ) AS is_protected,
                 r.created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.id = ${recordId}
             AND r.deleted_at IS NULL
             AND v.trashed = false
             AND v.erased_at IS NULL
             AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
           LIMIT 1`;
        if (!row) return null;
        const fields = row.fields ?? {};
        return {
          record_id: row.id,
          kind: row.kind,
          title: typeof fields.title === 'string' && fields.title ? fields.title : 'Inbox-Drop Item',
          body: row.body ?? '',
          gdrive_file_id: typeof fields.gdrive_file_id === 'string' ? fields.gdrive_file_id : null,
          drop_filename: typeof fields.drop_filename === 'string' ? fields.drop_filename : null,
          drop_mime_type: typeof fields.drop_mime_type === 'string' ? fields.drop_mime_type : null,
          ocr_text: typeof fields.ocr_text === 'string' ? fields.ocr_text : '',
          extracted_hints:
            fields.extracted_hints && typeof fields.extracted_hints === 'object'
              ? (fields.extracted_hints as DropExtractedHints)
              : null,
          sensitivity:
            row.sensitivity !== 'normal'
              ? row.sensitivity
              : typeof fields.sensitivity === 'string'
                ? fields.sensitivity
                : 'normal',
          has_encrypted_content: row.has_enc,
          is_protected: row.is_protected,
          created_at: row.created_at.toISOString(),
        };
      });
    },

    async countSyncedRecords() {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ cnt: number; last_at: Date | null }[]>`
          SELECT count(*)::int AS cnt, max(r.created_at) AS last_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.kind = 'note'
             AND r.deleted_at IS NULL
             AND v.trashed = false
             AND v.fields->>'source_channel' = ${GDRIVE_DROP_SOURCE_CHANNEL}`;
        return {
          count: row?.cnt ?? 0,
          last_imported_at: row?.last_at ? row.last_at.toISOString() : null,
        };
      });
    },

    async createDocExportProposal(input: ProposeDocExportInput) {
      return recordsApi.createActionProposal(
        'doc.export_gdrive',
        {
          source_record_id: input.source_record_id,
          title: input.title,
          format: input.format,
          folder: input.folder,
          file_name: input.file_name,
          markdown_body: input.markdown_body,
          ...(input.gdrive_source_file_id ? { gdrive_source_file_id: input.gdrive_source_file_id } : {}),
          ...(input.suggested_category ? { suggested_category: input.suggested_category } : {}),
        },
        input.rationale,
        input.source_record_id,
        input.idempotency_key,
      );
    },

    async getDocExportProposal(proposalId: string) {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{
          id: string;
          action_type: string;
          params: Record<string, unknown>;
          action_hash: string;
          state: ActionProposal['state'];
          origin: ActionProposal['origin'];
          on_behalf_of: string | null;
          rationale: string;
          expires_at: Date;
          about_record_id: string | null;
          created_at: Date;
          decided_at: Date | null;
          outcome: ActionProposal['outcome'];
          receipt: Record<string, unknown> | null;
          owner_note: string | null;
        }[]>`
          SELECT id, action_type, params, action_hash, state, origin, on_behalf_of,
                 rationale, expires_at, about_record_id, created_at, decided_at,
                 outcome, receipt, owner_note
            FROM action_proposals
           WHERE tenant_id = ${tenantId}
             AND id = ${proposalId}
           LIMIT 1`;
        if (!row) return null;
        return {
          id: row.id,
          action_type: row.action_type as ActionProposal['action_type'],
          params: row.params ?? {},
          action_hash: row.action_hash,
          state: row.state,
          origin: row.origin,
          on_behalf_of: row.on_behalf_of,
          rationale: row.rationale,
          expires_at: row.expires_at.toISOString(),
          about_record_id: row.about_record_id,
          created_at: row.created_at.toISOString(),
          decided_at: row.decided_at ? row.decided_at.toISOString() : null,
          outcome: row.outcome,
          receipt: row.receipt,
          owner_note: row.owner_note,
        };
      });
    },

    async isKillSwitchOn() {
      const ks = await recordsApi.getKillSwitch();
      return ks.on;
    },

    async claimDocExportProposal(proposalId: string) {
      return withTenant(sql, tenantId, async (tx) => {
        await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${tenantId} FOR UPDATE`;
        const [row] = await tx<{
          id: string;
          state: string;
          outcome: string | null;
          action_hash: string;
          about_record_id: string | null;
        }[]>`
          SELECT id, state, outcome, action_hash, about_record_id
            FROM action_proposals
           WHERE tenant_id = ${tenantId}
             AND id = ${proposalId}
             AND action_type = 'doc.export_gdrive'
           FOR UPDATE`;
        if (!row || row.state !== 'approved' || row.outcome !== null) {
          return false;
        }
        const [latest] = await tx<{ action: string }[]>`
          SELECT action
            FROM audit_events
           WHERE tenant_id = ${tenantId}
             AND detail->>'action_proposal_id' = ${proposalId}
             AND action IN ('doc.export_claimed', 'doc.export_released')
           ORDER BY seq DESC
           LIMIT 1`;
        if (latest?.action === 'doc.export_claimed') {
          return false;
        }
        await appendAuditEvent(tx, tenantId, {
          actorId: null,
          actorKind: 'system',
          action: 'doc.export_claimed',
          outcome: 'committed',
          ...(row.about_record_id ? { recordId: row.about_record_id } : {}),
          contentHash: row.action_hash,
          detail: { action_proposal_id: row.id },
        });
        return true;
      });
    },

    async releaseDocExportClaim(proposalId: string) {
      await withTenant(sql, tenantId, async (tx) => {
        await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${tenantId} FOR UPDATE`;
        const [row] = await tx<{
          id: string;
          outcome: string | null;
          action_hash: string;
          about_record_id: string | null;
        }[]>`
          SELECT id, outcome, action_hash, about_record_id
            FROM action_proposals
           WHERE tenant_id = ${tenantId}
             AND id = ${proposalId}
           LIMIT 1`;
        if (!row || row.outcome !== null) return;
        const [latest] = await tx<{ action: string }[]>`
          SELECT action
            FROM audit_events
           WHERE tenant_id = ${tenantId}
             AND detail->>'action_proposal_id' = ${proposalId}
             AND action IN ('doc.export_claimed', 'doc.export_released')
           ORDER BY seq DESC
           LIMIT 1`;
        if (latest?.action !== 'doc.export_claimed') return;
        await appendAuditEvent(tx, tenantId, {
          actorId: null,
          actorKind: 'system',
          action: 'doc.export_released',
          outcome: 'failed',
          ...(row.about_record_id ? { recordId: row.about_record_id } : {}),
          contentHash: row.action_hash,
          reason: 'export_execution_interrupted',
          detail: { action_proposal_id: row.id },
        });
      });
    },

    async settleDocExportProposal(proposalId: string, receipt: DocExportExecutionReceipt) {
      return recordsApi.settleDocExportAction(proposalId, receipt as unknown as Record<string, unknown>);
    },
  };
}

/** In-memory canonical Inbox-Drop store for unit and HTTP tests without Postgres. */
export function createMemoryGDriveDropStore(): GDriveDropStore & {
  records: Map<string, StoredDropRecord>;
  proposals: ActionProposal[];
  killSwitchOn: boolean;
  approveProposal(proposalId: string): void;
  clear(): void;
} {
  const records = new Map<string, StoredDropRecord>();
  const byFileId = new Map<string, string>();
  const proposals: ActionProposal[] = [];

  const memStore = {
    records,
    proposals,
    killSwitchOn: false,
    approveProposal(proposalId: string) {
      const p = proposals.find((item) => item.id === proposalId);
      if (p) {
        p.state = 'approved';
        p.decided_at = new Date().toISOString();
      }
    },
    clear() {
      records.clear();
      byFileId.clear();
      proposals.length = 0;
      memStore.killSwitchOn = false;
    },

    async findExistingByGDriveFileId(gdriveFileId: string) {
      const id = byFileId.get(gdriveFileId);
      return id ? { record_id: id } : null;
    },

    async createDropRecord(input: CreateDropRecordInput) {
      const existingId = byFileId.get(input.gdrive_file_id);
      if (existingId) {
        const existing = records.get(existingId);
        if (existing) {
          return {
            record_id: existing.record_id,
            version_id: '',
            event_id: '',
            content_hash: '',
            title: existing.title,
            kind: 'note' as const,
            record_kind: 'capture' as const,
            source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
            gdrive_file_id: input.gdrive_file_id,
            drop_filename: input.drop_filename,
            created_at: existing.created_at,
            deduplicated: true,
          };
        }
      }
      const nowIso = input.now.toISOString();
      const recordId = uuidv7();
      const versionId = uuidv7();
      const eventId = uuidv7();
      const fields: { [key: string]: Json } = {
        title: input.title,
        record_kind: 'capture',
        source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
        gdrive_file_id: input.gdrive_file_id,
        drop_filename: input.drop_filename,
        ocr_text: input.ocr_text,
        extracted_hints: input.extracted_hints as unknown as Json,
      };
      const hash = contentHash(recordId, 'note', {
        fields,
        body: input.body,
        attachments: [],
        trashed: false,
      });
      const stored: StoredDropRecord = {
        record_id: recordId,
        kind: 'note',
        title: input.title,
        body: input.body,
        gdrive_file_id: input.gdrive_file_id,
        drop_filename: input.drop_filename,
        drop_mime_type: input.drop_mime_type,
        ocr_text: input.ocr_text,
        extracted_hints: input.extracted_hints,
        sensitivity: 'normal',
        has_encrypted_content: false,
        is_protected: false,
        created_at: nowIso,
      };
      records.set(recordId, stored);
      byFileId.set(input.gdrive_file_id, recordId);
      return {
        record_id: recordId,
        version_id: versionId,
        event_id: eventId,
        content_hash: hash,
        title: input.title,
        kind: 'note' as const,
        record_kind: 'capture' as const,
        source_channel: GDRIVE_DROP_SOURCE_CHANNEL,
        gdrive_file_id: input.gdrive_file_id,
        drop_filename: input.drop_filename,
        created_at: nowIso,
      };
    },

    async getDropRecord(recordId: string) {
      return records.get(recordId) ?? null;
    },

    async countSyncedRecords() {
      let lastAt: string | null = null;
      for (const r of records.values()) {
        if (!lastAt || r.created_at > lastAt) lastAt = r.created_at;
      }
      return { count: records.size, last_imported_at: lastAt };
    },

    async createDocExportProposal(input: ProposeDocExportInput) {
      const nowIso = input.now.toISOString();
      const expiresIso = new Date(input.now.getTime() + 24 * 60 * 60 * 1000).toISOString();
      const params: Record<string, unknown> = {
        source_record_id: input.source_record_id,
        title: input.title,
        format: input.format,
        folder: input.folder,
        file_name: input.file_name,
        markdown_body: input.markdown_body,
        ...(input.gdrive_source_file_id ? { gdrive_source_file_id: input.gdrive_source_file_id } : {}),
        ...(input.suggested_category ? { suggested_category: input.suggested_category } : {}),
      };
      const proposal: ActionProposal = {
        id: uuidv7(),
        action_type: 'doc.export_gdrive',
        params,
        action_hash: await actionHash('doc.export_gdrive', params),
        state: 'pending',
        origin: 'agent',
        on_behalf_of: null,
        rationale: input.rationale,
        expires_at: expiresIso,
        about_record_id: input.source_record_id,
        created_at: nowIso,
        decided_at: null,
        outcome: null,
        receipt: null,
        owner_note: null,
      };
      proposals.push(proposal);
      return proposal;
    },

    async getDocExportProposal(proposalId: string) {
      return proposals.find((p) => p.id === proposalId) ?? null;
    },

    async isKillSwitchOn() {
      return memStore.killSwitchOn;
    },

    async claimDocExportProposal(proposalId: string) {
      const p = proposals.find((item) => item.id === proposalId);
      if (!p || p.action_type !== 'doc.export_gdrive' || p.state !== 'approved' || p.outcome !== null) {
        return false;
      }
      if (p.receipt && (p.receipt as Record<string, unknown>).state === 'executing') {
        return false;
      }
      p.receipt = { state: 'executing', at: new Date().toISOString() };
      return true;
    },

    async releaseDocExportClaim(proposalId: string) {
      const p = proposals.find((item) => item.id === proposalId);
      if (p && p.outcome === null && p.receipt && (p.receipt as Record<string, unknown>).state === 'executing') {
        p.receipt = null;
      }
    },

    async settleDocExportProposal(proposalId: string, receipt: DocExportExecutionReceipt) {
      const p = proposals.find((item) => item.id === proposalId);
      if (!p || p.action_type !== 'doc.export_gdrive' || p.state !== 'approved' || p.outcome !== null) {
        return false;
      }
      p.outcome = 'committed';
      p.receipt = receipt as unknown as Record<string, unknown>;
      return true;
    },
  };

  return memStore;
}
