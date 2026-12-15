import type { TransactionSql } from 'postgres';
import { appendAuditEvent } from './audit.js';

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
  if (run.kind === 'phi_migration') {
    await tx`SELECT set_config('nambox.phi_migration', ${run.migration}, true)`;
  }
  return eventId;
}
