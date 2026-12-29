// Background mail action worker: polls Postgres for approved, unsettled Gmail actions
// (changes, sends, drafts, and batch Trash/undo), connects to Gmail ONLY when ready work
// exists (zero idle IMAP connections), runs MailActionRunner + MailCleanupRunner, and
// shuts down cleanly without leaving half-run ticks or open sockets.
import type { Sql } from 'postgres';
import type { ActionType } from '../../../../web/src/api/contract.js';
import {
  GMAIL_CHANGE_TYPES, MAIL_CLEANUP_TYPES, MAIL_DRAFT_TYPES, MAIL_SEND_TYPES, MAIL_UNSUBSCRIBE_TYPES,
} from '../../../../web/src/api/core/actions.js';
import { withTenant } from '../../db/tenant.js';
import { MailCleanupRunner, type CleanupRunReport } from './cleanup.js';
import { MailActionRunner, type RunReport } from './runner.js';
import type { MailSender } from './send.js';
import type { StagedAttachmentStore } from './stagedAttachments.js';
import type { DraftMessage, DraftSaved, GmailWriter } from './writer.js';

export type ManagedGmailWriter = GmailWriter & {
  saveDraft(draft: DraftMessage): Promise<DraftSaved>;
  logout(): Promise<void>;
};

export interface MailWorkerOptions {
  sql: Sql;
  tenantId: string;
  /** Called ONLY when at least one approved, ready mail action is waiting in Postgres. */
  connectWriter: () => Promise<ManagedGmailWriter>;
  /** Optional SMTP sender for mail.reply / mail.new / mail.forward. */
  sender?: MailSender;
  /** Optional encrypted staged attachment store for outgoing mail attachments (R3-18). */
  stagedAttachments?: StagedAttachmentStore;
  /** Poll interval in milliseconds (default 5,000 ms). */
  pollIntervalMs?: number;
  now?: () => Date;
  onError?: (err: unknown) => void;
}

export interface MailWorkerTickResult {
  ran: boolean;
  actions?: RunReport;
  cleanup?: CleanupRunReport;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;

export class MailWorker {
  private readonly pollIntervalMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private runId = 0;
  private inFlight: Promise<MailWorkerTickResult> | null = null;

  constructor(private readonly o: MailWorkerOptions) {
    const interval = o.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (!Number.isInteger(interval) || interval < 100 || interval > 2_147_483_647) {
      throw new RangeError('pollIntervalMs must be an integer between 100 and 2147483647');
    }
    this.pollIntervalMs = interval;
  }

  private now(): Date {
    return this.o.now?.() ?? new Date();
  }

  private watchedTypes(): ActionType[] {
    const types: ActionType[] = [
      ...GMAIL_CHANGE_TYPES,
      ...MAIL_CLEANUP_TYPES,
      ...MAIL_DRAFT_TYPES,
      ...MAIL_UNSUBSCRIBE_TYPES,
    ];
    if (this.o.sender) types.push(...MAIL_SEND_TYPES);
    return types;
  }

  /** Fast DB-only check: returns true if any approved mail action is ready and kill switch is OFF. */
  private async hasReadyWork(): Promise<boolean> {
    const types = this.watchedTypes();
    const now = this.now();
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const [ks] = await tx<{ is_on: boolean }[]>`
        SELECT is_on FROM kill_switches WHERE tenant_id = ${this.o.tenantId}
      `;
      if (ks?.is_on) return false;
      const [row] = await tx<{ exists: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
            FROM action_proposals a
           WHERE a.state = 'approved'
             AND a.outcome IS NULL
             AND a.action_type = ANY(${types})
             AND (
               a.params->>'after_action_id' IS NULL
               OR EXISTS (
                 SELECT 1 FROM action_proposals b
                  WHERE b.id::text = a.params->>'after_action_id'
                    AND (
                      b.outcome IS NOT NULL
                      OR b.state IN ('refused', 'expired', 'superseded')
                      OR (b.state = 'pending' AND b.expires_at <= ${now})
                    )
               )
             )
        ) AS exists
      `;
      return row?.exists === true;
    });
  }

  /** Executes one non-overlapping poll cycle. */
  async tick(): Promise<MailWorkerTickResult> {
    if (this.inFlight) return this.inFlight;
    const run = this.runOnce();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async runOnce(): Promise<MailWorkerTickResult> {
    if (this.o.stagedAttachments) {
      await this.o.stagedAttachments.sweepExpired(this.now()).catch(() => {});
    }
    if (!(await this.hasReadyWork())) {
      return { ran: false };
    }
    const writer = await this.o.connectWriter();
    try {
      const actionRunner = new MailActionRunner({
        sql: this.o.sql,
        tenantId: this.o.tenantId,
        writer,
        ...(this.o.sender ? { sender: this.o.sender } : {}),
        ...(this.o.stagedAttachments ? { stagedAttachments: this.o.stagedAttachments } : {}),
        ...(this.o.now ? { now: this.o.now } : {}),
      });
      const cleanupRunner = new MailCleanupRunner({
        sql: this.o.sql,
        tenantId: this.o.tenantId,
        writer,
        ...(this.o.now ? { now: this.o.now } : {}),
      });
      const actions = await actionRunner.runApproved();
      const cleanup = await cleanupRunner.runApproved();
      return { ran: true, actions, cleanup };
    } finally {
      await writer.logout().catch(() => {});
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.runId += 1;
    const myRunId = this.runId;
    const scheduleNext = () => {
      if (!this.running || this.runId !== myRunId) return;
      this.timer = setTimeout(async () => {
        this.timer = null;
        if (!this.running || this.runId !== myRunId) return;
        try {
          await this.tick();
        } catch (err) {
          try {
            this.o.onError?.(err);
          } catch {
            // Never let an error callback cause an unhandled rejection.
          }
        } finally {
          scheduleNext();
        }
      }, this.pollIntervalMs);
      this.timer.unref?.();
    };
    scheduleNext();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.runId += 1;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.catch(() => {});
    }
  }
}
