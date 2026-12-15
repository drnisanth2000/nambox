import type {
  Account, ActionProposal, AuditEvent, Budgets, DecodeMismatch, Device, KillSwitchState, MailChoice,
  Proposal, Registry, Rule, SetupState, Version,
} from '../contract';

export interface StoredRecord { id: string; kind: string; current_version_id: string }

/** What the stand-in knows about one study mail, including what the card may not show yet. */
export interface StudyEntry { mail_id: string; in_study: boolean; blind: boolean;
  left_source: 'rules' | 'ai'; rules_choice: MailChoice; ai_choice: MailChoice; decided: MailChoice | null }

export type IdempotencyEntry = { method: string } & ({ ok: true; value: unknown } | { ok: false; error: unknown });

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
  // PROVISIONAL: first-release stand-in state (A7)
  rules: Map<string, Rule>;
  study: Map<string, StudyEntry>;
  decodeMismatches: Map<string, DecodeMismatch>;
  budgets: Budgets;
  setup: SetupState;
  devices: Map<string, Device>;
}

const counters = new WeakMap<Store, Map<string, number>>();

function taken(store: Store, id: string): boolean {
  return store.records.has(id) || store.versions.has(id) || store.proposals.has(id)
    || store.actionProposals.has(id) || store.audit.some((e) => e.id === id)
    || store.rules.has(id) || store.decodeMismatches.has(id) || store.devices.has(id);
}

/** A readable id such as `proposal-7`. Counts per prefix, per store, and skips any id already in use. */
export function newId(store: Store, prefix: string): string {
  let byPrefix = counters.get(store);
  if (!byPrefix) {
    byPrefix = new Map();
    counters.set(store, byPrefix);
  }
  let n = byPrefix.get(prefix) ?? 0;
  let id: string;
  do {
    n += 1;
    id = `${prefix}-${n}`;
  } while (taken(store, id));
  byPrefix.set(prefix, n);
  return id;
}
