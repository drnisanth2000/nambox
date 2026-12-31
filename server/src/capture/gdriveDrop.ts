// W2-D7 (V2-37, V2-25): Google Drive `Inbox-Drop` 24/7 cloud-first ingestion & OCR -> Doc proposal service.
// - Works 24/7 on the server even when the owner's laptop is closed (uses existing `drive.file` OAuth token).
// - Zero new external dependencies, zero new SQL tables: writes canonical `records` (`kind = 'capture'`,
//   `source_channel = 'gdrive_drop'`) + `record_versions` + `audit_events`.
// - Deduplicates by `fields.gdrive_file_id` across canonical records.
// - Extracts plain text directly for `.txt`/`.md`/`.csv`, PDF text via opt-in RAM-only `serverPdfUnlocker`
//   when enabled, or a clean filename/metadata stub for other binaries (<= 15 MiB hard cap).
// - Runs a deterministic zero-AI flyer/date/amount extractor (`extractDropHints`).
// - OCR -> Doc export (`proposeOcrDocExport`) ALWAYS creates an approval-gated §11 `doc.export_gdrive`
//   action proposal — zero silent uploads, zero AI calls in the approval path.
import type { Sql } from 'postgres';
import type { ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { type Json, sha256Canonical, uuidv7 } from '../db/canonical.js';
import { contentHash, createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  assertAllowedFilingPath,
  type CaCategory,
  type GDriveClient,
  type GDriveListedFile,
  MAX_GDRIVE_DROP_FILE_BYTES,
  sanitizePathSegment,
  type ServerPdfUnlocker,
} from '../filing/index.js';

export const INBOX_DROP_FOLDER_PATH = 'NamBox/Inbox-Drop' as const;
export const INBOX_DROP_EXPORT_FOLDER = 'NamBox/Inbox-Drop/Exports' as const;
export const GDRIVE_DROP_SOURCE_CHANNEL = 'gdrive_drop' as const;
export const MAX_DROP_OCR_TEXT_CHARS = 32_000;
export const DEFAULT_DROP_PAGE_SIZE = 50;

export class GDriveDropError extends Error {
  constructor(
    readonly status: 403 | 404 | 412 | 422 | 501,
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
  kind: 'capture';
  source_channel: typeof GDRIVE_DROP_SOURCE_CHANNEL;
  gdrive_file_id: string;
  drop_filename: string;
  created_at: string;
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
  now: Date;
}

export interface GDriveDropStore {
  findExistingByGDriveFileId(gdriveFileId: string): Promise<{ record_id: string } | null>;
  createDropRecord(input: CreateDropRecordInput): Promise<DropRecordReceipt>;
  getDropRecord(recordId: string): Promise<StoredDropRecord | null>;
  countSyncedRecords(): Promise<{ count: number; last_imported_at: string | null }>;
  createDocExportProposal(input: ProposeDocExportInput): Promise<ActionProposal>;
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

  // 1. ISO dates: YYYY-MM-DD
  for (const m of combined.matchAll(/\b(20\d{2}|19\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g)) {
    addDate(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  // 2. Indian DD/MM/YYYY or DD-MM-YYYY
  for (const m of combined.matchAll(/\b(0?[1-9]|[12]\d|3[01])[/-](0?[1-9]|1[0-2])[/-](20\d{2})\b/g)) {
    addDate(Number(m[3]), Number(m[2]), Number(m[1]));
  }
  // 3. DD Mon YYYY (e.g. 14 Apr 2026, 5 October 2026)
  for (const m of combined.matchAll(/\b(0?[1-9]|[12]\d|3[01])\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s*,?\s*(20\d{2})\b/gi)) {
    const mon = MONTH_MAP[m[2]!.toLowerCase()];
    if (mon) addDate(Number(m[3]), mon, Number(m[1]));
  }
  // 4. Mon DD, YYYY (e.g. April 14, 2026)
  for (const m of combined.matchAll(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(0?[1-9]|[12]\d|3[01])\s*,\s*(20\d{2})\b/gi)) {
    const mon = MONTH_MAP[m[1]!.toLowerCase()];
    if (mon) addDate(Number(m[3]), mon, Number(m[2]));
  }

  // Amounts in INR (exact integer paise)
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

  // Emails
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

  // URLs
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

  // Deterministic category & document type classification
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

export interface GDriveInboxDropServiceOptions {
  gdrive: GDriveClient;
  store: GDriveDropStore;
  isConnected: () => Promise<boolean>;
  folderPath?: string;
  serverPdfUnlocker?: ServerPdfUnlocker;
  allowServerPdfUnlock?: () => Promise<boolean>;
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
  private readonly onRecordChanged: ((recordId: string) => void) | undefined;
  private readonly onActionProposalCreated: (() => void) | undefined;
  private readonly now: () => Date;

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
    this.onRecordChanged = opts.onRecordChanged;
    this.onActionProposalCreated = opts.onActionProposalCreated;
    this.now = opts.now ?? (() => new Date());
  }

  async getStatus(): Promise<GDriveDropStatus> {
    const connected = await this.isConnectedFn().catch(() => false);
    const stats = await this.store.countSyncedRecords();
    const pdfEnabled = Boolean(
      this.serverPdfUnlocker && (await this.allowServerPdfUnlock?.().catch(() => false)),
    );
    return {
      connected,
      folder_path: this.folderPath,
      folder_id: connected ? this.lastFolderId : null,
      last_sync_at: this.lastSyncAt ?? stats.last_imported_at,
      last_sync_result: this.lastSyncResult,
      synced_count: stats.count,
      pdf_text_extraction_enabled: pdfEnabled,
    };
  }

  async syncNow(opts: { pageSize?: number } = {}): Promise<GDriveDropSyncResult> {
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
          } catch {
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
        imported += 1;
        records.push(receipt);
        this.onRecordChanged?.(receipt.record_id);
      } catch {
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
  }

  /**
   * OCR -> Doc export: creates an approval-gated §11 `doc.export_gdrive` ActionProposal.
   * Never uploads silently and never invokes AI during proposal/approval.
   */
  async proposeOcrDocExport(
    recordId: string,
    opts: { format?: DropDocExportFormat; folder?: string; title?: string } = {},
  ): Promise<{ proposal: ActionProposal; preview_markdown: string }> {
    const record = await this.store.getDropRecord(recordId);
    if (!record) {
      throw new ApiError(404, 'not_found', 'Inbox-Drop record not found');
    }
    const sens = record.sensitivity.toLowerCase();
    if (record.has_encrypted_content || sens === 'phi' || sens === 'vault') {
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
      now: this.now(),
    });
    this.onActionProposalCreated?.();
    return { proposal, preview_markdown: markdownBody };
  }
}

/**
 * Production Postgres store: writes directly to canonical `records` / `record_versions` + `audit_events`
 * under tenant RLS, and delegates §11 export proposals to `ServerApi.createActionProposal`.
 */
export function createDbGDriveDropStore(
  sql: Sql,
  tenantId: string,
  recordsApi: Pick<NamBoxApi, 'createActionProposal'>,
): GDriveDropStore {
  return {
    async findExistingByGDriveFileId(gdriveFileId: string) {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ id: string }[]>`
          SELECT r.id
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.kind = 'capture'
             AND v.fields->>'gdrive_file_id' = ${gdriveFileId}
           LIMIT 1`;
        return row ? { record_id: row.id } : null;
      });
    },

    async createDropRecord(input: CreateDropRecordInput) {
      const nowIso = input.now.toISOString();
      return withTenant(sql, tenantId, async (tx) => {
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
          kind: 'capture',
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
        const hash = contentHash(created.recordId, 'capture', content);
        return {
          record_id: created.recordId,
          version_id: created.versionId,
          event_id: created.eventId,
          content_hash: hash,
          title: input.title,
          kind: 'capture',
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
          created_at: Date;
        }[]>`
          SELECT r.id,
                 r.kind,
                 v.fields,
                 v.body,
                 v.sensitivity,
                 (v.fields_enc IS NOT NULL OR v.body_enc IS NOT NULL) AS has_enc,
                 r.created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.tenant_id = ${tenantId}
             AND r.id = ${recordId}
             AND r.deleted_at IS NULL
             AND v.erased_at IS NULL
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
             AND r.kind = 'capture'
             AND r.deleted_at IS NULL
             AND v.fields->>'source_channel' = ${GDRIVE_DROP_SOURCE_CHANNEL}`;
        return {
          count: row?.cnt ?? 0,
          last_imported_at: row?.last_at ? row.last_at.toISOString() : null,
        };
      });
    },

    async createDocExportProposal(input: ProposeDocExportInput) {
      const idemKey = `doc-export:${input.source_record_id}:${input.format}:${sha256Canonical({
        folder: input.folder,
        file_name: input.file_name,
        title: input.title,
      }).slice(0, 16)}`;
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
        idemKey,
      );
    },
  };
}

