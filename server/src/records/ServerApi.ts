// A3: content proposals (§11.3) and action proposals (§11.8) on the server, over Postgres.
// It follows the stand-in (web/src/api/standin/StandInApi.ts) rule for rule; the shared contract
// suite (web/src/api/contract-suite/) checks both. The rules themselves are shared, not copied:
// the proposal builder, the query runner and the action checks come from web/src/api/core/.
import type { Sql, TransactionSql } from 'postgres';
import type {
  Account, ActionProposal, ActionType, AuditEvent, FacetChange, Fields, IntentItem, KillSwitchState,
  ListOptions, NamBoxApi, Proposal, ProposalIntent, ProposalItem, QueryPage, RecordQuery, RecordView,
  RefusalReason, Registry, TagClickResult, Version,
} from '../../../web/src/api/contract.js';
import type { Clock } from '../../../web/src/api/clock.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { actionHash, canonicalJson, sha256Hex } from '../../../web/src/api/hash.js';
import { buildProposal, type BuildContext } from '../../../web/src/api/core/builder.js';
import { runQuery } from '../../../web/src/api/core/query.js';
import { checkActionParams, isHelperAction, isMailCleanup, isMailRunnerAction, isMailSend } from '../../../web/src/api/core/actions.js';
import { appendAuditEvent, type ActorKind, type Outcome } from '../db/audit.js';
import { uuidv7, type Json } from '../db/canonical.js';
import {
  changeRecord,
  contentHash as storedContentHash,
  createRecord,
  createRecordRelation as dbCreateRecordRelation,
  extractCanonicalMetadata,
  getRecordVersionAsOf as dbGetRecordVersionAsOf,
  listRecordRelations as dbListRecordRelations,
  type Attachment,
  type RelationType,
} from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { isHardDeniedWorkspace, isMcpProtectedRecord } from '../mcp/sanitize.js';
import { INTERNAL_RECORD_KINDS_PG, isInternalRecordKind } from './internalKinds.js';

const DAY = 24 * 3600 * 1000;
const isInternalKind = isInternalRecordKind;

const SYSTEM_EMAIL_LABEL_TOKENS = new Set([
  'inbox',
  'unread',
  'sent',
  'draft',
  'drafts',
  'trash',
  'spam',
  'starred',
  'important',
]);

interface VersionRow {
  id: string; record_id: string; seq: number; parent_version_id: string | null; fields: Fields;
  body: string; trashed: boolean; content_hash: string; created_at: Date; created_by: string | null;
  source: string;
}
interface RecordRow { id: string; kind: string; current_version_id: string }
interface ProposalRow {
  id: string; state: Proposal['state']; origin: Proposal['origin']; on_behalf_of: string | null;
  rationale: string; expires_at: Date; created_at: Date; decided_at: Date | null;
  owner_note: string | null;
}
interface ProposalItemRow {
  proposal_id: string; position: number; record_id: string; kind: string;
  base_version_id: string | null; base_content_hash: string | null; fields: Fields;
  body: string; trashed: boolean; content_hash: string; changes: FacetChange[];
}
interface ActionRow {
  id: string; action_type: ActionType; params: Record<string, unknown>; action_hash: string;
  state: ActionProposal['state']; origin: ActionProposal['origin']; on_behalf_of: string | null;
  rationale: string; expires_at: Date; about_record_id: string | null; created_at: Date;
  decided_at: Date | null; outcome: ActionProposal['outcome']; receipt: Record<string, unknown> | null;
  owner_note: string | null;
}

/** A refusal the caller gets back, stored with its idempotency key like any answer. */
interface StoredError { status: ApiError['status']; code: ApiError['code']; message: string; extra: Record<string, unknown> }

/** Synchronous in-memory send-as check so approveAction never holds the audit_heads lock across network I/O. */
export type SendAsChecker =
  | ((address: string) => boolean)
  | { isSendAsVerified(address: string): boolean };

export interface ServerApiOptions {
  /** A pool connected as nambox_app. */
  sql: Sql;
  tenantId: string;
  clock: Clock;
  /** Checks whether a `from_address` is a verified send-as in Gmail (B4). */
  sendAs?: SendAsChecker;
}

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** The §11.7 API for one tenant. Every call is one transaction under that tenant (§11.5). */
export class ServerApi implements NamBoxApi {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly clock: Clock;
  private readonly sendAs: ((address: string) => boolean | Promise<boolean>) | undefined;

  constructor(opts: ServerApiOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.clock = opts.clock;
    this.sendAs = typeof opts.sendAs === 'function'
      ? opts.sendAs
      : opts.sendAs
        ? (address: string) => (opts.sendAs as { isSendAsVerified(address: string): boolean | Promise<boolean> }).isSendAsVerified(address)
        : undefined;
  }

  private tx<T>(work: (tx: TransactionSql) => Promise<T>): Promise<T> {
    return withTenant(this.sql, this.tenantId, work);
  }

  // ------------------------------------------------------------------ reads

  // PROVISIONAL: the login design settles where the name comes from.
  async getAccount(): Promise<Account> {
    return { display_name: '[YOUR NAME]', initials: 'YN' };
  }

  async getRegistry(): Promise<Registry> {
    return this.tx((tx) => this._registry(tx));
  }

  private async _registry(tx: TransactionSql): Promise<Registry> {
    const [row] = await tx<{ registry: Registry }[]>`SELECT registry FROM registries`;
    return row?.registry ?? { kinds: [], facets: [], packs: [] };
  }

  async queryRecords(q: RecordQuery): Promise<QueryPage> {
    return this.tx(async (tx) => {
      const registry = await this._registry(tx);
      const rows = await this._views(tx, null);
      return runQuery(registry, rows, q);
    });
  }

  async getRecord(id: string): Promise<RecordView> {
    return this.tx(async (tx) => {
      const [view] = await this._views(tx, id);
      if (!view) throw new ApiError(404, 'not_found', 'No such record');
      return view;
    });
  }

  async getVersions(id: string): Promise<Version[]> {
    return this.tx(async (tx) => {
      const rec = await this._record(tx, id);
      if (!rec || isInternalKind(rec.kind)) throw new ApiError(404, 'not_found', 'No such record');
      return (await this._versionRows(tx, { recordId: id })).map(toVersion);
    });
  }

  async getVersion(id: string, vid: string): Promise<Version> {
    return this.tx(async (tx) => {
      const rec = await this._record(tx, id);
      if (!rec || isInternalKind(rec.kind)) throw new ApiError(404, 'not_found', 'No such version of this record');
      const [row] = isUuid(vid) ? await this._versionRows(tx, { versionId: vid }) : [];
      if (!row || row.record_id !== id) throw new ApiError(404, 'not_found', 'No such version of this record');
      return toVersion(row);
    });
  }

  async listProposals(opts: ListOptions = {}): Promise<Proposal[]> {
    const waiting = waitingOnly(opts);
    const now = this.clock.now();
    return this.tx(async (tx) => {
      const rows = await tx<ProposalRow[]>`
        SELECT * FROM proposals
         WHERE ${waiting ? tx`state = 'pending' AND expires_at > ${now}` : tx`true`}
         ORDER BY created_at DESC, id`;
      return this._attachItems(tx, rows);
    });
  }

