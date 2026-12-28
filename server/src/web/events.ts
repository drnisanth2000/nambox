// GB2: content-free SSE event bus for live UI invalidation.
// Emits ONLY event type, optional record UUID, and timestamp — never subjects, bodies, fields, or PII.
// Supports optional tenant scoping, session/passkey disconnect on logout/revocation, and clean eviction.

export type LiveEventType =
  | 'records.changed'
  | 'proposals.changed'
  | 'proposals.progress'
  | 'actions.changed'
  | 'record.erased'
  | 'taxonomy.updated';

export interface LiveEvent {
  type: LiveEventType;
  record_id?: string;
  at: string;
}

export interface SubscriptionOptions {
  tenantId?: string;
  sessionId?: string;
  passkeyId?: string;
  onClose?: () => void;
}

interface SubscriberEntry {
  fn: (event: LiveEvent) => void;
  tenantId?: string;
  sessionId?: string;
  passkeyId?: string;
  onClose?: () => void;
}

const MAX_SUBSCRIBERS = 64;

export class EventBus {
  private readonly subscribers = new Set<SubscriberEntry>();
  private readonly internalListeners = new Set<{ fn: (event: LiveEvent) => void; tenantId?: string }>();

  /** Registers an internal server-side listener (e.g. cache invalidation) outside SSE subscriber limits/size. */
  onInternal(fn: (event: LiveEvent) => void, opts: { tenantId?: string } = {}): () => void {
    const entry = {
      fn,
      ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
    };
    this.internalListeners.add(entry);
    return () => {
      this.internalListeners.delete(entry);
    };
  }

  subscribe(fn: (event: LiveEvent) => void, opts: SubscriptionOptions = {}): () => void {
    if (this.subscribers.size >= MAX_SUBSCRIBERS) {
      const oldest = this.subscribers.values().next().value;
      if (oldest) {
        this.subscribers.delete(oldest);
        oldest.onClose?.();
      }
    }
    const entry: SubscriberEntry = {
      fn,
      ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
      ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts.passkeyId !== undefined ? { passkeyId: opts.passkeyId } : {}),
      ...(opts.onClose !== undefined ? { onClose: opts.onClose } : {}),
    };
    this.subscribers.add(entry);
    return () => {
      this.subscribers.delete(entry);
    };
  }

  publish(type: LiveEventType, recordId?: string, tenantId?: string): void {
    const event: LiveEvent = {
      type,
      ...(recordId ? { record_id: recordId } : {}),
      at: new Date().toISOString(),
    };
    for (const internal of this.internalListeners) {
      if (internal.tenantId !== tenantId) continue;
      try {
        internal.fn(event);
      } catch {
        // Internal cache hooks must never break SSE broadcast.
      }
    }
    for (const entry of this.subscribers) {
      if (entry.tenantId !== tenantId) {
        continue;
      }
      try {
        entry.fn(event);
      } catch {
        this.subscribers.delete(entry);
        entry.onClose?.();
      }
    }
  }

  disconnectBySession(sessionId: string, tenantId?: string): void {
    for (const entry of this.subscribers) {
      if (entry.sessionId === sessionId && (tenantId === undefined || entry.tenantId === tenantId)) {
        this.subscribers.delete(entry);
        entry.onClose?.();
      }
    }
  }

  disconnectByPasskey(passkeyId: string, tenantId?: string): void {
    const normalized = passkeyId.toLowerCase();
    for (const entry of this.subscribers) {
      if (
        entry.passkeyId?.toLowerCase() === normalized
        && (tenantId === undefined || entry.tenantId === tenantId)
      ) {
        this.subscribers.delete(entry);
        entry.onClose?.();
      }
    }
  }

  get size(): number {
    return this.subscribers.size;
  }

  clear(): void {
    for (const entry of this.subscribers) {
      entry.onClose?.();
    }
    this.subscribers.clear();
  }
}

import type { Sql } from 'postgres';
import { withTenant } from '../db/tenant.js';

