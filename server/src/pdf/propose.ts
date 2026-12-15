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
  fetchAttachment(location: GmailLocation, attachmentName: string): Promise<Buffer>;
}

/** Reads one attachment from Gmail read-only (`EXAMINE`) without persisting the message or bytes. */
export function createGmailAttachmentFetcher(client: MailClient): AttachmentFetcher {
  return {
    async fetchAttachment(location: GmailLocation, attachmentName: string): Promise<Buffer> {
      const folder = await client.openReadOnly(location.folder);
      try {
        if (folder.state.uidValidity !== location.uid_validity) {
          throw new Error('folder UIDVALIDITY changed before PDF fetch');
        }
        for await (const fetched of folder.fetch([location.uid])) {
          const parsed = await simpleParser(fetched.source);
          const match = parsed.attachments.find(
            (att) => (att.filename ?? '').trim().toLowerCase() === attachmentName.trim().toLowerCase(),
          ) ?? parsed.attachments.find((att) => /pdf/i.test(att.contentType));
          if (!match) {
            throw new Error(`PDF attachment not found: ${attachmentName}`);
          }
          return Buffer.from(match.content);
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
    .map((a) => ({
      name: typeof a.name === 'string' ? a.name : 'attachment.pdf',
      size: typeof a.size === 'number' ? a.size : 0,
      type: typeof a.type === 'string' ? a.type : 'application/octet-stream',
    }))
    .filter((a) => a.type.toLowerCase() === 'application/pdf' || a.name.toLowerCase().endsWith('.pdf'));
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

export interface ProposePdfOptions {
  api: NamBoxApi;
  mail: RecordView;
  fetcher: AttachmentFetcher;
  rules: readonly PdfFilingRule[];
  defaultFolder: string;
  idempotencyKeyPrefix: string;
}

export interface ProposedPdfCard {
  proposal: ActionProposal;
  parsed: PdfParseResult;
}

export async function proposePdfFiling(o: ProposePdfOptions): Promise<ProposedPdfCard[]> {
  const pdfs = pdfAttachmentsOf(o.mail);
  if (pdfs.length === 0) return [];
  const location = gmailLocationOf(o.mail);
  if (!location) {
    throw new Error('mail record has no Gmail location for PDF attachment fetch');
  }

  const sender = typeof o.mail.current.fields.sender === 'string' ? o.mail.current.fields.sender : '';
  const subject = typeof o.mail.current.fields.title === 'string' ? o.mail.current.fields.title : '';
  const created: ProposedPdfCard[] = [];

  for (const [index, att] of pdfs.entries()) {
    const { folder, matchedRule } = pickPdfFolder(
      { sender, subject, attachmentName: att.name },
      o.rules,
      o.defaultFolder,
    );

    let bytes: Buffer | null = await o.fetcher.fetchAttachment(location, att.name);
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
        file_name: parsed.passwordProtected ? null : parsed.fileName,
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