  async listActionProposals(opts: ListOptions = {}): Promise<ActionProposal[]> {
    const waiting = waitingOnly(opts);
    return this.tx(async (tx) => {
      const nowCheck = this.clock.now();
      const [exp] = await tx<{ has_expired: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM action_proposals p
           WHERE p.state = 'pending' AND p.expires_at <= ${nowCheck}
             AND EXISTS (
               SELECT 1 FROM action_proposals w
                WHERE w.state = 'approved' AND w.outcome IS NULL
                  AND w.params ->> 'after_action_id' = p.id::text
             )
        ) AS has_expired`;
      if (exp?.has_expired) {
        await this._lockAuditHead(tx);
        await this._settleExpired(tx);
      }
      const now = this.clock.now();
      const rows = await tx<ActionRow[]>`
        SELECT * FROM action_proposals
         WHERE ${waiting ? tx`state = 'pending' AND expires_at > ${now}` : tx`true`}
         ORDER BY created_at DESC, id`;
      return rows.map(toAction);
    });
  }

  async getAudit(): Promise<AuditEvent[]> {
    return this.tx(async (tx) => {
      const rows = await tx<{
        id: string; at: Date; actor_kind: string; action: string; proposal_id: string | null;
        record_id: string | null; outcome: AuditEvent['outcome']; content_hash: string | null;
        reason: string | null; detail: Record<string, unknown> | null; receipt: Record<string, unknown> | null;
      }[]>`
        SELECT id, at, actor_kind, action, proposal_id, record_id, outcome, content_hash, reason, detail, receipt
          FROM audit_events
         -- the record-keeping events of the seed and of record writes are not decisions
         WHERE detail ? 'contract'
         ORDER BY seq DESC`;
      return rows.map((r) => ({
        id: r.id, at: r.at.toISOString(), actor: String(r.detail?.actor ?? r.actor_kind), action: r.action,
        proposal_id: r.proposal_id,
        action_proposal_id: (r.detail?.action_proposal_id as string | undefined) ?? null,
        record_ids: (r.detail?.record_ids as string[] | undefined) ?? (r.record_id ? [r.record_id] : []),
        outcome: r.outcome, content_hash: r.content_hash, reason: r.reason, receipt: r.receipt,
      }));
    });
  }

  async getKillSwitch(): Promise<KillSwitchState> {
    return this.tx((tx) => this._killSwitch(tx));
  }

  private async _killSwitch(tx: TransactionSql): Promise<KillSwitchState> {
    const [row] = await tx<{ is_on: boolean; changed_at: Date | null }[]>`SELECT is_on, changed_at FROM kill_switches`;
    return { on: row?.is_on ?? false, changed_at: iso(row?.changed_at ?? null) };
  }

  // ------------------------------------------------------------------ helpers

  private async _record(tx: TransactionSql, id: string): Promise<RecordRow | undefined> {
    if (!isUuid(id)) return undefined;
    const [row] = await tx<RecordRow[]>`SELECT id, kind, current_version_id FROM records WHERE id = ${id}`;
    return row;
  }

  private _versionRows(tx: TransactionSql, by: { recordId?: string; versionId?: string }): Promise<VersionRow[]> {
    return tx<VersionRow[]>`
      SELECT v.id, v.record_id, v.seq, v.parent_version_id, v.fields, v.body, v.trashed, v.content_hash,
             v.created_at, v.created_by, v.source
        FROM record_versions v
       WHERE ${by.versionId ? tx`v.id = ${by.versionId}` : tx`v.record_id = ${by.recordId!}`}
       ORDER BY v.seq`;
  }

  private async _views(tx: TransactionSql, id: string | null): Promise<RecordView[]> {
    if (id !== null && !isUuid(id)) return [];
    const rows = await tx<(VersionRow & { kind: string; sensitivity: string; has_encrypted_fields: boolean })[]>`
      SELECT r.kind, v.id, v.record_id, v.seq, v.parent_version_id, v.fields, v.body, v.trashed,
             v.content_hash, v.created_at, v.created_by, v.source,
             v.sensitivity, (v.fields_enc IS NOT NULL) AS has_encrypted_fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[]) AND ${id === null ? tx`true` : tx`r.id = ${id}`}`;
    return rows.map((r) => ({
      id: r.record_id,
      kind: r.kind,
      current: toVersion(r),
      ...(r.sensitivity && r.sensitivity !== 'normal' ? { sensitivity: r.sensitivity } : {}),
      ...(r.has_encrypted_fields ? { has_encrypted_fields: true } : {}),
    }));
  }

  /**
   * The builder reads synchronously, so everything an intent names is loaded first: its records,
   * their current versions and its base versions.
   */
  private async _buildContext(tx: TransactionSql, intent: ProposalIntent): Promise<{ ctx: BuildContext; attachmentsOf: Map<string, Json[]> }> {
    const registry = await this._registry(tx);
    const recordIds = intent.items.map((i) => i.record_id).filter((x): x is string => typeof x === 'string' && isUuid(x));
    const baseIds = intent.items.map((i) => i.base_version_id).filter((x): x is string => typeof x === 'string' && isUuid(x));
    const records = new Map<string, RecordRow>();
    const versions = new Map<string, Version>();
    if (recordIds.length > 0) {
      for (const r of await tx<RecordRow[]>`
        SELECT id, kind, current_version_id FROM records WHERE id = ANY(${recordIds}::uuid[])`) records.set(r.id, r);
    }
    const versionIds = [...baseIds, ...[...records.values()].map((r) => r.current_version_id)];
    if (versionIds.length > 0) {
      for (const v of await tx<VersionRow[]>`
        SELECT v.id, v.record_id, v.seq, v.parent_version_id, v.fields, v.body, v.trashed, v.content_hash,
               v.created_at, v.created_by, v.source
          FROM record_versions v
         WHERE v.id = ANY(${versionIds}::uuid[])`) versions.set(v.id, toVersion(v));
    }
    const kinds = new Map([...records.values()].map((r) => [r.id, r.kind]));
    // Attachments are not edited through proposals yet, so a new version carries its base's verbatim,
    // and its hash covers them (§11.1). A record with no base has none.
    const attachmentsOf = new Map<string, Json[]>();
    for (const item of intent.items) {
      if (!isUuid(item.record_id) || !isUuid(item.base_version_id)) continue;
      const [row] = await tx<{ attachments: Json[] }[]>`
        SELECT attachments FROM record_versions WHERE id = ${item.base_version_id} AND record_id = ${item.record_id}`;
      if (row) attachmentsOf.set(item.record_id, row.attachments);
    }
    return {
      ctx: {
        registry,
        record: (id) => records.get(id),
        version: (id) => versions.get(id),
        newId: () => uuidv7(),
        contentHash: async (item) => storedContentHash(item.record_id, kinds.get(item.record_id) ?? item.kind, {
          fields: item.fields as { [key: string]: Json }, body: item.body,
          attachments: (attachmentsOf.get(item.record_id) ?? []) as unknown as Attachment[], trashed: item.trashed,
        }),
      },
      attachmentsOf,
    };
  }

  /** One audit event for a decision, in the contract's shape (§11.4). */
  private async _audit(tx: TransactionSql, e: {
    action: string; outcome: Outcome; proposalId?: string | null; actionProposalId?: string | null;
    recordIds?: string[]; contentHash?: string | null; reason?: string | null;
    receipt?: Record<string, unknown> | null; eventId?: string; actor?: ActorKind;
  }): Promise<string> {
    const recordIds = e.recordIds ?? [];
    return appendAuditEvent(tx, this.tenantId, {
      ...(e.eventId ? { id: e.eventId } : {}),
      actorId: null, actorKind: 'system',
      action: e.action, outcome: e.outcome,
      proposalId: e.proposalId ?? null,
      // A refused or conflicted decision may name a record that was never created.
      recordId: e.outcome === 'committed' && recordIds.length === 1 ? recordIds[0]! : null,
      contentHash: e.contentHash ?? null,
      reason: e.reason ?? null,
      // PROVISIONAL: the owner is the one actor until login lands; the contract's fields ride in detail.
      detail: {
        contract: true, actor: e.actor ?? 'owner', record_ids: recordIds,
        action_proposal_id: e.actionProposalId ?? null,
      },
      receipt: (e.receipt ?? null) as Json,
    });
  }

  /**
   * One stored answer per idempotency key. The key is locked first, so a retry that arrives while
   * the first call runs waits for it and then reads its answer. A refusal (ApiError) is committed
   * with whatever it recorded, such as its audit event; any other error rolls everything back.
   */
  private async _idempotent<T>(key: string, method: string, run: (tx: TransactionSql) => Promise<T>): Promise<T> {
    checkIdempotencyKey(key);
    const outcome = await this.tx(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.tenantId}:${key}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: { method: string; value?: unknown; error?: StoredError } }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${key}`;
      if (seen && seen.response.method !== method) throw keyReused();
      if (seen) return seen;
      let stored: { ok: boolean; response: { method: string; value?: unknown; error?: StoredError } };
      try {
        const value = await run(tx);
        stored = { ok: true, response: { method, value: value === undefined ? null : value } };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) if (error[k] !== undefined) extra[k] = error[k];
        stored = { ok: false, response: { method, error: { status: error.status, code: error.code, message: error.message, extra } } };
      }
      await tx`
        INSERT INTO idempotency_keys (tenant_id, key, ok, response)
        VALUES (${this.tenantId}, ${key}, ${stored.ok}, ${JSON.stringify(stored.response)}::text::jsonb)`;
      return stored;
    });
    if (outcome.ok) return outcome.response.value as T;
    const e = outcome.response.error!;
    throw new ApiError(e.status, e.code, e.message, e.extra);
  }

  // ------------------------------------------------------------------ content proposals

  private async _build(tx: TransactionSql, intent: ProposalIntent, action: string): Promise<{ proposal: Proposal; attachmentsOf: Map<string, Json[]> }> {
    try {
      const { ctx, attachmentsOf } = await this._buildContext(tx, intent);
      const proposal = await buildProposal(ctx, intent, this.clock.now());
      for (const item of proposal.items) {
        if (isInternalKind(item.kind)) {
          throw new ApiError(422, 'invalid_params', 'This record kind is managed through its dedicated endpoint', { kind: item.kind });
        }
      }
      // PROVISIONAL until encrypted facets have storage: any write whose intent or merged snapshot
      // includes a PHI facet is refused before anything is stored (§11.1, §11.10 step 4), so an
      // unrelated edit can never copy plaintext PHI into proposals, proposal_items, record_versions,
      // or idempotency_keys. Non-PHI records remain editable until A6 encrypts facets into fields_enc.
      const phi = new Set(ctx.registry.facets.filter((f) => f.sensitivity === 'phi').map((f) => f.key));
      for (const req of intent.items) {
        const named = [...Object.keys(req.set ?? {}), ...(req.unset ?? [])].find((k) => phi.has(k));
        if (named) {
          // PROVISIONAL: 422 phi_not_stored, 11.8 names no code
          throw new ApiError(422, 'phi_not_stored', 'This field cannot be saved yet', { facet: named });
        }
      }
      for (const item of proposal.items) {
        const present = item.changes.find((c) => phi.has(c.facet))?.facet
          ?? Object.keys(item.fields).find((k) => phi.has(k));
        if (present) {
          // PROVISIONAL: 422 phi_not_stored, 11.8 names no code
          throw new ApiError(422, 'phi_not_stored', 'This field cannot be saved yet', { facet: present });
        }
      }
      // The builder read a snapshot; lock in the same sorted ID order as _commit so concurrent
      // creation and approval over the same records in opposite item orders cannot deadlock.
      const checkIds = [...new Set(proposal.items.filter((i) => i.base_version_id !== null).map((i) => i.record_id))].sort();
      const currentByRecord = new Map<string, string>();
      if (checkIds.length > 0) {
        for (const row of await tx<{ id: string; current_version_id: string }[]>`
          SELECT id, current_version_id FROM records WHERE id = ANY(${checkIds}::uuid[]) ORDER BY id FOR SHARE`) {
          currentByRecord.set(row.id, row.current_version_id);
        }
      }
      for (const item of proposal.items) {
        if (item.base_version_id === null) continue;
        const currentId = currentByRecord.get(item.record_id);
        if (currentId && currentId !== item.base_version_id) {
          const [cur] = await this._versionRows(tx, { versionId: currentId });
          throw new ApiError(409, 'record_moved', 'This record has a newer version', {
            record_id: item.record_id,
            current: { current_version_id: cur!.id, current_content_hash: cur!.content_hash },
          });
        }
      }
      return { proposal, attachmentsOf };
    } catch (e) {
      if (e instanceof ApiError && e.code === 'record_moved') {
        // PROVISIONAL: audit action name proposal.create, 11.4 does not list it
        await this._audit(tx, { action, outcome: 'conflicted', reason: 'record_moved',
          recordIds: e.record_id ? [e.record_id] : [] });
      }
      throw e;
    }
  }

  private async _insertProposal(tx: TransactionSql, p: Proposal, attachmentsOf: Map<string, Json[]>): Promise<void> {
    await tx`
      INSERT INTO proposals (id, tenant_id, state, origin, on_behalf_of, rationale,
                             expires_at, created_at, decided_at, owner_note)
      VALUES (${p.id}, ${this.tenantId}, ${p.state}, ${p.origin}, ${p.on_behalf_of}, ${p.rationale},
              ${p.expires_at}, ${p.created_at}, ${p.decided_at}, ${p.owner_note})`;
    for (const [position, item] of p.items.entries()) {
      const attachments = attachmentsOf.get(item.record_id) ?? [];
      await tx`
        INSERT INTO proposal_items
          (proposal_id, tenant_id, position, record_id, kind, base_version_id, base_content_hash,
           fields, fields_enc, body, attachments, trashed, content_hash, changes)
        VALUES
          (${p.id}, ${this.tenantId}, ${position}, ${item.record_id}, ${item.kind},
           ${item.base_version_id}, ${item.base_content_hash}, ${JSON.stringify(item.fields)}::text::jsonb,
           null, ${item.body}, ${JSON.stringify(attachments)}::text::jsonb, ${item.trashed},
           ${item.content_hash}, ${JSON.stringify(item.changes)}::text::jsonb)`;
    }
  }

  async createProposal(intent: ProposalIntent, key: string): Promise<Proposal> {
    return this._idempotent(key, 'createProposal', async (tx) => {
      if (intent.origin === 'owner_edit') {
        // PROVISIONAL: owner_edit refusal in createProposal, 11.8 names no code (422 origin_not_allowed)
        throw new ApiError(422, 'origin_not_allowed', 'Only an owner edit may use this origin');
      }
      // PROVISIONAL: imports are an import job with its own approval, not a proposal (decision 167)
      if ((intent.origin as string) === 'import') {
        throw new ApiError(422, 'origin_not_allowed', 'Imports come in as an import job, not a proposal');
      }
      // Coordinate with SetupService._syncWorkspaceTags so registry options stay consistent.
      await tx`SELECT pg_advisory_xact_lock(72491, hashtext(${this.tenantId}))`;
      const { proposal, attachmentsOf } = await this._build(tx, intent, 'proposal.create');
      await this._insertProposal(tx, proposal, attachmentsOf);
      return proposal;
    });
  }

  private async _attachItems(tx: TransactionSql, rows: ProposalRow[]): Promise<Proposal[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const itemRows = await tx<ProposalItemRow[]>`
      SELECT proposal_id, position, record_id, kind, base_version_id, base_content_hash,
             fields, body, trashed, content_hash, changes
        FROM proposal_items
       WHERE proposal_id = ANY(${ids}::uuid[])
       ORDER BY proposal_id, position`;
    const byProposal = new Map<string, ProposalItem[]>();
    for (const row of itemRows) {
      let list = byProposal.get(row.proposal_id);
      if (!list) {
        list = [];
        byProposal.set(row.proposal_id, list);
      }
      list.push({
        record_id: row.record_id,
        kind: row.kind,
        base_version_id: row.base_version_id,
        base_content_hash: row.base_content_hash,
        fields: row.fields,
        body: row.body,
        trashed: row.trashed,
        content_hash: row.content_hash,
        changes: row.changes,
      });
    }
    return rows.map((r) => toProposal(r, byProposal.get(r.id) ?? []));
  }

  private async _proposalOf(tx: TransactionSql, id: string): Promise<Proposal> {
    const [row] = isUuid(id) ? await tx<ProposalRow[]>`SELECT * FROM proposals WHERE id = ${id} FOR UPDATE` : [];
    if (!row) throw new ApiError(404, 'not_found', 'No such proposal');
    const [p] = await this._attachItems(tx, [row]);
    return p!;
  }

  /** One item: that item's hash. Several: the hash of the item hashes in order. */
  private async _decisionHash(p: Proposal): Promise<string | null> {
    if (p.items.length === 1) return p.items[0]!.content_hash;
    if (p.items.length === 0) return null;
    return sha256Hex(canonicalJson(p.items.map((i) => i.content_hash)));
  }

  private _decisionAction(p: Proposal): string {
    // PROVISIONAL: audit action names record.edit and proposal.approve, 11.4 does not list them
    return p.origin === 'owner_edit' ? 'record.edit' : 'proposal.approve';
  }

  private async _setState(tx: TransactionSql, p: Proposal, state: Proposal['state'], note?: string | null): Promise<void> {
    const at = this.clock.now();
    await tx`UPDATE proposals SET state = ${state}, decided_at = ${at},
             owner_note = ${note === undefined ? p.owner_note : note} WHERE id = ${p.id}`;
  }

  /** The 409 for a stale item. A moved base or record supersedes the proposal: it is never re-based. */
  private async _stale(tx: TransactionSql, p: Proposal, code: 'base_moved' | 'record_moved' | 'already_created',
    message: string, recordId: string, auditHash: string | null): Promise<ApiError> {
    const rec = await this._record(tx, recordId);
    const cur = rec ? (await this._versionRows(tx, { versionId: rec.current_version_id }))[0] : undefined;
    // PROVISIONAL: already_created moves the proposal to superseded, 11.8 leaves its state open
    await this._setState(tx, p, 'superseded');
    await this._audit(tx, { action: this._decisionAction(p), proposalId: p.id, outcome: 'conflicted', reason: code,
      recordIds: [recordId], contentHash: auditHash });
    return new ApiError(409, code, message, {
      record_id: recordId,
      ...(cur ? { current: { current_version_id: cur.id, current_content_hash: cur.content_hash } } : {}),
    });
  }

  /** All guards, then all items commit or none do (§11.3). */
  private async _commit(
    tx: TransactionSql, id: string, shown: string[], auditHash: string | null, expectedBaseHash?: string,
  ): Promise<Version[]> {
    const p = await this._proposalOf(tx, id);
    const now = this.clock.now();
    const allIds = p.items.map((i) => i.record_id);
    if (p.state !== 'pending') {
      await this._audit(tx, { action: this._decisionAction(p), proposalId: p.id, outcome: 'conflicted',
        reason: 'proposal_not_pending', recordIds: allIds, contentHash: auditHash });
      throw new ApiError(409, 'proposal_not_pending', 'This proposal was already decided');
    }
    if (new Date(p.expires_at).getTime() <= now.getTime()) {
      await this._audit(tx, { action: this._decisionAction(p), proposalId: p.id, outcome: 'expired',
        reason: 'proposal_expired', recordIds: allIds, contentHash: auditHash });
      throw new ApiError(409, 'proposal_expired', 'This proposal has expired');
    }
    if (shown.length !== p.items.length || p.items.some((it, i) => it.content_hash !== shown[i])) {
      throw new ApiError(422, 'hash_mismatch', 'What was shown is not what the proposal holds');
    }
    // Lock every named record in a fixed order so concurrent writes serialize without conflicting with
    // FOR KEY SHARE checks from audit_events_record_fk on action decisions.
    const lockIds = [...new Set(allIds)].filter(isUuid).sort();
    if (lockIds.length > 0) await tx`SELECT id FROM records WHERE id = ANY(${lockIds}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
    const checked = new Set<string>();
    for (const item of p.items) {
      if (isInternalKind(item.kind)) {
        throw new ApiError(422, 'invalid_params', 'This record kind is managed through its dedicated endpoint', { kind: item.kind });
      }
      const rec = await this._record(tx, item.record_id);
      if (rec && isInternalKind(rec.kind)) {
        throw new ApiError(422, 'invalid_params', 'This record kind is managed through its dedicated endpoint', { kind: rec.kind });
      }
      if (checked.has(item.record_id)) {
        throw await this._stale(tx, p, 'record_moved', 'A record appears twice in this proposal', item.record_id, auditHash);
      }
      checked.add(item.record_id);
      if (item.base_version_id === null) {
        if (rec) throw await this._stale(tx, p, 'already_created', 'This record was already created', item.record_id, auditHash);
        continue;
      }
      const [base] = isUuid(item.base_version_id) ? await this._versionRows(tx, { versionId: item.base_version_id }) : [];
      if (!base || base.content_hash !== item.base_content_hash
          || (expectedBaseHash !== undefined && base.content_hash !== expectedBaseHash)) {
        throw await this._stale(tx, p, 'base_moved', 'The version this was based on has changed', item.record_id, auditHash);
      }
      if (!rec || rec.current_version_id !== item.base_version_id) {
        throw await this._stale(tx, p, 'record_moved', 'This record has a newer version', item.record_id, auditHash);
      }
    }

    // Every version names the decision's one audit event; the deferred foreign keys check it at commit.
    const eventId = uuidv7();
    const source = p.origin === 'owner_edit' ? 'owner_edit' : 'approval';
    const out: Version[] = [];
    for (const item of p.items) {
      const rec = await this._record(tx, item.record_id);
      const [parent] = rec ? await this._versionRows(tx, { versionId: rec.current_version_id }) : [];
      const versionId = uuidv7();
      const seq = parent ? parent.seq + 1 : 1;
      // The base's attachments carry through verbatim; the item's hash already covers them.
      const [carried] = parent
        ? await tx<{ attachments: Json[] }[]>`SELECT attachments FROM record_versions WHERE id = ${parent.id}`
        : [];
      const meta = extractCanonicalMetadata({
        fields: item.fields as { [key: string]: Json },
        body: item.body,
        attachments: (carried?.attachments ?? []) as unknown as Attachment[],
        trashed: item.trashed,
      });
      await tx`
        INSERT INTO record_versions
          (id, record_id, tenant_id, seq, parent_version_id, trashed, trashed_at, fields, body, attachments,
           content_hash, created_by, source, audit_event_id,
           occurred_at, source_date, record_kind, source_channel, retention_mode,
           media_types, workspaces, department, people, tags, participants,
           waiting_on, due_at, completed_at, sensitivity)
        VALUES
          (${versionId}, ${item.record_id}, ${this.tenantId}, ${seq}, ${parent ? parent.id : null},
           ${item.trashed}, ${item.trashed ? tx`now()` : null}, ${JSON.stringify(item.fields)}::text::jsonb,
           ${item.body}, ${JSON.stringify(carried?.attachments ?? [])}::text::jsonb, ${item.content_hash}, null,
           ${source}, ${eventId},
           ${meta.occurredAt}, ${meta.sourceDate}, ${meta.recordKind}, ${meta.sourceChannel}, ${meta.retentionMode},
           ${meta.mediaTypes}::text[], ${meta.workspaces}::text[], ${meta.department},
           ${meta.people}::text[], ${meta.tags}::text[], ${JSON.stringify(meta.participants)}::text::jsonb,
           ${meta.waitingOn}, ${meta.dueAt}, ${meta.completedAt}, ${meta.sensitivity})`;
      if (rec) {
        await tx`
          UPDATE records SET current_version_id = ${versionId},
                 deleted_at = ${item.trashed ? tx`coalesce(deleted_at, now())` : null}
           WHERE id = ${item.record_id} AND current_version_id = ${rec.current_version_id}`;
      } else {
        await tx`
          INSERT INTO records (id, tenant_id, kind, current_version_id, deleted_at)
          VALUES (${item.record_id}, ${this.tenantId}, ${item.kind}, ${versionId},
                  ${item.trashed ? tx`now()` : null})`;
      }
      const [written] = await this._versionRows(tx, { versionId });
      out.push(toVersion(written!));
    }
    await this._setState(tx, p, 'approved');
    await this._audit(tx, { eventId, action: this._decisionAction(p), proposalId: p.id, outcome: 'committed',
      recordIds: allIds, contentHash: auditHash });
    return out;
  }

  async approveProposal(id: string, shownContentHashes: string[], key: string): Promise<Version[]> {
    return this._idempotent(key, 'approveProposal', async (tx) => {
      const auditHash = await this._decisionHash(await this._proposalOf(tx, id));
      return this._commit(tx, id, shownContentHashes, auditHash);
    });
  }

  async refuseProposal(id: string, reason: RefusalReason, note: string, key: string): Promise<Proposal> {
    return this._idempotent(key, 'refuseProposal', async (tx) => {
      const p = await this._proposalOf(tx, id);
      const auditHash = await this._decisionHash(p);
      const recordIds = p.items.map((i) => i.record_id);
      if (p.state !== 'pending') {
        await this._audit(tx, { action: this._decisionAction(p), proposalId: p.id, outcome: 'conflicted',
          reason: 'proposal_not_pending', recordIds, contentHash: auditHash });
        throw new ApiError(409, 'proposal_not_pending', 'This proposal was already decided');
      }
      await this._setState(tx, p, 'refused', note.trim() === '' ? null : note);
      // The audit event holds the reason code, never the note.
      await this._audit(tx, { action: 'proposal.refuse', proposalId: p.id, outcome: 'refused', recordIds,
        contentHash: auditHash, reason });
      return this._proposalOf(tx, id);
    });
  }

  async editRecord(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, key: string): Promise<Version> {
    return this._idempotent(key, 'editRecord', async (tx) => {
      // Coordinate with SetupService._syncWorkspaceTags before taking record/registry locks.
      await tx`SELECT pg_advisory_xact_lock(72491, hashtext(${this.tenantId}))`;
      // Take FOR NO KEY UPDATE first: _build's share lock followed by _commit's update lock would let two
      // edits of one record deadlock, while FOR UPDATE would also block audit_events_record_fk's FOR KEY SHARE
      // lock when an action decision targeting the same record holds audit_heads.
      if (isUuid(id)) await tx`SELECT id FROM records WHERE id = ${id} FOR NO KEY UPDATE`;
      const rec = await this._record(tx, id);
      const [base] = isUuid(baseVersionId) ? await this._versionRows(tx, { versionId: baseVersionId }) : [];
      if (rec && base && base.record_id === id && rec.current_version_id !== baseVersionId) {
        const [cur] = await this._versionRows(tx, { versionId: rec.current_version_id });
        // PROVISIONAL: audit action name record.edit, 11.4 does not list it
        await this._audit(tx, { action: 'record.edit', outcome: 'conflicted', reason: 'record_moved', recordIds: [id] });
        throw new ApiError(409, 'record_moved', 'This record has a newer version', {
          record_id: id, current: { current_version_id: cur!.id, current_content_hash: cur!.content_hash },
        });
      }
      const { proposal, attachmentsOf } = await this._build(tx, {
        origin: 'owner_edit', rationale: '', items: [{ ...intent, record_id: id, base_version_id: baseVersionId }],
      }, 'record.edit');
      const item = proposal.items[0]!;
      await this._insertProposal(tx, proposal, attachmentsOf);
      const [version] = await this._commit(tx, proposal.id, [item.content_hash], item.content_hash, baseContentHash);
      return version!;
    });
  }

  // ------------------------------------------------------------------ action proposals
  // PROVISIONAL: action methods (11.8): codes, audit shape and receipt are not settled.
  // Approving records the approval and its receipt only; the mail tickets (B3 onward) carry actions out.

  /**
   * Action decisions settle chains: an action, the ones waiting on it, and the one it waits for. Each
   * locks action rows and appends audit events, so they take the tenant's audit head first. Every action
   * write then locks in one order (head, then rows), and two decisions on one chain cannot deadlock.
   * Nothing slow happens under it: no outside call is made inside these transactions.
   */
  private async _lockAuditHead(tx: TransactionSql): Promise<void> {
    await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR UPDATE`;
  }

  private async _actionOf(tx: TransactionSql, id: string): Promise<ActionProposal> {
    const [row] = isUuid(id) ? await tx<ActionRow[]>`SELECT * FROM action_proposals WHERE id = ${id} FOR UPDATE` : [];
    if (!row) throw new ApiError(404, 'not_found', 'No such action');
    return toAction(row);
  }

  async createActionProposal(actionType: ActionType, params: object, rationale: string,
    aboutRecordId: string | null, key: string): Promise<ActionProposal> {
    // The caller's object may change while this awaits: validate, hash and store one owned copy.
    const owned = structuredClone(params) as Record<string, unknown>;
    return this._idempotent(key, 'createActionProposal', async (tx) => {
      const checked = checkActionParams(actionType, owned);
      if (actionType === 'mail.trash_batch') {
        const mailIds = Array.isArray(checked.mail_ids)
          ? (checked.mail_ids as string[])
          : [];
        if (mailIds.length === 0 || mailIds.length > 50 || mailIds.some((mid) => !isUuid(mid))) {
          throw new ApiError(422, 'invalid_params', 'mail.trash_batch requires 1 to 50 valid mail UUIDs');
        }
        const protectedRows = await tx<{ id: string }[]>`
          SELECT r.id
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.id = ANY(${mailIds}::uuid[])
             AND (
               v.sensitivity IN ('phi', 'vault')
               OR v.fields->>'sensitivity' = 'phi'
               OR v.fields->>'held' IS NOT NULL
               OR coalesce(v.fields->>'patient_classified', 'false') = 'true'
               OR v.fields_enc IS NOT NULL
               OR v.body_enc IS NOT NULL
             )
           LIMIT 1`;
        if (protectedRows.length > 0) {
          throw new ApiError(
            422,
            'protected_record_excluded' as ApiError['code'],
            'Protected patient, vault, or held records cannot be included in bulk trash',
          );
        }
      }
      const after = checked.after_action_id;
      if (typeof after === 'string') {
        const [row] = isUuid(after) ? await tx`SELECT 1 FROM action_proposals WHERE id = ${after}` : [];
        if (!row) throw new ApiError(422, 'invalid_params', 'The action this one waits for does not exist');
      }
      const targetDevice = checked.device_id;
      if (typeof targetDevice === 'string') {
        const [dev] = isUuid(targetDevice)
          ? await tx`SELECT 1 FROM helper_devices WHERE id = ${targetDevice} AND revoked_at IS NULL`
          : [];
        if (!dev) throw new ApiError(422, 'invalid_params', 'The target helper device is not paired');
      }
      if (aboutRecordId !== null && !(await this._record(tx, aboutRecordId))) {
        throw new ApiError(404, 'not_found', 'No such record');
      }
      const now = this.clock.now();
      const action: ActionProposal = {
        id: uuidv7(), action_type: actionType, params: checked, action_hash: await actionHash(actionType, checked),
        state: 'pending', origin: 'owner', on_behalf_of: null, rationale,
        expires_at: new Date(now.getTime() + DAY).toISOString(), about_record_id: aboutRecordId,
        created_at: now.toISOString(), decided_at: null, outcome: null, receipt: null, owner_note: null,
      };
      await tx`
        INSERT INTO action_proposals (id, tenant_id, action_type, params, action_hash, state, origin, on_behalf_of,
                                      rationale, expires_at, about_record_id, created_at)
        VALUES (${action.id}, ${this.tenantId}, ${action.action_type}, ${JSON.stringify(action.params)}::text::jsonb,
                ${action.action_hash}, 'pending', 'owner', null, ${rationale}, ${action.expires_at},
                ${aboutRecordId}, ${action.created_at})`;
      return action;
    });
  }

  private _about(a: ActionProposal) {
    return { action: a.action_type, actionProposalId: a.id, recordIds: a.about_record_id ? [a.about_record_id] : [] };
  }

  /** Check order: kill switch, state, expiry, shown hash. An approved action writes no version, ever. */
  async approveAction(id: string, shownActionHash: string, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'approveAction', async (tx) => {
      await this._lockAuditHead(tx);
      await this._settleExpired(tx);
      const a = await this._actionOf(tx, id);
      // PROVISIONAL: 423 kill_switch
      if ((await this._killSwitch(tx)).on) {
        await this._audit(tx, { ...this._about(a), outcome: 'refused', reason: 'kill_switch' });
        throw new ApiError(423, 'kill_switch', 'The kill switch is on');
      }
      if (a.state !== 'pending') {
        await this._audit(tx, { ...this._about(a), outcome: 'conflicted', reason: 'proposal_not_pending' });
        throw new ApiError(409, 'proposal_not_pending', 'This action was already decided');
      }
      if (new Date(a.expires_at).getTime() <= this.clock.now().getTime()) {
        await this._audit(tx, { ...this._about(a), outcome: 'expired', reason: 'proposal_expired' });
        throw new ApiError(409, 'proposal_expired', 'This action has expired');
      }
      // PROVISIONAL: 422 hash_mismatch
      if (a.action_hash !== shownActionHash) {
        throw new ApiError(422, 'hash_mismatch', 'What was shown is not what the action holds');
      }
      if (isMailSend(a.action_type)) {
        const from = typeof a.params.from_address === 'string' ? a.params.from_address : '';
        const verified = this.sendAs ? await this.sendAs(from) : false;
        if (!verified) {
          await this._audit(tx, { ...this._about(a), outcome: 'refused', reason: 'send_as_unverified' });
          // PROVISIONAL: 422 send_as_unverified (B4)
          throw new ApiError(
            422,
            'send_as_unverified',
            'This address is not set up as a send-as in Gmail; add it in Gmail and try again, or switch this reply to your personal address',
          );
        }
      }
      await tx`UPDATE action_proposals SET state = 'approved', decided_at = ${this.clock.now()} WHERE id = ${a.id}`;
      await this._run(tx, a.id);
      const after = await this._actionOf(tx, a.id);
      if (after.outcome === null) {
        // The approval is a decision of its own: record it now, even though the action waits (§11.4).
        // PROVISIONAL: audit action name action.approve, 11.4 does not list it
        await this._audit(tx, { ...this._about(a), action: 'action.approve', outcome: 'committed',
          contentHash: a.action_hash,
          reason: typeof a.params.after_action_id === 'string'
            ? 'approved; waits for the action it depends on'
            : a.action_type === 'pdf.file' && a.params.target === 'gdrive'
              ? 'approved; the Google Drive filing runner carries it out'
              : a.action_type === 'pdf.file' && a.params.target === 'both'
                ? 'approved; Google Drive and the Mac helper carry it out'
                : isHelperAction(a.action_type)
                  ? 'approved; the Mac helper carries it out'
                  : a.action_type === 'zoho.file_deal'
                    ? 'approved; ready for Zoho filing'
                    : a.action_type === 'doc.export_gdrive'
                      ? 'approved; ready for Google Drive document export'
                      : a.action_type === 'context.update_diff'
                        ? 'approved; ready to apply context diff'
                        : a.action_type === 'creator.approve_production'
                          ? 'approved; ready for Creator Pack cloud production'
                          : a.action_type === 'creator.publish_episode'
                            ? 'approved; ready for multi-platform publish & archive'
                            : 'approved; the mail runner carries it out' });
      }
      return after;
    });
  }

  /**
   * Records the outcome of an approved action. One that names `after_action_id` waits, approved but with
   * no outcome, until that action succeeded (design §7: delete waits for the filing); if that action failed,
   * was refused or expired, this one fails too and nothing is deleted.
   * Gmail changes are left approved for the mail runner (B3). PROVISIONAL: other types are not carried
   * out yet; the receipt says so. Their tickets replace this.
   */
  private async _run(tx: TransactionSql, id: string): Promise<void> {
    const a = await this._actionOf(tx, id);
    if (a.outcome !== null) return; // already settled, by this call's chain or an earlier one
    const now = this.clock.now();
    const at = now.toISOString();
    const afterId = typeof a.params.after_action_id === 'string' ? a.params.after_action_id : null;
    if (afterId) {
      // Lock the prerequisite row FOR SHARE so concurrent settlement (e.g. reportJobResult)
      // serializes against this check under READ COMMITTED.
      await tx`SELECT id FROM action_proposals WHERE id = ${afterId} FOR SHARE`;
    }
    const before = afterId ? await this._actionOf(tx, afterId).catch(() => undefined) : undefined;
    let outcome: 'committed' | 'failed';
    let receipt: Record<string, unknown>;
    let reason: string | null;
    if (before && before.outcome !== 'committed') {
      const ended = before.outcome === 'failed' || before.state === 'refused'
        || (before.state === 'pending' && new Date(before.expires_at).getTime() <= now.getTime());
      if (!ended) return; // waits for the receipt
      outcome = 'failed';
      receipt = { provider: 'server', at, response: 'the action it waited for did not succeed' };
      reason = 'prerequisite did not succeed';
    } else if (isMailRunnerAction(a.action_type) || isMailCleanup(a.action_type)) {
      return; // B3/B4/B5: approved, and left for the mail/cleanup runner, which carries it out outside this transaction
    } else if (isHelperAction(a.action_type)) {
      // GB5: Google Drive-only pdf.file actions never go to the Mac helper queue.
      // Omitted target defaults to 'mac' for full backwards compatibility; 'mac' and 'both' enqueue below.
      if (a.action_type === 'pdf.file' && a.params.target === 'gdrive') {
        return;
      }
      // D2/D4/D5/D6: approved, atomically queued as a durable helper job, and left with outcome = null
      // until the paired Mac helper reports execution via DevicePairingService.reportJobResult.
      let targetDeviceId: string | null = null;
      let targetMissing = false;
      if (a.params.device_id !== undefined) {
        const rawTarget = typeof a.params.device_id === 'string' ? a.params.device_id.trim().toLowerCase() : '';
        const [dev] = isUuid(rawTarget)
          ? await tx<{ id: string }[]>`SELECT id FROM helper_devices WHERE id = ${rawTarget} AND revoked_at IS NULL`
          : [];
        if (!dev) {
          targetMissing = true;
        } else {
          targetDeviceId = dev.id;
        }
      }
      if (targetMissing) {
        outcome = 'failed';
        receipt = { provider: 'server', at, response: 'the target helper device is no longer paired' };
        reason = 'target helper device is not paired';
      } else {
        let cleanupInvalidReason: string | null = null;
        if (a.action_type === 'file.cleanup') {
          const canonicalRel = (raw: string): string => raw
            .replaceAll('\\', '/')
            .split('/')
            .filter((seg) => seg.length > 0 && seg !== '.')
            .join('/');
          const folderRaw = typeof a.params.folder === 'string' ? canonicalRel(a.params.folder) : '';
          const files = Array.isArray(a.params.files) ? a.params.files : [];
          if (!folderRaw || files.length === 0) {
            cleanupInvalidReason = 'file.cleanup proposal must list at least one filed file';
          } else {
            const SHA256_HEX = /^[0-9a-f]{64}$/i;
            for (const entry of files) {
              const item = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : null;
              const relFile = typeof item?.path === 'string' ? canonicalRel(item.path) : '';
              const filedById = typeof item?.filed_by_action_id === 'string'
                ? item.filed_by_action_id.trim().toLowerCase()
                : '';
              const sha256 = typeof item?.sha256 === 'string' ? item.sha256 : '';
              if (!relFile || !isUuid(filedById) || !SHA256_HEX.test(sha256)) {
                cleanupInvalidReason = 'cleanup file is missing a valid filed_by_action_id or sha256';
                break;
              }
              const expectedPath = `${folderRaw}/${relFile}`;
              const rows = await tx<{ receipt_path: string | null }[]>`
                SELECT hj.receipt ->> 'path' AS receipt_path
                  FROM helper_jobs hj
                 WHERE hj.action_proposal_id = ${filedById}::uuid
                   AND hj.action_type = 'pdf.file'
                   AND hj.state = 'succeeded'
                   AND hj.receipt ->> 'saved' = 'true'
                   AND lower(coalesce(hj.receipt ->> 'sha256', '')) = ${sha256.toLowerCase()}
                 LIMIT 5
              `;
              const backed = rows.some((r) => typeof r.receipt_path === 'string' && canonicalRel(r.receipt_path) === expectedPath);
              if (!backed) {
                cleanupInvalidReason = 'cleanup file is not backed by a committed pdf.file receipt';
                break;
              }
            }
          }
        }
        if (cleanupInvalidReason) {
          outcome = 'failed';
          receipt = { provider: 'server', at, response: cleanupInvalidReason };
          reason = cleanupInvalidReason;
        } else {
          const jobId = uuidv7();
          const inserted = await tx<{ id: string }[]>`
            INSERT INTO helper_jobs (
              id, tenant_id, action_proposal_id, action_type, params, state, target_device_id, created_at
            )
            VALUES (
              ${jobId},
              ${this.tenantId},
              ${a.id},
              ${a.action_type},
              ${JSON.stringify(a.params)}::text::jsonb,
              'queued',
              ${targetDeviceId},
              ${now}
            )
            ON CONFLICT (tenant_id, action_proposal_id) DO NOTHING
            RETURNING id
          `;
          if (inserted.length > 0) {
            await appendAuditEvent(tx, this.tenantId, {
              actorId: this.tenantId,
              actorKind: 'system',
              action: 'helper.job_queued',
              outcome: 'committed',
              detail: {
                contract: true,
                job_id: jobId,
                action_proposal_id: a.id,
                action_type: a.action_type,
              },
            });
          }
          return;
        }
      }
    } else if (a.action_type === 'zoho.file_deal' || a.action_type === 'doc.export_gdrive') {
      // V2-27 / W2-D7: External filing/export is carried out explicitly after approval via its
      // dedicated execution endpoint; leave outcome = null here instead of fabricating a synthetic receipt.
      return;
    } else if (a.action_type === 'context.update_diff') {
      // V2-38: Context diff updates are applied explicitly after approval via /api/v1/context/diffs/:proposalId/apply;
      // leave outcome = null here until the immutable record_version is written.
      return;
    } else if (a.action_type === 'creator.approve_production' || a.action_type === 'creator.publish_episode') {
      // Creator Pack (Block 1 -> Block 2 -> Block 3): External cloud production & multi-platform publishing
      // execute explicitly after owner approval and write real receipts; never fabricate synthetic receipts here.
      return;
    } else if (a.action_type === 'mcp.capture' || a.action_type === 'mcp.task') {
      // V2-35: Approved MCP capture/task proposals materialize a canonical `note` record in the approved workspace.
      const workspace = typeof a.params.workspace === 'string' && a.params.workspace.trim()
        ? a.params.workspace.trim()
        : 'Personal';
      if (isHardDeniedWorkspace(workspace)) {
        outcome = 'failed';
        receipt = { provider: 'nambox', at, response: 'workspace is hard-denied for MCP' };
        reason = 'forbidden_workspace';
      } else {
        const title = typeof a.params.title === 'string' && a.params.title.trim()
          ? a.params.title.trim()
          : a.action_type === 'mcp.task' ? 'MCP Task' : 'MCP Capture';
        const body = a.action_type === 'mcp.capture'
          ? (typeof a.params.text === 'string' ? a.params.text : '')
          : (typeof a.params.notes === 'string' ? a.params.notes : '');
        const rawTags = Array.isArray(a.params.tags)
          ? a.params.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];
        const baseTag = a.action_type === 'mcp.task' ? 'task' : 'capture';
        const tags = [...new Set([baseTag, 'mcp', ...rawTags])];
        const fields: Record<string, Json> = {
          title,
          workspaces: [workspace],
          tags,
          record_kind: a.action_type === 'mcp.task' ? 'task' : 'capture',
          source_channel: 'mcp',
          inbox_state: 'triage',
          occurred_at: at,
          ...(typeof a.params.due_at === 'string' && a.params.due_at.trim() ? { due_at: a.params.due_at.trim() } : {}),
          ...(typeof a.params.waiting_on === 'string' && a.params.waiting_on.trim() ? { waiting_on: a.params.waiting_on.trim() } : {}),
        };
        const created = await createRecord(tx, this.tenantId, {
          kind: 'note',
          content: { fields, body, attachments: [], trashed: false },
          actor: { id: this.tenantId, kind: 'owner' },
          source: 'owner_edit',
          action: a.action_type,
          audit: {
            detail: {
              action_proposal_id: a.id,
              workspace,
            },
          },
        });
        outcome = 'committed';
        receipt = { provider: 'nambox', record_id: created.recordId, at };
        reason = null;
      }
    } else if (a.action_type === 'mcp.reply_draft') {
      // V2-35: Approved MCP reply draft saves the draft on the target mail record (or creates a draft note); never sends email.
      const workspace = typeof a.params.workspace === 'string' && a.params.workspace.trim()
        ? a.params.workspace.trim()
        : 'Personal';
      if (isHardDeniedWorkspace(workspace)) {
        outcome = 'failed';
        receipt = { provider: 'nambox', at, response: 'workspace is hard-denied for MCP' };
        reason = 'forbidden_workspace';
      } else {
        const subject = typeof a.params.subject === 'string' ? a.params.subject.trim() : 'Reply draft';
        const draftBody = typeof a.params.body === 'string' ? a.params.body : '';
        const mailId = typeof a.params.mail_id === 'string' ? a.params.mail_id : a.about_record_id;
        const [existing] = mailId && isUuid(mailId)
          ? await tx<{
              current_version_id: string;
              kind: string;
              sensitivity: string;
              erased_at: Date | null;
              has_fields_enc: boolean;
              has_body_enc: boolean;
              workspaces: string[];
              fields: Record<string, Json>;
              body: string;
              attachments: Attachment[];
              trashed: boolean;
            }[]>`
              SELECT
                r.current_version_id,
                r.kind,
                v.sensitivity,
                v.erased_at,
                (v.fields_enc IS NOT NULL) AS has_fields_enc,
                (v.body_enc IS NOT NULL) AS has_body_enc,
                v.workspaces,
                v.fields,
                v.body,
                v.attachments,
                v.trashed
              FROM records r
              JOIN record_versions v ON v.id = r.current_version_id
              WHERE r.id = ${mailId} AND r.deleted_at IS NULL
            `
          : [];
        if (
          existing
          && mailId
          && (
            existing.erased_at !== null
            || isMcpProtectedRecord({
              id: mailId,
              kind: existing.kind,
              sensitivity: existing.sensitivity,
              has_encrypted_fields: existing.has_fields_enc || existing.has_body_enc,
              fields_enc: existing.has_fields_enc ? true : null,
              body_enc: existing.has_body_enc ? true : null,
              workspaces: existing.workspaces,
              fields: existing.fields,
              trashed: existing.trashed,
            })
          )
        ) {
          // Fail closed on TOCTOU re-classification to PHI/Vault/encrypted/erased/held/denied-workspace
          outcome = 'failed';
          receipt = { provider: 'nambox', at, response: 'target record is protected or erased' };
          reason = 'target_record_protected';
        } else if (existing && mailId) {
          await changeRecord(tx, this.tenantId, {
            recordId: mailId,
            baseVersionId: existing.current_version_id,
            content: {
              fields: {
                ...existing.fields,
                draft_reply: draftBody,
              },
              body: existing.body,
              attachments: existing.attachments ?? [],
              trashed: existing.trashed,
            },
            actor: { id: this.tenantId, kind: 'owner' },
            source: 'owner_edit',
            action: 'mcp.reply_draft',
            audit: {
              detail: { action_proposal_id: a.id, workspace },
            },
          });
          outcome = 'committed';
          receipt = { provider: 'nambox', record_id: mailId, at };
          reason = null;
        } else {
          const created = await createRecord(tx, this.tenantId, {
            kind: 'note',
            content: {
              fields: {
                title: subject,
                workspaces: [workspace],
                tags: ['draft', 'mcp'],
                record_kind: 'reply_draft',
                source_channel: 'mcp',
                inbox_state: 'triage',
                occurred_at: at,
              },
              body: draftBody,
              attachments: [],
              trashed: false,
            },
            actor: { id: this.tenantId, kind: 'owner' },
            source: 'owner_edit',
            action: 'mcp.reply_draft',
            audit: {
              detail: { action_proposal_id: a.id, workspace },
            },
          });
          outcome = 'committed';
          receipt = { provider: 'nambox', record_id: created.recordId, at };
          reason = null;
        }
      }
    } else {
      const failed = a.params.fail === true;
      outcome = failed ? 'failed' : 'committed';
      // 11.8: the error text (no PHI) goes in the audit reason, the provider response in the receipt.
      receipt = failed ? { provider: 'server', at, response: 'connection refused' } : { provider: 'server', at };
      reason = failed ? 'simulated failure' : null;
    }
    await tx`UPDATE action_proposals SET outcome = ${outcome}, receipt = ${JSON.stringify(receipt)}::text::jsonb
             WHERE id = ${a.id}`;
    await this._audit(tx, { ...this._about(a), outcome, contentHash: a.action_hash, receipt, reason });
    await this._runWaiting(tx, a.id);
  }

  /**
   * V2-27 (Qodo #13 / CR #20): Settles an approved `zoho.file_deal` action proposal once the
   * external Zoho filing receipt/reference is confirmed, recording its outcome, receipt, audit
   * event, and running any dependent waiting actions.
   */
  async settleZohoFilingAction(proposalId: string, receipt: Record<string, unknown>): Promise<void> {
    await this.tx(async (tx) => {
      await this._lockAuditHead(tx);
      const a = await this._actionOf(tx, proposalId);
      if (a.action_type !== 'zoho.file_deal' || a.state !== 'approved') return;
      if (a.outcome !== null) return;
      const jsonReceipt = receipt as { [key: string]: Json };
      await tx`UPDATE action_proposals
                  SET outcome = 'committed', receipt = ${JSON.stringify(jsonReceipt)}::text::jsonb
                WHERE id = ${a.id}`;
      await this._audit(tx, {
        ...this._about(a),
        outcome: 'committed',
        contentHash: a.action_hash,
        receipt: jsonReceipt,
        reason: null,
      });
      await this._runWaiting(tx, a.id);
    });
  }

  /**
   * W2-D7: Settles an approved `doc.export_gdrive` action proposal once the document upload
   * to Google Drive succeeds, recording its real provider receipt, audit event (`doc.export_gdrive`),
   * and running any dependent waiting actions. Returns false if already settled.
   */
  async settleDocExportAction(proposalId: string, receipt: Record<string, unknown>): Promise<boolean> {
    return this.tx(async (tx) => {
      await this._lockAuditHead(tx);
      const a = await this._actionOf(tx, proposalId);
      if (a.action_type !== 'doc.export_gdrive' || a.state !== 'approved' || a.outcome !== null) {
        return false;
      }
      const jsonReceipt = receipt as { [key: string]: Json };
      const updated = await tx`
        UPDATE action_proposals
           SET outcome = 'committed', receipt = ${JSON.stringify(jsonReceipt)}::text::jsonb
         WHERE id = ${a.id} AND outcome IS NULL`;
      if (updated.count === 0) return false;
      await this._audit(tx, {
        ...this._about(a),
        outcome: 'committed',
        contentHash: a.action_hash,
        receipt: jsonReceipt,
        reason: null,
      });
      await this._runWaiting(tx, a.id);
      return true;
    });
  }

  /** An action that expired while still pending ends there: any approved action waiting on it fails now. */
  private async _settleExpired(tx: TransactionSql): Promise<void> {
    const now = this.clock.now();
    const expired = await tx<{ id: string }[]>`
      SELECT p.id FROM action_proposals p
       WHERE p.state = 'pending' AND p.expires_at <= ${now}
         AND EXISTS (SELECT 1 FROM action_proposals w
                      WHERE w.state = 'approved' AND w.outcome IS NULL AND w.params ->> 'after_action_id' = p.id::text)`;
    for (const e of expired) await this._runWaiting(tx, e.id);
  }

  /** Settles every approved action that was waiting on this one. */
  private async _runWaiting(tx: TransactionSql, id: string): Promise<void> {
    const waiting = await tx<{ id: string }[]>`
      SELECT id FROM action_proposals
       WHERE state = 'approved' AND outcome IS NULL AND params ->> 'after_action_id' = ${id}
       ORDER BY created_at, id`;
    for (const w of waiting) await this._run(tx, w.id);
  }

  /** Refusing works with the kill switch on or off. The audit event holds the reason code, never the note. */
  async refuseAction(id: string, reason: RefusalReason, note: string, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'refuseAction', async (tx) => {
      await this._lockAuditHead(tx);
      await this._settleExpired(tx);
      const a = await this._actionOf(tx, id);
      if (a.state !== 'pending') {
        await this._audit(tx, { ...this._about(a), outcome: 'conflicted', reason: 'proposal_not_pending' });
        throw new ApiError(409, 'proposal_not_pending', 'This action was already decided');
      }
      await tx`UPDATE action_proposals SET state = 'refused', decided_at = ${this.clock.now()},
               owner_note = ${note.trim() === '' ? null : note} WHERE id = ${a.id}`;
      await this._audit(tx, { ...this._about(a), outcome: 'refused', reason });
      await this._runWaiting(tx, a.id); // an approved action waiting on this one now fails; nothing is deleted
      return this._actionOf(tx, a.id);
    });
  }

  /**
   * R6: Per-item Outbox cancel for pending or approved-but-not-yet-settled queued actions.
   * Never requires toggling the global Kill Switch.
   * Respects the Postgres check_action_decision() trigger:
   * - Pending actions transition to state = 'refused'.
   * - Approved queued actions (outcome IS NULL) settle with outcome = 'failed' and receipt.cancelled_by_owner = true
   *   so workers never run them and Inbox restores them cleanly.
   */
  async cancelAction(id: string, note: string, key: string): Promise<ActionProposal> {
    return this._idempotent(key, 'cancelAction', async (tx) => {
      await this._lockAuditHead(tx);
      await this._settleExpired(tx);
      const a = await this._actionOf(tx, id);
      const cancellable = a.state === 'pending' || (a.state === 'approved' && a.outcome === null);
      if (!cancellable) {
        await this._audit(tx, { ...this._about(a), outcome: 'conflicted', reason: 'action_already_settled' });
        throw new ApiError(409, 'proposal_not_pending', 'This action has already completed and cannot be cancelled');
      }
      const trimmedNote = note.trim() || 'Cancelled from Outbox';
      if (a.state === 'pending') {
        await tx`UPDATE action_proposals SET state = 'refused', decided_at = ${this.clock.now()},
                 owner_note = ${trimmedNote} WHERE id = ${a.id}`;
      } else {
        const [latestClaim] = await tx<{ action: string }[]>`
          SELECT action
            FROM audit_events
           WHERE tenant_id = ${this.tenantId}
             AND detail->>'action_proposal_id' = ${a.id}
             AND action IN ('doc.export_claimed', 'doc.export_released')
           ORDER BY seq DESC
           LIMIT 1`;
        if (latestClaim?.action === 'doc.export_claimed') {
          await this._audit(tx, { ...this._about(a), outcome: 'conflicted', reason: 'action_already_running' });
          throw new ApiError(409, 'proposal_not_pending', 'This action is already executing and cannot be cancelled');
        }
        const claimed = await tx<{ id: string }[]>`
          SELECT id FROM helper_jobs WHERE action_proposal_id = ${a.id} AND state = 'claimed' LIMIT 1`;
        if (claimed.length > 0) {
          await this._audit(tx, { ...this._about(a), outcome: 'conflicted', reason: 'action_already_running' });
          throw new ApiError(409, 'proposal_not_pending', 'This action is already running on your Mac Helper and cannot be cancelled');
        }
        const cancelReceipt = { cancelled_by_owner: true, reason: trimmedNote };
        await tx`UPDATE action_proposals SET outcome = 'failed',
                 receipt = ${JSON.stringify(cancelReceipt)}::text::jsonb WHERE id = ${a.id}`;
        await tx`UPDATE helper_jobs
                    SET state = 'failed',
                        error_message = 'cancelled_by_owner',
                        completed_at = COALESCE(completed_at, ${this.clock.now()})
                  WHERE action_proposal_id = ${a.id}
                    AND state = 'queued'`;
      }
      await this._audit(tx, {
        action: 'action.cancel',
        outcome: 'committed',
        actionProposalId: a.id,
        recordIds: a.about_record_id ? [a.about_record_id] : [],
        contentHash: a.action_hash,
      });
      await this._runWaiting(tx, a.id);
      return this._actionOf(tx, a.id);
    });
  }

  // PROVISIONAL: kill-switch methods (178)
  async setKillSwitch(on: boolean, key: string): Promise<KillSwitchState> {
    return this._idempotent(key, 'setKillSwitch', async (tx) => {
      const current = await this._killSwitch(tx);
      if (current.on !== on) {
        await tx`
          INSERT INTO kill_switches (tenant_id, is_on, changed_at) VALUES (${this.tenantId}, ${on}, ${this.clock.now()})
          ON CONFLICT (tenant_id) DO UPDATE SET is_on = EXCLUDED.is_on, changed_at = EXCLUDED.changed_at`;
        // PROVISIONAL: audit action names kill_switch.on and kill_switch.off (178)
        await this._audit(tx, { action: on ? 'kill_switch.on' : 'kill_switch.off', outcome: 'committed' });
      }
      return this._killSwitch(tx);
    });
  }

  /**
   * B6, owner's workspace tag click (design §2): commits `workspace_tags` at once as an `owner_edit`,
   * then creates matching `mail.label_add` / `mail.label_remove` action proposals. With the kill
   * switch off, the same click approves each label proposal (waiting for MailActionRunner); with
   * the kill switch on, each stays pending ("Waiting: kill switch") and is never approved on its own.
   */
  async tagMail(recordId: string, baseVersionId: string, baseContentHash: string, tags: string[],
    key: string): Promise<TagClickResult> {
    return this._idempotent(key, 'tagMail', async (tx) => {
      if (isUuid(recordId)) await tx`SELECT id FROM records WHERE id = ${recordId} FOR NO KEY UPDATE`;
      await this._lockAuditHead(tx);
      const rec = await this._record(tx, recordId);
      if (!rec) throw new ApiError(404, 'not_found', 'No such record');
      if (rec.kind !== 'mail') throw new ApiError(422, 'invalid_params', 'Only mail carries workspace tags');
      const [base] = isUuid(baseVersionId) ? await this._versionRows(tx, { versionId: baseVersionId }) : [];
      if (base && base.record_id === recordId
        && (rec.current_version_id !== baseVersionId || base.content_hash !== baseContentHash)) {
        const [cur] = await this._versionRows(tx, { versionId: rec.current_version_id });
        await this._audit(tx, { action: 'record.edit', outcome: 'conflicted', reason: 'record_moved', recordIds: [recordId] });
        throw new ApiError(409, 'record_moved', 'This record has a newer version', {
          record_id: recordId, current: { current_version_id: cur!.id, current_content_hash: cur!.content_hash },
        });
      }
      const before = Array.isArray(base?.fields.workspace_tags)
        ? (base!.fields.workspace_tags as string[]).filter((x): x is string => typeof x === 'string')
        : [];
      const next = [...new Set(tags)].sort();
      const added = next.filter((t) => !before.includes(t));
      const removed = before.filter((t) => !next.includes(t));
      const plannedLabels: { type: 'mail.label_add' | 'mail.label_remove'; checked: Record<string, unknown>; hash: string }[] = [];
      for (const [type, label] of [
        ...added.map((l) => ['mail.label_add', l] as const),
        ...removed.map((l) => ['mail.label_remove', l] as const),
      ]) {
        const checked = checkActionParams(type, { mail_id: recordId, label });
        const hash = await actionHash(type, checked);
        plannedLabels.push({ type, checked, hash });
      }
      const { proposal, attachmentsOf } = await this._build(tx, {
        origin: 'owner_edit', rationale: '',
        items: [{ record_id: recordId, base_version_id: baseVersionId, set: { workspace_tags: next } }],
      }, 'record.edit');
      const item = proposal.items[0]!;
      await this._insertProposal(tx, proposal, attachmentsOf);
      const [version] = await this._commit(tx, proposal.id, [item.content_hash], item.content_hash, baseContentHash);

      const [ks] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      const killOn = ks?.is_on ?? false;
      const now = this.clock.now();
      const labelActions: ActionProposal[] = [];

      for (const { type, checked, hash } of plannedLabels) {
        const rationale = killOn
          ? 'Gmail label for your tag change. Waiting: kill switch.'
          : 'Gmail label for your tag change.';
        const id = uuidv7();
        const state: ActionProposal['state'] = killOn ? 'pending' : 'approved';
        const decidedAt = killOn ? null : now.toISOString();
        const action: ActionProposal = {
          id, action_type: type, params: checked, action_hash: hash, state,
          origin: 'owner', on_behalf_of: null, rationale,
          expires_at: new Date(now.getTime() + DAY).toISOString(), about_record_id: recordId,
          created_at: now.toISOString(), decided_at: decidedAt, outcome: null, receipt: null, owner_note: null,
        };
        await tx`
          INSERT INTO action_proposals (id, tenant_id, action_type, params, action_hash, state, origin, on_behalf_of,
                                        rationale, expires_at, about_record_id, created_at, decided_at)
          VALUES (${action.id}, ${this.tenantId}, ${action.action_type}, ${JSON.stringify(action.params)}::text::jsonb,
                  ${action.action_hash}, ${action.state}, 'owner', null, ${rationale}, ${action.expires_at},
                  ${recordId}, ${action.created_at}, ${decidedAt})`;
        if (!killOn) {
          await this._audit(tx, {
            action: 'action.approve', outcome: 'committed', actionProposalId: action.id,
            recordIds: [recordId], contentHash: action.action_hash,
          });
        }
        labelActions.push(action);
      }
      return { version: version!, label_actions: labelActions };
    });
  }

  // ------------------------------------------------------------------ V2 canonical views & graph (GB2)

  async queryRecordsSlim(q: {
    kinds?: string[];
    workspace?: string;
    tag?: string;
    department?: string;
    email_label?: string;
    gmail_label?: string;
    nb_label?: string;
    include_trashed?: boolean;
    inbox_only?: boolean;
    q?: string;
    limit?: number;
    cursor?: string | null;
  } = {}): Promise<{
    items: Array<{
      id: string;
      kind: string;
      current_version_id: string;
      seq: number;
      trashed: boolean;
      fields: Fields;
      content_hash: string;
      created_at: string;
      version_created_at: string;
      source: string;
      erased_at: string | null;
      occurred_at: string | null;
      source_date: string | null;
      record_kind: string | null;
      source_channel: string | null;
      retention_mode: string;
      media_types: string[];
      workspaces: string[];
      department: string | null;
      people: string[];
      tags: string[];
      waiting_on: string | null;
      due_at: string | null;
      completed_at: string | null;
      sensitivity: string;
    }>;
    next_cursor: string | null;
    total_count: number;
  }> {
    const rawLimit = q.limit ?? 50;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
      throw new ApiError(422, 'invalid_params', 'Page limit must be between 1 and 100');
    }
    const cursorId = typeof q.cursor === 'string' && q.cursor.trim().length > 0 ? q.cursor.trim() : null;
    if (cursorId !== null && !isUuid(cursorId)) {
      throw new ApiError(422, 'invalid_params', 'Invalid pagination cursor');
    }
    let kinds: string[] | null = null;
    if (Array.isArray(q.kinds) && q.kinds.length > 0) {
      const deduped = [...new Set(q.kinds.map((k) => k.trim()).filter(Boolean))];
      if (deduped.length > 32) {
        throw new ApiError(422, 'invalid_params', 'Too many record kinds requested');
      }
      kinds = deduped.length > 0 ? deduped : null;
    }
    const rawFilterStrings = [q.workspace, q.tag, q.department, q.email_label, q.gmail_label, q.nb_label, q.q];
    for (const rawVal of rawFilterStrings) {
      if (typeof rawVal === 'string' && /[\u0000-\u001f\u007f]/.test(rawVal)) {
        throw new ApiError(422, 'invalid_params', 'Filter value contains invalid characters');
      }
    }
    const workspace = typeof q.workspace === 'string' && q.workspace.trim() ? q.workspace.trim() : null;
    const tag = typeof q.tag === 'string' && q.tag.trim() ? q.tag.trim() : null;
    const department = typeof q.department === 'string' && q.department.trim() ? q.department.trim() : null;
    const emailLabel = typeof q.email_label === 'string' && q.email_label.trim() ? q.email_label.trim() : null;
    const gmailLabel = typeof q.gmail_label === 'string' && q.gmail_label.trim() ? q.gmail_label.trim() : null;
    const effectiveEmailLabel = emailLabel ?? gmailLabel;
    const nbLabel = typeof q.nb_label === 'string' && q.nb_label.trim() ? q.nb_label.trim() : null;
    const searchQ = typeof q.q === 'string' && q.q.trim() ? q.q.trim() : null;
    if (
      (workspace && workspace.length > 200)
      || (tag && tag.length > 200)
      || (department && department.length > 200)
      || (effectiveEmailLabel && effectiveEmailLabel.length > 200)
      || (nbLabel && nbLabel.length > 200)
      || (searchQ && searchQ.length > 200)
    ) {
      throw new ApiError(422, 'invalid_params', 'Filter value is too long');
    }
    const includeTrashed = q.include_trashed === true;
    const inboxOnly = q.inbox_only === true;
    const searchPattern = searchQ
      ? `%${searchQ.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`
      : null;

    return this.tx(async (tx) => {
      let workspaceAliases: string[] | null = workspace ? [workspace.toLowerCase()] : null;
      let tagAliases: string[] | null = tag ? [tag.toLowerCase()] : null;
      let nbLabelAliases: string[] | null = nbLabel ? [nbLabel.toLowerCase()] : null;

      if (workspace || tag || nbLabel) {
        const [taxRow] = await tx<{ fields: Record<string, unknown> }[]>`
          SELECT fields
            FROM v_current_records
           WHERE kind = 'taxonomy_config'
             AND deleted_at IS NULL
           ORDER BY created_at ASC
           LIMIT 1`;
        if (taxRow?.fields && typeof taxRow.fields === 'object') {
          workspaceAliases = resolveTaxonomyFilterAliases(workspace, taxRow.fields.workspaces);
          tagAliases = resolveTaxonomyFilterAliases(tag, taxRow.fields.tags);
          nbLabelAliases = resolveTaxonomyFilterAliases(nbLabel, taxRow.fields.nb_labels);
        }
      }

      const baseWhere = () => tx`
        kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
        AND ${includeTrashed ? tx`true` : tx`NOT trashed AND deleted_at IS NULL`}
        AND ${kinds ? tx`kind = ANY(${kinds}::text[])` : tx`true`}
        AND ${workspaceAliases
          ? tx`sensitivity NOT IN ('phi', 'vault') AND (
                 EXISTS (SELECT 1 FROM unnest(workspaces) AS w WHERE lower(w) = ANY(${workspaceAliases}::text[]))
                 OR lower(coalesce(fields->>'workspace', '')) = ANY(${workspaceAliases}::text[])
                 OR EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(fields->'workspace_tags') = 'array'
                          THEN fields->'workspace_tags' ELSE '[]'::jsonb END
                   ) AS wt WHERE lower(wt) = ANY(${workspaceAliases}::text[])
                 )
               )`
          : tx`true`}
        AND ${tagAliases
          ? tx`sensitivity NOT IN ('phi', 'vault') AND EXISTS (SELECT 1 FROM unnest(tags) AS t WHERE lower(t) = ANY(${tagAliases}::text[]))`
          : tx`true`}
        AND ${department ? tx`sensitivity NOT IN ('phi', 'vault') AND lower(coalesce(department, '')) = lower(${department})` : tx`true`}
        AND ${effectiveEmailLabel
          ? tx`sensitivity NOT IN ('phi', 'vault') AND (
                 EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(fields->'gmail_state'->'labels') = 'array'
                          THEN fields->'gmail_state'->'labels' ELSE '[]'::jsonb END
                   ) AS lbl WHERE lower(lbl) = lower(${effectiveEmailLabel})
                 )
                 OR EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(
                     CASE WHEN jsonb_typeof(fields->'email_labels') = 'array'
                          THEN fields->'email_labels' ELSE '[]'::jsonb END
                   ) AS lbl WHERE lower(lbl) = lower(${effectiveEmailLabel})
                 )
               )`
          : tx`true`}
        AND ${nbLabelAliases
          ? tx`sensitivity NOT IN ('phi', 'vault') AND EXISTS (
                 SELECT 1 FROM jsonb_array_elements_text(
                   CASE WHEN jsonb_typeof(fields->'nb_labels') = 'array'
                        THEN fields->'nb_labels' ELSE '[]'::jsonb END
                 ) AS lbl WHERE lower(lbl) = ANY(${nbLabelAliases}::text[])
               )`
          : tx`true`}
        AND ${inboxOnly
          ? tx`coalesce(fields->>'inbox_state', 'triage') NOT IN ('triaged', 'archived', 'done')
               AND coalesce(fields->'gmail_state'->>'location', '') NOT IN ('trash', 'trashed', 'gone')
               AND NOT (
                 coalesce(fields->>'inbox_state', 'triage') = 'snoozed'
                 AND CASE
                   WHEN (fields->>'snoozed_until') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?Z$'
                   THEN (fields->>'snoozed_until') > ${this.clock.now().toISOString()}
                   ELSE false
                 END
               )
               AND NOT EXISTS (
                 SELECT 1 FROM action_proposals ap
                  WHERE ap.state = 'approved'
                    AND ap.outcome IS DISTINCT FROM 'failed'
                    AND (
                      (
                        ap.action_type IN ('mail.archive', 'mail.trash', 'mail.delete_forever', 'mail.unsubscribe')
                        AND (ap.about_record_id = v_current_records.id OR ap.params->>'mail_id' = v_current_records.id::text)
                      )
                      OR (
                        ap.action_type = 'mail.trash_batch'
                        AND ap.outcome IS NULL
                        AND ap.params->'mail_ids' ? v_current_records.id::text
                      )
                    )
               )`
          : tx`true`}
        AND ${searchPattern
          ? tx`sensitivity NOT IN ('phi', 'vault') AND (
                 coalesce(fields->>'title', '') ILIKE ${searchPattern} ESCAPE '\\'
                 OR coalesce(fields->>'subject', '') ILIKE ${searchPattern} ESCAPE '\\'
                 OR coalesce(fields->>'sender', '') ILIKE ${searchPattern} ESCAPE '\\'
                 OR coalesce(fields->>'sender_name', '') ILIKE ${searchPattern} ESCAPE '\\'
                 OR coalesce(fields->>'kept_summary', '') ILIKE ${searchPattern} ESCAPE '\\'
                 OR array_to_string(workspaces, ' ') ILIKE ${searchPattern} ESCAPE '\\'
                 OR array_to_string(tags, ' ') ILIKE ${searchPattern} ESCAPE '\\'
               )`
          : tx`true`}`;

      const [rows, countRows] = await Promise.all([
        tx<{
          id: string; kind: string; current_version_id: string; seq: number; trashed: boolean;
          fields: Fields; content_hash: string; created_at: Date; version_created_at: Date;
          source: string; erased_at: Date | null; occurred_at: Date | null; source_date: string | null;
          record_kind: string | null; source_channel: string | null; retention_mode: string;
          media_types: string[]; workspaces: string[]; department: string | null; people: string[];
          tags: string[]; waiting_on: string | null; due_at: Date | null; completed_at: Date | null;
          sensitivity: string; snippet: string;
        }[]>`
          SELECT id, kind, current_version_id, seq, trashed, fields, content_hash,
                 created_at, version_created_at, source, erased_at,
                 occurred_at, source_date, record_kind, source_channel, retention_mode,
                 media_types, workspaces, department, people, tags,
                 waiting_on, due_at, completed_at, sensitivity,
                 CASE
                   WHEN sensitivity IN ('phi', 'vault') OR erased_at IS NOT NULL THEN ''
                   ELSE coalesce((SELECT left(rv.body, 200) FROM record_versions rv WHERE rv.id = v_current_records.current_version_id), '')
                 END AS snippet
            FROM v_current_records
           WHERE ${baseWhere()}
             AND ${cursorId ? tx`id < ${cursorId}::uuid` : tx`true`}
           ORDER BY id DESC
           LIMIT ${rawLimit + 1}`,
        tx<{ total: number }[]>`
          SELECT count(*)::int AS total
            FROM v_current_records
           WHERE ${baseWhere()}`,
      ]);
      const hasMore = rows.length > rawLimit;
      const slice = hasMore ? rows.slice(0, rawLimit) : rows;
      return {
        items: slice.map((r) => ({
          id: r.id,
          kind: r.kind,
          current_version_id: r.current_version_id,
          seq: r.seq,
          trashed: r.trashed,
          fields: r.fields,
          content_hash: r.content_hash,
          created_at: r.created_at.toISOString(),
          version_created_at: r.version_created_at.toISOString(),
          source: r.source,
          erased_at: iso(r.erased_at),
          occurred_at: iso(r.occurred_at),
          source_date: r.source_date,
          record_kind: r.record_kind,
          source_channel: r.source_channel,
          retention_mode: r.retention_mode,
          media_types: r.media_types,
          workspaces: r.workspaces,
          department: r.department,
          people: r.people,
          tags: r.tags,
          waiting_on: r.waiting_on,
          due_at: iso(r.due_at),
          completed_at: iso(r.completed_at),
          sensitivity: r.sensitivity,
          snippet: r.snippet,
        })),
        next_cursor: hasMore && slice.length > 0 ? slice[slice.length - 1]!.id : null,
        total_count: countRows[0]?.total ?? slice.length,
      };
    });
  }

  /**
   * Derives distinct sorted owner email labels from non-PHI mail records (`gmail_state.labels` and
   * `email_labels`), excluding Gmail/IMAP system tokens. Used as a read-only fallback when live
   * IMAP labels are empty (e.g. staging mode before Gmail is connected).
   */
  async listEmailLabels(): Promise<string[]> {
    return this.tx(async (tx) => {
      const rows = await tx<{ lbl: string }[]>`
        SELECT DISTINCT lbl
          FROM (
            SELECT jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(fields->'gmail_state'->'labels') = 'array'
                   THEN fields->'gmail_state'->'labels' ELSE '[]'::jsonb END
            ) AS lbl
              FROM v_current_records
             WHERE kind = 'mail'
               AND NOT trashed
               AND deleted_at IS NULL
               AND sensitivity NOT IN ('phi', 'vault')
            UNION
            SELECT jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(fields->'email_labels') = 'array'
                   THEN fields->'email_labels' ELSE '[]'::jsonb END
            ) AS lbl
              FROM v_current_records
             WHERE kind = 'mail'
               AND NOT trashed
               AND deleted_at IS NULL
               AND sensitivity NOT IN ('phi', 'vault')
          ) AS all_labels
         WHERE trim(lbl) <> ''
         ORDER BY lbl ASC`;
      const out = new Set<string>();
      for (const row of rows) {
        const trimmed = row.lbl.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (
          SYSTEM_EMAIL_LABEL_TOKENS.has(lower)
          || lower === '[gmail]'
          || lower.startsWith('[gmail]/')
          || lower === '[google mail]'
          || lower.startsWith('[google mail]/')
          || lower.startsWith('^smartlabel_')
          || lower.startsWith('category_')
          || trimmed.startsWith('\\')
        ) {
          continue;
        }
        out.add(trimmed);
      }
      return [...out].sort((a, b) => a.localeCompare(b));
    });
  }

  async getRecordBody(id: string): Promise<{
    record_id: string;
    version_id: string;
    body: string;
    content_hash: string;
    erased_at: string | null;
  }> {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such record');
    return this.tx(async (tx) => {
      const [row] = await tx<{
        record_id: string; version_id: string; body: string; content_hash: string; erased_at: Date | null;
      }[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.body, v.content_hash, v.erased_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id AND v.tenant_id = r.tenant_id
         WHERE r.id = ${id} AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])`;
      if (!row) throw new ApiError(404, 'not_found', 'No such record');
      return {
        record_id: row.record_id,
        version_id: row.version_id,
        body: row.body,
        content_hash: row.content_hash,
        erased_at: iso(row.erased_at),
      };
    });
  }

  async getRecordAsOf(id: string, asOfIso: string): Promise<Version & { erased_at: string | null }> {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such record');
    const ms = Date.parse(asOfIso);
    if (!Number.isFinite(ms)) {
      throw new ApiError(422, 'invalid_params', 'Provide a valid ISO timestamp for as-of replay');
    }
    return this.tx(async (tx) => {
      const rec = await this._record(tx, id);
      if (!rec || isInternalKind(rec.kind)) throw new ApiError(404, 'not_found', 'No such record');
      const row = await dbGetRecordVersionAsOf(tx, id, new Date(ms));
      if (!row) throw new ApiError(404, 'not_found', 'No version existed at that time');
      const source = row.source as Version['source'];
      return {
        id: row.id,
        record_id: row.record_id,
        seq: row.seq,
        parent_version_id: row.parent_version_id,
        fields: row.fields as Fields,
        body: row.body,
        trashed: row.trashed,
        content_hash: row.content_hash,
        created_at: row.created_at.toISOString(),
        created_by: source === 'create' ? 'system' : 'owner',
        source,
        erased_at: iso(row.erased_at),
      };
    });
  }

  async listRecordRelations(id: string): Promise<Array<{
    id: string;
    from_record_id: string;
    to_record_id: string;
    relation_type: RelationType;
    created_at: string;
    audit_event_id: string;
  }>> {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such record');
    return this.tx(async (tx) => {
      const rec = await this._record(tx, id);
      if (!rec || isInternalKind(rec.kind)) throw new ApiError(404, 'not_found', 'No such record');
      const rows = await dbListRecordRelations(tx, id);
      return rows.map((r) => ({
        id: r.id,
        from_record_id: r.from_record_id,
        to_record_id: r.to_record_id,
        relation_type: r.relation_type,
        created_at: r.created_at.toISOString(),
        audit_event_id: r.audit_event_id,
      }));
    });
  }

  async createRecordRelation(input: {
    from_record_id: string;
    to_record_id: string;
    relation_type: RelationType;
  }): Promise<{
    id: string;
    from_record_id: string;
    to_record_id: string;
    relation_type: RelationType;
    created_at: string;
    audit_event_id: string;
  }> {
    if (!isUuid(input.from_record_id) || !isUuid(input.to_record_id)) {
      throw new ApiError(422, 'invalid_params', 'Valid source and target record IDs are required');
    }
    if (input.from_record_id === input.to_record_id) {
      throw new ApiError(422, 'invalid_params', 'A record cannot link to itself');
    }
    const allowed = new Set<RelationType>([
      'references', 'replies_to', 'depends_on', 'blocks',
      'supersedes', 'related_to', 'part_of', 'derived_from',
    ]);
    if (!allowed.has(input.relation_type)) {
      throw new ApiError(422, 'invalid_params', 'Unknown relation type');
    }
    return this.tx(async (tx) => {
      const fromRec = await this._record(tx, input.from_record_id);
      const toRec = await this._record(tx, input.to_record_id);
      if (!fromRec || !toRec || isInternalKind(fromRec.kind) || isInternalKind(toRec.kind)) {
        throw new ApiError(404, 'not_found', 'Source or target record not found');
      }
      try {
        const r = await dbCreateRecordRelation(tx, this.tenantId, {
          fromRecordId: input.from_record_id,
          toRecordId: input.to_record_id,
          relationType: input.relation_type,
          actor: { id: this.tenantId, kind: 'owner' },
        });
        return {
          id: r.id,
          from_record_id: r.from_record_id,
          to_record_id: r.to_record_id,
          relation_type: r.relation_type,
          created_at: r.created_at.toISOString(),
          audit_event_id: r.audit_event_id,
        };
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
          throw new ApiError(409, 'invalid_params', 'This link already exists');
        }
        throw err;
      }
    });
  }

  async getBootstrapCounts(): Promise<{
    inbox: number;
    pending_proposals: number;
    pending_actions: number;
  }> {
    const now = this.clock.now();
    const nowIso = now.toISOString();
    return this.tx(async (tx) => {
      const [row] = await tx<{ inbox: number; pending_proposals: number; pending_actions: number }[]>`
        SELECT
          (SELECT count(*)::int FROM v_current_records
            WHERE (kind = 'mail' OR (kind = 'note' AND record_kind = 'capture'))
              AND coalesce(fields->>'inbox_state', 'triage') NOT IN ('triaged', 'archived', 'done')
              AND coalesce(fields->'gmail_state'->>'location', '') NOT IN ('trash', 'trashed', 'gone')
              AND NOT (
                coalesce(fields->>'inbox_state', 'triage') = 'snoozed'
                AND CASE
                  WHEN (fields->>'snoozed_until') ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?Z$'
                  THEN (fields->>'snoozed_until') > ${nowIso}
                  ELSE false
                END
              )
              AND NOT EXISTS (
                SELECT 1 FROM action_proposals ap
                 WHERE ap.state = 'approved'
                   AND ap.outcome IS DISTINCT FROM 'failed'
                   AND (
                     (
                       ap.action_type IN ('mail.archive', 'mail.trash', 'mail.delete_forever', 'mail.unsubscribe')
                       AND (ap.about_record_id = v_current_records.id OR ap.params->>'mail_id' = v_current_records.id::text)
                     )
                     OR (
                       ap.action_type = 'mail.trash_batch'
                       AND ap.outcome IS NULL
                       AND ap.params->'mail_ids' ? v_current_records.id::text
                     )
                   )
              )
              AND deleted_at IS NULL AND NOT trashed) AS inbox,
          (SELECT count(*)::int FROM proposals WHERE state = 'pending' AND expires_at > ${now}) AS pending_proposals,
          (SELECT count(*)::int FROM action_proposals WHERE state = 'pending' AND expires_at > ${now}) AS pending_actions`;
      return row ?? { inbox: 0, pending_proposals: 0, pending_actions: 0 };
    });
  }

  /**
   * R3-15 (#14, D7, D15, M1): Snoozes a canonical mail record until a future UTC ISO timestamp.
   * Rejects non-empty plaintext `snooze_note` on `phi`/`vault`/`held` records with 422.
   */
  async snoozeMail(
    id: string,
    input: { snoozed_until: string; snooze_note?: string },
  ): Promise<RecordView> {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such mail record');
    const rawUntil = typeof input.snoozed_until === 'string' ? input.snoozed_until.trim() : '';
    const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
    if (!rawUntil || !ISO_TS_RE.test(rawUntil)) {
      throw new ApiError(422, 'invalid_params', 'snoozed_until must be a valid ISO-8601 UTC timestamp');
    }
    const untilMs = Date.parse(rawUntil);
    const now = this.clock.now();
    if (!Number.isFinite(untilMs) || untilMs <= now.getTime()) {
      throw new ApiError(422, 'invalid_params', 'snoozed_until must be in the future');
    }
    const normalizedUntil = new Date(untilMs).toISOString();

    let snoozeNote = '';
    if (input.snooze_note !== undefined) {
      if (typeof input.snooze_note !== 'string') {
        throw new ApiError(422, 'invalid_params', 'snooze_note must be a string');
      }
      if (/[\u0000-\u001f\u007f]/.test(input.snooze_note) || input.snooze_note.length > 500) {
        throw new ApiError(422, 'invalid_params', 'snooze_note must be 500 characters or fewer without control characters');
      }
      snoozeNote = input.snooze_note.trim();
    }

    return this.tx(async (tx) => {
      const [row] = await tx<{
        record_id: string;
        version_id: string;
        fields: Record<string, Json>;
        fields_enc: unknown;
        body: string;
        body_enc: Buffer | null;
        attachments: Attachment[];
        trashed: boolean;
        sensitivity: string;
      }[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.fields_enc, v.body, v.body_enc,
               v.attachments, v.trashed, v.sensitivity
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}::uuid AND r.kind = 'mail' AND r.deleted_at IS NULL
         FOR NO KEY UPDATE OF r`;
      if (!row) throw new ApiError(404, 'not_found', 'No such mail record');
      if (row.trashed) throw new ApiError(422, 'record_trashed', 'Cannot snooze a trashed mail');

      const hasEncrypted = row.fields_enc !== null || row.body_enc !== null;
      const isProtected = row.sensitivity === 'phi'
        || row.sensitivity === 'vault'
        || hasEncrypted
        || row.fields.sensitivity === 'phi'
        || row.fields.patient_classified === true
        || (row.fields.held !== undefined && row.fields.held !== null && row.fields.held !== false && row.fields.held !== '');

      if (isProtected && snoozeNote.length > 0) {
        throw new ApiError(422, 'invalid_params', 'Plaintext snooze_note is not allowed on protected PHI, vault, or held records');
      }

      const nextFields: Record<string, Json> = {
        ...row.fields,
        inbox_state: 'snoozed',
        snoozed_until: normalizedUntil,
      };
      if (snoozeNote.length > 0) {
        nextFields.snooze_note = snoozeNote;
      } else {
        delete nextFields.snooze_note;
      }

      await changeRecord(tx, this.tenantId, {
        recordId: row.record_id,
        baseVersionId: row.version_id,
        content: {
          fields: nextFields,
          body: row.body,
          attachments: row.attachments,
          trashed: row.trashed,
        },
        actor: { id: null, kind: 'system' },
        source: 'owner_edit',
        action: 'mail.snooze',
        audit: {
          detail: { contract: true, actor: 'owner', record_ids: [row.record_id], action_proposal_id: null },
        },
        ...(hasEncrypted || row.sensitivity === 'phi' || row.sensitivity === 'vault'
          ? {
              encrypted: {
                fieldsEnc: row.fields_enc,
                bodyEnc: row.body_enc,
                sensitivity: row.sensitivity as 'normal' | 'sensitive' | 'phi' | 'vault',
              },
            }
          : {}),
      });
      const [updated] = await this._views(tx, id);
      if (!updated) throw new ApiError(404, 'not_found', 'No such mail record');
      return updated;
    });
  }

  /**
   * R3-15: Restores a currently snoozed mail to `inbox_state: 'triage'` and clears `snoozed_until` / `snooze_note`.
   * Never restores an already-archived/done/trashed record back to `'triage'`, and preserves encrypted ciphertext.
   */
  async unsnoozeMail(id: string): Promise<RecordView> {
    if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such mail record');
    return this.tx(async (tx) => {
      const [row] = await tx<{
        record_id: string;
        version_id: string;
        fields: Record<string, Json>;
        fields_enc: unknown;
        body: string;
        body_enc: Buffer | null;
        attachments: Attachment[];
        trashed: boolean;
        sensitivity: string;
      }[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.fields_enc, v.body, v.body_enc,
               v.attachments, v.trashed, v.sensitivity
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}::uuid AND r.kind = 'mail' AND r.deleted_at IS NULL
         FOR NO KEY UPDATE OF r`;
      if (!row) throw new ApiError(404, 'not_found', 'No such mail record');
      if (row.trashed) throw new ApiError(422, 'record_trashed', 'Cannot unsnooze a trashed mail');

      const isCurrentlySnoozed = row.fields.inbox_state === 'snoozed';
      const hasStaleSnooze = row.fields.snoozed_until !== undefined || row.fields.snooze_note !== undefined;
      if (!isCurrentlySnoozed && !hasStaleSnooze) {
        // Already archived / done / triage with no stale snooze metadata: leave untouched.
        const [current] = await this._views(tx, id);
        if (!current) throw new ApiError(404, 'not_found', 'No such mail record');
        return current;
      }

      const nextFields: Record<string, Json> = {
        ...row.fields,
        ...(isCurrentlySnoozed ? { inbox_state: 'triage' } : {}),
      };
      delete nextFields.snoozed_until;
      delete nextFields.snooze_note;

      const hasEncrypted = row.fields_enc !== null || row.body_enc !== null;
      await changeRecord(tx, this.tenantId, {
        recordId: row.record_id,
        baseVersionId: row.version_id,
        content: {
          fields: nextFields,
          body: row.body,
          attachments: row.attachments,
          trashed: row.trashed,
        },
        actor: { id: null, kind: 'system' },
        source: 'owner_edit',
        action: 'mail.unsnooze',
        audit: {
          detail: { contract: true, actor: 'owner', record_ids: [row.record_id], action_proposal_id: null },
        },
        ...(hasEncrypted || row.sensitivity === 'phi' || row.sensitivity === 'vault'
          ? {
              encrypted: {
                fieldsEnc: row.fields_enc,
                bodyEnc: row.body_enc,
                sensitivity: row.sensitivity as 'normal' | 'sensitive' | 'phi' | 'vault',
              },
            }
          : {}),
      });
      const [updated] = await this._views(tx, id);
      if (!updated) throw new ApiError(404, 'not_found', 'No such mail record');
      return updated;
    });
  }

  // ------------------------------------------------------------------ not built on the server yet
  // The first-release screen methods belong to their own tickets: rules C6, study C7, decode C5,
  // budgets C8, setup A4, devices D2, tag click B6.
  listRules = notBuilt; createRule = notBuilt; editRule = notBuilt; removeRule = notBuilt;
  getStudyCard = notBuilt; decideStudyMail = notBuilt;
  listDecodeMismatches = notBuilt; resolveDecodeMismatch = notBuilt;
  getBudgets = notBuilt; changeBudgetLimit = notBuilt; answerBudgetQuestion = notBuilt;
  getSetup = notBuilt; submitSetup = notBuilt; finishSetup = notBuilt;
  listDevices = notBuilt; createPairingCode = notBuilt; revokeDevice = notBuilt;
  syncMail = notBuilt;
}

async function notBuilt(): Promise<never> {
  throw new Error('This part of NamBox is not built on the server yet');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function isUuid(id: unknown): id is string {
  return typeof id === 'string' && UUID.test(id);
}

function waitingOnly(opts: ListOptions): boolean {
  const include = opts.include ?? 'waiting';
  if (include !== 'waiting' && include !== 'all') {
    throw new ApiError(422, 'unsupported_query', 'This list option is not known');
  }
  return include === 'waiting';
}

function resolveTaxonomyFilterAliases(rawValue: string | null, groupItems: unknown): string[] | null {
  if (!rawValue) return null;
  const target = rawValue.toLowerCase();
  const aliases = new Set<string>([target]);
  if (Array.isArray(groupItems)) {
    for (const entry of groupItems) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const tokens: string[] = [];
      const id = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim().toLowerCase() : '';
      if (id) tokens.push(id);
      if (name) tokens.push(name);
      if (Array.isArray(obj.aliases)) {
        for (const a of obj.aliases) {
          if (typeof a === 'string' && a.trim()) {
            tokens.push(a.trim().toLowerCase());
          }
        }
      }
      if (tokens.includes(target)) {
        for (const tok of tokens) aliases.add(tok);
      }
    }
  }
  return [...aliases];
}

/**
 * Decision 239: the database stores the contract's names, so they pass straight through. import,
 * revert and system are not written yet; the tickets that write them widen the contract too.
 */
function toVersion(r: VersionRow): Version {
  const source = r.source as Version['source'];
  return {
    id: r.id, record_id: r.record_id, seq: r.seq, parent_version_id: r.parent_version_id, fields: r.fields,
    body: r.body, trashed: r.trashed, content_hash: r.content_hash, created_at: r.created_at.toISOString(),
    // PROVISIONAL: one owner until login lands; versions not written by a person read as system.
    created_by: source === 'create' ? 'system' : 'owner', source,
  };
}

function toProposal(r: ProposalRow, items: ProposalItem[]): Proposal {
  return {
    id: r.id, state: r.state, origin: r.origin, on_behalf_of: r.on_behalf_of, rationale: r.rationale,
    expires_at: r.expires_at.toISOString(), created_at: r.created_at.toISOString(), decided_at: iso(r.decided_at),
    items, owner_note: r.owner_note,
  };
}

function toAction(r: ActionRow): ActionProposal {
  return {
    id: r.id, action_type: r.action_type, params: r.params, action_hash: r.action_hash, state: r.state,
    origin: r.origin, on_behalf_of: r.on_behalf_of, rationale: r.rationale, expires_at: r.expires_at.toISOString(),
    about_record_id: r.about_record_id, created_at: r.created_at.toISOString(), decided_at: iso(r.decided_at),
    outcome: r.outcome, receipt: r.receipt, owner_note: r.owner_note,
  };
}
