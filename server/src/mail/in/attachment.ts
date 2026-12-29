// On-demand Gmail IMAP attachment fetcher for approved `pdf.file` helper jobs.
// Streams raw attachment bytes in memory (never written to server disk), enforces a 25 MiB cap
// BEFORE fetching message bodies, asserts read-only mailbox mode, and returns bytes ONLY if
// their SHA-256 matches the approved `attachment_hash`.
import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { MailLogin } from '../login/index.js';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES * 1.45) + 512 * 1024;
const ALL_MAIL = '[Gmail]/All Mail';
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const LOGOUT_TIMEOUT_MS = 3_000;

export class AttachmentTooLargeError extends Error {
  constructor(message = 'Attachment exceeds maximum allowed size') {
    super(message);
    this.name = 'AttachmentTooLargeError';
  }
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function safeLogout(client: ImapFlow): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.logout(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('IMAP logout timeout')), LOGOUT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    try { client.close(); } catch { /* ignore */ }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Fetches a single attachment matching `attachmentHash` from Gmail IMAP for `gmailId`.
 * Returns `null` if the message or matching attachment cannot be found.
 */
export async function fetchGmailAttachment(opts: {
  login: MailLogin;
  gmailId: string;
  attachmentHash?: string;
  attachmentName?: string;
  attachmentIndex?: number;
}): Promise<Buffer | null> {
  const rawHash = typeof opts.attachmentHash === 'string' ? opts.attachmentHash.trim().toLowerCase() : '';
  const targetHash = rawHash ? (SHA256_HEX.test(rawHash) ? rawHash : null) : undefined;
  const targetName = typeof opts.attachmentName === 'string' ? opts.attachmentName.trim().toLowerCase() : '';
  const targetIndex =
    typeof opts.attachmentIndex === 'number' && Number.isInteger(opts.attachmentIndex) && opts.attachmentIndex >= 0
      ? opts.attachmentIndex
      : undefined;
  const gmailId = opts.gmailId.trim();
  if (!gmailId || targetHash === null || (!targetHash && !targetName && targetIndex === undefined)) {
    return null;
  }

  const client = new ImapFlow({ ...(await opts.login.imapOptions()), logger: false });
  // Prevent unhandled EventEmitter 'error' crashes if Gmail drops an idle socket.
  client.on('error', () => {});
  let connected = false;
  try {
    await client.connect();
    connected = true;

    let allMail = ALL_MAIL;
    let trash = '[Gmail]/Trash';
    let spam = '[Gmail]/Spam';
    if (typeof client.list === 'function') {
      try {
        const boxes = await client.list();
        for (const box of boxes) {
          if (box.specialUse === '\\All' && box.path) allMail = box.path;
          if (box.specialUse === '\\Trash' && box.path) trash = box.path;
          if (box.specialUse === '\\Junk' && box.path) spam = box.path;
        }
      } catch {
        // Fall back to standard Gmail folder names if LIST is unavailable.
      }
    }

    let rawSource: Buffer | null = null;
    for (const folder of [allMail, trash, spam]) {
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        if (!client.mailbox || !client.mailbox.readOnly) {
          throw new Error('IMAP mailbox did not open in read-only mode');
        }
        const found = await client.search({ emailId: gmailId }, { uid: true });
        if (found === false || !found || found.length === 0) continue;
        const uid = found[0]!;

        // Step 1: check RFC822.SIZE BEFORE fetching the message body so oversized messages never OOM.
        const meta = await client.fetchOne(String(uid), { uid: true, size: true }, { uid: true });
        if (!meta) continue;
        if (typeof meta.size === 'number' && meta.size > MAX_SOURCE_BYTES) {
          throw new AttachmentTooLargeError('Attachment message exceeds maximum allowed size');
        }

        // Step 2: fetch bounded source.
        const full = await client.fetchOne(
          String(uid),
          { uid: true, source: { maxLength: MAX_SOURCE_BYTES + 1 } },
          { uid: true },
        );
        if (!full || !full.source) continue;
        if (full.source.byteLength > MAX_SOURCE_BYTES) {
          throw new AttachmentTooLargeError('Attachment message exceeds maximum allowed size');
        }
        rawSource = Buffer.isBuffer(full.source) ? full.source : Buffer.from(full.source);
        break;
      } finally {
        lock.release();
      }
    }
    if (!rawSource) return null;

    const parsed = await simpleParser(rawSource);
    const attachments = parsed.attachments ?? [];

    // Prefer exact index match first when provided, verifying hash/name against that exact attachment.
    if (targetIndex !== undefined && targetIndex < attachments.length) {
      const indexed = attachments[targetIndex]!;
      const bytes = Buffer.isBuffer(indexed.content) ? indexed.content : Buffer.from(indexed.content);
      if (bytes.byteLength <= MAX_ATTACHMENT_BYTES) {
        const indexedName = (indexed.filename ?? '').trim().toLowerCase();
        const hashOk = !targetHash || sha256Hex(bytes) === targetHash;
        const nameOk = !targetName || (indexedName !== '' && indexedName === targetName);
        if (hashOk && nameOk) {
          return bytes;
        }
      }
      // If an explicit index was requested without a hash and didn't match, fail closed rather than
      // returning a different duplicate-named attachment.
      if (!targetHash) return null;
    }

    for (const att of attachments) {
      const bytes = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content);
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;
      if (targetHash) {
        if (sha256Hex(bytes) === targetHash) {
          return bytes;
        }
      } else if (targetName) {
        const attName = (att.filename ?? '').trim().toLowerCase();
        if (attName && attName === targetName) {
          return bytes;
        }
      }
    }
    return null;
  } finally {
    if (connected) {
      await safeLogout(client);
    } else {
      try { client.close(); } catch { /* ignore */ }
    }
  }
}
