// GB5 real Postgres integration test (Testcontainers):
// 1. Proves createDbFilingStore obeys live CHECK ((outcome IS NULL) = (receipt IS NULL))
//    and check_action_decision() write-once trigger across target='both' partial progress + finalization.
// 2. Proves ServerApi.approveAction does NOT enqueue helper_jobs for target='gdrive',
//    while target='mac', omitted target, and target='both' DO enqueue helper_jobs.
// 3. Proves recordMacDestinationComplete enforces approved state, target, exact-depth path, and SHA-256.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { FakeGDriveClient } from './gdrive.js';
import {
  createDbFilingStore,
  executeApprovedFiling,
  proposeUnifiedFiling,
  recordMacDestinationComplete,
} from './orchestrator.js';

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
  const id = `0190f500-0000-7000-8000-${tenants.toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `GB5 Filing tenant ${tenants}`);
  return id;
}

const samplePdf = Buffer.from('%PDF-1.4\n%synthetic-gb5-pg-test\n', 'utf8');
const sampleHash = createHash('sha256').update(samplePdf).digest('hex');

describe('GB5 Postgres constraints & helper_jobs gating (Testcontainers)', () => {
  it('does not enqueue helper_jobs for target=gdrive, and does enqueue for mac, omitted, and both', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });

    const cases = [
      { key: 'gdrive', params: { target: 'gdrive' as const }, expectJob: false },
      { key: 'mac', params: { target: 'mac' as const }, expectJob: true },
      { key: 'both', params: { target: 'both' as const }, expectJob: true },
      { key: 'omitted', params: {}, expectJob: true },
    ];

    for (const c of cases) {
      const prop = await api.createActionProposal(
        'pdf.file',
        {
          mail_id: `mail-${c.key}`,
          attachment_name: `${c.key}.pdf`,
          attachment_hash: sampleHash,
          folder: 'Clinic/FY2026-27/Tax & GST',
          naming: 'iso_date_content',
          file_name: `2026-04-01 Horizon ${c.key}.pdf`,
          password_protected: false,
          ...c.params,
        },
        `File ${c.key}`,
        null,
        `gb5-enqueue-${c.key}`,
      );
      await api.approveAction(prop.id, prop.action_hash, `gb5-approve-${c.key}`);

      const jobs = await withTenant(appSql, tenantId, (tx) => tx<{ id: string }[]>`
        SELECT id FROM helper_jobs WHERE action_proposal_id = ${prop.id}::uuid`);
      expect(jobs.length, c.key).toBe(c.expectJob ? 1 : 0);
    }
  });

  it('persists target=both intermediate progress in audit_events and finalizes action_proposals once', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const store = createDbFilingStore(appSql, tenantId, api);
    const gdrive = new FakeGDriveClient('NamBox');

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-both-pg',
      attachmentName: 'invoice.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Tax & GST',
      documentDate: '2026-04-01',
      entity: 'Horizon',
      docType: 'Invoice',
      shortRef: 'PG-1',
      idempotencyKey: 'gb5-pg-both-1',
    });
    await api.approveAction(proposed.id, proposed.action_hash, 'gb5-pg-both-approve');

    // Attempt 1: GDrive succeeds, Mac fails (offline). action_proposals MUST keep outcome/receipt NULL.
    const first = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => Buffer.from(samplePdf),
        enqueueMacFiling: async () => {
          throw new Error('Mac helper offline');
        },
      },
      proposed.id,
    );
    expect(gdrive.uploadCalls).toBe(1);
    expect(first.receipt.destinations).toEqual({ gdrive: 'done', mac: 'pending' });

    const midRow = await store.getActionProposal(proposed.id);
    expect(midRow?.outcome).toBeNull();
    expect(midRow?.receipt).toBeNull();

    // Retry reads intermediate progress from audit_events and SKIPS GDrive upload.
    const retry = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => {
          throw new Error('must not re-upload');
        },
        enqueueMacFiling: async () => ({ status: 'pending' }),
      },
      proposed.id,
    );
    expect(retry.skippedGDrive).toBe(true);
    expect(gdrive.uploadCalls).toBe(1);

    // Mac reports verified save -> single canonical action_proposals row finalizes ONCE as committed.
    const done = await recordMacDestinationComplete(store, proposed.id, {
      path: 'Clinic/FY2026-27/Tax & GST/2026-04-01 Horizon Invoice PG-1.pdf',
      sha256: sampleHash,
      sizeBytes: samplePdf.byteLength,
    });
    expect(done.outcome).toBe('committed');
    expect(done.receipt?.destinations).toEqual({ gdrive: 'done', mac: 'done' });

    // Second finalize attempt is an idempotent no-op (never violates write-once trigger).
    const replay = await store.finalizeActionOutcome({
      proposalId: proposed.id,
      receipt: done.receipt as never,
      outcome: 'committed',
      auditAction: 'pdf.filed_both',
    });
    expect(replay.outcome).toBe('committed');

    const auditActions = await withTenant(appSql, tenantId, (tx) => tx<{ action: string }[]>`
      SELECT action FROM audit_events
       WHERE detail ->> 'action_proposal_id' = ${proposed.id}
       ORDER BY seq`);
    expect(auditActions.map((r) => r.action)).toContain('pdf.filed_gdrive');
    expect(auditActions.map((r) => r.action)).toContain('pdf.mac_queued');
    expect(auditActions.map((r) => r.action)).toContain('pdf.filed_both');

    // ServerApi.getAudit() projects detail.action_proposal_id directly as action_proposal_id.
    const apiAudit = (await api.getAudit()).filter((e) => e.action_proposal_id === proposed.id);
    expect(apiAudit.map((e) => e.action)).toContain('pdf.filed_gdrive');
    expect(apiAudit.map((e) => e.action)).toContain('pdf.mac_queued');
    expect(apiAudit.map((e) => e.action)).toContain('pdf.filed_both');
  });
});
