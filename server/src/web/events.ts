// GB2: content-free SSE event bus for live UI invalidation.
// Emits ONLY event type, optional record UUID, and timestamp — never subjects, bodies, fields, or PII.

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

type Subscriber = (event: LiveEvent) => void;

const MAX_SUBSCRIBERS = 64;

export class EventBus {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(fn: Subscriber): () => void {
    if (this.subscribers.size >= MAX_SUBSCRIBERS) {
      const oldest = this.subscribers.values().next().value;
      if (oldest) this.subscribers.delete(oldest);
    }
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  publish(type: LiveEventType, recordId?: string): void {
    const event: LiveEvent = {
      type,
      ...(recordId ? { record_id: recordId } : {}),
      at: new Date().toISOString(),
    };
    for (const fn of this.subscribers) {
      try {
        fn(event);
      } catch {
        this.subscribers.delete(fn);
      }
    }
  }

  get size(): number {
    return this.subscribers.size;
  }

  clear(): void {
    this.subscribers.clear();
  }
}
