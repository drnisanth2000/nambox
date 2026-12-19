// GB2: content-free SSE event bus for live UI invalidation.
// Emits ONLY event type, optional record UUID, and timestamp — never subjects, bodies, fields, or PII.
// Supports optional tenant scoping, session/passkey disconnect on logout/revocation, and clean eviction.

export type LiveEventType =
  | 'records.changed'
  | 'proposals.changed'
  | 'actions.changed'
  | 'record.erased';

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
    for (const entry of this.subscribers) {
      if (tenantId !== undefined && entry.tenantId !== undefined && entry.tenantId !== tenantId) {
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

  disconnectBySession(sessionId: string): void {
    for (const entry of this.subscribers) {
      if (entry.sessionId === sessionId) {
        this.subscribers.delete(entry);
        entry.onClose?.();
      }
    }
  }

  disconnectByPasskey(passkeyId: string): void {
    for (const entry of this.subscribers) {
      if (entry.passkeyId === passkeyId) {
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
