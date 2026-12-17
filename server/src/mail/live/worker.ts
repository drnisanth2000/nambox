// Reconnecting background worker for inbound Gmail IMAP unread import (B1) + live sync (B2).
// Opens Gmail read-only, runs `importUnread()` once until clean, then runs `LiveMail`
// (`importNew()` + `GmailSync`) with automatic reconnect if Gmail drops an idle socket.
import type { Sql } from 'postgres';
import { classify } from '../../ai/gate/index.js';
import type { MailClient } from '../in/client.js';
import { MailImporter, type Gate, type ImportReport } from '../in/import.js';
import { LiveMail } from './live.js';
import { DatabaseOwnWrites } from './ownWrites.js';
import { GmailSync, type SyncReport } from './sync.js';

export interface MailSyncWorkerOptions {
  sql: Sql;
  tenantId: string;
  /** Opens a fresh read-only IMAP MailClient on start and after any connection failure. */
  connectClient: () => Promise<MailClient>;
  /** Defaults to C1's deterministic patient-mail gate (`classify`). */
  gate?: Gate;
  folder?: string;
  batchSize?: number;
  idle?: boolean;
  /** Polling / IDLE window in ms (default 60s). */
  pollMs?: number;
  /** Backoff before reconnecting after an error (default 30s). */
  retryDelayMs?: number;
  now?: () => Date;
  onRound?: (round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }) => void;
  /** Never receives mail contents or secrets. */
  onError?: (err: unknown) => void;
}

const DEFAULT_POLL_MS = 60_000;
const DEFAULT_RETRY_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 3_000;

export const defaultPatientGate: Gate = (m) => classify({
  from: m.from,
  subject: m.subject,
  body: m.text,
  attachmentNames: m.attachments.map((a) => a.name),
}).verdict;

async function safeLogout(client: MailClient): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.logout(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('IMAP logout timeout')), LOGOUT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Ignore close errors on already-broken sockets.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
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

export class MailSyncWorker {
  private readonly pollMs: number;
  private readonly retryDelayMs: number;
  private readonly folder: string;
  private readonly gate: Gate;
  private readonly idle: boolean;

  private running = false;
  private runId = 0;
  private controller: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private unreadSynced = false;

  constructor(private readonly o: MailSyncWorkerOptions) {
    this.pollMs = o.pollMs ?? DEFAULT_POLL_MS;
    this.retryDelayMs = o.retryDelayMs ?? DEFAULT_RETRY_MS;
    this.folder = o.folder ?? 'INBOX';
    this.gate = o.gate ?? defaultPatientGate;
    this.idle = o.idle ?? true;
    if (!Number.isInteger(this.pollMs) || this.pollMs < 1 || this.pollMs > 2_147_483_647) {
      throw new RangeError('pollMs must be a positive 32-bit integer');
    }
    if (!Number.isInteger(this.retryDelayMs) || this.retryDelayMs < 0 || this.retryDelayMs > 2_147_483_647) {
      throw new RangeError('retryDelayMs must be a non-negative 32-bit integer');
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const myRunId = ++this.runId;
    const controller = new AbortController();
    this.controller = controller;
    this.loopPromise = this.loop(myRunId, controller.signal);
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loopPromise) return;
    this.running = false;
    this.runId += 1;
    this.controller?.abort();
    const pending = this.loopPromise;
    this.controller = null;
    this.loopPromise = null;
    if (pending) {
      await pending.catch(() => {});
    }
  }

  private notifyError(err: unknown): void {
    try {
      this.o.onError?.(err);
    } catch {
      // Never let a logging callback crash the sync loop.
    }
  }

  private notifyRound(round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }): void {
    try {
      this.o.onRound?.(round);
    } catch {
      // Never let a round callback crash the sync loop.
    }
  }

  private async loop(myRunId: number, signal: AbortSignal): Promise<void> {
    while (this.running && this.runId === myRunId && !signal.aborted) {
      let client: MailClient | null = null;
      try {
        client = await this.o.connectClient();
        if (!this.running || this.runId !== myRunId || signal.aborted) break;

        const importer = new MailImporter({
          sql: this.o.sql,
          tenantId: this.o.tenantId,
          client,
          gate: this.gate,
          folder: this.folder,
          ...(this.o.batchSize !== undefined ? { batchSize: this.o.batchSize } : {}),
          ...(this.o.now ? { now: this.o.now } : {}),
        });

        if (!this.unreadSynced) {
          const unreadReport = await importer.importUnread();
          if (unreadReport.failed === 0) {
            this.unreadSynced = true;
          }
          this.notifyRound({ imported: unreadReport, failed: unreadReport.failed > 0 });
          if (!this.running || this.runId !== myRunId || signal.aborted) break;
        }

        const ownWrites = new DatabaseOwnWrites({ sql: this.o.sql, tenantId: this.o.tenantId });
        const sync = new GmailSync({
          sql: this.o.sql,
          tenantId: this.o.tenantId,
          client,
          ownWrites,
          folder: this.folder,
          ...(this.o.now ? { now: this.o.now } : {}),
        });

        // Abort this connection's LiveMail loop if either stop() fires or a round fails
        // (so a dropped IMAP socket reconnects cleanly instead of reusing a dead client).
        const sessionController = new AbortController();
        const onOuterAbort = () => sessionController.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });
        let sessionFailed = false;
        try {
          const live = new LiveMail({
            client,
            importer,
            sync,
            folder: this.folder,
            idle: this.idle,
            pollMs: this.pollMs,
            onRound: (round) => {
              this.notifyRound(round);
              if (round.failed) {
                sessionFailed = true;
                sessionController.abort();
              }
            },
          });
          await live.run(sessionController.signal);
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
        }

        if (sessionFailed && !signal.aborted) {
          this.notifyError(new Error('Inbound mail sync round failed; reconnecting'));
        }
      } catch (err) {
        if (!signal.aborted) {
          this.notifyError(err);
        }
      } finally {
        if (client) {
          await safeLogout(client);
        }
      }

      if (this.running && this.runId === myRunId && !signal.aborted) {
        await sleep(this.retryDelayMs, signal);
      }
    }
  }
}
