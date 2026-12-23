// GB5 real Postgres integration test (Testcontainers):
// 1. Proves createDbFilingStore obeys live CHECK ((outcome IS NULL) = (receipt IS NULL)),
//    check_action_decision() write-once trigger, and audit_heads -> action_proposals lock order.
// 2. Proves ServerApi.approveAction & DevicePairingService.enqueueApprovedJob do NOT enqueue
//    helper_jobs for target='gdrive', while target='mac', omitted, and target='both' DO.
// 3. Proves DevicePairingService.reportJobResult & revokeDevice on target='both' append
//    pdf.mac_done / pdf.mac_failed without prematurely finalizing action_proposals (so Drive is never locked out).
// 4. Proves never-purged audit_events.receipt contains ZERO raw filenames, paths, entity names, or Drive file IDs.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { DevicePairingService } from '../devices/DevicePairingService.js';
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

describe('GB5 Postgres constraints, helper_jobs gating & non-identifying audit receipts (Testcontainers)', () => {
  it('blocks helper_jobs for target=gdrive across ServerApi and enqueueApprovedJob, and branches action.approve reason', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const cases = [
      { key: 'gdrive', params: { target: 'gdrive' as const }, expectJob: false, expectReason: 'Google Drive filing runner' },
      { key: 'mac', params: { target: 'mac' as const }, expectJob: true, expectReason: 'Mac helper' },
      { key: 'both', params: { target: 'both' as const }, expectJob: true, expectReason: 'Google Drive and the Mac helper' },
      { key: 'omitted', params: {}, expectJob: true, expectReason: 'Mac helper' },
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

      const approvalAudit = (await api.getAudit()).find(
        (e) => e.action_proposal_id === prop.id && e.action === 'action.approve',
      );
      expect(approvalAudit?.reason).toContain(c.expectReason);

      if (c.key === 'gdrive') {
        await expect(devices.enqueueApprovedJob(prop.id)).rejects.toThrow(/Google Drive-only/);
      }
    }
  });

  it('persists target=both non-identifying progress in audit_events and finalizes action_proposals once', async () => {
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

    const auditRows = await withTenant(appSql, tenantId, (tx) => tx<{ action: string; receipt: Record<string, unknown> | null }[]>`
      SELECT action, receipt FROM audit_events
       WHERE detail ->> 'action_proposal_id' = ${proposed.id}
       ORDER BY seq`);
    expect(auditRows.map((r) => r.action)).toContain('pdf.filed_gdrive');
    expect(auditRows.map((r) => r.action)).toContain('pdf.mac_queued');
    expect(auditRows.map((r) => r.action)).toContain('pdf.filed_both');

    // Never-purged audit_events.receipt MUST NOT contain raw filenames, paths, entity names, or Drive file IDs.
    for (const row of auditRows) {
      if (!row.receipt) continue;
      const serialized = JSON.stringify(row.receipt);
      expect(serialized).not.toContain('Horizon');
      expect(serialized).not.toContain('PG-1');
      expect(serialized).not.toContain('.pdf');
      expect(serialized).not.toContain('gdrive-file-');
      expect(row.receipt).not.toHaveProperty('mac_path');
      expect(row.receipt).not.toHaveProperty('gdrive_folder_path');
      expect(row.receipt).not.toHaveProperty('gdrive_file_id');
    }

    const apiAudit = (await api.getAudit()).filter((e) => e.action_proposal_id === proposed.id);
    expect(apiAudit.map((e) => e.action)).toContain('pdf.filed_gdrive');
    expect(apiAudit.map((e) => e.action)).toContain('pdf.mac_queued');
    expect(apiAudit.map((e) => e.action)).toContain('pdf.filed_both');
  });

  it('target=both Mac finishing first via reportJobResult does not lock out Drive, and revokeDevice leaves target=both open', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const store = createDbFilingStore(appSql, tenantId, api);
    const gdrive = new FakeGDriveClient('NamBox');

    const pairCode = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const paired = await devices.exchangePairingCode({ code: pairCode.code });

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-mac-first',
      attachmentName: 'bill.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-02',
      entity: 'Metro',
      docType: 'Bill',
      shortRef: 'M-1',
      idempotencyKey: 'gb5-mac-first-1',
    });
    await api.approveAction(proposed.id, proposed.action_hash, 'gb5-mac-first-approve');

    const claimed = await devices.claimNextJob(paired.device.id, ['pdf.file']);
    expect(claimed?.action_proposal_id).toBe(proposed.id);

    // Mac completes FIRST while Drive is still pending -> action_proposals.outcome MUST remain NULL!
    await devices.reportJobResult(paired.device.id, claimed!.id, {
      ok: true,
      claim_id: claimed!.claim_id!,
      receipt: {
        saved: true,
        path: 'Clinic/FY2026-27/Invoices & Receipts/2026-04-02 Metro Bill M-1.pdf',
        sha256: sampleHash,
        size_bytes: samplePdf.byteLength,
      },
    });
    const afterMac = await store.getActionProposal(proposed.id);
    expect(afterMac?.outcome).toBeNull();

    // Drive runs SECOND -> skips Mac and finalizes cleanly as pdf.filed_both!
    const finalOut = await executeApprovedFiling(
      {
        store,
        gdrive,
        fetchPdfBytes: async () => Buffer.from(samplePdf),
        enqueueMacFiling: async () => {
          throw new Error('must not re-enqueue Mac once mac_done');
        },
      },
      proposed.id,
    );
    expect(finalOut.skippedMac).toBe(true);
    expect(finalOut.proposal.outcome).toBe('committed');
    expect(finalOut.receipt.destinations).toEqual({ gdrive: 'done', mac: 'done' });

    // Revoking a target device with a queued target='both' job leaves action_proposals.outcome NULL!
    const second = await proposeUnifiedFiling(store, {
      mailId: 'mail-revoke-both',
      attachmentName: 'bill2.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Invoices & Receipts',
      documentDate: '2026-04-03',
      entity: 'Metro',
      docType: 'Bill',
      shortRef: 'M-2',
      idempotencyKey: 'gb5-revoke-both-1',
    });
    await api.approveAction(second.id, second.action_hash, 'gb5-revoke-both-approve');
    await withTenant(appSql, tenantId, (tx) => tx`
      UPDATE helper_jobs SET target_device_id = ${paired.device.id}::uuid
       WHERE action_proposal_id = ${second.id}::uuid`);
    await devices.revokeDevice(paired.device.id, 'gb5-revoke-dev-1');
    const afterRevoke = await store.getActionProposal(second.id);
    expect(afterRevoke?.outcome).toBeNull();
  });

  it('merges monotonically and finalizes pdf.filed_both when Mac finishes while Drive upload is in flight', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const store = createDbFilingStore(appSql, tenantId, api);
    const baseGDrive = new FakeGDriveClient('NamBox');

    const pairCode = await devices.createPairingCode({ deviceName: 'Race Mac' });
    const paired = await devices.exchangePairingCode({ code: pairCode.code });

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-race-both',
      attachmentName: 'race.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Clinic',
      category: 'Tax & GST',
      documentDate: '2026-04-04',
      entity: 'Nova',
      docType: 'Invoice',
      shortRef: 'R-1',
      idempotencyKey: 'gb5-race-both-1',
    });
    await api.approveAction(proposed.id, proposed.action_hash, 'gb5-race-both-approve');

    const claimed = await devices.claimNextJob(paired.device.id, ['pdf.file']);
    expect(claimed?.action_proposal_id).toBe(proposed.id);

    // Wrap gdrive.uploadPdf so Mac completes & commits pdf.mac_done WHILE Drive upload is in flight!
    const racingGDrive = {
      ...baseGDrive,
      getStatus: () => baseGDrive.getStatus(),
      clearCache: () => baseGDrive.clearCache(),
      ensureFolderPath: (p: string) => baseGDrive.ensureFolderPath(p),
      downloadPdf: <T,>(id: string, fn: (b: Buffer) => Promise<T>) => baseGDrive.downloadPdf(id, fn),
      async uploadPdf(input: Parameters<FakeGDriveClient['uploadPdf']>[0]) {
        await devices.reportJobResult(paired.device.id, claimed!.id, {
          ok: true,
          claim_id: claimed!.claim_id!,
          receipt: {
            saved: true,
            path: 'Clinic/FY2026-27/Tax & GST/2026-04-04 Nova Invoice R-1.pdf',
            sha256: sampleHash,
            size_bytes: samplePdf.byteLength,
          },
        });
        return baseGDrive.uploadPdf(input);
      },
    };

    const result = await executeApprovedFiling(
      {
        store,
        gdrive: racingGDrive,
        fetchPdfBytes: async () => Buffer.from(samplePdf),
        enqueueMacFiling: async () => {
          throw new Error('must not re-enqueue Mac after concurrent pdf.mac_done');
        },
      },
      proposed.id,
    );

    expect(result.proposal.outcome).toBe('committed');
    expect(result.receipt.destinations).toEqual({ gdrive: 'done', mac: 'done' });
    expect(result.skippedMac).toBe(true);

    const dbRow = await store.getActionProposal(proposed.id);
    expect(dbRow?.outcome).toBe('committed');
    expect(dbRow?.receipt?.destinations).toEqual({ gdrive: 'done', mac: 'done' });

    const auditRows = await withTenant(appSql, tenantId, (tx) => tx<{ action: string; receipt: Record<string, unknown> | null }[]>`
      SELECT action, receipt FROM audit_events
       WHERE detail ->> 'action_proposal_id' = ${proposed.id}
       ORDER BY seq`);
    expect(auditRows.map((r) => r.action)).toContain('pdf.mac_done');
    expect(auditRows.map((r) => r.action)).toContain('pdf.filed_both');

    for (const row of auditRows) {
      if (!row.receipt) continue;
      const serialized = JSON.stringify(row.receipt);
      expect(serialized).not.toContain('Nova');
      expect(serialized).not.toContain('R-1');
      expect(serialized).not.toContain('.pdf');
      expect(serialized).not.toContain('gdrive-file-');
    }
  });

  it('re-queues failed target=both Mac helper jobs while open, and enforces unlocked:true & exact-depth path in reportJobResult', async () => {
    const tenantId = await newTenant();
    const api = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const store = createDbFilingStore(appSql, tenantId, api);

    const pairCode = await devices.createPairingCode({ deviceName: 'Retry Mac' });
    const paired = await devices.exchangePairingCode({ code: pairCode.code });

    const proposed = await proposeUnifiedFiling(store, {
      mailId: 'mail-retry-locked',
      attachmentName: 'locked.pdf',
      attachmentHash: sampleHash,
      target: 'both',
      workspace: 'Personal',
      category: 'Bank Statements',
      documentDate: '2026-04-05',
      passwordProtected: true,
      idempotencyKey: 'gb5-retry-locked-1',
    });
    await api.approveAction(proposed.id, proposed.action_hash, 'gb5-retry-locked-approve');

    const job1 = await devices.claimNextJob(paired.device.id, ['pdf.file'], { supportsPasswordPdf: true });
    expect(job1?.action_proposal_id).toBe(proposed.id);

    // Report missing unlocked:true on password-protected target=both -> rejected as failed, outcome stays NULL!
    const badRes = await devices.reportJobResult(paired.device.id, job1!.id, {
      ok: true,
      claim_id: job1!.claim_id!,
      receipt: {
        saved: true,
        path: 'Personal/FY2026-27/Bank Statements/2026-04-05 Statement.pdf',
        sha256: 'c'.repeat(64),
      },
    });
    expect(badRes.state).toBe('failed');
    expect((await store.getActionProposal(proposed.id))?.outcome).toBeNull();
    const [badAudit] = await withTenant(appSql, tenantId, (tx) => tx<{ action: string; receipt: Record<string, unknown> | null }[]>`
      SELECT action, receipt FROM audit_events
       WHERE detail ->> 'action_proposal_id' = ${proposed.id}
         AND action = 'pdf.mac_failed'
       ORDER BY seq DESC LIMIT 1`);
    expect(badAudit?.receipt?.has_mac_path).toBe(false);
    expect(badAudit?.receipt?.sha256).toBeUndefined();

    // enqueueApprovedJob MUST re-queue the failed target=both row so it is genuinely retryable!
    const requeued = await devices.enqueueApprovedJob(proposed.id);
    expect(requeued.id).toBe(job1!.id);
    expect(requeued.state).toBe('queued');

    const job2 = await devices.claimNextJob(paired.device.id, ['pdf.file'], { supportsPasswordPdf: true });
    expect(job2?.id).toBe(job1!.id);

    // Non-hex sha256 must settle cleanly as failed (no Postgres 23514), omit sha256/has_mac_path, and allow re-queue.
    const badHexRes = await devices.reportJobResult(paired.device.id, job2!.id, {
      ok: true,
      claim_id: job2!.claim_id!,
      receipt: {
        saved: true,
        unlocked: true,
        path: 'Personal/FY2026-27/Bank Statements/2026-04-05 Statement.pdf',
        sha256: 'not-a-hex',
      },
    });
    expect(badHexRes.state).toBe('failed');
    expect((await store.getActionProposal(proposed.id))?.outcome).toBeNull();
    const [badHexAudit] = await withTenant(appSql, tenantId, (tx) => tx<{ action: string; content_hash: string | null; receipt: Record<string, unknown> | null }[]>`
      SELECT action, content_hash, receipt FROM audit_events
       WHERE detail ->> 'action_proposal_id' = ${proposed.id}
         AND action = 'pdf.mac_failed'
       ORDER BY seq DESC LIMIT 1`);
    expect(badHexAudit?.content_hash).toBeNull();
    expect(badHexAudit?.receipt?.has_mac_path).toBe(false);
    expect(badHexAudit?.receipt?.sha256).toBeUndefined();

    const requeuedAfterHex = await devices.enqueueApprovedJob(proposed.id);
    expect(requeuedAfterHex.id).toBe(job1!.id);
    expect(requeuedAfterHex.state).toBe('queued');
    const job2b = await devices.claimNextJob(paired.device.id, ['pdf.file'], { supportsPasswordPdf: true });
    expect(job2b?.id).toBe(job1!.id);

    // Nested subdirectory path must be rejected for target=both!
    const nestedRes = await devices.reportJobResult(paired.device.id, job2b!.id, {
      ok: true,
      claim_id: job2b!.claim_id!,
      receipt: {
        saved: true,
        unlocked: true,
        path: 'Personal/FY2026-27/Bank Statements/sub/2026-04-05 Statement.pdf',
        sha256: 'c'.repeat(64),
      },
    });
    expect(nestedRes.state).toBe('failed');
    expect((await store.getActionProposal(proposed.id))?.outcome).toBeNull();

    // Valid exact-depth unlocked receipt succeeds!
    await devices.enqueueApprovedJob(proposed.id);
    const job3 = await devices.claimNextJob(paired.device.id, ['pdf.file'], { supportsPasswordPdf: true });
    const okRes = await devices.reportJobResult(paired.device.id, job3!.id, {
      ok: true,
      claim_id: job3!.claim_id!,
      receipt: {
        saved: true,
        unlocked: true,
        path: 'Personal/FY2026-27/Bank Statements/2026-04-05 Statement.pdf',
        sha256: 'c'.repeat(64),
      },
    });
    expect(okRes.state).toBe('succeeded');
    expect((await store.getActionProposal(proposed.id))?.outcome).toBeNull();
  });
});
