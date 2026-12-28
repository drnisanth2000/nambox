// The few IMAP calls the mail reader makes, behind a small interface. The real one wraps ImapFlow;
// the tests use a pretend mailbox (owner, row 230). Every mailbox is opened read-only (IMAP EXAMINE),
// so nothing the reader does can mark a mail read or change it in Gmail (design §3).
import { ImapFlow } from 'imapflow';
import type { MailLogin } from '../login/index.js';

export interface FolderState {
  /** Gmail renumbers a folder when this changes; old UIDs then mean nothing. */
  uidValidity: string;
  uidNext: number;
}

/** Gmail inbox category detected from X-GM-LABELS or header fallback (V2-32). */
export type GmailCategory = 'primary' | 'promotions' | 'social' | 'updates' | 'forums';

/** High-level Gmail folder classification; Bin and Spam remain strictly read-only (V2-32). */
export type GmailFolderKind = 'inbox' | 'bin' | 'spam' | 'all_mail';

/** What Gmail says about one mail right now: read, starred, category and its own labels. */
export interface ObservedMail {
  uid: number;
  /** Gmail's id for the mail, the same in every folder (X-GM-MSGID); null off Gmail. */
  gmailId: string | null;
  /** Gmail's thread id (X-GM-THRID); null/undefined off Gmail (R3-15 auto-unsnooze on reply). */
  threadId?: string | null;
  read: boolean;
  starred: boolean;
  /** The owner's labels; Gmail's system labels (\Inbox, \Important ...) are left out. */
  labels: string[];
  /** Gmail category detected from X-GM-LABELS when present. */
  category?: GmailCategory | null;
}

export interface FetchedMail extends ObservedMail {
  /** The raw message, for parsing only. It is never stored. */
  source: Buffer;
}

/** Where a mail that left the folder went (B2). */
export type Whereabouts = 'archived' | 'trash' | 'gone';

export interface ReadOnlyFolder {
  readonly state: FolderState;
  /** UIDs of mail not yet read in Gmail. */
  unreadUids(): Promise<number[]>;
  /** UIDs at or above `from`. */
  uidsFrom(from: number): Promise<number[]>;
  /** UIDs of mail received on or after this day. */
  uidsSince(day: Date): Promise<number[]>;
  fetch(uids: number[]): AsyncIterable<FetchedMail>;
  /** Read, starred and labels of every mail in the folder, without the mail itself. */
  observe(): Promise<ObservedMail[]>;
  close(): Promise<void>;
}

export interface MailClient {
  openReadOnly(folder: string): Promise<ReadOnlyFolder>;
  /** Where a mail went after it left a folder: Trash, All Mail (archived), or nowhere. */
  locate(gmailId: string): Promise<Whereabouts>;
  /** Read-only list of owner Gmail labels (system folders filtered out). */
  listLabels?(): Promise<string[]>;
  /** Resolves the account's Spam/Junk folder via IMAP LIST \Junk special-use (falls back to [Gmail]/Spam). */
  resolveSpamFolder?(): Promise<string>;
  /**
   * Waits for Gmail to say something changed in the folder (IMAP IDLE), up to `ms`. True when it
   * did, false on time-out or abort.
   */
  waitForNews(folder: string, ms: number, signal?: AbortSignal): Promise<boolean>;
  logout(): Promise<void>;
}

/** Connects to Gmail through the login. The library's logger is off: it would print mail headers. */
export async function connectGmail(login: MailLogin): Promise<MailClient> {
  const options = await login.imapOptions();
  const client = new ImapFlow({ ...options, logger: false });
  return connectClient(client);
}

/** Exported for testing; registers an error listener before connecting. */
export async function connectClient(client: ImapFlow): Promise<MailClient> {
  let connectionError: Error | null = null;
  client.on('error', (err: unknown) => {
    connectionError = sanitizeConnectionError(err);
  });
  try {
    await client.connect();
  } catch (err) {
    throw connectionError ?? sanitizeConnectionError(err);
  }
  return new ImapFlowClient(client, () => connectionError);
}

function sanitizeConnectionError(err: unknown): Error {
  const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
  return new Error(code ? `Gmail connection failed (${code})` : 'Gmail connection failed');
}

/** Exported for the read-only test; use connectGmail. */
export function wrapImapFlow(client: ImapFlow): MailClient {
  return new ImapFlowClient(client);
}

const TRASH = '[Gmail]/Trash';
const ALL_MAIL = '[Gmail]/All Mail';

const SYSTEM_SPECIAL_USES = new Set([
  '\\Inbox', '\\All', '\\Trash', '\\Junk', '\\Spam', '\\Sent', '\\Drafts', '\\Flagged', '\\Important', '\\Archive',
]);

