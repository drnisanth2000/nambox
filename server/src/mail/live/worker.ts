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

export interface MailSyncStatus {
  lastPulledAt: string | null;
  syncing: boolean;
  lastError: string | null;
}

export interface MailSyncSummary {
  imported: number;
  already_had: number;
  held: number;
  failed: number;
  changed: number;
  conflicts: number;
  triage_failed: number;
}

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
  /** Optional workspace tags for two-way Gmail label sync (B6). */
  workspaceTags?: readonly string[];
  now?: () => Date;
  /** Optional post-import hook (e.g. Rules + PDF filing auto-proposals) invoked when new mails arrive. */
  onImported?: (
    report: ImportReport,
    client: MailClient,
    mailIds: string[],
  ) => Promise<{ failed?: number; failedIds?: readonly string[] } | void> | { failed?: number; failedIds?: readonly string[] } | void;
  onRound?: (round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }) => void;
  /** Never receives mail contents or secrets. */
  onError?: (err: unknown) => void;
}

const DEFAULT_POLL_MS = 60_000;
const DEFAULT_RETRY_MS = 30_000;
const LOGOUT_TIMEOUT_MS = 3_000;
const MAX_UNREAD_RETRIES = 3;
const MAX_TRIAGE_ATTEMPTS = 3;

