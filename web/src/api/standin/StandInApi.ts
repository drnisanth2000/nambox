import type {
  Account, ActionParamsByType, ActionProposal, ActionType, AuditEvent, BudgetAnswer, BudgetName, Budgets, DecodeMismatch,
  DecodeResolution, Device, FirstReleaseActionType, IntentItem, LegacyActionType, KillSwitchState, ListOptions, MailChoice, NamBoxApi, Proposal,
  ProposalIntent, QueryPage, RecordQuery, RecordView, RefusalReason, Registry, Rule, RuleInput, RulePatch,
  SetupInput, SetupState, StudyCard, StudyOutcome, StudyProposal, TagClickResult, Version,
} from '../contract';
import { checkActionParams, isForbiddenFolder, isMailRunnerAction } from '../core/actions';
import { systemClock, type Clock } from '../clock';
import { API_METHODS, WRITE_METHODS } from '../contract';
import { ApiError, checkIdempotencyKey, keyReused, NetworkError } from '../errors';
import { actionHash, canonicalJson, sha256Hex } from '../hash';
import { buildProposal, type BuildContext } from '../core/builder';
import { buildFixtures } from './fixtures';
import { runQuery } from '../core/query';
import { newId, type StudyEntry, type Store } from './store';

export interface StandInOptions {
  clock?: Clock;
  store?: Store;
  latencyMs?: number;
  loseResponseAfterWrite?: (method: string) => boolean;
  /** Optional set of verified send-as addresses; when provided, StandInApi enforces send_as_unverified like ServerApi. */
  verifiedSendAs?: Iterable<string>;
}

/** The in-browser stand-in for the server. Everything lives in memory; a reload resets it. */
export class StandInApi implements NamBoxApi {
  protected readonly clock: Clock;
  protected readonly store: Store;
  protected readonly latencyMs: number;
  protected readonly loseResponseAfterWrite: (method: string) => boolean;
  private readonly verifiedSendAs: Set<string> | null;

  constructor(opts: StandInOptions & { store: Store }) {
    this.clock = opts.clock ?? systemClock;
    this.store = opts.store;
    this.latencyMs = opts.latencyMs ?? 0;
    this.loseResponseAfterWrite = opts.loseResponseAfterWrite ?? (() => false);
    this.verifiedSendAs = opts.verifiedSendAs
      ? new Set([...opts.verifiedSendAs].map((a) => a.trim().toLowerCase()).filter(Boolean))
      : null;
    this._simulateNetwork();
  }

