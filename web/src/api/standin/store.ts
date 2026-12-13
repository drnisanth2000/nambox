import type {
  Account, ActionProposal, AuditEvent, KillSwitchState, Proposal, Registry, Version,
} from '../contract';

export interface StoredRecord { id: string; kind: string; current_version_id: string }

export type IdempotencyEntry = { ok: true; value: unknown } | { ok: false; error: unknown };

/** Plain data in Maps, so the write methods in Tasks 4 and 5 add to it without reshaping it. */
export interface Store {
  account: Account;
  registry: Registry;
  records: Map<string, StoredRecord>;
  versions: Map<string, Version>;
  proposals: Map<string, Proposal>;
  actionProposals: Map<string, ActionProposal>;
  audit: AuditEvent[];
  killSwitch: KillSwitchState;
  idempotency: Map<string, IdempotencyEntry>;
}

const counters = new WeakMap<Store, Map<string, number>>();

/** A readable id such as `proposal-7`. Counts per prefix, per store. */
export function newId(store: Store, prefix: string): string {
  let byPrefix = counters.get(store);
  if (!byPrefix) {
    byPrefix = new Map();
    counters.set(store, byPrefix);
  }
  const next = (byPrefix.get(prefix) ?? 0) + 1;
  byPrefix.set(prefix, next);
  return `${prefix}-${next}`;
}
