// The pretend mailbox (owner, row 230): a Gmail stand-in written for the tests, with made-up mails
// at example.test addresses. It keeps each mail's read and starred flags and labels, so a test can
// show that importing left every mail unread; it moves mail, archives, trashes and renumbers the way
// Gmail does; and it can tell a waiting reader that something changed (IDLE).
import {
  detectCategoryFromLabels, isSystemFolder, ownLabels,
  type FetchedMail, type MailClient, type ObservedMail, type ReadOnlyFolder, type Whereabouts,
} from '../client.js';
import {
  DRAFTS, GmailRefused, type DraftMessage, type DraftSaved, type GmailChange, type GmailWriter,
} from '../../out/writer.js';
import {
  messageKeyOf, SENT_FOLDER, SmtpRefused, type MailSender, type OutgoingMessage, type SentCopy,
} from '../../out/send.js';

interface StoredMail {
  uid: number;
  gmailId: string;
  threadId?: string;
  raw: Buffer;
  seen: boolean;
  starred: boolean;
  labels: Set<string>;
  receivedAt: Date;
}

interface Folder {
  uidValidity: number;
  nextUid: number;
  mails: StoredMail[];
}

export const TRASH = '[Gmail]/Trash';
export const ALL_MAIL = '[Gmail]/All Mail';
export const SPAM = '[Gmail]/Spam';

export class PretendMailbox implements MailClient, GmailWriter, MailSender {
  private readonly folders = new Map<string, Folder>();
  private nextGmailId = 1;
  private nextSentId = 1;
  private waiters: (() => void)[] = [];
  /** Every open, so a test can show the reader never asked for write access. */
  readonly opens: { folder: string; readOnly: boolean }[] = [];
  /** Every change NamBox made, in order: what reached the pretend Gmail. */
  readonly writes: { gmailId: string; change: GmailChange }[] = [];
  /** Every mail sent over the pretend SMTP, in order. */
  readonly sent: (OutgoingMessage & { messageId: string })[] = [];
  /** Every draft saved to [Gmail]/Drafts, in order. */
  readonly drafts: (DraftMessage & { uid: number; gmailId: string })[] = [];
  /** Verified Gmail send-as addresses. Defaults to the personal address. */
  readonly verifiedSendAs = new Set<string>(['owner@example.test']);
  /** Optional custom Gmail labels returned by listLabels(). */
  readonly customLabels = new Set<string>();
  /** The next write fails, as a refused or broken IMAP call. */
  failNextWrite = false;
  /** Writes for these Gmail ids fail once, to test partial failure inside a batch. */
  readonly failOnceForGmailIds = new Set<string>();
  /** The next SMTP send fails, as a refused or broken SMTP call. */
  failNextSend = false;
  /** The next draft save fails, as a refused IMAP call. */
  failNextDraft = false;
  /** On by default; a polling test turns it off, as a server without IDLE.  */
  idleWorks = true;

  constructor(private readonly clock: () => Date = () => new Date('2027-01-15T09:00:00Z')) {}

  private folder(name: string): Folder {
    let f = this.folders.get(name);
    if (!f) {
      f = { uidValidity: 1000 + this.folders.size, nextUid: 1, mails: [] };
      this.folders.set(name, f);
    }
    return f;
  }

  private find(folder: string, uid: number): StoredMail {
    const m = this.folder(folder).mails.find((x) => x.uid === uid);
    if (!m) throw new Error('no such mail');
    return m;
  }

  private changed(): void {
    const waiting = this.waiters;
    this.waiters = [];
    for (const wake of waiting) wake();
  }

  deliver(
    folder: string,
    raw: string | Buffer,
    opts: { seen?: boolean; receivedAt?: Date; labels?: string[]; threadId?: string } = {},
  ): number {
    const f = this.folder(folder);
    const uid = f.nextUid++;
    f.mails.push({
      uid,
      gmailId: String(this.nextGmailId++),
      ...(opts.threadId ? { threadId: opts.threadId } : {}),
      raw: Buffer.from(raw),
      seen: opts.seen ?? false,
      starred: false,
      labels: new Set(opts.labels ?? []),
      receivedAt: opts.receivedAt ?? this.clock(),
    });
    this.changed();
    return uid;
  }

  /** Gmail's move: the mail leaves one folder and gets a new UID in the other. Its Gmail id stays. */
  move(from: string, uid: number, to: string): number {
    const src = this.folder(from);
    const i = src.mails.findIndex((m) => m.uid === uid);
    if (i < 0) throw new Error('no such mail');
    const [mail] = src.mails.splice(i, 1);
    const dst = this.folder(to);
    const newUid = dst.nextUid++;
    dst.mails.push({ ...mail!, uid: newUid });
    this.changed();
    return newUid;
  }

  archive(folder: string, uid: number): number {
    return this.move(folder, uid, ALL_MAIL);
  }

