// B4, sending approved mail over SMTP (design §6) and checking Gmail's Sent folder for the copy.
// Nothing sends without an approved proposal, and NamBox never silently falls back from a missing
// send-as address to the personal address: approval refuses until send-as is set up or the owner
// switches the reply explicitly (which builds a new proposal with a new action hash).
import { createHash, randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import type { ActionProposal, NamBoxApi, RecordView } from '../../../../web/src/api/contract.js';
import type { MailLogin } from '../login/index.js';

export interface OutgoingAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

export interface OutgoingMessage {
  messageId?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutgoingAttachment[];
}

export interface SentCopy {
  folder: string;
  uid: number;
  uidValidity: string;
  gmailId: string | null;
  messageId: string;
  messageKey: string;
}

/** A send failure in words safe to keep in receipts and audit logs: never mail text or secrets. */
export class SmtpRefused extends Error {
  constructor(readonly code: 'send_as_unverified' | 'refused' | 'unreachable') {
    super(
      code === 'send_as_unverified'
        ? 'this address is not set up as a send-as in Gmail'
        : code === 'unreachable'
          ? 'Gmail SMTP could not be reached'
          : 'Gmail refused to send the mail',
    );
    this.name = 'SmtpRefused';
  }
}

export interface MailSender {
  isSendAsVerified(address: string): boolean | Promise<boolean>;
  send(message: OutgoingMessage): Promise<{ messageId: string; accepted?: string[]; rejected?: string[] }>;
  findSentCopy(messageId: string): Promise<SentCopy | null>;
}

export const SENT_FOLDER = '[Gmail]/Sent Mail';

export const messageKeyOf = (messageId: string): string =>
  createHash('sha256').update(messageId.trim().toLowerCase(), 'utf8').digest('hex');

export interface GmailSenderOptions {
  login: MailLogin;
  verifiedSendAs: Iterable<string> | (() => Iterable<string> | Promise<Iterable<string>>);
  sentFolder?: string;
  /** How long to wait/retry for Gmail to index the sent copy in Sent Mail. */
  sentLookupAttempts?: number;
  sentLookupDelayMs?: number;
}

const SAFE_MSG_ID = /^<[^\s<>@]+@[^\s<>@]+>$/;
const UNSAFE_HEADER = /[\r\n\u0000-\u001f\u007f]/;

export function sanitizeHeaderText(raw: string): string {
  return raw.replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim();
}

export function sanitizeMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_MSG_ID.test(trimmed) ? trimmed : undefined;
}

function extractBareAddress(raw: string): string {
  const trimmed = raw.trim();
  const angled = /<([^<>]+)>\s*$/.exec(trimmed);
  return (angled ? angled[1]! : trimmed).trim();
}

