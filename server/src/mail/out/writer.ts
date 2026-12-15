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

/** The real writer: its own connection, folders opened for writing. */
export async function connectGmailWriter(login: MailLogin): Promise<GmailWriter & { logout(): Promise<void> }> {
  const client = new ImapFlow({ ...(await login.imapOptions()), logger: false });
  await client.connect();
  return { apply: (id, change) => applyWith(client, id, change), logout: () => client.logout() };
}

async function inFolder<T>(client: ImapFlow, folder: string, gmailId: string,
  work: (uid: number) => Promise<T>): Promise<T | undefined> {
  const lock = await client.getMailboxLock(folder);
  try {
    const found = await client.search({ emailId: gmailId }, { uid: true });
    const uid = found ? found[0] : undefined;
    return uid === undefined ? undefined : await work(uid);
  } finally {
    lock.release();
  }
}

async function applyWith(client: ImapFlow, gmailId: string, change: GmailChange): Promise<void> {
  const opts = { uid: true } as const;
  const labels = { uid: true, useLabels: true } as const;
  try {
    let done: boolean | undefined;
    switch (change.kind) {
      case 'archive':
        done = await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Inbox'], labels));
        break;
      case 'label_add':
        done = await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageFlagsAdd(uid, [change.label], labels));
        break;
      case 'label_remove':
        done = await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageFlagsRemove(uid, [change.label], labels));
        break;
      case 'mark_read':
        done = await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageFlagsAdd(uid, ['\\Seen'], opts));
        break;
      case 'mark_unread':
        done = await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Seen'], opts));
        break;
      case 'trash':
        done = await inFolder(client, ALL_MAIL, gmailId, async (uid) => !!(await client.messageMove(uid, TRASH, opts)));
        break;
      case 'untrash':
        done = await inFolder(client, TRASH, gmailId, async (uid) => !!(await client.messageMove(uid, change.to ?? 'INBOX', opts)));
        break;
      case 'delete_forever':
        // Into Trash first if it is not there, then deleted from Trash: Gmail's own way to delete for good.
        await inFolder(client, ALL_MAIL, gmailId, (uid) => client.messageMove(uid, TRASH, opts));
        done = await inFolder(client, TRASH, gmailId, (uid) => client.messageDelete(uid, opts));
        break;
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