  trash(folder: string, uid: number): number {
    return this.move(folder, uid, TRASH);
  }

  deleteForever(folder: string, uid: number): void {
    const f = this.folder(folder);
    f.mails = f.mails.filter((m) => m.uid !== uid);
    this.changed();
  }

  markRead(folder: string, uid: number, read = true): void {
    this.find(folder, uid).seen = read;
    this.changed();
  }

  star(folder: string, uid: number, starred = true): void {
    this.find(folder, uid).starred = starred;
    this.changed();
  }

  setLabels(folder: string, uid: number, labels: string[]): void {
    this.find(folder, uid).labels = new Set(labels);
    this.changed();
  }

  /** A new UIDVALIDITY: every mail in the folder gets a new UID. */
  renumber(folder: string): void {
    const f = this.folder(folder);
    f.uidValidity += 1;
    f.nextUid = 5000;
    for (const m of f.mails) m.uid = f.nextUid++;
  }

  unreadCount(folder: string): number {
    return this.folder(folder).mails.filter((m) => !m.seen).length;
  }

  async listLabels(): Promise<string[]> {
    const out = new Set<string>();
    for (const name of this.folders.keys()) {
      if (!isSystemFolder({ path: name })) out.add(name);
    }
    for (const name of this.customLabels) {
      if (!isSystemFolder({ path: name })) out.add(name);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  }

  async openReadOnly(name: string): Promise<ReadOnlyFolder> {
    this.opens.push({ folder: name, readOnly: true });
    const f = this.folder(name);
    const sorted = () => f.mails.map((m) => m.uid).sort((a, b) => a - b);
    const observed = (m: StoredMail): ObservedMail => {
      const category = detectCategoryFromLabels(m.labels);
      return {
        uid: m.uid,
        gmailId: m.gmailId,
        ...(m.threadId ? { threadId: m.threadId } : {}),
        read: m.seen,
        starred: m.starred,
        labels: ownLabels(m.labels),
        ...(category ? { category } : {}),
      };
    };
    return {
      state: { uidValidity: String(f.uidValidity), uidNext: f.nextUid },
      unreadUids: async () => f.mails.filter((m) => !m.seen).map((m) => m.uid).sort((a, b) => a - b),
      uidsFrom: async (from) => sorted().filter((u) => u >= from),
      uidsSince: async (day) => f.mails.filter((m) => m.receivedAt >= day).map((m) => m.uid).sort((a, b) => a - b),
      async *fetch(uids): AsyncIterable<FetchedMail> {
        // Opened read-only, as Gmail's EXAMINE: fetching never sets the read flag.
        for (const uid of uids) {
          const m = f.mails.find((x) => x.uid === uid);
          if (m) yield { ...observed(m), source: Buffer.from(m.raw) };
        }
      },
      observe: async () => f.mails.map(observed),
      close: async () => {},
    };
  }

  async locate(gmailId: string): Promise<Whereabouts> {
    if (this.folder(TRASH).mails.some((m) => m.gmailId === gmailId)) return 'trash';
    for (const [name, f] of this.folders) {
      if (name !== TRASH && f.mails.some((m) => m.gmailId === gmailId)) return 'archived';
    }
    return 'gone';
  }

  async waitForNews(_folder: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.idleWorks) {
      await new Promise((r) => setTimeout(r, ms));
      return false;
    }
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(false); }, { once: true });
      this.waiters.push(() => { clearTimeout(timer); resolve(true); });
    });
  }

  /** Where a mail is now, by its Gmail id: the folder and the mail. */
  private byGmailId(gmailId: string): { folder: string; mail: StoredMail } | undefined {
    for (const [folder, f] of this.folders) {
      const mail = f.mails.find((m) => m.gmailId === gmailId);
      if (mail) return { folder, mail };
    }
    return undefined;
  }

  async apply(gmailId: string, change: GmailChange): Promise<void> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new GmailRefused('refused');
    }
    if (this.failOnceForGmailIds.delete(gmailId)) {
      throw new GmailRefused('refused');
    }
    const found = this.byGmailId(gmailId);
    if (!found) throw new GmailRefused('not_found');
    if (change.kind === 'untrash' && found.folder !== TRASH) {
      throw new GmailRefused('not_found');
    }
    this.writes.push({ gmailId, change });
    const { folder, mail } = found;
    switch (change.kind) {
      case 'archive': if (folder === 'INBOX') this.archive(folder, mail.uid); break;
      case 'trash': if (folder !== TRASH) this.trash(folder, mail.uid); break;
      case 'untrash': this.move(TRASH, mail.uid, change.to ?? 'INBOX'); break;
      case 'delete_forever': this.deleteForever(folder, mail.uid); break;
      case 'mark_read': mail.seen = true; this.changed(); break;
      case 'mark_unread': mail.seen = false; this.changed(); break;
      case 'label_add': mail.labels.add(change.label); this.changed(); break;
      case 'label_remove': mail.labels.delete(change.label); this.changed(); break;
    }
  }

  /** A mail's flags and labels, by Gmail id, for assertions. */
  peek(gmailId: string): { folder: string; read: boolean; labels: string[] } | undefined {
    const found = this.byGmailId(gmailId);
    return found && { folder: found.folder, read: found.mail.seen, labels: [...found.mail.labels].sort() };
  }

  allowSendAs(...addresses: string[]): void {
    for (const a of addresses) this.verifiedSendAs.add(a.trim().toLowerCase());
  }

  revokeSendAs(address: string): void {
    this.verifiedSendAs.delete(address.trim().toLowerCase());
  }

  isSendAsVerified(address: string): boolean {
    return this.verifiedSendAs.has(address.trim().toLowerCase());
  }

  async send(message: OutgoingMessage): Promise<{ messageId: string }> {
    if (!this.isSendAsVerified(message.from)) {
      throw new SmtpRefused('send_as_unverified');
    }
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new SmtpRefused('refused');
    }
    const n = this.nextSentId++;
    const messageId = message.messageId ?? `<sent-${n}@example.test>`;
    const raw = formatRawMail({ ...message, messageId, date: this.clock() });
    this.deliver(SENT_FOLDER, raw, { seen: true });
    this.sent.push({ ...message, messageId });
    return { messageId };
  }

  async findSentCopy(messageId: string): Promise<SentCopy | null> {
    const f = this.folder(SENT_FOLDER);
    const needle = `message-id: ${messageId.trim().toLowerCase()}`;
    const m = f.mails.find((x) => x.raw.toString('utf8').toLowerCase().includes(needle));
    if (!m) return null;
    return {
      folder: SENT_FOLDER,
      uid: m.uid,
      uidValidity: String(f.uidValidity),
      gmailId: m.gmailId,
      messageId,
      messageKey: messageKeyOf(messageId),
    };
  }

  async saveDraft(draft: DraftMessage): Promise<DraftSaved> {
    if (this.failNextDraft || this.failNextWrite) {
      this.failNextDraft = false;
      this.failNextWrite = false;
      throw new GmailRefused('refused');
    }
    const f = this.folder(DRAFTS);
    const n = this.nextSentId++;
    const raw = formatRawMail({ ...draft, messageId: `<draft-${n}@example.test>`, date: this.clock() });
    const uid = this.deliver(DRAFTS, raw, { seen: true });
    const stored = this.find(DRAFTS, uid);
    stored.labels.add('\\Draft');
    this.drafts.push({ ...draft, uid, gmailId: stored.gmailId });
    return {
      folder: DRAFTS,
      uid,
      uidValidity: String(f.uidValidity),
      gmailId: stored.gmailId,
    };
  }

  async logout(): Promise<void> {}
}

