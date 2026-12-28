// B3, the one place NamBox changes Gmail. Only the action runner calls it, and only for an action the
// owner approved (AGENTS rule 3). Mail is found by Gmail's own id (X-GM-MSGID), the same in every
// folder, so a move since import does not matter.
import { randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import MailComposer from 'nodemailer/lib/mail-composer';
import { isSystemFolder } from '../in/client.js';
import type { MailLogin } from '../login/index.js';

export type GmailChange =
  | { kind: 'archive' }
  | { kind: 'label_add'; label: string }
  | { kind: 'label_remove'; label: string }
  | { kind: 'mark_read' }
  | { kind: 'mark_unread' }
  | { kind: 'trash' }
  | { kind: 'untrash'; to?: string }
  | { kind: 'unspam'; to?: string }
  | { kind: 'delete_forever' }
  | { kind: 'compound'; addLabel?: string; markRead?: boolean; archive?: boolean };

/** Builds a single compound GmailChange (label_add + mark_read + archive) bound to one approved proposal. */
export function createCompoundChange(opts: { label?: string; markRead?: boolean; archive?: boolean }): GmailChange {
  const label = opts.label?.trim();
  const markRead = Boolean(opts.markRead);
  const archive = Boolean(opts.archive);
  if (!label && !markRead && !archive) {
    throw new GmailRefused('refused');
  }
  return {
    kind: 'compound',
    ...(label ? { addLabel: label } : {}),
    ...(markRead ? { markRead: true } : {}),
    ...(archive ? { archive: true } : {}),
  };
}

export type CompoundStep = 'label_add' | 'mark_read' | 'archive';

/** A refusal from Gmail, in words safe to keep: never the mail's content. */
export class GmailRefused extends Error {
  constructor(
    readonly code: 'not_found' | 'refused' | 'unreachable',
    readonly completedSteps?: readonly CompoundStep[],
  ) {
    const base = code === 'not_found' ? 'the mail is no longer in Gmail'
      : code === 'unreachable' ? 'Gmail could not be reached' : 'Gmail refused the change';
    super(completedSteps && completedSteps.length > 0
      ? `${base} (completed: ${completedSteps.join(', ')})`
      : base);
    this.name = 'GmailRefused';
  }
}

export interface DraftMessage {
  messageId?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
}

export interface DraftSaved {
  folder: string;
  uid: number | null;
  uidValidity: string | null;
  gmailId: string | null;
}

export interface GmailWriter {
  apply(gmailId: string, change: GmailChange): Promise<void>;
  saveDraft?(draft: DraftMessage): Promise<DraftSaved>;
}

const ALL_MAIL = '[Gmail]/All Mail';
const TRASH = '[Gmail]/Trash';
const SPAM = '[Gmail]/Spam';
export const DRAFTS = '[Gmail]/Drafts';

/** Exported for unit tests; use connectGmailWriter. */
export function wrapGmailWriter(client: ImapFlow): GmailWriter & {
  saveDraft(draft: DraftMessage): Promise<DraftSaved>;
  logout(): Promise<void>;
} {
  let specialFolders: { allMail: string; trash: string; spam: string; drafts: string } | null = null;
  const resolveFolders = async () => {
    if (specialFolders) return specialFolders;
    let allMail = ALL_MAIL;
    let trash = TRASH;
    let spam = SPAM;
    let drafts = DRAFTS;
    if (typeof client.list === 'function') {
      try {
        const boxes = await client.list();
        for (const box of boxes) {
          if (box.specialUse === '\\All' && box.path) allMail = box.path;
          if (box.specialUse === '\\Trash' && box.path) trash = box.path;
          if (box.specialUse === '\\Junk' && box.path) spam = box.path;
          if (box.specialUse === '\\Drafts' && box.path) drafts = box.path;
        }
      } catch {
        // Fall back to standard Gmail folder names if LIST is unavailable.
      }
    }
    specialFolders = { allMail, trash, spam, drafts };
    return specialFolders;
  };
  return {
    apply: (id, change) => applyWith(client, id, change, resolveFolders),
    saveDraft: (draft) => saveDraftWith(client, draft, resolveFolders),
    logout: () => client.logout().catch(() => { client.close(); }),
  };
}

/** The real writer: its own connection, folders opened for writing. */
export async function connectGmailWriter(login: MailLogin): Promise<GmailWriter & {
  saveDraft(draft: DraftMessage): Promise<DraftSaved>;
  logout(): Promise<void>;
}> {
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
    if (found === false) throw new GmailRefused('refused');
    const uid = found?.[0];
    return uid === undefined ? undefined : await work(uid);
  } finally {
    lock.release();
  }
}