const SYSTEM_FLAGS = new Set([
  '\\Noselect', '\\All', '\\Trash', '\\Junk', '\\Spam', '\\Sent', '\\Drafts', '\\Flagged', '\\Important', '\\Archive', '\\Inbox',
]);

export function ownLabels(labels: Iterable<string> | undefined): string[] {
  const out = new Set<string>();
  for (const raw of labels ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('\\') || lower.startsWith('^smartlabel_') || lower.startsWith('category_')) {
      continue;
    }
    out.add(trimmed);
  }
  return [...out].sort();
}

/** Extracts Gmail's category tab from raw IMAP X-GM-LABELS tokens. */
export function detectCategoryFromLabels(labels: Iterable<string> | undefined): GmailCategory | null {
  if (!labels) return null;
  for (const raw of labels) {
    const token = raw.trim().toLowerCase();
    if (token === '\\promotions' || token === '^smartlabel_promo' || token === 'category_promotions') return 'promotions';
    if (token === '\\social' || token === '^smartlabel_social' || token === 'category_social') return 'social';
    if (
      token === '\\updates'
      || token === '^smartlabel_updates'
      || token === '^smartlabel_notification'
      || token === '^smartlabel_receipt'
      || token === '^smartlabel_finance'
      || token === '^smartlabel_travel'
      || token === 'category_updates'
    ) {
      return 'updates';
    }
    if (token === '\\forums' || token === '^smartlabel_forums' || token === '^smartlabel_group' || token === 'category_forums') {
      return 'forums';
    }
    if (token === '\\personal' || token === '^smartlabel_personal' || token === 'category_primary') return 'primary';
  }
  return null;
}

/** Classifies a Gmail folder path / IMAP special-use attribute into a canonical folder kind. */
export function classifyFolderKind(folder: string, specialUse?: string): GmailFolderKind {
  const use = (specialUse ?? '').trim().toLowerCase();
  if (use === '\\trash') return 'bin';
  if (use === '\\junk' || use === '\\spam') return 'spam';
  if (use === '\\inbox') return 'inbox';
  if (use === '\\all') return 'all_mail';
  const name = folder.trim().toLowerCase();
  if (name === 'inbox') return 'inbox';
  if (name === '[gmail]/trash' || name === '[gmail]/bin' || name === '[google mail]/trash' || name === '[google mail]/bin') {
    return 'bin';
  }
  if (name === '[gmail]/spam' || name === '[gmail]/junk' || name === '[google mail]/spam' || name === '[google mail]/junk') {
    return 'spam';
  }
  return 'all_mail';
}

/** Returns true for Gmail/IMAP system mailboxes that should not appear as owner label filters. */
export function isSystemFolder(folder: { path: string; specialUse?: string; flags?: Iterable<string> }): boolean {
  const path = folder.path.trim();
  if (!path) return true;
  const lower = path.toLowerCase();
  if (lower === 'inbox' || lower === '[gmail]' || lower.startsWith('[gmail]/')
    || lower === '[google mail]' || lower.startsWith('[google mail]/')
    || path.startsWith('\\')) {
    return true;
  }
  if (folder.specialUse && SYSTEM_SPECIAL_USES.has(folder.specialUse)) return true;
  if (folder.flags) {
    for (const flag of folder.flags) {
      if (SYSTEM_FLAGS.has(flag)) return true;
    }
  }
  return false;
}

const SPAM = '[Gmail]/Spam';

class ImapFlowClient implements MailClient {
  private specialFolders: { trash: string; allMail: string; spam: string } | null = null;

  constructor(
    private readonly client: ImapFlow,
    private readonly connectionError: () => Error | null = () => null,
  ) {}

  private async resolveSpecialFolders(): Promise<{ trash: string; allMail: string; spam: string }> {
    if (this.specialFolders) return this.specialFolders;
    let trash = TRASH;
    let allMail = ALL_MAIL;
    let spam = SPAM;
    if (typeof this.client.list === 'function') {
      try {
        const boxes = await this.client.list();
        for (const box of boxes) {
          if (box.specialUse === '\\Trash' && box.path) trash = box.path;
          if (box.specialUse === '\\All' && box.path) allMail = box.path;
          if ((box.specialUse === '\\Junk' || box.specialUse === '\\Spam') && box.path) spam = box.path;
        }
      } catch {
        // Fall back to standard Gmail folder names if LIST is unavailable.
      }
    }
    this.specialFolders = { trash, allMail, spam };
    return this.specialFolders;
  }

  async resolveSpamFolder(): Promise<string> {
    const err = this.connectionError();
    if (err) throw err;
    const { spam } = await this.resolveSpecialFolders();
    return spam;
  }