/** Real SMTP sender over nodemailer, paired with read-only Sent folder confirmation over IMAP. */
export function createGmailSender(o: GmailSenderOptions): MailSender {
  const staticVerified = typeof o.verifiedSendAs === 'function'
    ? null
    : new Set([...o.verifiedSendAs].map((a) => a.trim().toLowerCase()).filter(Boolean));
  const configuredSentFolder = o.sentFolder;
  const attempts = o.sentLookupAttempts ?? 3;
  const delayMs = o.sentLookupDelayMs ?? 500;
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 100) {
    throw new RangeError('sentLookupAttempts must be an integer between 1 and 100');
  }
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 60_000) {
    throw new RangeError('sentLookupDelayMs must be a finite number between 0 and 60000');
  }

  const checkVerified = (address: string): boolean | Promise<boolean> => {
    if (UNSAFE_HEADER.test(address) || address !== address.trim()) return false;
    const normalized = address.toLowerCase();
    if (staticVerified) return staticVerified.has(normalized);
    const dynamic = (o.verifiedSendAs as () => Iterable<string> | Promise<Iterable<string>>)();
    if (dynamic && typeof (dynamic as Promise<Iterable<string>>).then === 'function') {
      return (dynamic as Promise<Iterable<string>>).then((list) =>
        new Set([...list].map((a) => a.trim().toLowerCase()).filter(Boolean)).has(normalized),
      );
    }
    return new Set([...(dynamic as Iterable<string>)].map((a) => a.trim().toLowerCase()).filter(Boolean)).has(normalized);
  };

  return {
    isSendAsVerified(address: string): boolean | Promise<boolean> {
      return checkVerified(address);
    },

    async send(message: OutgoingMessage): Promise<{ messageId: string; accepted?: string[]; rejected?: string[] }> {
      if (!(await checkVerified(message.from))) {
        throw new SmtpRefused('send_as_unverified');
      }
      if (UNSAFE_HEADER.test(message.subject)) {
        throw new SmtpRefused('refused');
      }
      if (!o.login.smtpOptions) {
        throw new SmtpRefused('unreachable');
      }
      const smtp = await o.login.smtpOptions();
      const messageId = sanitizeMessageId(message.messageId) ?? `<${randomUUID()}@nambox.local>`;
      const inReplyTo = sanitizeMessageId(message.inReplyTo);
      const references = (message.references ?? [])
        .map((r) => sanitizeMessageId(r))
        .filter((r): r is string => r !== undefined);
      const transporter = nodemailer.createTransport({ ...smtp, logger: false, debug: false });
      try {
        const info = await transporter.sendMail({
          from: message.from.trim(),
          to: message.to,
          ...(message.cc && message.cc.length > 0 ? { cc: message.cc } : {}),
          subject: message.subject,
          text: message.text,
          messageId,
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(references.length > 0 ? { references } : {}),
          ...(message.attachments && message.attachments.length > 0 ? { attachments: message.attachments } : {}),
        });
        const toAddrList = (list: unknown): string[] =>
          Array.isArray(list)
            ? list.map((item) => (typeof item === 'string' ? item : String((item as { address?: unknown })?.address ?? ''))).filter(Boolean)
            : [];
        const accepted = toAddrList(info.accepted);
        const rejected = toAddrList(info.rejected);
        if (rejected.length > 0 && accepted.length === 0) {
          throw new SmtpRefused('refused');
        }
        return {
          messageId: info.messageId || messageId,
          ...(accepted.length > 0 ? { accepted } : {}),
          ...(rejected.length > 0 ? { rejected } : {}),
        };
      } catch (error) {
        if (error instanceof SmtpRefused) throw error;
        const code = (error as { code?: string }).code;
        throw new SmtpRefused(
          code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND' ? 'unreachable' : 'refused',
        );
      } finally {
        transporter.close();
      }
    },

    async findSentCopy(messageId: string): Promise<SentCopy | null> {
      const client = new ImapFlow({ ...(await o.login.imapOptions()), logger: false });
      client.on('error', () => {});
      await client.connect();
      try {
        let sentFolder = configuredSentFolder ?? SENT_FOLDER;
        if (!configuredSentFolder && typeof client.list === 'function') {
          try {
            const boxes = await client.list();
            const foundBox = boxes.find((b) => b.specialUse === '\\Sent' && b.path);
            if (foundBox?.path) sentFolder = foundBox.path;
          } catch {
            // Fall back to standard Gmail Sent Mail path if LIST is unavailable.
          }
        }
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const lock = await client.getMailboxLock(sentFolder, { readOnly: true });
          try {
            const box = client.mailbox;
            const found = await client.search({ header: { 'message-id': messageId } }, { uid: true });
            if (!found) {
              throw new Error('IMAP SEARCH rejected while checking Gmail Sent Mail');
            }
            const uid = found[0];
            if (uid !== undefined && box) {
              let gmailId: string | null = null;
              for await (const m of client.fetch(String(uid), { uid: true, emailId: true }, { uid: true })) {
                gmailId = m.emailId ?? null;
              }
              return {
                folder: sentFolder,
                uid,
                uidValidity: box.uidValidity.toString(),
                gmailId,
                messageId,
                messageKey: messageKeyOf(messageId),
              };
            }
          } finally {
            lock.release();
          }
          if (attempt + 1 < attempts) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
        return null;
      } finally {
        await client.logout().catch(() => client.close());
      }
    },
  };
}

