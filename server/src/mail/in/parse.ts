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
  /** First https:// URI from List-Unsubscribe header (RFC 2369 / RFC 8058). */
  listUnsubscribeUrl?: string;
  /** First mailto: URI from List-Unsubscribe header (RFC 2369). */
  listUnsubscribeMailto?: string;
  /** True when List-Unsubscribe-Post contains List-Unsubscribe=One-Click (RFC 8058). */
  listUnsubscribeOneClick?: boolean;
  /** Normalized List-Id header value when present. */
  listId?: string;
  /** Parsed Authentication-Results tokens (spf, dkim, dmarc). */
  authSpf?: string;
  authDkim?: string;
  authDmarc?: string;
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
  for (const h of headerLines ?? []) {
    if (h.key.toLowerCase() !== 'delivered-to') continue;
    const raw = h.line.replace(/^delivered-to:\s*/i, '').trim();
    const angle = raw.match(/<([^>\s]+@[^>\s]+)>/);
    const candidate = (angle?.[1] ?? raw).trim().toLowerCase();
    return candidate && /^[^\s<>@]+@[^\s<>@]+$/.test(candidate) ? [candidate] : [];
  }
  return [];
}

function headerValue(line: string, name: string): string {
  const idx = line.indexOf(':');
  if (idx < 0) return line.trim();
  if (line.slice(0, idx).trim().toLowerCase() !== name) return '';
  return line.slice(idx + 1).replace(/\r?\n[ \t]+/g, ' ').trim();
}

function stripRfc5322CommentsIterative(raw: string): string {
  let out = '';
  let depth = 0;
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      if (depth === 0) out += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inQuote || depth > 0)) {
      if (depth === 0) out += ch;
      escaped = true;
      continue;
    }
    if (depth === 0 && ch === '"') {
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === '(') {
        depth += 1;
        out += ' ';
        continue;
      }
      if (ch === ')' && depth > 0) {
        depth -= 1;
        out += ' ';
        continue;
      }
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function extractAuthResults(
  headerLines: ReadonlyArray<{ key: string; line: string }> | undefined,
): { authSpf?: string; authDkim?: string; authDmarc?: string } {
  // Major #5: Only parse the FIRST (topmost trusted MTA) Authentication-Results header,
  // and strip RFC 5322 (...) comments before matching spf=/dkim=/dmarc= tokens so
  // `arc=pass (i=1 dkim=pass); dkim=fail` or a forged second header cannot spoof auth_dkim.
  for (const h of headerLines ?? []) {
    if (h.key.toLowerCase() !== 'authentication-results') continue;
    const rawVal = headerValue(h.line, 'authentication-results');
    if (!rawVal) break;
    const val = stripRfc5322CommentsIterative(rawVal);
    const spfMatch = /(?:^|[;\s])spf=([a-z0-9_-]+)/i.exec(val);
    const dkimMatch = /(?:^|[;\s])dkim=([a-z0-9_-]+)/i.exec(val);
    const dmarcMatch = /(?:^|[;\s])dmarc=([a-z0-9_-]+)/i.exec(val);
    return {
      ...(spfMatch?.[1] ? { authSpf: spfMatch[1].toLowerCase() } : {}),
      ...(dkimMatch?.[1] ? { authDkim: dkimMatch[1].toLowerCase() } : {}),
      ...(dmarcMatch?.[1] ? { authDmarc: dmarcMatch[1].toLowerCase() } : {}),
    };
  }
  return {};
}

function extractListHeaders(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): {
  listUnsubscribe: boolean;
  listUnsubscribeUrl?: string;
  listUnsubscribeMailto?: string;
  listUnsubscribeOneClick: boolean;
  listId?: string;
} {
  let listUnsubscribe = false;
  let listUnsubscribeUrl: string | undefined;
  let listUnsubscribeMailto: string | undefined;
  let listUnsubscribeOneClick = false;
  let listId: string | undefined;

  for (const h of headerLines ?? []) {
    const key = h.key.toLowerCase();
    if (key === 'list-unsubscribe') {
      const val = headerValue(h.line, 'list-unsubscribe');
      if (!val) continue;
      listUnsubscribe = true;
      const matches = val.matchAll(/<([^<>]+)>/g);
      for (const m of matches) {
        const uri = m[1]?.trim();
        if (!uri) continue;
        if (!listUnsubscribeUrl && /^https:\/\//i.test(uri)) {
          listUnsubscribeUrl = uri;
        } else if (!listUnsubscribeMailto && /^mailto:/i.test(uri)) {
          listUnsubscribeMailto = uri;
        }
      }
    } else if (key === 'list-unsubscribe-post') {
      const val = headerValue(h.line, 'list-unsubscribe-post');
      if (/list-unsubscribe\s*=\s*one-click/i.test(val)) {
        listUnsubscribeOneClick = true;
      }
    } else if (key === 'list-id' && !listId) {
      const val = headerValue(h.line, 'list-id');
      if (val) {
        const angled = /<([^<>]+)>/.exec(val);
        const normalized = (angled ? angled[1]! : val).trim().toLowerCase();
        if (normalized) listId = normalized;
      }
    }
  }

  return {
    listUnsubscribe,
    ...(listUnsubscribeUrl ? { listUnsubscribeUrl } : {}),
    ...(listUnsubscribeMailto ? { listUnsubscribeMailto } : {}),
    listUnsubscribeOneClick,
    ...(listId ? { listId } : {}),
  };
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
  const listHeaders = extractListHeaders(mail.headerLines);
  const authResults = extractAuthResults(mail.headerLines);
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
    ...(listHeaders.listUnsubscribe ? { listUnsubscribe: true } : {}),
    ...(listHeaders.listUnsubscribeUrl ? { listUnsubscribeUrl: listHeaders.listUnsubscribeUrl } : {}),
    ...(listHeaders.listUnsubscribeMailto ? { listUnsubscribeMailto: listHeaders.listUnsubscribeMailto } : {}),
    ...(listHeaders.listUnsubscribeOneClick ? { listUnsubscribeOneClick: true } : {}),
    ...(listHeaders.listId ? { listId: listHeaders.listId } : {}),
    ...authResults,
    ...(deliveredTo.length > 0 ? { deliveredTo } : {}),
  };
}