/** In-memory canonical Inbox-Drop store for unit and HTTP tests without Postgres. */
export function createMemoryGDriveDropStore(): GDriveDropStore & {
  records: Map<string, StoredDropRecord>;
  proposals: ActionProposal[];
  clear(): void;
} {
  const records = new Map<string, StoredDropRecord>();
  const byFileId = new Map<string, string>();
  const proposals: ActionProposal[] = [];

  return {
    records,
    proposals,
    clear() {
      records.clear();
      byFileId.clear();
      proposals.length = 0;
    },

    async findExistingByGDriveFileId(gdriveFileId: string) {
      const id = byFileId.get(gdriveFileId);
      return id ? { record_id: id } : null;
    },

    async createDropRecord(input: CreateDropRecordInput) {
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
      const hash = contentHash(recordId, 'capture', {
        fields,
        body: input.body,
        attachments: [],
        trashed: false,
      });
      const stored: StoredDropRecord = {
        record_id: recordId,
        kind: 'capture',
        title: input.title,
        body: input.body,
        gdrive_file_id: input.gdrive_file_id,
        drop_filename: input.drop_filename,
        drop_mime_type: input.drop_mime_type,
        ocr_text: input.ocr_text,
        extracted_hints: input.extracted_hints,
        sensitivity: 'normal',
        has_encrypted_content: false,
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
        kind: 'capture',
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
        action_hash: sha256Canonical({ action_type: 'doc.export_gdrive', params: params as Json }),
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
  };
}