/** Picks the address the mail was sent to (or the personal address only if none was recorded). */
export function replyFromAddress(
  toAddresses: unknown,
  personalAddress: string,
  ownedAddresses?: Iterable<string>,
): string {
  const list = Array.isArray(toAddresses)
    ? toAddresses
        .filter((a): a is string => typeof a === 'string' && a.trim() !== '')
        .map(extractBareAddress)
        .filter(Boolean)
    : [];
  if (ownedAddresses) {
    const owned = new Set([...ownedAddresses].map((a) => extractBareAddress(a).toLowerCase()));
    const match = list.find((a) => owned.has(a.toLowerCase()));
    return match ?? extractBareAddress(personalAddress);
  }
  return list[0] ?? extractBareAddress(personalAddress);
}

export function replySubject(originalSubject: string): string {
  const trimmed = sanitizeHeaderText(originalSubject);
  if (!trimmed) return 'Re: (no subject)';
  return /^re:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

export function forwardSubject(originalSubject: string): string {
  const trimmed = sanitizeHeaderText(originalSubject);
  if (!trimmed) return 'Fwd: (no subject)';
  return /^fwd?:/i.test(trimmed) ? trimmed : `Fwd: ${trimmed}`;
}

export interface ProposeReplyOptions {
  mail: RecordView;
  body: string;
  personalAddress: string;
  ownedAddresses?: Iterable<string>;
  subject?: string;
  to?: string[];
  cc?: string[];
  rationale: string;
  idempotencyKey: string;
}

/** Builds a reply proposal from the address the answered mail was sent to. */
export function proposeReply(api: NamBoxApi, o: ProposeReplyOptions): Promise<ActionProposal> {
  const fields = o.mail.current.fields;
  const fromAddress = replyFromAddress(fields.to, o.personalAddress, o.ownedAddresses);
  const sender = typeof fields.sender === 'string' ? fields.sender : '';
  const to = o.to ?? (sender ? [sender] : []);
  const title = typeof fields.title === 'string' ? fields.title : '';
  const subject = o.subject ?? replySubject(title);
  return api.createActionProposal(
    'mail.reply',
    {
      mail_id: o.mail.id,
      from_address: fromAddress,
      to,
      ...(o.cc && o.cc.length > 0 ? { cc: o.cc } : {}),
      subject,
      body: o.body,
    },
    o.rationale,
    o.mail.id,
    o.idempotencyKey,
  );
}

export interface SwitchReplyFromOptions {
  proposal: ActionProposal;
  fromAddress: string;
  rationale?: string;
  idempotencyKey: string;
}

/**
 * Switches an outgoing mail proposal to an explicit `from_address` (such as the personal address),
 * producing a new proposal with a new `action_hash` so the owner approves what really leaves.
 */
export function switchReplyFromAddress(api: NamBoxApi, o: SwitchReplyFromOptions): Promise<ActionProposal> {
  const { proposal, fromAddress, idempotencyKey } = o;
  if (
    proposal.action_type !== 'mail.reply'
    && proposal.action_type !== 'mail.new'
    && proposal.action_type !== 'mail.forward'
    && proposal.action_type !== 'mail.save_draft'
  ) {
    throw new Error(`cannot switch from_address on ${proposal.action_type}`);
  }
  const nextParams = { ...proposal.params, from_address: fromAddress };
  return api.createActionProposal(
    proposal.action_type,
    nextParams as never,
    o.rationale ?? proposal.rationale,
    proposal.about_record_id,
    idempotencyKey,
  );
}
