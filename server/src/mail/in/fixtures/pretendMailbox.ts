// The pretend mailbox (owner, row 230): a Gmail stand-in written for the tests, with made-up mails
// at example.test addresses. It keeps each mail's unread flag, so a test can show that importing
// left every mail unread, and it can move mail or renumber a folder the way Gmail does.
import type { FetchedMail, MailClient, ReadOnlyFolder } from '../client.js';

interface StoredMail {
  uid: number;
  raw: Buffer;
  seen: boolean;
  receivedAt: Date;
}

interface Folder {
  uidValidity: number;
  nextUid: number;
  mails: StoredMail[];
}

export class PretendMailbox implements MailClient {
  private readonly folders = new Map<string, Folder>();
  /** Every open, so a test can show the reader never asked for write access. */
  readonly opens: { folder: string; readOnly: boolean }[] = [];

  constructor(private readonly clock: () => Date = () => new Date('2027-01-15T09:00:00Z')) {}

  private folder(name: string): Folder {
    let f = this.folders.get(name);
    if (!f) {
      f = { uidValidity: 1000 + this.folders.size, nextUid: 1, mails: [] };
      this.folders.set(name, f);
    }
    return f;
  }

  deliver(folder: string, raw: string | Buffer, opts: { seen?: boolean; receivedAt?: Date } = {}): number {
    const f = this.folder(folder);
    const uid = f.nextUid++;
    f.mails.push({ uid, raw: Buffer.from(raw), seen: opts.seen ?? false, receivedAt: opts.receivedAt ?? this.clock() });
    return uid;
  }

  /** Gmail's move: the mail leaves one folder and gets a new UID in the other. */
  move(from: string, uid: number, to: string): number {
    const src = this.folder(from);
    const i = src.mails.findIndex((m) => m.uid === uid);
    if (i < 0) throw new Error('no such mail');
    const [mail] = src.mails.splice(i, 1);
    return this.deliver(to, mail!.raw, { seen: mail!.seen, receivedAt: mail!.receivedAt });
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

  async openReadOnly(name: string): Promise<ReadOnlyFolder> {
    this.opens.push({ folder: name, readOnly: true });
    const f = this.folder(name);
    const sorted = () => f.mails.map((m) => m.uid).sort((a, b) => a - b);
    return {
      state: { uidValidity: String(f.uidValidity), uidNext: f.nextUid },
      unreadUids: async () => f.mails.filter((m) => !m.seen).map((m) => m.uid).sort((a, b) => a - b),
      uidsFrom: async (from) => sorted().filter((u) => u >= from),
      uidsSince: async (day) => f.mails.filter((m) => m.receivedAt >= day).map((m) => m.uid).sort((a, b) => a - b),
      async *fetch(uids): AsyncIterable<FetchedMail> {
        // Opened read-only, as Gmail's EXAMINE: fetching never sets the read flag.
        for (const uid of uids) {
          const m = f.mails.find((x) => x.uid === uid);
          if (m) yield { uid: m.uid, source: Buffer.from(m.raw) };
        }
      },
      close: async () => {},
    };
  }

  async logout(): Promise<void> {}
}

/** One made-up mail. Every address is at example.test. */
export function syntheticMail(n: number, opts: { subject?: string; body?: string; messageId?: string | null;
  attachment?: { name: string; type: string; bytes: Buffer } } = {}): string {
  const headers = [
    `From: Sender ${n} <sender${n}@vendor.example.test>`,
    'To: Owner <owner@example.test>',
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
