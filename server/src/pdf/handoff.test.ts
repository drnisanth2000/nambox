// D6 server test: "Prepare the Zoho import" creates a pending agent.handoff proposal
// for bank statements and invoices; nothing runs until the owner approves it.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { DevicePairingService } from '../devices/DevicePairingService.js';
import { ServerApi } from '../records/ServerApi.js';
import { proposeAgentHandoff } from './handoff.js';

let db: TestDatabase;
let appSql: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xd6000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `D6 Handoff tenant ${tenants}`);
  return id;
}

describe('D6 Agent hand-off proposal', () => {
  it('creates a pending "Prepare the Zoho import" proposal and queues a helper job only after approval', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const filedId = '0190e000-0000-7000-8000-000000000069';
    const prop = await proposeAgentHandoff({
      records,
      filedActionId: filedId,
      document: 'invoice',
      fileName: '2026-11-30_vendor_invoice.pdf',
      idempotencyKey: 'd6-handoff-1',
    });

    expect(prop.state).toBe('pending');
    expect(prop.action_type).toBe('agent.handoff');
    expect(prop.rationale).toContain('Prepare the Zoho import');
    expect(prop.params).toEqual({ filed_action_id: filedId, document: 'invoice' });

    // Refuses to queue before approval
    await expect(devices.enqueueApprovedJob(prop.id)).rejects.toMatchObject({
      status: 409,
      code: 'not_approved',
    });

    // Queues cleanly once the owner approves
    await records.approveAction(prop.id, prop.action_hash, 'd6-handoff-approve');
    const job = await devices.enqueueApprovedJob(prop.id);
    expect(job.action_type).toBe('agent.handoff');
    expect(job.state).toBe('queued');
  });
});
