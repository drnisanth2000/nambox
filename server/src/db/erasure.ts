// Erasure (§11.4, decision 246): the one path that removes a record's content from its history.
//
// It writes its own record.erase audit event first and names it in nambox.erase_event; the database
// triggers (migration 0003) allow the emptying updates below only under that event, only for this
// record, only to blank values, and only once. audit_events is never touched, so the chain still verifies.
import type { TransactionSql } from 'postgres';
import { appendAuditEvent, type ActorKind } from './audit.js';

export interface ErasureOptions {
  recordId: string;
  actor: { id: string | null; kind: ActorKind };
  /** Keep the record's current version (delete forever keeps its tombstone). */
  keepCurrent: boolean;
  /** Why, as a structured code (never a quote from the record). */
  reason: string;
}

export interface ErasureCounts {
  versions: number;
  proposalItems: number;
  proposals: number;
  actions: number;
  telemetryRows: number;
}

/** Empties the record's older versions, the proposal snapshots and settled actions about it, and its telemetry object_id. */
export async function eraseRecordHistory(
  tx: TransactionSql,
  tenantId: string,
  o: ErasureOptions,
): Promise<ErasureCounts> {
  const eventId = await appendAuditEvent(tx, tenantId, {
    actorId: o.actor.id, actorKind: o.actor.kind, action: 'record.erase', outcome: 'committed',
    recordId: o.recordId, reason: o.reason,
    detail: { record_id: o.recordId, keep_current: o.keepCurrent },
  });
  await tx`SELECT set_config('nambox.erase_event', ${eventId}, true)`;
  const versions = await tx`
    UPDATE record_versions v
       SET fields = '{}'::jsonb, fields_enc = NULL, body = '', body_enc = NULL,
           attachments = '[]'::jsonb, erased_at = now(),
           occurred_at = NULL, source_date = NULL, record_kind = NULL, source_channel = NULL,
           retention_mode = 'normal', media_types = '{}'::text[], workspaces = '{}'::text[],
           department = NULL, people = '{}'::text[], tags = '{}'::text[],
           participants = '[]'::jsonb, waiting_on = NULL, due_at = NULL, completed_at = NULL,
           sensitivity = 'normal'
     WHERE v.record_id = ${o.recordId} AND v.erased_at IS NULL
       AND (NOT ${o.keepCurrent}
            OR v.id <> (SELECT r.current_version_id FROM records r WHERE r.id = ${o.recordId}))`;
  // Settled proposals only: a pending proposal is left intact so erasure never invalidates its content_hash.
  const proposals = await tx`
    UPDATE proposals p SET rationale = '[erased]', owner_note = NULL, erased_at = now()
     WHERE p.erased_at IS NULL AND p.state <> 'pending'
       AND p.id IN (SELECT i.proposal_id FROM proposal_items i WHERE i.record_id = ${o.recordId})`;
  const items = await tx`
    UPDATE proposal_items i
       SET fields = '{}'::jsonb, fields_enc = NULL, body = '', attachments = '[]'::jsonb,
           changes = '[]'::jsonb, erased_at = now()
     WHERE i.record_id = ${o.recordId} AND i.erased_at IS NULL
       AND EXISTS (SELECT 1 FROM proposals p WHERE p.id = i.proposal_id AND p.state <> 'pending')`;
  // Settled actions only: a pending or still-waiting one is left as the owner sees it.
  const actions = await tx`
    UPDATE action_proposals a
       SET params = (SELECT coalesce(jsonb_object_agg(k, v), '{}'::jsonb) FROM jsonb_each(a.params) AS p(k, v)
                      WHERE k IN ('mail_id', 'mail_ids', 'after_action_id')),
           rationale = '[erased]', owner_note = NULL, erased_at = now()
     WHERE a.erased_at IS NULL
       AND (a.about_record_id = ${o.recordId} OR a.params ->> 'mail_id' = ${o.recordId})
       AND NOT (a.state = 'pending' OR (a.state = 'approved' AND a.outcome IS NULL))`;
  // Scrub helper_jobs linked to this record (cancelling any queued/claimed jobs so erased payloads are never handed out).
  await tx`
    UPDATE helper_jobs j
       SET params = '{}'::jsonb,
           receipt = NULL,
           error_message = CASE WHEN j.state IN ('queued', 'claimed') THEN 'erased' ELSE NULL END,
           state = CASE WHEN j.state IN ('queued', 'claimed') THEN 'failed' ELSE j.state END,
           completed_at = CASE WHEN j.state IN ('queued', 'claimed') THEN COALESCE(j.completed_at, now()) ELSE j.completed_at END
     WHERE j.action_proposal_id IN (
       SELECT a.id FROM action_proposals a
        WHERE a.about_record_id = ${o.recordId} OR a.params ->> 'mail_id' = ${o.recordId}
     )
        OR j.params ->> 'mail_id' = ${o.recordId}`;
  const telemetry = await tx`
    UPDATE telemetry.engine_events SET object_id = NULL WHERE object_id = ${o.recordId}`;
  await tx`SELECT set_config('nambox.erase_event', '', true)`;
  await tx`SELECT pg_notify('nambox_events', ${JSON.stringify({ type: 'record.erased', tenant_id: tenantId, record_id: o.recordId })})`;
  return {
    versions: versions.count, proposalItems: items.count, proposals: proposals.count,
    actions: actions.count, telemetryRows: telemetry.count,
  };
}
