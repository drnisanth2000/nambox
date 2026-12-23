// B2, live mail (design §3): new mail is picked up within about a minute. With IMAP IDLE, Gmail says
// when something changed and NamBox looks at once; without it, NamBox looks every `pollMs`.
import { ImapConnectionClosedError, type MailClient } from '../in/client.js';
import type { ImportReport, MailImporter } from '../in/import.js';
import type { GmailSync, SyncReport } from './sync.js';

export interface LiveMailOptions {
  client: MailClient;
  importer: MailImporter;
  sync: GmailSync;
  folder?: string;
  /** Use IDLE when Gmail offers it. Off: poll. */
  idle?: boolean;
  /** How often to look without news; also the longest IDLE wait. */
  pollMs?: number;
  /** Optional hook fired right before an active import/sync round starts (never during IDLE sleep). */
  onRoundStart?: () => void;
  /** Told after each round; never given mail content. May be async and is awaited before IDLE/next round. */
  onRound?: (round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }) => Promise<void> | void;
  /** Optional hook fired when an active round finishes (including abort/error). */
  onRoundEnd?: () => void;
}

export class LiveMail {
  private readonly folder: string;
  private readonly pollMs: number;

  constructor(private readonly o: LiveMailOptions) {
    this.folder = o.folder ?? 'INBOX';
    this.pollMs = o.pollMs ?? 60_000;
    if (!Number.isInteger(this.pollMs) || this.pollMs < 1 || this.pollMs > 2_147_483_647) {
      throw new RangeError('pollMs must be a positive 32-bit integer');
    }
  }

  /** One round: new mail first, then changes made in Gmail. */
  async round(signal?: AbortSignal): Promise<{ imported: ImportReport; synced: SyncReport }> {
    const imported = await this.o.importer.importNew(signal);
    if (signal?.aborted) {
      return { imported, synced: { changed: 0, echoes: 0, conflicts: 0 } };
    }
    const synced = await this.o.sync.run();
    return { imported, synced };
  }

  /** Runs until the signal aborts. A failed round is reported and the next one still runs. */
  async run(signal: AbortSignal): Promise<void> {
    const notify = async (round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }) => {
      try {
        await this.o.onRound?.(round);
      } catch {
        // Reporting errors must never stop the live mail loop.
      }
    };
    while (!signal.aborted) {
      let failed = false;
      let roundStarted = false;
      try {
        this.o.onRoundStart?.();
        roundStarted = true;
      } catch {
        // Observer errors must never stop the live mail loop.
      }
      try {
        const result = await this.round(signal);
        if (signal.aborted) break;
        await notify({ ...result, failed: false });
      } catch {
        failed = true;
        await notify({ failed: true }); // no detail: an error here may quote a mail
      } finally {
        if (roundStarted) {
          try {
            this.o.onRoundEnd?.();
          } catch {
            // Observer errors must never stop the live mail loop.
          }
        }
      }
      if (signal.aborted) break;
      if (this.o.idle && !failed) {
        const started = Date.now();
        let waited = false;
        try {
          waited = await this.o.client.waitForNews(this.folder, this.pollMs, signal);
        } catch (err) {
          if (err instanceof ImapConnectionClosedError) {
            await notify({ failed: true });
            if (signal.aborted) break;
            await sleep(this.pollMs, signal);
            continue;
          }
          waited = false;
        }
        const elapsed = Date.now() - started;
        if (!waited && !signal.aborted && elapsed < Math.floor(this.pollMs / 2)) {
          await sleep(Math.max(0, this.pollMs - elapsed), signal);
        }
      } else {
        await sleep(this.pollMs, signal);
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