export interface CommittedAuditFeedOptions {
  sql: Sql;
  tenantId: string;
  eventBus: EventBus;
  intervalMs?: number;
  onError?: (err: unknown) => void;
}

/**
 * RLS-scoped, post-commit event feed derived strictly from canonical `audit_events`.
 * Avoids coupling Delete Forever commits to Postgres NOTIFY queue capacity and never
 * broadcasts identifiers across a database-wide notification channel.
 */
export class CommittedAuditFeed {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly eventBus: EventBus;
  private readonly intervalMs: number;
  private readonly onError?: (err: unknown) => void;
  private lastSeq = 0n;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<number> | null = null;
  private stopped = false;

  constructor(opts: CommittedAuditFeedOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.eventBus = opts.eventBus;
    this.intervalMs = opts.intervalMs ?? 2_000;
    if (opts.onError !== undefined) this.onError = opts.onError;
  }

  /** Positions cursor at current max audit seq so historical events are never replayed on boot. */
  async init(): Promise<void> {
    const maxSeq = await withTenant(this.sql, this.tenantId, async (tx) => {
      const [row] = await tx<{ max_seq: string }[]>`
        SELECT coalesce(max(seq), 0)::text AS max_seq FROM audit_events`;
      return row?.max_seq ?? '0';
    });
    this.lastSeq = BigInt(maxSeq);
  }

  /**
   * Reads newly committed audit rows after `lastSeq`, coalesces repeated non-erasure change events
   * per batch, and always delivers every distinct `record.erased` event.
   */
  async pollOnce(): Promise<number> {
    if (this.inflight) return this.inflight;
    const run = (async () => {
      const rows = await withTenant(this.sql, this.tenantId, (tx) =>
        tx<{
          seq: string;
          action: string;
          outcome: string;
          record_id: string | null;
          has_erased_version: boolean;
        }[]>`
          SELECT a.seq::text,
                 a.action,
                 a.outcome,
                 a.record_id,
                 (a.action = 'record.erase'
                  AND a.outcome = 'committed'
                  AND a.record_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM record_versions v
                     WHERE v.record_id = a.record_id AND v.erased_at IS NOT NULL
                  )) AS has_erased_version
            FROM audit_events a
           WHERE a.seq > ${this.lastSeq.toString()}::bigint
           ORDER BY a.seq ASC
           LIMIT 100`,
      );
      let recordsChanged = false;
      let proposalsChanged = false;
      let actionsChanged = false;
      const erasedIds = new Set<string>();
      for (const row of rows) {
        const seq = BigInt(row.seq);
        if (seq > this.lastSeq) this.lastSeq = seq;
        if (row.has_erased_version && row.record_id) {
          erasedIds.add(row.record_id);
        } else if (row.action.startsWith('mail.') || row.action.startsWith('record.')) {
          recordsChanged = true;
        } else if (row.action.startsWith('proposal.')) {
          proposalsChanged = true;
        } else if (
          row.action.startsWith('action.')
          || row.action === 'helper.job_succeeded'
          || row.action === 'helper.job_failed'
        ) {
          actionsChanged = true;
        }
      }
      if (recordsChanged) this.eventBus.publish('records.changed', undefined, this.tenantId);
      if (proposalsChanged) this.eventBus.publish('proposals.changed', undefined, this.tenantId);
      if (actionsChanged) this.eventBus.publish('actions.changed', undefined, this.tenantId);
      for (const erasedId of erasedIds) {
        this.eventBus.publish('record.erased', erasedId, this.tenantId);
      }
      return rows.length;
    })();
    this.inflight = run;
    try {
      return await run;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  start(): void {
    if (this.timer !== null || this.stopped) return;
    const schedule = (delayMs: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        let count = 0;
        void this.pollOnce()
          .then((n) => {
            count = n;
          })
          .catch((err) => {
            this.onError?.(err);
          })
          .finally(() => {
            schedule(count >= 100 ? 0 : this.intervalMs);
          });
      }, delayMs);
    };
    schedule(this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      await this.inflight.catch(() => {});
    }
  }
}
