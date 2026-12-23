// PDF filing proposal builder (D3, design §7).
// Fetches PDF bytes from Gmail read-only for the single parse, builds a `pdf.file` action
// proposal on the server, and discards the raw bytes immediately (never stored in Postgres or disk).
import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';
import type { ActionProposal, NamBoxApi, RecordView } from '../../../web/src/api/contract.js';
import type { MailClient } from '../mail/in/client.js';
import { parsePdfBytes, type PdfParseResult } from './parse.js';
import { pickPdfFolder, type PdfFilingRule } from './rules.js';

export interface GmailLocation {
  folder: string;
  uid: number;
  uid_validity: string;
}

export interface AttachmentMeta {
  name: string;
  size: number;
  type: string;
}

export interface AttachmentFetcher {
  fetchAttachment(location: GmailLocation, attachmentName: string, occurrenceIndex?: number): Promise<Buffer>;
}

const DEFAULT_MAX_MAIL_BYTES = 35 * 1024 * 1024;
const UNNAMED_ATTACHMENT = 'unnamed attachment';
const CLINICAL_PDF_SIGNAL_RE = /\b(?:uhid|mrn|abha|patient\s+name|patient\s+id|discharge\s+summary|diagnosis|prescription|pathology\s+report|clinical\s+history|blood\s+group|hemoglobin|hba1c|biopsy)\b/i;

function sanitizeAttachmentName(raw: unknown): string {
  if (typeof raw !== 'string') return UNNAMED_ATTACHMENT;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\./g, '')
    .trim();
  return cleaned || UNNAMED_ATTACHMENT;
}

function isPdfAttachment(contentType: string | undefined, filename: string | undefined): boolean {
  const ct = (contentType ?? '').toLowerCase();
  const name = (filename ?? '').trim().toLowerCase();
  return ct === 'application/pdf' || name.endsWith('.pdf');
}

/** Reads one PDF attachment from Gmail read-only (`EXAMINE`) without persisting the message or bytes. */
export function createGmailAttachmentFetcher(
  client: MailClient,
  options: { maxMailBytes?: number } = {},
): AttachmentFetcher {
  const maxMailBytes = options.maxMailBytes ?? DEFAULT_MAX_MAIL_BYTES;
  return {
    async fetchAttachment(location: GmailLocation, attachmentName: string, occurrenceIndex = 0): Promise<Buffer> {
      const folder = await client.openReadOnly(location.folder);
      try {
        if (folder.state.uidValidity !== location.uid_validity) {
          throw new Error('folder UIDVALIDITY changed before PDF fetch');
        }
        for await (const fetched of folder.fetch([location.uid])) {
          let parsed: Awaited<ReturnType<typeof simpleParser>> | null = null;
          try {
            if (fetched.source.length > maxMailBytes) {
              throw new Error(`Mail source exceeds maximum allowed size (${maxMailBytes} bytes)`);
            }
            parsed = await simpleParser(fetched.source);
            const wanted = sanitizeAttachmentName(attachmentName).toLowerCase();
            const pdfs = parsed.attachments.filter((att) => isPdfAttachment(att.contentType, att.filename));
            const matches = pdfs.filter(
              (att) => sanitizeAttachmentName(att.filename).toLowerCase() === wanted
                || (att.filename ?? '').trim().toLowerCase() === wanted,
            );
            const match = matches[occurrenceIndex];
            if (!match) {
              throw new Error(`PDF attachment not found: ${attachmentName}`);
            }
            return Buffer.from(match.content);
          } finally {
            // Wipe raw mail source and parsed attachment buffers immediately (V2-25).
            if (parsed) {
              for (const att of parsed.attachments) {
                if (att.content instanceof Uint8Array) {
                  att.content.fill(0);
                }
              }
            }
            if (fetched.source instanceof Uint8Array) {
              fetched.source.fill(0);
            }
          }
        }
        throw new Error(`Mail UID ${location.uid} not found in ${location.folder}`);
      } finally {
        await folder.close();
      }
    },
  };
}

function pdfAttachmentsOf(mail: RecordView): AttachmentMeta[] {
  const raw = mail.current.fields.attachments;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === 'object')
    .filter((a) => {
      const rawType = typeof a.type === 'string' ? a.type : 'application/octet-stream';
      const rawName = typeof a.name === 'string' ? a.name : '';
      return isPdfAttachment(rawType, rawName);
    })
    .map((a) => ({
      name: sanitizeAttachmentName(a.name),
      size: typeof a.size === 'number' ? a.size : 0,
      type: typeof a.type === 'string' ? a.type : 'application/octet-stream',
    }));
}

