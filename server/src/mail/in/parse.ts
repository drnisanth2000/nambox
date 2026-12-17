// Turns one raw mail into what NamBox keeps. Attachments keep only name, size and type: the bytes
// stay in Gmail until a filing proposal is approved (design §3, §7).
import { createHash } from 'node:crypto';
import { simpleParser, type AddressObject } from 'mailparser';

export interface AttachmentInfo {
  name: string;
  size: number;
  type: string;
}

export interface ParsedMail {
  /** SHA-256 of the Message-ID: how a mail is recognised after a move or a renumbering. */
  messageKey: string;
  /** Original Message-ID header if present, used for reply threading (In-Reply-To / References). */
  messageId: string | null;
  subject: string;
  from: string;
  to: string[];
  /** ISO time the mail says it was sent, or null when it has none. */
  sentAt: string | null;
  text: string;
  attachments: AttachmentInfo[];
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function addresses(value: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.flatMap((a) => a.value).map((a) => a.address?.toLowerCase() ?? '').filter(Boolean);
}

export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const from = addresses(mail.from)[0] ?? '';
  const sentAt = mail.date && !Number.isNaN(mail.date.getTime()) ? mail.date.toISOString() : null;
  const subject = (mail.subject ?? '').trim();
  const text = (mail.text ?? '').trim();
  const attachments = mail.attachments.map((a) => ({
    name: a.filename ?? 'unnamed attachment',
    size: a.size,
    type: a.contentType || 'application/octet-stream',
  }));
  // A mail with no Message-ID is recognised by its headers plus a digest of its content.
  const contentDigest = sha256(JSON.stringify({ text, attachments }));
  const rawMessageId = mail.messageId?.trim() || null;
  const id = rawMessageId || `no-message-id|${from}|${sentAt ?? ''}|${subject}|${contentDigest}`;
  return {
    messageKey: sha256(id.toLowerCase()),
    messageId: rawMessageId,
    subject,
    from,
    to: [...addresses(mail.to), ...addresses(mail.cc)],
    sentAt,
    text,
    attachments,
  };
}
