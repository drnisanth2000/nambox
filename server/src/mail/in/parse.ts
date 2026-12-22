// Turns one raw mail into what NamBox keeps. Attachments keep only name, size and type: the bytes
// stay in Gmail until a filing proposal is approved (design §3, §7).
import { createHash } from 'node:crypto';
import { simpleParser, type AddressObject } from 'mailparser';
import type { GmailCategory } from './client.js';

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
  /** Sender display name from the From header, when present (used by C1 patient gate). */
  fromName?: string;
  to: string[];
  /** ISO time the mail says it was sent, or null when it has none. */
  sentAt: string | null;
  text: string;
  attachments: AttachmentInfo[];
  /** True when the message contains a List-Unsubscribe header (fallback promotions signal). */
  listUnsubscribe?: boolean;
  /** Lowercased addresses from Delivered-To headers (fallback for recipient backfill on BCC mail). */
  deliveredTo?: string[];
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function addresses(value: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.flatMap((a) => a.value).map((a) => a.address?.toLowerCase() ?? '').filter(Boolean);
}

function firstSender(value: AddressObject | AddressObject[] | undefined): { from: string; fromName?: string } {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  for (const obj of list) {
    for (const entry of obj.value) {
      const addr = entry.address?.toLowerCase() ?? '';
      if (addr) {
        const name = entry.name?.trim();
        return name ? { from: addr, fromName: name } : { from: addr };
      }
    }
  }
  return { from: '' };
}

function extractDeliveredTo(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): string[] {
  const out = new Set<string>();
  for (const h of headerLines ?? []) {
    if (h.key.toLowerCase() !== 'delivered-to') continue;
    const raw = h.line.replace(/^delivered-to:\s*/i, '').trim();
    const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
    const candidate = (angle?.[1] ?? raw).trim().toLowerCase();
    if (candidate && /^[^\s<>@]+@[^\s<>@]+$/.test(candidate)) {
      out.add(candidate);
    }
  }
  return [...out];
}

/** Resolves Gmail tab category: IMAP X-GM-LABELS first, then List-Unsubscribe header fallback, else primary. */
export function resolveGmailCategory(
  imapCategory: GmailCategory | null | undefined,
  mail: Pick<ParsedMail, 'listUnsubscribe'>,
): GmailCategory {
  if (imapCategory) return imapCategory;
  if (mail.listUnsubscribe) return 'promotions';
  return 'primary';
}

export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  const mail = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  const { from, fromName } = firstSender(mail.from);
  const sentAt = mail.date && !Number.isNaN(mail.date.getTime()) ? mail.date.toISOString() : null;
  const subject = (mail.subject ?? '').trim();
  const text = (mail.text ?? '').trim();
  const attachments = mail.attachments.map((a) => ({
    name: a.filename ?? 'unnamed attachment',
    size: a.size,
    type: a.contentType || 'application/octet-stream',
  }));
  const hasListUnsubscribe = (mail.headerLines ?? []).some((h) => {
    if (h.key.toLowerCase() !== 'list-unsubscribe') return false;
    const value = h.line.replace(/^list-unsubscribe:\s*/i, '').trim();
    return value.length > 0;
  });
  const deliveredTo = extractDeliveredTo(mail.headerLines);
  // A mail with no Message-ID is recognised by its headers plus a digest of its content.
  const contentDigest = sha256(JSON.stringify({ text, attachments }));
  const rawMessageId = mail.messageId?.trim() || null;
  const id = rawMessageId || `no-message-id|${from}|${sentAt ?? ''}|${subject}|${contentDigest}`;
  return {
    messageKey: sha256(id.toLowerCase()),
    messageId: rawMessageId,
    subject,
    from,
    ...(fromName ? { fromName } : {}),
    to: [...addresses(mail.to), ...addresses(mail.cc)],
    sentAt,
    text,
    attachments,
    ...(hasListUnsubscribe ? { listUnsubscribe: true } : {}),
    ...(deliveredTo.length > 0 ? { deliveredTo } : {}),
  };
}