function gmailLocationOf(mail: RecordView): GmailLocation | null {
  const g = mail.current.fields.gmail;
  if (!g || typeof g !== 'object') return null;
  const o = g as Record<string, unknown>;
  if (typeof o.folder !== 'string' || typeof o.uid !== 'number' || typeof o.uid_validity !== 'string') {
    return null;
  }
  return { folder: o.folder, uid: o.uid, uid_validity: o.uid_validity };
}

function mailFallbackDateOf(mail: RecordView): string {
  const candidates = [
    mail.current.fields.sent_at,
    mail.current.fields.date,
    mail.current.fields.received_at,
    mail.current.created_at,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const iso = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
    if (iso) return iso[1]!;
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export interface ProposePdfOptions {
  api: NamBoxApi;
  mail: RecordView;
  fetcher: AttachmentFetcher;
  rules: readonly PdfFilingRule[];
  defaultFolder: string;
  idempotencyKeyPrefix: string;
  /** Optional clinical classifier hook; returns 'ordinary' only when safe for plaintext proposals. */
  classifyPdfText?: (text: string) => Promise<'ordinary' | 'patient' | 'unsure'>;
}

export interface ProposedPdfCard {
  proposal: ActionProposal;
  parsed: PdfParseResult;
}

export async function proposePdfFiling(o: ProposePdfOptions): Promise<ProposedPdfCard[]> {
  // Fail closed on patient/held/PHI mail: never extract plaintext PDF content into plaintext proposals.
  if (typeof o.mail.current.fields.held === 'string' || o.mail.current.fields.sensitivity === 'phi') {
    return [];
  }

  const pdfs = pdfAttachmentsOf(o.mail);
  if (pdfs.length === 0) return [];
  const location = gmailLocationOf(o.mail);
  if (!location) {
    throw new Error('mail record has no Gmail location for PDF attachment fetch');
  }

  const sender = typeof o.mail.current.fields.sender === 'string' ? o.mail.current.fields.sender : '';
  const subject = typeof o.mail.current.fields.title === 'string' ? o.mail.current.fields.title : '';
  const fallbackDate = mailFallbackDateOf(o.mail);
  const seenNames = new Map<string, number>();
  const created: ProposedPdfCard[] = [];

  for (const [index, att] of pdfs.entries()) {
    const key = att.name.toLowerCase();
    const occurrence = seenNames.get(key) ?? 0;
    seenNames.set(key, occurrence + 1);

    const { folder, matchedRule } = pickPdfFolder(
      { sender, subject, attachmentName: att.name },
      o.rules,
      o.defaultFolder,
    );

    let bytes: Buffer | null = await o.fetcher.fetchAttachment(location, att.name, occurrence);
    let attachmentHash: string;
    let parsed: PdfParseResult;
    try {
      attachmentHash = createHash('sha256').update(bytes).digest('hex');
      parsed = await parsePdfBytes(bytes, att.name);
    } finally {
      // Wipe and release the raw PDF bytes immediately after parsing.
      bytes.fill(0);
      bytes = null;
    }

    // Fail closed if extracted PDF text looks clinical/PHI: never put patient content in plaintext proposals.
    if (!parsed.passwordProtected) {
      if (CLINICAL_PDF_SIGNAL_RE.test(parsed.text)) continue;
      if (o.classifyPdfText) {
        const verdict = await o.classifyPdfText(parsed.text).catch(() => 'unsure' as const);
        if (verdict !== 'ordinary') continue;
      }
    }

    const resolvedFileName = parsed.passwordProtected
      ? null
      : (parsed.fileName ?? `${fallbackDate}_${parsed.contentName}.pdf`);

    const rationale = parsed.passwordProtected
      ? `Password-protected PDF (${att.name}): date set after unlock${matchedRule ? ` (rule: ${matchedRule})` : ''}.`
      : `File ${att.name}: ${parsed.summary}${matchedRule ? ` (rule: ${matchedRule})` : ''}`;

    const proposal = await o.api.createActionProposal(
      'pdf.file',
      {
        mail_id: o.mail.id,
        attachment_name: att.name,
        attachment_hash: attachmentHash,
        folder,
        naming: 'iso_date_content',
        file_name: resolvedFileName,
        password_protected: parsed.passwordProtected,
      },
      rationale,
      o.mail.id,
      `${o.idempotencyKeyPrefix}-${index + 1}`,
    );

    created.push({ proposal, parsed });
  }

  return created;
}
