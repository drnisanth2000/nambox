import type { TransactionSql } from 'postgres';
import { canonicalUuid, canonicalUuidOrNull, type Json, sha256Canonical, uuidv7 } from './canonical.js';

export type ActorKind = 'owner' | 'agent' | 'rule' | 'system';
export type Outcome = 'committed' | 'refused' | 'expired' | 'conflicted' | 'failed';

export interface AuditEventInput {
  /** Supply one when a version must name the event before it exists. */
  id?: string;
  actorId: string | null;
  actorKind: ActorKind;
  onBehalfOf?: string | null;
  action: string;
  outcome: Outcome;
  proposalId?: string | null;
  recordId?: string | null;
  versionId?: string | null;
  contentHash?: string | null;
  /** A structured code, never a quote from the record (§11.4). */
  reason?: string | null;
  detail?: Json;
  receipt?: Json;
}

/** One stored event, in the shape its hash is taken over. */
interface ChainRow {
  id: string;
  tenant_id: string;
  seq: string;
  at_us: string;
  actor_id: string | null;
  actor_kind: string;
  on_behalf_of: string | null;
  action: string;
  outcome: string;
  proposal_id: string | null;
  record_id: string | null;
  version_id: string | null;
  content_hash: string | null;
  reason: string | null;
  detail: Json | null;
  receipt: Json | null;
  prev_hash: string | null;
}

/**
 * The hash input: every column except event_hash, prev_hash included (§11.4).
 * `at` is taken as whole microseconds since 1970, so it reads back exactly.
 */
function eventHash(row: ChainRow): string {
  return sha256Canonical({
    id: row.id,
    tenant_id: row.tenant_id,
    seq: row.seq,
    at: row.at_us,
    actor_id: row.actor_id,
    actor_kind: row.actor_kind,
    on_behalf_of: row.on_behalf_of,
    action: row.action,
    outcome: row.outcome,
    proposal_id: row.proposal_id,
    record_id: row.record_id,
    version_id: row.version_id,
    content_hash: row.content_hash,
    reason: row.reason,
    detail: row.detail,
    receipt: row.receipt,
    prev_hash: row.prev_hash,
  }, { nfc: false });
}

export const AUDIT_ACTION_RE = /^[a-z_]+\.[a-z_]+$/;

/** Validates `action` against Postgres `audit_events_action_check` (`^[a-z_]+\.[a-z_]+$`). */
export function assertValidAuditAction(action: string): void {
  if (!AUDIT_ACTION_RE.test(action)) {
    throw new Error(
      `Invalid audit action "${action}": must match Postgres audit_events_action_check (^[a-z_]+\\.[a-z_]+$)`,
    );
  }
}

/** Validates `(actorKind, actorId)` against Postgres `audit_events_check` (`actor_kind = 'system' OR actor_id IS NOT NULL`). */
export function assertValidAuditActor(actorKind: ActorKind, actorId: string | null): void {
  if (actorKind !== 'system' && actorId === null) {
    throw new Error(
      `Invalid audit actor (${actorKind}, null): Postgres audit_events_check requires non-null actor_id when actor_kind != 'system'`,
    );
  }
}

/**
 * Appends one event to the current tenant's chain. Call it last in the
 * transaction, after the record work: it takes the tenant's audit head with a
 * brief lock, and nothing slow may happen after that (§11.4).
 */
export async function appendAuditEvent(
  tx: TransactionSql,
  tenantId: string,
  input: AuditEventInput,
): Promise<string> {
  assertValidAuditAction(input.action);
  assertValidAuditActor(input.actorKind, input.actorId);

  const [head] = await tx<{ last_seq: string; last_hash: string | null; at_us: string }[]>`
    SELECT last_seq::text, last_hash,
           (extract(epoch FROM now()) * 1000000)::bigint::text AS at_us
      FROM audit_heads
     WHERE tenant_id = ${tenantId}
       FOR UPDATE`;
  if (!head) throw new Error('this tenant has no audit head');

  const row: ChainRow = {
    id: canonicalUuid(input.id ?? uuidv7()),
    tenant_id: canonicalUuid(tenantId),
    seq: (BigInt(head.last_seq) + 1n).toString(),
    at_us: head.at_us,
    actor_id: canonicalUuidOrNull(input.actorId),
    actor_kind: input.actorKind,
    on_behalf_of: canonicalUuidOrNull(input.onBehalfOf),
    action: input.action,
    outcome: input.outcome,
    proposal_id: canonicalUuidOrNull(input.proposalId),
    record_id: canonicalUuidOrNull(input.recordId),
    version_id: canonicalUuidOrNull(input.versionId),
    content_hash: input.contentHash ?? null,
    reason: input.reason ?? null,
    detail: input.detail ?? null,
    receipt: input.receipt ?? null,
    prev_hash: head.last_hash,
  };
  const hash = eventHash(row);

  await tx`
    INSERT INTO audit_events
      (id, tenant_id, seq, at, actor_id, actor_kind, on_behalf_of, action, outcome,
       proposal_id, record_id, version_id, content_hash, reason, detail, receipt,
       prev_hash, event_hash)
    VALUES
      (${row.id}, ${row.tenant_id}, ${row.seq}, now(), ${row.actor_id}, ${row.actor_kind},
       ${row.on_behalf_of}, ${row.action}, ${row.outcome}, ${row.proposal_id},
       ${row.record_id}, ${row.version_id}, ${row.content_hash}, ${row.reason},
       ${row.detail === null ? null : JSON.stringify(row.detail)}::text::jsonb,
       ${row.receipt === null ? null : JSON.stringify(row.receipt)}::text::jsonb,
       ${row.prev_hash}, ${hash})`;
  return row.id;
}

export type ChainCheck =
  | { ok: true; events: number }
  | { ok: false; seq: string; problem: 'gap' | 'prev_hash' | 'event_hash' | 'head' };

/** Walks the current tenant's chain and returns the first break (§11.4). */
export async function verifyAuditChain(tx: TransactionSql): Promise<ChainCheck> {
  const rows = await tx<(ChainRow & { event_hash: string })[]>`
    SELECT id, tenant_id, seq::text,
           (extract(epoch FROM at) * 1000000)::bigint::text AS at_us,
           actor_id, actor_kind, on_behalf_of, action, outcome, proposal_id,
           record_id, version_id, content_hash, reason, detail, receipt,
           prev_hash, event_hash
      FROM audit_events
     -- by the number, not the text alias above: as text, 10 sorts before 2.
     ORDER BY audit_events.seq`;
  let expectedSeq = 1n;
  let prev: string | null = null;
  for (const row of rows) {
    // kept as text: a bigint seq may pass what a JavaScript number holds exactly
    const seq = row.seq;
    if (BigInt(row.seq) !== expectedSeq) return { ok: false, seq, problem: 'gap' };
    if (row.prev_hash !== prev) return { ok: false, seq, problem: 'prev_hash' };
    if (eventHash(row) !== row.event_hash) return { ok: false, seq, problem: 'event_hash' };
    prev = row.event_hash;
    expectedSeq += 1n;
  }
  // the head must name the last stored event (or nothing, before the first)
  const [head] = await tx<{ last_seq: string; last_hash: string | null }[]>`
    SELECT last_seq::text, last_hash FROM audit_heads`;
  const lastSeq = (expectedSeq - 1n).toString();
  if ((head?.last_seq ?? '0') !== lastSeq || (head?.last_hash ?? null) !== prev) {
    return { ok: false, seq: lastSeq, problem: 'head' };
  }
  return { ok: true, events: rows.length };
}
