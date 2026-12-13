import type {
  Account, ActionProposal, ActionType, AuditEvent, IntentItem, KillSwitchState, NamBoxApi,
  Proposal, ProposalIntent, QueryPage, RecordQuery, RecordView, RefusalReason, Registry, Version,
} from '../contract';
import { systemClock, type Clock } from '../clock';
import { ApiError } from '../errors';
import { buildProposal } from './builder';
import { buildFixtures } from './fixtures';
import { runQuery } from './query';
import { newId, type Store } from './store';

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

  private readonly inFlight = new Map<string, Promise<unknown>>();

  /** Looks the key up first; stores the outcome (value or ApiError) before returning or throwing it. */
  private idempotent<T>(key: string, run: () => Promise<T>): Promise<T> {
    const seen = this.store.idempotency.get(key);
    if (seen) {
      return seen.ok ? Promise.resolve(structuredClone(seen.value) as T) : Promise.reject(seen.error);
    }
    const pending = this.inFlight.get(key);
    if (pending) return pending.then((v) => structuredClone(v) as T);
    const p = (async () => {
      try {
        const value = await run();
        this.store.idempotency.set(key, { ok: true, value: structuredClone(value) });
        return value;
      } catch (e) {
        if (e instanceof ApiError) this.store.idempotency.set(key, { ok: false, error: e });
        throw e;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, p);
    return p;
  }

  private proposalOf(id: string): Proposal {
    const p = this.store.proposals.get(id);
    if (!p) throw new ApiError(404, 'not_found', `No proposal ${id}`);
    return p;
  }

  async createProposal(intent: ProposalIntent, key: string): Promise<Proposal> {
    return this.idempotent(key, async () => {
      if (intent.origin === 'owner_edit') {
        throw new ApiError(422, 'unknown_facet', 'Only an owner edit may use this origin', { facet: 'origin' });
      }
      const proposal = await buildProposal(this.store, intent, this.clock.now());
      this.store.proposals.set(proposal.id, proposal);
      return structuredClone(proposal);
    });
  }

  /** All guards, then all items commit or none do. Everything after the checks is synchronous. */
  private commit(id: string, shown: string[]): Version[] {
    const { store } = this;
    const p = this.proposalOf(id);
    const now = this.clock.now();
    if (p.state !== 'pending') throw new ApiError(409, 'proposal_not_pending', `Proposal ${id} is ${p.state}`);
    if (new Date(p.expires_at).getTime() <= now.getTime()) {
      this.audit(p, 'expired', 'proposal_expired', p.items.map((i) => i.record_id));
      throw new ApiError(409, 'proposal_expired', `Proposal ${id} has expired`);
    }
    if (shown.length !== p.items.length || p.items.some((it, i) => it.content_hash !== shown[i])) {
      throw new ApiError(422, 'hash_mismatch', 'What was shown is not what the proposal holds');
    }
    const checked = new Set<string>();
    for (const item of p.items) {
      const rec = store.records.get(item.record_id);
      if (checked.has(item.record_id)) {
        throw this.stale(p, 'record_moved', `${item.record_id} appears twice`, item, true);
      }
      checked.add(item.record_id);
      if (item.base_version_id === null) {
        if (rec) throw this.stale(p, 'already_created', `Record ${item.record_id} already exists`, item, true);
        continue;
      }
      const base = store.versions.get(item.base_version_id);
      if (!base || base.content_hash !== item.base_content_hash) {
        throw this.stale(p, 'base_moved', `The base of ${item.record_id} has changed`, item, true);
      }
      if (!rec || rec.current_version_id !== item.base_version_id) {
        throw this.stale(p, 'record_moved', `${item.record_id} has a newer version`, item, true);
      }
    }

    const at = now.toISOString();
    const out: Version[] = [];
    for (const item of p.items) {
      const rec = store.records.get(item.record_id);
      const parent = rec ? store.versions.get(rec.current_version_id)! : null;
      const seq = parent ? parent.seq + 1 : 1;
      const version: Version = {
        id: `${item.record_id}-v${seq}`, record_id: item.record_id, seq,
        parent_version_id: parent ? parent.id : null, fields: structuredClone(item.fields), body: item.body,
        trashed: item.trashed, content_hash: item.content_hash, created_at: at, created_by: 'owner',
        source: p.origin === 'owner_edit' ? 'owner_edit' : 'approval',
      };
      store.versions.set(version.id, version);
      if (rec) rec.current_version_id = version.id;
      else store.records.set(item.record_id, { id: item.record_id, kind: item.kind, current_version_id: version.id });
      out.push(version);
    }
    p.state = 'approved';
    p.decided_at = at;
    store.audit.push({
      id: newId(store, 'audit'), at, actor: 'owner',
      action: p.origin === 'owner_edit' ? 'record.edit' : 'proposal.approve',
      proposal_id: p.id, action_proposal_id: null, record_ids: p.items.map((i) => i.record_id),
      outcome: 'committed', content_hash: p.items.length === 1 ? p.items[0]?.content_hash ?? null : null,
      reason: null, receipt: null,
    });
    return out;
  }

  private audit(p: Proposal, outcome: 'conflicted' | 'expired', reason: string, recordIds: string[]): void {
    this.store.audit.push({
      id: newId(this.store, 'audit'), at: this.clock.now().toISOString(), actor: 'owner',
      action: p.origin === 'owner_edit' ? 'record.edit' : 'proposal.approve', proposal_id: p.id,
      action_proposal_id: null, record_ids: recordIds, outcome, content_hash: null, reason, receipt: null,
    });
  }

  /** The 409 for a stale item. A moved base or record supersedes the proposal: it is never re-based. */
  private stale(p: Proposal, code: 'base_moved' | 'record_moved' | 'already_created', message: string,
    item: { record_id: string }, supersede: boolean): ApiError {
    const rec = this.store.records.get(item.record_id);
    const cur = rec && this.store.versions.get(rec.current_version_id);
    if (supersede) {
      p.state = 'superseded';
      p.decided_at = this.clock.now().toISOString();
    }
    this.audit(p, 'conflicted', code, [item.record_id]);
    return new ApiError(409, code, message, {
      record_id: item.record_id,
      ...(cur ? { current: { current_version_id: cur.id, current_content_hash: cur.content_hash } } : {}),
    });
  }

  async approveProposal(id: string, shownContentHashes: string[], key: string): Promise<Version[]> {
    return this.idempotent(key, async () => structuredClone(this.commit(id, shownContentHashes)));
  }

  async refuseProposal(id: string, reason: RefusalReason, note: string, key: string): Promise<Proposal> {
    return this.idempotent(key, async () => {
      const p = this.proposalOf(id);
      if (p.state !== 'pending') throw new ApiError(409, 'proposal_not_pending', `Proposal ${id} is ${p.state}`);
      const at = this.clock.now().toISOString();
      p.state = 'refused';
      p.owner_note = note.trim() === '' ? null : note;
      p.decided_at = at;
      this.store.audit.push({
        id: newId(this.store, 'audit'), at, actor: 'owner', action: 'proposal.refuse', proposal_id: p.id,
        action_proposal_id: null, record_ids: p.items.map((i) => i.record_id), outcome: 'refused',
        content_hash: p.items.length === 1 ? p.items[0]?.content_hash ?? null : null,
        reason, receipt: null,
      });
      return structuredClone(p);
    });
  }

  async editRecord(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, key: string): Promise<Version> {
    return this.idempotent(key, async () => {
      const proposal = await buildProposal(this.store, {
        origin: 'owner_edit', rationale: '', items: [{ ...intent, record_id: id, base_version_id: baseVersionId }],
      }, this.clock.now());
      // The owner saw this base; a mismatch with the stored one is base_moved at approval.
      const item = proposal.items[0]!;
      item.base_content_hash = baseContentHash;
      this.store.proposals.set(proposal.id, proposal);
      const version = this.commit(proposal.id, [item.content_hash])[0]!;
      return structuredClone(version);
    });
  }
  createActionProposal(_t: ActionType, _p: Record<string, unknown>, _r: string,
    _about: string | null, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  approveAction(_id: string, _h: string, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  refuseAction(_id: string, _r: RefusalReason, _n: string, _key: string): Promise<ActionProposal> { throw new Error('not yet'); }
  setKillSwitch(_on: boolean, _key: string): Promise<KillSwitchState> { throw new Error('not yet'); }
}
