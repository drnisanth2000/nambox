import type { TransactionSql } from 'postgres';
import { appendAuditEvent } from './audit.js';
import { canonicalUuid } from './canonical.js';

/**
 * Opens a telemetry purge run (decision 235): writes the run's own audit
 * event and names it for the delete trigger, which refuses any delete in a
 * transaction without one. Run as nambox_purge, one tenant per transaction.
 *
 * This takes the audit head before the deletes, not last: a purge run does
 * nothing but delete, so there is no record work to queue behind it.
 */
export async function startPurgeRun(
  tx: TransactionSql,
  tenantId: string,
  run: { kind: 'retention'; rows: number } | { kind: 'phi_migration'; migration: string; rows: number },
): Promise<string> {
  if (run.kind === 'phi_migration' && run.migration.trim() === '') {
    throw new Error('a phi migration needs its name');
  }
  const eventId = await appendAuditEvent(tx, tenantId, {
    actorId: null,
    actorKind: 'system',
    action: 'telemetry.purge',
    outcome: 'committed',
    reason: run.kind,
    detail: run.kind === 'retention'
      ? { rows: run.rows }
      : { rows: run.rows, migration: run.migration },
  });
  await tx`SELECT set_config('nambox.purge_event', ${eventId}, true)`;
  // Set on every run: a retention run must not inherit an earlier phi run's marker.
  await tx`SELECT set_config('nambox.phi_migration',
    ${run.kind === 'phi_migration' ? run.migration : ''}, true)`;
  return eventId;
}

/**
 * Clears object_id on telemetry rows 13 months after arrival (STATUS.md):
 * writes the clearing's own audit event, names it for the update trigger, then
 * clears. Run as nambox_app, one tenant per transaction. Returns the rows cleared.
 */
export async function clearObjectIds(tx: TransactionSql, tenantId: string, requested: string[]): Promise<number> {
  // list only rows that still carry an object id: the event must name exactly
  // the rows its one statement clears
  const rows = await tx<{ event_id: string }[]>`
    SELECT event_id FROM telemetry.engine_events
     WHERE event_id = ANY(${requested.map(canonicalUuid)}::uuid[]) AND object_id IS NOT NULL
     ORDER BY event_id`;
  const eventIds = rows.map((r) => r.event_id);
  if (eventIds.length === 0) return 0;
  const eventId = await appendAuditEvent(tx, tenantId, {
    actorId: null,
    actorKind: 'system',
    action: 'telemetry.clear_object_id',
    outcome: 'committed',
    reason: 'age_13_months',
    // the rows it authorizes: the update trigger refuses any row not listed here
    detail: { rows: eventIds.length, event_ids: eventIds },
  });
  await tx`SELECT set_config('nambox.clear_event', ${eventId}, true)`;
  const cleared = await tx`
    UPDATE telemetry.engine_events SET object_id = NULL
     WHERE event_id = ANY(${eventIds}::uuid[])`;
  return cleared.count;
}
