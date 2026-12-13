import type {
  Account, ActionProposal, ActionType, AuditEvent, IntentItem, KillSwitchState, NamBoxApi,
  Proposal, ProposalIntent, QueryPage, RecordQuery, RecordView, RefusalReason, Registry, Version,
} from '../contract';
import { systemClock, type Clock } from '../clock';
import { ApiError } from '../errors';
import { buildFixtures } from './fixtures';
import { runQuery } from './query';
import type { Store } from './store';

export interface StandInOptions {
  clock?: Clock;
  store?: Store;
  latencyMs?: number;
  loseResponseAfterWrite?: (method: string) => boolean;
}

/** The in-browser stand-in for the server. Everything lives in memory; a reload resets it. */
export class StandInApi implements NamBoxApi {
  protected readonly clock: Clock;
  protected readonly store: Store;
  protected readonly latencyMs: number;
  protected readonly loseResponseAfterWrite: (method: string) => boolean;

  constructor(opts: StandInOptions & { store: Store }) {
    this.clock = opts.clock ?? systemClock;
    this.store = opts.store;
    this.latencyMs = opts.latencyMs ?? 0; // Task 5 applies it
    this.loseResponseAfterWrite = opts.loseResponseAfterWrite ?? (() => false); // Task 5 applies it
  }

  static async create(opts: Omit<StandInOptions, 'store'> & { store?: Store } = {}): Promise<StandInApi> {
    const clock = opts.clock ?? systemClock;
    const store = opts.store ?? (await buildFixtures(clock.now()));
    return new StandInApi({ ...opts, clock, store });
  }

  async getAccount(): Promise<Account> {
    return structuredClone(this.store.account);
  }

  async getRegistry(): Promise<Registry> {
    return structuredClone(this.store.registry);
  }

  private view(id: string): RecordView {
    const rec = this.store.records.get(id);
    const current = rec && this.store.versions.get(rec.current_version_id);
    if (!rec || !current) throw new ApiError(404, 'not_found', `No record ${id}`);
    return { id: rec.id, kind: rec.kind, current: structuredClone(current) };
  }

  async queryRecords(q: RecordQuery): Promise<QueryPage> {
    const all = [...this.store.records.keys()].map((id) => this.view(id));
    return { rows: runQuery(this.store.registry, all, q), next_cursor: null };
  }

  async getRecord(id: string): Promise<RecordView> {
    return this.view(id);
  }

  async getVersions(id: string): Promise<Version[]> {
    if (!this.store.records.has(id)) throw new ApiError(404, 'not_found', `No record ${id}`);
    return [...this.store.versions.values()]
      .filter((v) => v.record_id === id)
      .sort((a, b) => a.seq - b.seq)
      .map((v) => structuredClone(v));
  }

  async getVersion(id: string, vid: string): Promise<Version> {
    const v = this.store.versions.get(vid);
    if (!this.store.records.has(id) || !v || v.record_id !== id) {
      throw new ApiError(404, 'not_found', `No version ${vid} of ${id}`);
    }
    return structuredClone(v);
  }

  async listProposals(): Promise<Proposal[]> {
    const now = this.clock.now().getTime();
    return [...this.store.proposals.values()]
      .filter((p) => p.state === 'pending' && new Date(p.expires_at).getTime() > now)
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .map((p) => structuredClone(p));
  }

  async listActionProposals(): Promise<ActionProposal[]> {
    return [...this.store.actionProposals.values()]
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .map((p) => structuredClone(p));
  }

  async getAudit(): Promise<AuditEvent[]> {
    return [...this.store.audit]
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
      .map((e) => structuredClone(e));
  }

  async getKillSwitch(): Promise<KillSwitchState> {
    return { ...this.store.killSwitch };
  }

  // Writes arrive in Tasks 4 and 5.
  createProposal(_intent: ProposalIntent, _key: string): Promise<Proposal> { throw new Error('not yet'); }
  approveProposal(_id: string, _hashes: string[], _key: string): Promise<Version[]> { throw new Error('not yet'); }
  refuseProposal(_id: string, _r: RefusalReason, _n: string, _key: string): Promise<Proposal> { throw new Error('not yet'); }
  editRecord(_id: string, _bv: string, _bh: string,
    _intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, _key: string): Promise<Version> { throw new Error('not yet'); }
  createActionProposal(_t: ActionType, _p: Record<string, unknown>, _r: string,
    _about: string | null, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  approveAction(_id: string, _h: string, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  refuseAction(_id: string, _r: RefusalReason, _n: string, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  setKillSwitch(_on: boolean, _key: string): Promise<KillSwitchState> { throw new Error('not yet'); }
}