  /**
   * Every public method waits latencyMs first. A write that finished and stored its outcome may then
   * lose its response: the caller gets a NetworkError and retries with the same key.
   */
  private _simulateNetwork(): void {
    const writes = new Set<string>(WRITE_METHODS);
    const self = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of API_METHODS) {
      const original = self[name]!.bind(this);
      const wrapper = async (...args: unknown[]) => {
        if (this.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
        const result = await original(...args);
        if (writes.has(name) && this.loseResponseAfterWrite(name)) {
          throw new NetworkError('The response was lost on the way');
        }
        return result;
      };
      (wrapper as { _standInDefault?: boolean })._standInDefault = true;
      self[name] = wrapper;
    }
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

  private _view(id: string): RecordView {
    const rec = this.store.records.get(id);
    const current = rec && this.store.versions.get(rec.current_version_id);
    if (!rec || !current) throw new ApiError(404, 'not_found', 'No such record');
    return { id: rec.id, kind: rec.kind, current: structuredClone(current) };
  }

  _listAllRecordViews(): RecordView[] {
    return [...this.store.records.keys()].map((id) => this._view(id));
  }

  async queryRecords(q: RecordQuery): Promise<QueryPage> {
    const all = this._listAllRecordViews();
    return runQuery(this.store.registry, all, q);
  }

  async getRecord(id: string): Promise<RecordView> {
    return this._view(id);
  }

  async getVersions(id: string): Promise<Version[]> {
    if (!this.store.records.has(id)) throw new ApiError(404, 'not_found', 'No such record');
    return [...this.store.versions.values()]
      .filter((v) => v.record_id === id)
      .sort((a, b) => a.seq - b.seq)
      .map((v) => structuredClone(v));
  }

  async getVersion(id: string, vid: string): Promise<Version> {
    const v = this.store.versions.get(vid);
    if (!this.store.records.has(id) || !v || v.record_id !== id) {
      throw new ApiError(404, 'not_found', 'No such version of this record');
    }
    return structuredClone(v);
  }

  private _waitingOnly(opts: ListOptions): boolean {
    const include = opts.include ?? 'waiting';
    if (include !== 'waiting' && include !== 'all') {
      throw new ApiError(422, 'unsupported_query', 'This list option is not known');
    }
    return include === 'waiting';
  }

  async listProposals(opts: ListOptions = {}): Promise<Proposal[]> {
    const now = this.clock.now().getTime();
    const waiting = this._waitingOnly(opts);
    return [...this.store.proposals.values()]
      .filter((p) => !waiting || (p.state === 'pending' && new Date(p.expires_at).getTime() > now))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .map((p) => structuredClone(p));
  }

  async listActionProposals(opts: ListOptions = {}): Promise<ActionProposal[]> {
    this._settleExpired();
    const now = this.clock.now().getTime();
    const waiting = this._waitingOnly(opts);
    return [...this.store.actionProposals.values()]
      .filter((a) => !waiting || (a.state === 'pending' && new Date(a.expires_at).getTime() > now))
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

  private readonly inFlight = new Map<string, { method: string; promise: Promise<unknown> }>();

  /** Looks the key up first; stores the outcome (value or ApiError) before returning or throwing it. */
  private _idempotent<T>(key: string, method: string, run: () => Promise<T>): Promise<T> {
    try {
      checkIdempotencyKey(key);
    } catch (e) {
      return Promise.reject(e);
    }
    const seen = this.store.idempotency.get(key);
    if (seen && seen.method !== method) return Promise.reject(keyReused());
    if (seen) {
      return seen.ok ? Promise.resolve(structuredClone(seen.value) as T) : Promise.reject(seen.error);
    }
    const pending = this.inFlight.get(key);
    // A key still running binds its method too: only the same method waits for its answer.
    if (pending && pending.method !== method) return Promise.reject(keyReused());
    if (pending) return pending.promise.then((v) => structuredClone(v) as T);
    const p = (async () => {
      try {
        const value = await run();
        this.store.idempotency.set(key, { method, ok: true, value: structuredClone(value) });
        return value;
      } catch (e) {
        if (e instanceof ApiError) this.store.idempotency.set(key, { method, ok: false, error: e });
        throw e;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, { method, promise: p });
    return p;
  }

  /** Builds a proposal. A record that moved under it leaves a conflicted audit row, as an approval would. */
  private async _build(intent: ProposalIntent, action: string): Promise<Proposal> {
    try {
      return await buildProposal(this._buildContext(), intent, this.clock.now());
    } catch (e) {
      if (e instanceof ApiError && e.code === 'record_moved') {
        // PROVISIONAL: audit action name proposal.create, 11.4 does not list it
        this._record({ action, outcome: 'conflicted', reason: 'record_moved',
          record_ids: e.record_id ? [e.record_id] : [] });
      }
      throw e;
    }
  }

  private _buildContext(): BuildContext {
    const store = this.store;
    return {
      registry: store.registry,
      record: (id) => store.records.get(id),
      version: (id) => store.versions.get(id),
      newId: (prefix) => newId(store, prefix),
    };
  }

  private _proposalOf(id: string): Proposal {
    const p = this.store.proposals.get(id);
    if (!p) throw new ApiError(404, 'not_found', 'No such proposal');
    return p;
  }

  async createProposal(intent: ProposalIntent, key: string): Promise<Proposal> {
    return this._idempotent(key, 'createProposal', async () => {
      if (intent.origin === 'owner_edit') {
        // PROVISIONAL: owner_edit refusal in createProposal, 11.8 names no code (422 origin_not_allowed)
        throw new ApiError(422, 'origin_not_allowed', 'Only an owner edit may use this origin');
      }
      // PROVISIONAL: imports are an import job with its own approval, not a proposal (decision 167)
      if ((intent.origin as string) === 'import') {
        throw new ApiError(422, 'origin_not_allowed', 'Imports come in as an import job, not a proposal');
      }
      const proposal = await this._build(intent, 'proposal.create');
      this.store.proposals.set(proposal.id, proposal);
      return structuredClone(proposal);
    });
  }

  /** All guards, then all items commit or none do. Everything after the checks is synchronous. */
  private _commit(id: string, shown: string[], auditHash: string | null): Version[] {
    const { store } = this;
    const p = this._proposalOf(id);
    const now = this.clock.now();
    if (p.state !== 'pending') {
      this._audit(p, 'conflicted', 'proposal_not_pending', p.items.map((i) => i.record_id), auditHash);
      throw new ApiError(409, 'proposal_not_pending', 'This proposal was already decided');
    }
    if (new Date(p.expires_at).getTime() <= now.getTime()) {
      this._audit(p, 'expired', 'proposal_expired', p.items.map((i) => i.record_id), auditHash);
      throw new ApiError(409, 'proposal_expired', 'This proposal has expired');
    }
    if (shown.length !== p.items.length || p.items.some((it, i) => it.content_hash !== shown[i])) {
      throw new ApiError(422, 'hash_mismatch', 'What was shown is not what the proposal holds');
    }
    const checked = new Set<string>();
    for (const item of p.items) {
      const rec = store.records.get(item.record_id);
      if (checked.has(item.record_id)) {
        throw this._stale(p, 'record_moved', 'A record appears twice in this proposal', item, true, auditHash);
      }
      checked.add(item.record_id);
      if (item.base_version_id === null) {
        if (rec) throw this._stale(p, 'already_created', 'This record was already created', item, true, auditHash);
        continue;
      }
      const base = store.versions.get(item.base_version_id);
      if (!base || base.content_hash !== item.base_content_hash) {
        throw this._stale(p, 'base_moved', 'The version this was based on has changed', item, true, auditHash);
      }
      if (!rec || rec.current_version_id !== item.base_version_id) {
        throw this._stale(p, 'record_moved', 'This record has a newer version', item, true, auditHash);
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
      this._keepTagOptions(version.fields);
      if (rec) rec.current_version_id = version.id;
      else store.records.set(item.record_id, { id: item.record_id, kind: item.kind, current_version_id: version.id });
      out.push(version);
    }
    p.state = 'approved';
    p.decided_at = at;
    store.audit.push({
      id: newId(store, 'audit'), at, actor: 'owner',
      // PROVISIONAL: audit action names record.edit and proposal.approve, 11.4 does not list them
      action: p.origin === 'owner_edit' ? 'record.edit' : 'proposal.approve',
      proposal_id: p.id, action_proposal_id: null, record_ids: p.items.map((i) => i.record_id),
      outcome: 'committed', content_hash: auditHash,
      reason: null, receipt: null,
    });
    return out;
  }

  private _audit(p: Proposal, outcome: 'conflicted' | 'expired', reason: string, recordIds: string[],
    auditHash: string | null): void {
    // PROVISIONAL: audit action names record.edit and proposal.approve, 11.4 does not list them
    this._record({
      action: p.origin === 'owner_edit' ? 'record.edit' : 'proposal.approve', proposal_id: p.id,
      record_ids: recordIds, outcome, reason, content_hash: auditHash,
    });
  }

  /** The one place an audit event is built: the owner acts, nothing is linked unless given. */
  private _record(e: Pick<AuditEvent, 'action' | 'outcome'> & Partial<AuditEvent>): void {
    this.store.audit.push({
      id: newId(this.store, 'audit'), at: this.clock.now().toISOString(), actor: 'owner',
      proposal_id: null, action_proposal_id: null, record_ids: [], content_hash: null, reason: null,
      receipt: null, ...e,
    });
  }

  /** The 409 for a stale item. A moved base or record supersedes the proposal: it is never re-based. */
  private _stale(p: Proposal, code: 'base_moved' | 'record_moved' | 'already_created', message: string,
    item: { record_id: string }, supersede: boolean, auditHash: string | null): ApiError {
    const rec = this.store.records.get(item.record_id);
    const cur = rec && this.store.versions.get(rec.current_version_id);
    if (supersede) {
      // PROVISIONAL: already_created moves the proposal to superseded, 11.8 leaves its state open
      p.state = 'superseded';
      p.decided_at = this.clock.now().toISOString();
    }
    this._audit(p, 'conflicted', code, [item.record_id], auditHash);
    return new ApiError(409, code, message, {
      record_id: item.record_id,
      ...(cur ? { current: { current_version_id: cur.id, current_content_hash: cur.content_hash } } : {}),
    });
  }

  /** One item: that item's hash. Several: the hash of the item hashes in order. Async, so it runs before the sync commit. */
  private async _decisionHash(p: Proposal): Promise<string | null> {
    if (p.items.length === 1) return p.items[0]!.content_hash;
    if (p.items.length === 0) return null;
    return sha256Hex(canonicalJson(p.items.map((i) => i.content_hash)));
  }

  async approveProposal(id: string, shownContentHashes: string[], key: string): Promise<Version[]> {
    return this._idempotent(key, 'approveProposal', async () => {
      const auditHash = await this._decisionHash(this._proposalOf(id));
      return structuredClone(this._commit(id, shownContentHashes, auditHash));
    });
  }

  async refuseProposal(id: string, reason: RefusalReason, note: string, key: string): Promise<Proposal> {
    return this._idempotent(key, 'refuseProposal', async () => {
      const p = this._proposalOf(id);
      const auditHash = await this._decisionHash(p);
      if (p.state !== 'pending') {
        this._audit(p, 'conflicted', 'proposal_not_pending', p.items.map((i) => i.record_id), auditHash);
        throw new ApiError(409, 'proposal_not_pending', 'This proposal was already decided');
      }
      const at = this.clock.now().toISOString();
      p.state = 'refused';
      p.owner_note = note.trim() === '' ? null : note;
      p.decided_at = at;
      this.store.audit.push({
        id: newId(this.store, 'audit'), at, actor: 'owner', action: 'proposal.refuse', proposal_id: p.id,
        action_proposal_id: null, record_ids: p.items.map((i) => i.record_id), outcome: 'refused',
        content_hash: auditHash, reason, receipt: null,
      });
      return structuredClone(p);
    });
  }

  async editRecord(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, key: string): Promise<Version> {
    return this._idempotent(key, 'editRecord', () => this._ownerEdit(id, baseVersionId, baseContentHash, intent));
  }

  /** An owner edit: built and committed in one step (158). */
  private async _ownerEdit(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>): Promise<Version> {
    const rec = this.store.records.get(id);
    const base = this.store.versions.get(baseVersionId);
    if (rec && base && base.record_id === id && rec.current_version_id !== baseVersionId) {
      const cur = this.store.versions.get(rec.current_version_id)!;
      // PROVISIONAL: audit action name record.edit, 11.4 does not list it
      this._record({ action: 'record.edit', outcome: 'conflicted', reason: 'record_moved', record_ids: [id] });
      throw new ApiError(409, 'record_moved', 'This record has a newer version', {
        record_id: id, current: { current_version_id: cur.id, current_content_hash: cur.content_hash },
      });
    }
    const proposal = await this._build({
      origin: 'owner_edit', rationale: '', items: [{ ...intent, record_id: id, base_version_id: baseVersionId }],
    }, 'record.edit');
    // The owner saw this base; a mismatch with the stored one is base_moved at approval.
    const item = proposal.items[0]!;
    item.base_content_hash = baseContentHash;
    this.store.proposals.set(proposal.id, proposal);
    const version = this._commit(proposal.id, [item.content_hash], item.content_hash)[0]!;
    return structuredClone(version);
  }

  // PROVISIONAL: action methods (11.8): codes, audit shape and receipt are not settled
  private _actionOf(id: string): ActionProposal {
    const a = this.store.actionProposals.get(id);
    if (!a) throw new ApiError(404, 'not_found', 'No such action');
    return a;
  }

  createActionProposal<T extends FirstReleaseActionType>(actionType: T, params: ActionParamsByType[T], rationale: string,
    aboutRecordId: string | null, key: string): Promise<ActionProposal>;
  createActionProposal(actionType: LegacyActionType, params: Record<string, unknown>, rationale: string,
    aboutRecordId: string | null, key: string): Promise<ActionProposal>;
  async createActionProposal(actionType: ActionType, params: object, rationale: string,
    aboutRecordId: string | null, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'createActionProposal', () =>
      this._newAction(actionType, params as Record<string, unknown>, rationale, aboutRecordId));
  }

  private async _newAction(actionType: ActionType, rawParams: Record<string, unknown>, rationale: string,
    aboutRecordId: string | null): Promise<ActionProposal> {
    const params = checkActionParams(actionType, rawParams);
    if (typeof params.after_action_id === 'string' && !this.store.actionProposals.has(params.after_action_id)) {
      throw new ApiError(422, 'invalid_params', 'The action this one waits for does not exist');
    }
    const now = this.clock.now();
    const action: ActionProposal = {
      id: newId(this.store, 'action'), action_type: actionType, params: structuredClone(params),
      action_hash: await actionHash(actionType, params), state: 'pending', origin: 'owner',
      on_behalf_of: null, rationale, expires_at: new Date(now.getTime() + 24 * 3600 * 1000).toISOString(),
      about_record_id: aboutRecordId, created_at: now.toISOString(), decided_at: null, outcome: null,
      receipt: null, owner_note: null,
    };
    this.store.actionProposals.set(action.id, action);
    return structuredClone(action);
  }

  /** Check order: kill switch, state, expiry, shown hash. An approved action writes no version, ever. */
  async approveAction(id: string, shownActionHash: string, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'approveAction', async () => this._approveAction(id, shownActionHash));
  }

  private _approveAction(id: string, shownActionHash: string): ActionProposal {
    this._settleExpired();
    const a = this._actionOf(id);
    const about = { action: a.action_type, action_proposal_id: a.id,
      record_ids: a.about_record_id ? [a.about_record_id] : [] };
    // PROVISIONAL: 423 kill_switch
    if (this.store.killSwitch.on) {
      this._record({ ...about, outcome: 'refused', reason: 'kill_switch' });
      throw new ApiError(423, 'kill_switch', 'The kill switch is on');
    }
    if (a.state !== 'pending') {
      this._record({ ...about, outcome: 'conflicted', reason: 'proposal_not_pending' });
      throw new ApiError(409, 'proposal_not_pending', 'This action was already decided');
    }
    if (new Date(a.expires_at).getTime() <= this.clock.now().getTime()) {
      this._record({ ...about, outcome: 'expired', reason: 'proposal_expired' });
      throw new ApiError(409, 'proposal_expired', 'This action has expired');
    }
    // PROVISIONAL: 422 hash_mismatch
    if (a.action_hash !== shownActionHash) {
      throw new ApiError(422, 'hash_mismatch', 'What was shown is not what the action holds');
    }
    if (this.verifiedSendAs && (a.action_type === 'mail.reply' || a.action_type === 'mail.new' || a.action_type === 'mail.forward')) {
      const from = typeof a.params.from_address === 'string' ? a.params.from_address.trim().toLowerCase() : '';
      if (!from || !this.verifiedSendAs.has(from)) {
        this._record({ ...about, outcome: 'refused', reason: 'send_as_unverified' });
        throw new ApiError(422, 'send_as_unverified', 'This address is not set up as a send-as in Gmail');
      }
    }
    a.state = 'approved';
    a.decided_at = this.clock.now().toISOString();
    this._run(a);
    if (a.outcome === null) {
      // The approval is a decision of its own: record it now, even though the action waits (§11.4).
      // PROVISIONAL: audit action name action.approve, 11.4 does not list it
      this._record({ ...about, action: 'action.approve', outcome: 'committed', content_hash: a.action_hash,
        reason: waitReason(a) });
    }
    return structuredClone(a);
  }

  /**
   * Carries out an approved action. One that names `after_action_id` waits, approved but with no outcome,
   * until that action's receipt confirms success (design §7: delete waits for the filing); if that action
   * failed, was refused or expired, this one fails too and nothing is deleted.
   */
  private _run(a: ActionProposal): void {
    const about = { action: a.action_type, action_proposal_id: a.id,
      record_ids: a.about_record_id ? [a.about_record_id] : [] };
    const at = this.clock.now().toISOString();
    const afterId = typeof a.params.after_action_id === 'string' ? a.params.after_action_id : null;
    const before = afterId ? this.store.actionProposals.get(afterId) : undefined;
    if (before && before.outcome !== 'committed') {
      const beforeEnded = before.outcome === 'failed' || before.state === 'refused'
        || (before.state === 'pending' && new Date(before.expires_at).getTime() <= this.clock.now().getTime());
      if (!beforeEnded) return; // waits for the receipt
      a.outcome = 'failed';
      a.receipt = { provider: 'stand-in', at, response: 'the action it waited for did not succeed' };
      this._record({ ...about, outcome: 'failed', content_hash: a.action_hash, receipt: structuredClone(a.receipt),
        reason: 'prerequisite did not succeed' });
      this._runWaiting(a.id);
      return;
    }
    // B3/B4: a Gmail change or send waits, approved, for the mail runner; the stand-in has none (see _finishGmailChanges).
    if (isMailRunnerAction(a.action_type)) return;
    const failed = a.params.fail === true;
    a.outcome = failed ? 'failed' : 'committed';
    // 11.8: the error text (no PHI) goes in the audit reason, the provider response in the receipt.
    a.receipt = failed
      ? { provider: 'stand-in', at, response: 'connection refused' }
      : { provider: 'stand-in', at };
    this._record({
      ...about, outcome: a.outcome, content_hash: a.action_hash, receipt: structuredClone(a.receipt),
      reason: failed ? 'simulated failure' : null,
    });
    this._runWaiting(a.id);
  }

  /**
   * Stand-in only: plays the mail runner, so a screen can show an approved Gmail change becoming done.
   * Every approved, ready Gmail change gets a done outcome and receipt.
   */
  _finishGmailChanges(): number {
    if (this.store.killSwitch.on) return 0;
    let done = 0;
    for (const a of this.store.actionProposals.values()) {
      if (a.state !== 'approved' || a.outcome !== null || !isMailRunnerAction(a.action_type)) continue;
      const afterId = typeof a.params.after_action_id === 'string' ? a.params.after_action_id : null;
      if (afterId && this.store.actionProposals.get(afterId)?.outcome !== 'committed') continue;
      a.outcome = 'committed';
      a.receipt = { provider: 'stand-in', at: this.clock.now().toISOString() };
      this._record({ action: a.action_type, action_proposal_id: a.id,
        record_ids: a.about_record_id ? [a.about_record_id] : [], outcome: 'committed',
        content_hash: a.action_hash, receipt: structuredClone(a.receipt), reason: null });
      this._runWaiting(a.id);
      done += 1;
    }
    return done;
  }

  /**
   * An action that expired while still pending ends there: any approved action waiting on it fails now.
   * The stand-in has no timer, so every read and decision of actions settles expiries first.
   */
  private _settleExpired(): void {
    const now = this.clock.now().getTime();
    for (const a of [...this.store.actionProposals.values()]) {
      if (a.state === 'pending' && new Date(a.expires_at).getTime() <= now) this._runWaiting(a.id);
    }
  }

  /** Settles every approved action that was waiting on this one. */
  private _runWaiting(id: string): void {
    for (const w of this.store.actionProposals.values()) {
      if (w.state === 'approved' && w.outcome === null && w.params.after_action_id === id) this._run(w);
    }
  }

  /** Refusing works with the kill switch on or off. The audit event holds the reason code, never the note. */
  async refuseAction(id: string, reason: RefusalReason, note: string, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'refuseAction', async () => {
      this._settleExpired();
      const a = this._actionOf(id);
      if (a.state !== 'pending') {
        this._record({ action: a.action_type, action_proposal_id: a.id, outcome: 'conflicted',
          reason: 'proposal_not_pending', record_ids: a.about_record_id ? [a.about_record_id] : [] });
        throw new ApiError(409, 'proposal_not_pending', 'This action was already decided');
      }
      a.state = 'refused';
      a.owner_note = note.trim() === '' ? null : note;
      a.decided_at = this.clock.now().toISOString();
      this._record({
        action: a.action_type, action_proposal_id: a.id, outcome: 'refused', reason,
        record_ids: a.about_record_id ? [a.about_record_id] : [],
      });
      this._runWaiting(a.id); // an approved action waiting on this one now fails; nothing is deleted
      return structuredClone(a);
    });
  }

  // PROVISIONAL: kill-switch methods (178)
  async setKillSwitch(on: boolean, key: string): Promise<KillSwitchState> {
    return this._idempotent(key, 'setKillSwitch', async () => {
      if (this.store.killSwitch.on !== on) {
        this.store.killSwitch = { on, changed_at: this.clock.now().toISOString() };
        // PROVISIONAL: audit action names kill_switch.on and kill_switch.off (178)
        this._record({ action: on ? 'kill_switch.on' : 'kill_switch.off', outcome: 'committed' });
      }
      return { ...this.store.killSwitch };
    });
  }

  // PROVISIONAL: first-release methods (A7). The stand-in keeps them simple; their owning tickets
  // (rules C6, study C7, decode C5, budgets C8, setup A4, devices D2, tag click B6) build the real ones.

  private _workspaceTags(): string[] {
    const def = this.store.registry.facets.find((f) => f.key === 'workspace_tags');
    return (def?.options ?? []).map((o) => o.key);
  }

  private _checkRule(r: Pick<Rule, 'name' | 'when' | 'then'>): void {
    const tags = this._workspaceTags();
    const conditions = Object.values(r.when ?? {}).filter(
      (v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'boolean',
    );
    if (typeof r.name !== 'string' || r.name.trim() === '') throw new ApiError(422, 'invalid_params', 'A rule needs a name');
    if (conditions.length === 0) throw new ApiError(422, 'invalid_params', 'A rule needs at least one condition');
    if (!Array.isArray(r.then?.add_tags) || r.then.add_tags.length === 0
      || r.then.add_tags.some((t) => !tags.includes(t))) {
      throw new ApiError(422, 'invalid_params', 'A rule adds one or more of your workspace tags');
    }
  }

  private _ruleOf(id: string): Rule {
    const r = this.store.rules.get(id);
    if (!r) throw new ApiError(404, 'not_found', 'No such rule');
    return r;
  }

  async listRules(): Promise<Rule[]> {
    return [...this.store.rules.values()]
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
      .map((r) => structuredClone(r));
  }

  async createRule(input: RuleInput, key: string): Promise<Rule> {
    return this._idempotent(key, 'createRule', async () => {
      this._checkRule(input);
      const rule: Rule = { id: newId(this.store, 'rule'), name: input.name, source: 'owner', enabled: true,
        when: structuredClone(input.when), then: structuredClone(input.then), created_at: this.clock.now().toISOString() };
      this.store.rules.set(rule.id, rule);
      this._record({ action: 'rule.create', outcome: 'committed' });
      return structuredClone(rule);
    });
  }

  async editRule(id: string, patch: RulePatch, key: string): Promise<Rule> {
    return this._idempotent(key, 'editRule', async () => {
      const rule = this._ruleOf(id);
      const next: Rule = { ...rule, ...structuredClone(patch) };
      this._checkRule(next);
      this.store.rules.set(id, next);
      this._record({ action: 'rule.update', outcome: 'committed' });
      return structuredClone(next);
    });
  }

  async removeRule(id: string, key: string): Promise<void> {
    return this._idempotent(key, 'removeRule', async () => {
      this._ruleOf(id);
      this.store.rules.delete(id);
      this._record({ action: 'rule.delete', outcome: 'committed' });
    });
  }

  private _card(e: StudyEntry | undefined, mailId: string): StudyCard {
    if (!e || !e.in_study) {
      return { mail_id: mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
    }
    const decided = e.decided !== null;
    const reveal = decided;
    const sourceOf = (pos: 'left' | 'right'): 'rules' | 'ai' =>
      pos === 'left' ? e.left_source : e.left_source === 'rules' ? 'ai' : 'rules';
    const proposal = (pos: 'left' | 'right'): StudyProposal => {
      const source = sourceOf(pos);
      return { position: pos, label: pos === 'left' ? 'Suggestion 1' : 'Suggestion 2',
        choice: structuredClone(source === 'rules' ? e.rules_choice : e.ai_choice), source: reveal ? source : null };
    };
    const hidden = e.blind && !decided;
    return { mail_id: mailId, in_study: true, blind: e.blind, decided,
      proposals: hidden ? null : [proposal('left'), proposal('right')],
      outcome: decided ? outcomeOf(e) : null };
  }

  async getStudyCard(mailId: string): Promise<StudyCard> {
    this._view(mailId);
    return this._card(this.store.study.get(mailId), mailId);
  }

  async decideStudyMail(mailId: string, choice: MailChoice, key: string): Promise<StudyCard> {
    return this._idempotent(key, 'decideStudyMail', async () => {
      this._view(mailId);
      const e = this.store.study.get(mailId);
      if (!e || !e.in_study) throw new ApiError(422, 'invalid_params', 'This mail is not in the study');
      if (e.decided !== null) throw new ApiError(409, 'proposal_not_pending', 'This mail was already decided');
      e.decided = { tags: [...choice.tags].sort(), action: choice.action };
      // Telemetry holds the outcome, never the mail's text (phi = false).
      this._record({ action: 'study.decide', outcome: 'committed', record_ids: [mailId], reason: outcomeOf(e) });
      return this._card(e, mailId);
    });
  }

  async listDecodeMismatches(): Promise<DecodeMismatch[]> {
    return [...this.store.decodeMismatches.values()].map((d) => structuredClone(d));
  }

  async resolveDecodeMismatch(id: string, resolution: DecodeResolution, key: string): Promise<DecodeMismatch> {
    return this._idempotent(key, 'resolveDecodeMismatch', async () => {
      const d = this.store.decodeMismatches.get(id);
      if (!d) throw new ApiError(404, 'not_found', 'No such answer to check');
      if (d.state !== 'open') throw new ApiError(409, 'proposal_not_pending', 'This answer was already checked');
      if ('map_to' in resolution) {
        if (!d.candidates.includes(resolution.map_to)) {
          throw new ApiError(422, 'invalid_params', 'Pick one of the names from this mail');
        }
        d.state = 'mapped';
      } else if ('made_up' in resolution) {
        d.state = 'made_up';
      } else if (typeof resolution.retry_model === 'string' && resolution.retry_model.trim() !== '') {
        // PROVISIONAL: a second try is a new request with fresh codes, the leak check and the budget (C5, C8).
        d.state = 'retried';
      } else {
        throw new ApiError(422, 'invalid_params', 'Choose a name, mark it made up, or pick a model to try');
      }
      // The audit names the choice, never the name chosen: no lasting code-to-name link is stored.
      this._record({ action: 'decode.resolve', outcome: 'committed', record_ids: [d.mail_id], reason: d.state });
      return structuredClone(d);
    });
  }

  async getBudgets(): Promise<Budgets> {
    return structuredClone(this.store.budgets);
  }

  async changeBudgetLimit(budget: BudgetName, limitUsd: number, key: string): Promise<Budgets> {
    return this._idempotent(key, 'changeBudgetLimit', async () => {
      if (budget !== 'ordinary' && budget !== 'study') throw new ApiError(422, 'invalid_params', 'No such budget');
      if (typeof limitUsd !== 'number' || !Number.isFinite(limitUsd) || limitUsd <= 0) {
        throw new ApiError(422, 'invalid_params', 'A budget is an amount above zero');
      }
      const b = this.store.budgets;
      b[budget].limit_usd = limitUsd;
      // A lower limit can use up the budget: it pauses and asks, as reaching the limit would (223).
      if (b[budget].spent_usd >= limitUsd && !b[budget].paused) {
        b[budget].paused = true;
        if (!b.questions.some((q) => q.budget === budget)) {
          b.questions.push({ budget, asked_at: this.clock.now().toISOString() });
        }
      }
      // Raising the limit above what is spent already says "spend more": it resumes and closes the
      // question (owner, 2026-12-15).
      if (b[budget].spent_usd < limitUsd && b[budget].paused) {
        b[budget].paused = false;
        b.questions = b.questions.filter((q) => q.budget !== budget);
      }
      this._record({ action: 'budget.set', outcome: 'committed', reason: budget });
      return structuredClone(this.store.budgets);
    });
  }

  /** Only the budget asked about changes; the other keeps running (222, 223). */
  async answerBudgetQuestion(budget: BudgetName, answer: BudgetAnswer, key: string): Promise<Budgets> {
    return this._idempotent(key, 'answerBudgetQuestion', async () => {
      const b = this.store.budgets;
      const asked = b.questions.findIndex((q) => q.budget === budget);
      if (asked < 0) throw new ApiError(409, 'proposal_not_pending', 'There is no open question about this budget');
      if ('spend_more_usd' in answer) {
        if (typeof answer.spend_more_usd !== 'number' || !Number.isFinite(answer.spend_more_usd) || answer.spend_more_usd <= 0) {
          throw new ApiError(422, 'invalid_params', 'Spend more by an amount above zero');
        }
        if (b[budget].limit_usd + answer.spend_more_usd <= b[budget].spent_usd) {
          throw new ApiError(422, 'invalid_params', 'That is not enough to cover what is already spent');
        }
        b[budget].limit_usd += answer.spend_more_usd;
        b[budget].paused = false;
      } else if (answer.pause_until_next_month === true) {
        b[budget].paused = true;
      } else {
        throw new ApiError(422, 'invalid_params', 'Spend more, or pause until next month');
      }
      b.questions.splice(asked, 1);
      this._record({ action: 'budget.answer', outcome: 'committed', reason: budget });
      return structuredClone(b);
    });
  }

  async getSetup(): Promise<SetupState> {
    return structuredClone(this.store.setup);
  }

  async submitSetup(input: SetupInput, key: string): Promise<SetupState> {
    return this._idempotent(key, 'submitSetup', async () => {
      const names = input.workspaces.map((w) => w.name.trim());
      if (names.some((n) => n === '') || new Set(names).size !== names.length) {
        throw new ApiError(422, 'invalid_params', 'Each workspace needs its own name');
      }
      if (input.workspaces.some((w) => !w.addresses.every((a) => typeof a === 'string' && a.includes('@')))) {
        throw new ApiError(422, 'invalid_params', 'An address must be an email address');
      }
      for (const f of input.pdf_folders) {
        if (typeof f.path !== 'string' || f.path.trim() === '' || isForbiddenFolder(f.path)) {
          throw new ApiError(422, 'invalid_params', 'Pick a folder other than Downloads or the Desktop');
        }
        if (f.keep_years !== 1 && f.keep_years !== 2) {
          throw new ApiError(422, 'invalid_params', 'A folder keeps one or two financial years');
        }
      }
      this.store.setup = { ...structuredClone(input), done: this.store.setup.done };
      this._syncWorkspaceTags(names);
      this._record({ action: 'setup.save', outcome: 'committed' });
      return structuredClone(this.store.setup);
    });
  }

  /**
   * The workspace tags are the names saved in setup. A tag still used by a mail or a rule stays an option,
   * so saving setup never makes existing tags or rules invalid.
   */
  private _syncWorkspaceTags(names: string[]): void {
    const def = this.store.registry.facets.find((f) => f.key === 'workspace_tags');
    if (!def) return;
    const inUse = new Set<string>();
    for (const r of this.store.records.values()) {
      const v = this.store.versions.get(r.current_version_id)?.fields.workspace_tags;
      if (Array.isArray(v)) v.forEach((t) => typeof t === 'string' && inUse.add(t));
    }
    for (const rule of this.store.rules.values()) rule.then.add_tags.forEach((t) => inUse.add(t));
    // A proposal still waiting for approval keeps its tags as options, so approving it later stays valid.
    for (const p of this.store.proposals.values()) {
      if (p.state !== 'pending') continue;
      for (const item of p.items) {
        const v = item.fields.workspace_tags;
        if (Array.isArray(v)) v.forEach((t) => typeof t === 'string' && inUse.add(t));
      }
    }
    const keys = [...names, ...[...inUse].filter((t) => !names.includes(t))];
    def.options = keys.map((k, position) => ({ key: k, label: k, position }));
  }

  /**
   * A committed tag is always a registry option. This covers an owner edit that was still being hashed
   * when setup replaced the options: the commit adds its tags back, so a later edit keeping them is valid.
   */
  private _keepTagOptions(fields: Record<string, unknown>): void {
    const v = fields.workspace_tags;
    const def = this.store.registry.facets.find((f) => f.key === 'workspace_tags');
    if (!def || !Array.isArray(v)) return;
    const options = (def.options ??= []);
    for (const t of v) {
      if (typeof t === 'string' && !options.some((o) => o.key === t)) {
        options.push({ key: t, label: t, position: options.length });
      }
    }
  }

  async finishSetup(key: string): Promise<SetupState> {
    return this._idempotent(key, 'finishSetup', async () => {
      if (this.store.setup.workspaces.length === 0) {
        throw new ApiError(422, 'setup_incomplete', 'Add at least one workspace first');
      }
      this.store.setup.done = true;
      this._record({ action: 'setup.finish', outcome: 'committed' });
      return structuredClone(this.store.setup);
    });
  }

  async listDevices(): Promise<Device[]> {
    return [...this.store.devices.values()].map((d) => structuredClone(d));
  }

  async createPairingCode(deviceName?: string): Promise<import('../contract').PairingCodeResult> {
    const now = this.clock.now();
    const cleaned = deviceName?.trim() || 'Mac helper';
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
    this._record({ action: 'device.pair_code_created', outcome: 'committed' });
    return {
      id: `pair-code-${this.store.audit.length}`,
      code: `standin-pair-${String(this.store.audit.length).padStart(4, '0')}`,
      device_name: cleaned,
      expires_at: expiresAt,
    };
  }

  async revokeDevice(id: string, key: string): Promise<Device> {
    return this._idempotent(key, 'revokeDevice', async () => {
      const d = this.store.devices.get(id);
      if (!d) throw new ApiError(404, 'not_found', 'No such device');
      if (d.revoked_at !== null) throw new ApiError(409, 'already_revoked', 'This device was already revoked');
      d.revoked_at = this.clock.now().toISOString();
      this._record({ action: 'device.revoke', outcome: 'committed' });
      return structuredClone(d);
    });
  }

  /**
   * Two steps (design §2): the tag edit commits on its own, then each Gmail label change is an action
   * proposal. With the kill switch off the same click approves it; with it on, it stays pending.
   */
  async tagMail(recordId: string, baseVersionId: string, baseContentHash: string, tags: string[],
    key: string): Promise<TagClickResult> {
    return this._idempotent(key, 'tagMail', async () => {
      const view = this._view(recordId);
      if (view.kind !== 'mail') throw new ApiError(422, 'invalid_params', 'Only mail carries workspace tags');
      const base = this.store.versions.get(baseVersionId);
      const before = Array.isArray(base?.fields.workspace_tags) ? (base.fields.workspace_tags as string[]) : [];
      const next = [...new Set(tags)].sort();
      const version = await this._ownerEdit(recordId, baseVersionId, baseContentHash, { set: { workspace_tags: next } });
      const added = next.filter((t) => !before.includes(t));
      const removed = before.filter((t) => !next.includes(t));
      const labelActions: ActionProposal[] = [];
      for (const [type, label] of [
        ...added.map((l) => ['mail.label_add', l] as const),
        ...removed.map((l) => ['mail.label_remove', l] as const),
      ]) {
        const a = await this._newAction(type, { mail_id: recordId, label }, 'Gmail label for your tag change.', recordId);
        // Read the switch after the await: if it went on meanwhile, this label waits; the tag edit stands.
        if (this.store.killSwitch.on) {
          const stored = this._actionOf(a.id);
          stored.rationale = 'Gmail label for your tag change. Waiting: kill switch.';
          labelActions.push(structuredClone(stored));
        } else {
          labelActions.push(this._approveAction(a.id, a.action_hash));
        }
      }
      return { version, label_actions: labelActions };
    });
  }

  async syncMail(): Promise<import('../contract').MailSyncResult> {
    return { imported: 0, already_had: 0, held: 0, failed: 0, changed: 0 };
  }
}

function sameChoice(a: MailChoice, b: MailChoice): boolean {
  return a.action === b.action && [...a.tags].sort().join('\u0000') === [...b.tags].sort().join('\u0000');
}

function outcomeOf(e: StudyEntry): StudyOutcome {
  const rules = sameChoice(e.decided!, e.rules_choice);
  const ai = sameChoice(e.decided!, e.ai_choice);
  return rules && ai ? 'both_agreed' : rules ? 'only_rules' : ai ? 'only_ai' : 'neither';
}

/** Why an approved action has no outcome yet (§11.4: the approval is recorded on its own). */
function waitReason(a: ActionProposal): string {
  return typeof a.params.after_action_id === 'string'
    ? 'approved; waits for the action it depends on'
    : 'approved; the mail runner carries it out';
}