function formatRawMail(m: OutgoingMessage & { messageId: string; date: Date }): string {
  const headers = [
    `From: ${m.from}`,
    `To: ${m.to.join(', ')}`,
    ...(m.cc && m.cc.length > 0 ? [`Cc: ${m.cc.join(', ')}`] : []),
    `Subject: ${m.subject}`,
    `Date: ${m.date.toUTCString()}`,
    `Message-ID: ${m.messageId}`,
    ...(m.inReplyTo ? [`In-Reply-To: ${m.inReplyTo}`] : []),
    ...(m.references && m.references.length > 0 ? [`References: ${m.references.join(' ')}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
  ];
  return [...headers, '', m.text, ''].join('\r\n');
}

/** One made-up mail. Every address is at example.test. */
export function syntheticMail(n: number, opts: { to?: string[]; subject?: string; body?: string; messageId?: string | null;
  attachment?: { name: string; type: string; bytes: Buffer } } = {}): string {
  const to = opts.to && opts.to.length > 0 ? opts.to.join(', ') : 'Owner <owner@example.test>';
  const headers = [
    `From: Sender ${n} <sender${n}@vendor.example.test>`,
    `To: ${to}`,
    `Subject: ${opts.subject ?? `Synthetic mail ${n}`}`,
    `Date: ${new Date(Date.UTC(2027, 0, 1) + n * 60_000).toUTCString()}`,
    ...(opts.messageId === null ? [] : [`Message-ID: ${opts.messageId ?? `<synthetic-${n}@example.test>`}`]),
    'MIME-Version: 1.0',
  ];
  const body = opts.body ?? `Body of synthetic mail ${n}.`;
  if (!opts.attachment) {
    return [...headers, 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');
  }
  const a = opts.attachment;
  const b64 = a.bytes.toString('base64').replace(/.{76}/g, '$&\r\n');
  return [
    ...headers,
    'Content-Type: multipart/mixed; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '--b1',
    `Content-Type: ${a.type}; name="${a.name}"`,
    `Content-Disposition: attachment; filename="${a.name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    b64,
    '--b1--',
    '',
  ].join('\r\n');
}
