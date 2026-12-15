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

export interface FetchedMail {
  uid: number;
  /** The raw message, for parsing only. It is never stored. */
  source: Buffer;
}

export interface ReadOnlyFolder {
  readonly state: FolderState;
  /** UIDs of mail not yet read in Gmail. */
  unreadUids(): Promise<number[]>;
  /** UIDs at or above `from`. */
  uidsFrom(from: number): Promise<number[]>;
  /** UIDs of mail received on or after this day. */
  uidsSince(day: Date): Promise<number[]>;
  fetch(uids: number[]): AsyncIterable<FetchedMail>;
  close(): Promise<void>;
}

export interface MailClient {
  openReadOnly(folder: string): Promise<ReadOnlyFolder>;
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

class ImapFlowClient implements MailClient {
  constructor(
    private readonly client: ImapFlow,
    private readonly connectionError: () => Error | null = () => null,
  ) {}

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
    return {
      state: { uidValidity: box.uidValidity.toString(), uidNext: box.uidNext },
      unreadUids: () => uids({ seen: false }),
      // "N:*" always returns the newest mail, even when its UID is below N.
      uidsFrom: async (from) => (await uids({ uid: `${from}:*` })).filter((u) => u >= from),
      uidsSince: (day) => uids({ since: day }),
      async *fetch(list) {
        if (list.length === 0) return;
        for await (const m of client.fetch(list.join(','), { uid: true, source: true }, { uid: true })) {
          if (m.source) yield { uid: m.uid, source: m.source };
        }
      },
      close: async () => lock.release(),
    };
  }

  async logout(): Promise<void> {
    await this.client.logout();
  }
}
