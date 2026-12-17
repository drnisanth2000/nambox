// On-demand Gmail IMAP attachment fetcher for approved `pdf.file` helper jobs.
// Streams raw attachment bytes in memory (never written to server disk), enforces a 25 MiB cap,
// and returns bytes ONLY if their SHA-256 matches the approved `attachment_hash`.
import { createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { MailLogin } from '../login/index.js';

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_SOURCE_BYTES = Math.ceil(MAX_ATTACHMENT_BYTES * 1.45) + 512 * 1024;
const ALL_MAIL = '[Gmail]/All Mail';
const SHA256_HEX = /^[0-9a-f]{64}$/i;

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Fetches a single attachment matching `attachmentHash` from Gmail IMAP for `gmailId`.
 * Returns `null` if the message or matching attachment cannot be found.
 */
export async function fetchGmailAttachment(opts: {
  login: MailLogin;
  gmailId: string;
  attachmentHash: string;
}): Promise<Buffer | null> {
  const targetHash = opts.attachmentHash.trim().toLowerCase();
  if (!SHA256_HEX.test(targetHash) || !opts.gmailId.trim()) {
    return null;
  }

  const client = new ImapFlow({ ...(await opts.login.imapOptions()), logger: false });
  // Prevent unhandled EventEmitter 'error' crashes if Gmail drops an idle socket.
  client.on('error', () => {});
  await client.connect();
  try {
    let allMail = ALL_MAIL;
    if (typeof client.list === 'function') {
      try {
        const boxes = await client.list();
        for (const box of boxes) {
          if (box.specialUse === '\\All' && box.path) {
            allMail = box.path;
            break;
          }
        }
      } catch {
        // Fall back to standard Gmail All Mail path if LIST is unavailable.
      }
    }

    const lock = await client.getMailboxLock(allMail, { readOnly: true });
    let rawSource: Buffer | null = null;
    try {
      const found = await client.search({ emailId: opts.gmailId }, { uid: true });
      if (found === false || !found || found.length === 0) return null;
      const uid = found[0]!;
      for await (const msg of client.fetch(String(uid), { uid: true, size: true, source: true }, { uid: true })) {
        if (typeof msg.size === 'number' && msg.size > MAX_SOURCE_BYTES) {
          throw new Error('Attachment message exceeds maximum allowed size');
        }
        if (msg.source) {
          if (msg.source.byteLength > MAX_SOURCE_BYTES) {
            throw new Error('Attachment message exceeds maximum allowed size');
          }
          rawSource = Buffer.from(msg.source);
          break;
        }
      }
    } finally {
      lock.release();
    }

    if (!rawSource) return null;
    const parsed = await simpleParser(rawSource);
    for (const att of parsed.attachments ?? []) {
      const bytes = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content);
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;
      if (sha256Hex(bytes) === targetHash) {
        return bytes;
      }
    }
    return null;
  } finally {
    await client.logout().catch(() => { client.close(); });
  }
}
