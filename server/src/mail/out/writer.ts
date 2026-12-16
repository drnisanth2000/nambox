// B3, the one place NamBox changes Gmail. Only the action runner calls it, and only for an action the
// owner approved (AGENTS rule 3). Mail is found by Gmail's own id (X-GM-MSGID), the same in every
// folder, so a move since import does not matter.
import { ImapFlow } from 'imapflow';
import type { MailLogin } from '../login/index.js';

export type GmailChange =
  | { kind: 'archive' }
  | { kind: 'label_add'; label: string }
  | { kind: 'label_remove'; label: string }
  | { kind: 'mark_read' }
  | { kind: 'mark_unread' }
  | { kind: 'trash' }
  | { kind: 'untrash'; to?: string }
  | { kind: 'delete_forever' };

/** A refusal from Gmail, in words safe to keep: never the mail's content. */
export class GmailRefused extends Error {
  constructor(readonly code: 'not_found' | 'refused' | 'unreachable') {
    super(code === 'not_found' ? 'the mail is no longer in Gmail'
      : code === 'unreachable' ? 'Gmail could not be reached' : 'Gmail refused the change');
    this.name = 'GmailRefused';
  }
}

export interface GmailWriter {
  apply(gmailId: string, change: GmailChange): Promise<void>;
}

const ALL_MAIL = '[Gmail]/All Mail';
const TRASH = '[Gmail]/Trash';

/** Exported for unit tests; use connectGmailWriter. */
export function wrapGmailWriter(client: ImapFlow): GmailWriter & { logout(): Promise<void> } {
  let specialFolders: { allMail: string; trash: string } | null = null;
  const resolveFolders = async () => {
    if (specialFolders) return specialFolders;
    let allMail = ALL_MAIL;
    let trash = TRASH;
    if (typeof client.list === 'function') {
      try {
        const boxes = await client.list();
        for (const box of boxes) {
          if (box.specialUse === '\\All' && box.path) allMail = box.path;
          if (box.specialUse === '\\Trash' && box.path) trash = box.path;
        }
      } catch {
        // Fall back to standard Gmail folder names if LIST is unavailable.
      }
    }
    specialFolders = { allMail, trash };
    return specialFolders;
  };
  return {
    apply: (id, change) => applyWith(client, id, change, resolveFolders),
    logout: () => client.logout(),
  };
}

/** The real writer: its own connection, folders opened for writing. */
export async function connectGmailWriter(login: MailLogin): Promise<GmailWriter & { logout(): Promise<void> }> {
  const client = new ImapFlow({ ...(await login.imapOptions()), logger: false });
  // Prevent unhandled EventEmitter 'error' crashes when Gmail drops an idle socket.
  client.on('error', () => {});
  await client.connect();
  return wrapGmailWriter(client);
}

async function inFolder<T>(client: ImapFlow, folder: string, gmailId: string,
  work: (uid: number) => Promise<T>): Promise<T | undefined> {
  const lock = await client.getMailboxLock(folder);
  try {
    const found = await client.search({ emailId: gmailId }, { uid: true });
    if (!found) throw new GmailRefused('refused');
    const uid = found[0];
    return uid === undefined ? undefined : await work(uid);
  } finally {
    lock.release();
  }
}

async function applyWith(
  client: ImapFlow,
  gmailId: string,
  change: GmailChange,
  resolveFolders: () => Promise<{ allMail: string; trash: string }>,
): Promise<void> {
  const opts = { uid: true } as const;
  const labels = { uid: true, useLabels: true } as const;
  try {
    const { allMail, trash } = await resolveFolders();
    let done: boolean | undefined;
    switch (change.kind) {
      case 'archive':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Inbox'], labels));
        break;
      case 'label_add':
        if (change.label.trim().startsWith('\\')) throw new GmailRefused('refused');
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsAdd(uid, [change.label], labels));
        break;
      case 'label_remove':
        if (change.label.trim().startsWith('\\')) throw new GmailRefused('refused');
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, [change.label], labels));
        break;
      case 'mark_read':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsAdd(uid, ['\\Seen'], opts));
        if (done === undefined) {
          done = await inFolder(client, trash, gmailId, (uid) => client.messageFlagsAdd(uid, ['\\Seen'], opts));
        }
        break;
      case 'mark_unread':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Seen'], opts));
        if (done === undefined) {
          done = await inFolder(client, trash, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Seen'], opts));
        }
        break;
      case 'trash':
        done = await inFolder(client, allMail, gmailId, async (uid) => !!(await client.messageMove(uid, trash, opts)));
        if (done === undefined) {
          // Idempotent: Gmail excludes Trash from All Mail, so check if it is already in Trash.
          done = await inFolder(client, trash, gmailId, async () => true);
        }
        break;
      case 'untrash': {
        const dest = change.to === '[Gmail]/All Mail' ? allMail : (change.to ?? 'INBOX');
        done = await inFolder(client, trash, gmailId, async (uid) => !!(await client.messageMove(uid, dest, opts)));
        if (done === undefined) {
          // Idempotent retry: if a previous attempt already restored the mail before receipt save, succeed.
          done = await inFolder(client, dest, gmailId, async () => true);
        }
        break;
      }
      case 'delete_forever': {
        // Into Trash first if it is not there, then deleted from Trash: Gmail's own way to delete for good.
        const moved = await inFolder(client, allMail, gmailId, async (uid) => !!(await client.messageMove(uid, trash, opts)));
        if (moved === false) throw new GmailRefused('refused');
        done = await inFolder(client, trash, gmailId, (uid) => client.messageDelete(uid, opts));
        if (done === undefined) {
          // Re-check All Mail to guard against a concurrent restore from Trash before assuming already deleted.
          const restoredInAllMail = await inFolder(client, allMail, gmailId, async () => true);
          if (restoredInAllMail) throw new GmailRefused('refused');
          // Idempotent: confirmed absent from both Trash and All Mail (e.g. crash retry); still run erasure.
          done = true;
        }
        break;
      }
    }
    if (done === undefined) throw new GmailRefused('not_found');
    if (done === false) throw new GmailRefused('refused');
  } catch (error) {
    if (error instanceof GmailRefused) throw error;
    // The library's message may quote the server; only the kind of failure is kept.
    const code = (error as { code?: string }).code;
    throw new GmailRefused(code === 'NoConnection' || code === 'ETIMEDOUT' || code === 'ECONNRESET' ? 'unreachable' : 'refused');
  }
}