export const defaultPatientGate: Gate = (m) => classify({
  from: m.from,
  ...(m.fromName ? { fromName: m.fromName } : {}),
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

async function connectWithAbort(
  connectClient: () => Promise<MailClient>,
  signal: AbortSignal,
): Promise<MailClient | null> {
  if (signal.aborted) return null;
  let aborted = false;
  const connectPromise = connectClient();
  // Prevent unhandled rejection if connect rejects after we already aborted.
  connectPromise.catch(() => {});

  return await new Promise<MailClient | null>((resolve, reject) => {
    const onAbort = () => {
      aborted = true;
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    connectPromise.then(
      (client) => {
        signal.removeEventListener('abort', onAbort);
        if (aborted || signal.aborted) {
          void safeLogout(client);
          resolve(null);
          return;
        }
        resolve(client);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (aborted || signal.aborted) {
          resolve(null);
          return;
        }
        reject(err);
      },
    );
  });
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
  private stopping = false;
  private runId = 0;
  private controller: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private syncNowController: AbortController | null = null;
  private syncNowPromise: Promise<MailSyncSummary> | null = null;
  private unreadSynced = false;
  private unreadExhausted = false;
  private unreadFailures = 0;
  /** Committed ordinary mail IDs awaiting successful post-import triage (survives GmailSync/transient errors). */
  private readonly pendingTriageIds = new Set<string>();
  private readonly inFlightTriageIds = new Set<string>();
  private readonly triageAttempts = new Map<string, number>();
  private lastPulledAt: string | null = null;
  private activeSyncOps = 0;
  private lastError: string | null = null;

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

  /** Returns live sync status for GET /api/v1/mail/sync-status (V2-33). */
  getSyncStatus(): MailSyncStatus {
    return {
      lastPulledAt: this.lastPulledAt,
      syncing: this.activeSyncOps > 0,
      lastError: this.lastError,
    };
  }

  private beginSyncOp(): void {
    this.activeSyncOps += 1;
  }

  private endSyncOp(): void {
    this.activeSyncOps = Math.max(0, this.activeSyncOps - 1);
  }

  private nowIso(): string {
    return (this.o.now?.() ?? new Date()).toISOString();
  }

  /**
   * Runs one immediate inbound sync round on demand (e.g. Inbox Refresh button).
   * Concurrent calls coalesce onto the same in-flight promise so double-clicks
   * never open duplicate IMAP sessions. Rejects once shutdown begins.
   */
  syncNow(): Promise<MailSyncSummary> {
    if (this.stopping) {
      return Promise.reject(new Error('Mail sync worker is stopping'));
    }
    if (this.syncNowPromise) return this.syncNowPromise;
    const ctrl = new AbortController();
    this.syncNowController = ctrl;
    this.beginSyncOp();
    const p = this.runSyncNow(ctrl.signal).then(
      (summary) => {
        if (!ctrl.signal.aborted) {
          this.lastPulledAt = this.nowIso();
          this.lastError = summary.failed > 0 ? 'Some messages could not be synced; will retry.' : null;
        }
        return summary;
      },
      (err) => {
        if (!ctrl.signal.aborted) {
          this.lastError = sanitizeSyncError(err);
        }
        throw err;
      },
    ).finally(() => {
      this.endSyncOp();
      if (this.syncNowPromise === p) {
        this.syncNowPromise = null;
        this.syncNowController = null;
      }
    });
    this.syncNowPromise = p;
    return p;
  }

  private async runSyncNow(signal: AbortSignal): Promise<MailSyncSummary> {
    const client = await connectWithAbort(this.o.connectClient, signal);
    if (!client) {
      throw new Error('Mail sync cancelled');
    }
    try {
      if (signal.aborted) {
        throw new Error('Mail sync cancelled');
      }
      const importer = new MailImporter({
        sql: this.o.sql,
        tenantId: this.o.tenantId,
        client,
        gate: this.gate,
        folder: this.folder,
        ...(this.o.batchSize !== undefined ? { batchSize: this.o.batchSize } : {}),
        ...(this.o.now ? { now: this.o.now } : {}),
        onImportedRecord: (id) => { this.pendingTriageIds.add(id); },
      });
      const totals: ImportReport = { imported: 0, alreadyHad: 0, held: 0, failed: 0 };
      // Explicit Refresh retries unread bootstrap whenever unreadSynced is still false
      // (even if the background loop previously hit MAX_UNREAD_RETRIES).
      if (!this.unreadSynced && !signal.aborted) {
        const unread = await importer.importUnread(signal);
        totals.imported += unread.imported;
        totals.alreadyHad += unread.alreadyHad;
        totals.held += unread.held;
        totals.failed += unread.failed;
        if (!signal.aborted && unread.failed === 0) {
          this.unreadSynced = true;
          this.unreadExhausted = false;
          this.unreadFailures = 0;
        }
      }
      if (!signal.aborted) {
        const newer = await importer.importNew(signal);
        totals.imported += newer.imported;
        totals.alreadyHad += newer.alreadyHad;
        totals.held += newer.held;
        totals.failed += newer.failed;
      }

      if (signal.aborted) {
        throw new Error('Mail sync cancelled');
      }

      // Run GmailSync BEFORE post-import triage (matching live rounds) so any Gmail state
      // reconciliation writes its version first and tag proposals target the latest version.
      // Committed IDs remain in pendingTriageIds if GmailSync fails and will drain on the next round.
      const ownWrites = new DatabaseOwnWrites({ sql: this.o.sql, tenantId: this.o.tenantId });
      const sync = new GmailSync({
        sql: this.o.sql,
        tenantId: this.o.tenantId,
        client,
        ownWrites,
        folder: this.folder,
        ...(this.o.workspaceTags ? { workspaceTags: this.o.workspaceTags } : {}),
      });
      const synced = await sync.run();

      if (signal.aborted) {
        throw new Error('Mail sync cancelled');
      }

      const triageFailed = await this.drainPendingTriage(totals, client);

      if (signal.aborted) {
        throw new Error('Mail sync cancelled');
      }
      return {
        imported: totals.imported,
        already_had: totals.alreadyHad,
        held: totals.held,
        failed: totals.failed,
        changed: synced.changed,
        conflicts: synced.conflicts,
        triage_failed: triageFailed,
      };
    } finally {
      await safeLogout(client);
    }
  }

  private async drainPendingTriage(report: ImportReport, client: MailClient): Promise<number> {
    if (!this.o.onImported || this.pendingTriageIds.size === 0) return 0;
    const batch = [...this.pendingTriageIds].filter((id) => !this.inFlightTriageIds.has(id));
    if (batch.length === 0) return 0;
    for (const id of batch) this.inFlightTriageIds.add(id);
    try {
      const res = await this.o.onImported(report, client, batch);
      const failed = res && typeof res.failed === 'number' ? res.failed : 0;
      const failedIdSet = res && Array.isArray(res.failedIds)
        ? new Set(res.failedIds)
        : failed > 0
          ? new Set(batch)
          : new Set<string>();
      for (const id of batch) {
        if (!failedIdSet.has(id)) {
          this.pendingTriageIds.delete(id);
          this.triageAttempts.delete(id);
        } else {
          const attempts = (this.triageAttempts.get(id) ?? 0) + 1;
          if (attempts >= MAX_TRIAGE_ATTEMPTS) {
            this.pendingTriageIds.delete(id);
            this.triageAttempts.delete(id);
          } else {
            this.triageAttempts.set(id, attempts);
          }
        }
      }
      return failed;
    } catch (err) {
      for (const id of batch) {
        const attempts = (this.triageAttempts.get(id) ?? 0) + 1;
        if (attempts >= MAX_TRIAGE_ATTEMPTS) {
          this.pendingTriageIds.delete(id);
          this.triageAttempts.delete(id);
        } else {
          this.triageAttempts.set(id, attempts);
        }
      }
      this.notifyError(err);
      return batch.length;
    } finally {
      for (const id of batch) this.inFlightTriageIds.delete(id);
    }
  }

  start(): void {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    const myRunId = ++this.runId;
    const controller = new AbortController();
    this.controller = controller;
    const prior = this.loopPromise;
    const p = (prior ? prior.catch(() => {}) : Promise.resolve())
      .then(() => {
        if (!this.running || this.runId !== myRunId || controller.signal.aborted) return;
        return this.loop(myRunId, controller.signal);
      })
      .finally(() => {
        if (this.loopPromise === p) {
          this.loopPromise = null;
        }
      });
    this.loopPromise = p;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (!this.running && !this.loopPromise && !this.syncNowPromise) return;
    this.running = false;
    this.runId += 1;
    this.controller?.abort();
    this.controller = null;
    this.syncNowController?.abort();
    const pendingLoop = this.loopPromise;
    const pendingSyncNow = this.syncNowPromise;
    await Promise.allSettled([
      pendingLoop ? pendingLoop.catch(() => {}) : Promise.resolve(),
      pendingSyncNow ? pendingSyncNow.catch(() => {}) : Promise.resolve(),
    ]);
  }

  private notifyError(err: unknown, opts?: { preserveExisting?: boolean }): void {
    if (!opts?.preserveExisting || !this.lastError) {
      this.lastError = sanitizeSyncError(err);
    }
    try {
      this.o.onError?.(err);
    } catch {
      // Never let a logging callback crash the sync loop.
    }
  }

  private notifyRound(round: { imported?: ImportReport; synced?: SyncReport; failed: boolean }): void {
    if (!round.failed) {
      this.lastPulledAt = this.nowIso();
      if ((round.imported?.failed ?? 0) === 0) {
        this.lastError = null;
      } else {
        this.lastError = 'Some messages could not be synced; will retry.';
      }
    } else if ((round.imported?.failed ?? 0) > 0) {
      this.lastError = 'Some messages could not be synced; will retry.';
    }
    try {
      this.o.onRound?.(round);
    } catch {
      // Never let a round callback crash the sync loop.
    }
  }

  private async loop(myRunId: number, signal: AbortSignal): Promise<void> {
    while (this.running && this.runId === myRunId && !signal.aborted) {
      let client: MailClient | null = null;
      let opActive = true;
      this.beginSyncOp();
      const releaseOp = () => {
        if (opActive) {
          opActive = false;
          this.endSyncOp();
        }
      };
      try {
        client = await connectWithAbort(this.o.connectClient, signal);
        if (!client || !this.running || this.runId !== myRunId || signal.aborted) break;

        const importer = new MailImporter({
          sql: this.o.sql,
          tenantId: this.o.tenantId,
          client,
          gate: this.gate,
          folder: this.folder,
          ...(this.o.batchSize !== undefined ? { batchSize: this.o.batchSize } : {}),
          ...(this.o.now ? { now: this.o.now } : {}),
          onImportedRecord: (id) => { this.pendingTriageIds.add(id); },
        });

        let retryUnread = false;
        if (!this.unreadSynced && !this.unreadExhausted) {
          let unreadReport: ImportReport | null = null;
          try {
            unreadReport = await importer.importUnread(signal);
          } catch (err) {
            if (!this.running || this.runId !== myRunId || signal.aborted) break;
            this.unreadFailures += 1;
            if (this.unreadFailures >= MAX_UNREAD_RETRIES) {
              this.unreadExhausted = true;
            }
            this.notifyRound({ failed: true });
            this.notifyError(err);
            retryUnread = !this.unreadExhausted;
          }
          if (unreadReport) {
            if (!this.running || this.runId !== myRunId || signal.aborted) break;
            await this.drainPendingTriage(unreadReport, client);
            if (unreadReport.failed === 0) {
              this.unreadSynced = true;
              this.unreadExhausted = false;
              this.unreadFailures = 0;
              this.notifyRound({ imported: unreadReport, failed: false });
            } else {
              this.unreadFailures += 1;
              this.notifyRound({ imported: unreadReport, failed: true });
              this.notifyError(new Error('Inbound unread import had failed messages'), { preserveExisting: true });
              if (this.unreadFailures < MAX_UNREAD_RETRIES) {
                // Retry unread bootstrap with backoff before entering live mode so transient failures
                // on older unread mail are not bypassed by importNew()'s 24h fallback window.
                retryUnread = true;
              } else {
                // Stop automatic background retries so a poison message cannot starve live mail,
                // while keeping unreadSynced=false so an explicit Inbox Refresh can still retry it.
                this.unreadExhausted = true;
              }
            }
          }
        }

        if (!retryUnread) {
          const ownWrites = new DatabaseOwnWrites({ sql: this.o.sql, tenantId: this.o.tenantId });
          const sync = new GmailSync({
            sql: this.o.sql,
            tenantId: this.o.tenantId,
            client,
            ownWrites,
            folder: this.folder,
            ...(this.o.workspaceTags ? { workspaceTags: this.o.workspaceTags } : {}),
          });

          // Abort this connection's LiveMail loop if either stop() fires or a round fails
          // (so a dropped IMAP socket reconnects cleanly instead of reusing a dead client).
          const sessionController = new AbortController();
          const onOuterAbort = () => sessionController.abort();
          signal.addEventListener('abort', onOuterAbort, { once: true });
          let sessionFailed = false;
          try {
            const liveClient = client;
            releaseOp();
            const live = new LiveMail({
              client,
              importer,
              sync,
              folder: this.folder,
              idle: this.idle,
              pollMs: this.pollMs,
              onRoundStart: () => { this.beginSyncOp(); },
              onRoundEnd: () => { this.endSyncOp(); },
              onRound: async (round) => {
                this.notifyRound(round);
                if (round.failed) {
                  // Keep pendingTriageIds intact so any committed mail is retried on reconnect.
                  sessionFailed = true;
                  sessionController.abort();
                } else {
                  if (this.pendingTriageIds.size > 0 && round.imported) {
                    await this.drainPendingTriage(round.imported, liveClient);
                  }
                  if ((round.imported?.failed ?? 0) > 0) {
                    this.notifyError(new Error('Inbound live import had failed messages'), { preserveExisting: true });
                  }
                }
              },
            });
            await live.run(sessionController.signal);
          } finally {
            signal.removeEventListener('abort', onOuterAbort);
          }

          if (sessionFailed && !signal.aborted) {
            this.notifyError(new Error('Inbound mail sync round failed; reconnecting'), { preserveExisting: true });
          }
        }
      } catch (err) {
        if (!signal.aborted) {
          this.notifyError(err);
        }
      } finally {
        releaseOp();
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

const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,40}$/;

function sanitizeSyncError(err: unknown): string {
  const raw = err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: string }).code.trim()
    : '';
  return raw && SAFE_ERROR_CODE.test(raw)
    ? `Gmail sync failed (${raw}); will retry.`
    : 'Gmail sync failed; will retry.';
}