function isForbiddenLabelName(label: string): boolean {
  if (!label || /[\u0000-\u001f\u007f]/.test(label)) return true;
  const lower = label.toLowerCase();
  if (lower.startsWith('^smartlabel_') || lower.startsWith('category_')) return true;
  return isSystemFolder({ path: label });
}

async function ensureGmailLabel(client: ImapFlow, trimmedLabel: string): Promise<void> {
  if (isForbiddenLabelName(trimmedLabel)) {
    throw new GmailRefused('refused');
  }
  if (typeof client.list !== 'function') return;
  const boxes = await client.list();
  const existing = boxes.find(
    (b) => typeof b.path === 'string' && b.path.toLowerCase() === trimmedLabel.toLowerCase(),
  );
  if (existing) {
    if (isSystemFolder({
      path: existing.path,
      ...(existing.specialUse ? { specialUse: existing.specialUse } : {}),
      ...(existing.flags ? { flags: existing.flags } : {}),
    })) {
      throw new GmailRefused('refused');
    }
    return;
  }
  if (typeof client.mailboxCreate !== 'function') return;
  try {
    await client.mailboxCreate(trimmedLabel);
  } catch (err) {
    // Ignore benign races where another client created the label between LIST and CREATE.
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    const code = (err as { serverResponseCode?: string; code?: string } | null)?.serverResponseCode?.toLowerCase() ?? '';
    if (code === 'alreadyexists' || msg.includes('already exists')) return;
    throw err;
  }
}