  async listLabels(): Promise<string[]> {
    const err = this.connectionError();
    if (err) throw err;
    if (typeof this.client.list !== 'function') return [];
    const boxes = await this.client.list();
    const out = new Set<string>();
    for (const box of boxes) {
      if (!box.path) continue;
      if (isSystemFolder({
        path: box.path,
        ...(box.specialUse ? { specialUse: box.specialUse } : {}),
        ...(box.flags ? { flags: box.flags } : {}),
      })) {
        continue;
      }
      out.add(box.path);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  }

  async openReadOnly(folder: string): Promise<ReadOnlyFolder> {
    const err = this.connectionError();
    if (err) throw err;
    const lock = await this.client.getMailboxLock(folder, { readOnly: true });
    const box = this.client.mailbox;
    if (!box || !box.readOnly) {
      lock.release();
      throw new Error('the folder did not open read-only; nothing was read');
    }
    const client = this.client;
    const uids = async (query: Parameters<ImapFlow['search']>[0]): Promise<number[]> =>
      ((await client.search(query, { uid: true })) || []).sort((a, b) => a - b);
    const observed = (m: { uid: number; emailId?: string | undefined; threadId?: string | undefined;
      flags?: Set<string> | undefined; labels?: Set<string> | undefined }) => {
      const category = detectCategoryFromLabels(m.labels);
      return {
        uid: m.uid,
        gmailId: m.emailId ?? null,
        ...(m.threadId ? { threadId: m.threadId } : {}),
        read: m.flags?.has('\\Seen') ?? false,
        starred: m.flags?.has('\\Flagged') ?? false,
        labels: ownLabels(m.labels),
        ...(category ? { category } : {}),
      };
    };
    return {
      state: { uidValidity: box.uidValidity.toString(), uidNext: box.uidNext },
      unreadUids: async () => {
        const found = await client.search({ seen: false }, { uid: true });
        if (found === false) {
          throw new Error('IMAP unread search was refused');
        }
        return [...(found ?? [])].sort((a, b) => a - b);
      },
      // "N:*" always returns the newest mail, even when its UID is below N.
      uidsFrom: async (from) => (await uids({ uid: `${from}:*` })).filter((u) => u >= from),
      uidsSince: (day) => uids({ since: day }),
      async *fetch(list) {
        if (list.length === 0) return;
        const query = { uid: true, source: true, flags: true, labels: true, emailId: true, threadId: true } as const;
        for await (const m of client.fetch(list.join(','), query, { uid: true })) {
          if (m.source) yield { ...observed(m), source: m.source };
        }
      },
      async observe() {
        if (box.exists === 0) return [];
        const out: ObservedMail[] = [];
        for await (const m of client.fetch('1:*', { uid: true, flags: true, labels: true, emailId: true, threadId: true })) {
          out.push(observed(m));
        }
        return out;
      },
      close: async () => lock.release(),
    };
  }

  async locate(gmailId: string): Promise<Whereabouts> {
    const { trash, allMail } = await this.resolveSpecialFolders();
    for (const [folder, where] of [[trash, 'trash'], [allMail, 'archived']] as const) {
      const lock = await this.client.getMailboxLock(folder, { readOnly: true });
      try {
        const found = await this.client.search({ emailId: gmailId }, { uid: true });
        if (found && found.length > 0) return where;
      } finally {
        lock.release();
      }
    }
    return 'gone';
  }

  async waitForNews(folder: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const lock = await this.client.getMailboxLock(folder, { readOnly: true });
    let idleRunning = false;
    let closed = false;
    try {
      if (signal?.aborted) return false;
      return await new Promise<boolean>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          for (const e of EVENTS) this.client.off(e, onNews);
          this.client.off('close', onClose);
        };
        const done = (news: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(news);
        };
        const onNews = () => done(true);
        const onAbort = () => done(false);
        const onClose = () => {
          closed = true;
          if (settled) return;
          settled = true;
          cleanup();
          if (signal?.aborted) resolve(false);
          else reject(new ImapConnectionClosedError());
        };
        const timer = setTimeout(() => done(false), ms);
        signal?.addEventListener('abort', onAbort, { once: true });
        for (const e of EVENTS) this.client.on(e, onNews);
        this.client.on('close', onClose);
        idleRunning = true;
        void this.client.idle().then(
          () => { idleRunning = false; done(false); },
          () => { idleRunning = false; done(false); },
        );
      });
    } finally {
      if (idleRunning && !closed) {
        let noopTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.client.noop().catch(() => undefined),
          new Promise<void>((r) => { noopTimer = setTimeout(r, 2_000); }),
        ]);
        if (noopTimer) clearTimeout(noopTimer);
      }
      lock.release();
    }
  }

  async logout(): Promise<void> {
    await this.client.logout();
  }
}

export class ImapConnectionClosedError extends Error {
  constructor() {
    super('IMAP connection closed');
    this.name = 'ImapConnectionClosedError';
  }
}

const EVENTS = ['exists', 'expunge', 'flags'] as const;