async function applyWith(
  client: ImapFlow,
  gmailId: string,
  change: GmailChange,
  resolveFolders: () => Promise<{ allMail: string; trash: string; spam: string }>,
): Promise<void> {
  const opts = { uid: true } as const;
  const labels = { uid: true, useLabels: true } as const;
  try {
    const { allMail, trash, spam } = await resolveFolders();
    let done: boolean | undefined;
    switch (change.kind) {
      case 'archive':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Inbox'], labels));
        break;
      case 'label_add': {
        const labelName = change.label.trim();
        if (isForbiddenLabelName(labelName)) {
          throw new GmailRefused('refused');
        }
        // Verify the message exists in All Mail BEFORE creating a label so missing/trashed mail
        // never leaves an orphaned Gmail label behind.
        const exists = await inFolder(client, allMail, gmailId, async (uid) => uid);
        if (exists === undefined) {
          done = undefined;
          break;
        }
        await ensureGmailLabel(client, labelName);
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsAdd(uid, [labelName], labels));
        break;
      }
      case 'label_remove': {
        const labelName = change.label.trim();
        if (!labelName) {
          throw new GmailRefused('refused');
        }
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, [labelName], labels));
        break;
      }
      case 'mark_read':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsAdd(uid, ['\\Seen'], opts));
        break;
      case 'mark_unread':
        done = await inFolder(client, allMail, gmailId, (uid) => client.messageFlagsRemove(uid, ['\\Seen'], opts));
        break;
      case 'compound': {
        const labelName = change.addLabel?.trim() ?? '';
        const hasLabel = labelName.length > 0;
        const hasRead = Boolean(change.markRead);
        const hasArchive = Boolean(change.archive);
        if (!hasLabel && !hasRead && !hasArchive) {
          throw new GmailRefused('refused');
        }
        if (hasLabel && isForbiddenLabelName(labelName)) {
          throw new GmailRefused('refused');
        }
        if (hasLabel) {
          // Verify the message exists in All Mail BEFORE creating a missing label.
          const exists = await inFolder(client, allMail, gmailId, async (uid) => uid);
          if (exists === undefined) {
            done = undefined;
            break;
          }
          await ensureGmailLabel(client, labelName);
        }
        const completedSteps: CompoundStep[] = [];
        try {
          done = await inFolder(client, allMail, gmailId, async (uid) => {
            if (hasLabel) {
              const added = await client.messageFlagsAdd(uid, [labelName], labels);
              if (added === false) return false;
              completedSteps.push('label_add');
            }
            if (hasRead) {
              const marked = await client.messageFlagsAdd(uid, ['\\Seen'], opts);
              if (marked === false) return false;
              completedSteps.push('mark_read');
            }
            if (hasArchive) {
              const archived = await client.messageFlagsRemove(uid, ['\\Inbox'], labels);
              if (archived === false) return false;
              completedSteps.push('archive');
            }
            return true;
          });
        } catch (err) {
          if (err instanceof GmailRefused) {
            throw new GmailRefused(err.code, completedSteps.length > 0 ? completedSteps : err.completedSteps);
          }
          const code = (err as { code?: string }).code;
          const kind = code === 'NoConnection' || code === 'ETIMEDOUT' || code === 'ECONNRESET' ? 'unreachable' : 'refused';
          throw new GmailRefused(kind, completedSteps);
        }
        if (done === false) {
          throw new GmailRefused('refused', completedSteps);
        }
        break;
      }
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
      case 'unspam': {
        const dest = change.to === '[Gmail]/All Mail' ? allMail : (change.to ?? 'INBOX');
        done = await inFolder(client, spam, gmailId, async (uid) => !!(await client.messageMove(uid, dest, opts)));
        if (done === undefined) {
          // Idempotent retry: if a previous attempt already rescued the mail to dest, succeed.
          done = await inFolder(client, dest, gmailId, async () => true);
        }
        break;
      }
      case 'delete_forever': {
        // Into Trash first if it is in All Mail or Spam, then deleted from Trash: Gmail's own way to delete for good.
        await inFolder(client, allMail, gmailId, (uid) => client.messageMove(uid, trash, opts));
        await inFolder(client, spam, gmailId, (uid) => client.messageMove(uid, trash, opts));
        done = await inFolder(client, trash, gmailId, (uid) => client.messageDelete(uid, opts));
        if (done === undefined) {
          // Verify the message is genuinely absent from All Mail, Spam, and Trash (e.g. a prior
          // attempt expunged it before NamBox recorded the tombstone) rather than restored mid-move.
          const stillInAll = await inFolder(client, allMail, gmailId, async () => true);
          const stillInSpam = stillInAll ? true : await inFolder(client, spam, gmailId, async () => true);
          const stillInTrash = stillInSpam ? true : await inFolder(client, trash, gmailId, async () => true);
          if (stillInAll || stillInSpam || stillInTrash) {
            throw new GmailRefused('refused');
          }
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

async function saveDraftWith(
  client: ImapFlow,
  draft: DraftMessage,
  resolveFolders: () => Promise<{ allMail: string; trash: string; drafts: string }>,
): Promise<DraftSaved> {
  try {
    const { drafts } = await resolveFolders();
    const messageId = draft.messageId ?? `<${randomUUID()}@nambox.local>`;
    if (draft.messageId) {
      const lock = await client.getMailboxLock(drafts, { readOnly: true });
      try {
        const box = client.mailbox;
        const found = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        if (!found) throw new GmailRefused('refused');
        const existingUid = found[0];
        if (existingUid !== undefined) {
          let gmailId: string | null = null;
          for await (const m of client.fetch(String(existingUid), { uid: true, emailId: true }, { uid: true })) {
            gmailId = m.emailId ?? null;
          }
          return {
            folder: drafts,
            uid: existingUid,
            uidValidity: box ? box.uidValidity.toString() : null,
            gmailId,
          };
        }
      } finally {
        lock.release();
      }
    }
    const raw = await new MailComposer({
      from: draft.from,
      to: draft.to,
      ...(draft.cc && draft.cc.length > 0 ? { cc: draft.cc } : {}),
      subject: draft.subject,
      text: draft.text,
      messageId,
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
      ...(draft.attachments && draft.attachments.length > 0 ? { attachments: draft.attachments } : {}),
    }).compile().build();
    const res = await client.append(drafts, raw, ['\\Draft']);
    if (res === false) throw new GmailRefused('refused');
    let gmailId: string | null = null;
    if (res.uid !== undefined) {
      try {
        const lock = await client.getMailboxLock(drafts, { readOnly: true });
        try {
          for await (const m of client.fetch(String(res.uid), { uid: true, emailId: true }, { uid: true })) {
            gmailId = m.emailId ?? null;
          }
        } finally {
          lock.release();
        }
      } catch {
        // APPEND already succeeded; keep folder/UID/UIDVALIDITY with gmailId: null rather than failing a saved draft.
        gmailId = null;
      }
    }
    return {
      folder: res.destination || drafts,
      uid: res.uid ?? null,
      uidValidity: res.uidValidity !== undefined ? res.uidValidity.toString() : null,
      gmailId,
    };
  } catch (error) {
    if (error instanceof GmailRefused) throw error;
    const code = (error as { code?: string }).code;
    throw new GmailRefused(code === 'NoConnection' || code === 'ETIMEDOUT' || code === 'ECONNRESET' ? 'unreachable' : 'refused');
  }
}
