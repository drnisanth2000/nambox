// D4 server acceptance:
// - hash mismatch -> failed receipt and dependent mail delete NEVER runs (mail is kept);
// - tampered/wrong sha256 on claimed success -> server marks failed and mail is kept;
// - kill switch ON -> dependent mail delete NEVER runs even after confirmed save;
// - Mac offline -> job stays queued and dependent mail delete waits;
// - folder mismatch after unlock -> nothing saved, mail kept, new pending pdf.file proposal created;
// - confirmed save -> dependent approved mail.delete_forever runs.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { DevicePairingService } from '../devices/DevicePairingService.js';
import { ServerApi } from '../records/ServerApi.js';
import { finalizeFilingJob } from './filing.js';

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
  const id = `0190e000-0000-7000-8000-${(0xd4000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `D4 Filing tenant ${tenants}`);
  return id;
}

const MAIL_ID = '0190e000-0000-7000-8000-000000000042';

async function setupPairedHelper(devices: DevicePairingService) {
  const code = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
  return devices.exchangePairingCode({ code: code.code });
}

describe('D4 server-side PDF filing coordination', () => {
  it('hash mismatch produces a failed receipt and keeps the mail (delete never runs)', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const paired = await setupPairedHelper(devices);

    const fileProp = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'lab.pdf',
        attachment_hash: '1111111111111111111111111111111111111111111111111111111111111111',
        folder: 'Clinic/Reports',
        naming: 'iso_date_content',
        file_name: '2026-11-30_lab.pdf',
        password_protected: false,
      },
      'File lab report',
      null,
      'd4-hash-file',
    );
    await records.approveAction(fileProp.id, fileProp.action_hash, 'd4-hash-file-approve');

    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: MAIL_ID, after_action_id: fileProp.id },
      'Delete mail after confirmed filing',
      null,
      'd4-hash-del',
    );
    await records.approveAction(delProp.id, delProp.action_hash, 'd4-hash-del-approve');

    const job = await devices.enqueueApprovedJob(fileProp.id);
    const claimed = await devices.claimNextJob(paired.device.id);
    expect(claimed?.id).toBe(job.id);

    const deleted: string[] = [];
    const outcome = await finalizeFilingJob({
      devices,
      records,
      deviceId: paired.device.id,
      claimedJob: claimed!,
      result: {
        ok: false,
        error: 'Written file hash mismatch',
        receipt: { saved: false, hash_mismatch: true },
      },
      executeMailDelete: async (mailId) => { deleted.push(mailId); },
    });

    expect(outcome.job.state).toBe('failed');
    expect(outcome.deletedMailIds).toEqual([]);
    expect(deleted).toEqual([]);
    expect(outcome.followUpProposal).toBeNull();
  });

  it('rejects a claimed success whose sha256 does not match the approved attachment_hash', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const paired = await setupPairedHelper(devices);

    const fileProp = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'receipt.pdf',
        attachment_hash: '9999999999999999999999999999999999999999999999999999999999999999',
        folder: 'Clinic/Receipts',
        naming: 'iso_date_content',
        file_name: '2026-11-30_receipt.pdf',
        password_protected: false,
      },
      'File receipt',
      null,
      'd4-tamper-file',
    );
    await records.approveAction(fileProp.id, fileProp.action_hash, 'd4-tamper-file-approve');

    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: MAIL_ID, after_action_id: fileProp.id },
      'Delete after filing',
      null,
      'd4-tamper-del',
    );
    await records.approveAction(delProp.id, delProp.action_hash, 'd4-tamper-del-approve');

    await devices.enqueueApprovedJob(fileProp.id);
    const claimed = await devices.claimNextJob(paired.device.id);

    const deleted: string[] = [];
    const outcome = await finalizeFilingJob({
      devices,
      records,
      deviceId: paired.device.id,
      claimedJob: claimed!,
      result: {
        ok: true,
        receipt: {
          saved: true,
          path: 'Clinic/Receipts/2026-11-30_receipt.pdf',
          sha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
        },
      },
      executeMailDelete: async (mailId) => { deleted.push(mailId); },
    });

    expect(outcome.job.state).toBe('failed');
    expect(deleted).toEqual([]);
  });

  it('Mac offline leaves the job queued and the waiting delete untouched', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const fileProp = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'invoice.pdf',
        attachment_hash: '2222222222222222222222222222222222222222222222222222222222222222',
        folder: 'Clinic/Invoices',
        naming: 'iso_date_content',
        file_name: '2026-11-30_invoice.pdf',
        password_protected: false,
      },
      'File invoice',
      null,
      'd4-offline-file',
    );
    await records.approveAction(fileProp.id, fileProp.action_hash, 'd4-offline-file-approve');

    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: MAIL_ID, after_action_id: fileProp.id },
      'Delete after filing',
      null,
      'd4-offline-del',
    );
    const waiting = await records.approveAction(delProp.id, delProp.action_hash, 'd4-offline-del-approve');
    const queued = await devices.enqueueApprovedJob(fileProp.id);

    expect(queued.state).toBe('queued');
    expect(queued.claimed_by_device_id).toBeNull();
    expect(waiting.state).toBe('approved');
  });

  it('folder mismatch after unlock keeps the mail and creates a new pending pdf.file proposal', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const paired = await setupPairedHelper(devices);

    const fileProp = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'locked-statement.pdf',
        attachment_hash: '3333333333333333333333333333333333333333333333333333333333333333',
        folder: 'Clinic/Statements',
        naming: 'iso_date_content',
        file_name: null,
        password_protected: true,
      },
      'File locked statement',
      null,
      'd4-mismatch-file',
    );
    await records.approveAction(fileProp.id, fileProp.action_hash, 'd4-mismatch-file-approve');

    await devices.enqueueApprovedJob(fileProp.id);
    const claimed = await devices.claimNextJob(paired.device.id);

    const deleted: string[] = [];
    const outcome = await finalizeFilingJob({
      devices,
      records,
      deviceId: paired.device.id,
      claimedJob: claimed!,
      result: {
        ok: false,
        error: 'Unlocked PDF points to a different folder than approved',
        receipt: {
          saved: false,
          folder_mismatch: true,
          approved_folder: 'Clinic/Statements',
          actual_folder: 'Personal/Tax',
          suggested_file_name: '2026-11-30_tax_notice.pdf',
        },
      },
      executeMailDelete: async (mailId) => { deleted.push(mailId); },
    });

    expect(outcome.job.state).toBe('failed');
    expect(deleted).toEqual([]);
    expect(outcome.followUpProposal).not.toBeNull();
    expect(outcome.followUpProposal!.state).toBe('pending');
    expect(outcome.followUpProposal!.params.folder).toBe('Personal/Tax');
    expect(outcome.followUpProposal!.params.password_protected).toBe(true);
  });

  it('confirmed hash-verified save runs the owner-approved waiting mail delete, unless kill switch is ON', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const paired = await setupPairedHelper(devices);

    const fileProp = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'receipt.pdf',
        attachment_hash: '4444444444444444444444444444444444444444444444444444444444444444',
        folder: 'Clinic/Receipts',
        naming: 'iso_date_content',
        file_name: '2026-11-30_receipt.pdf',
        password_protected: false,
      },
      'File receipt',
      null,
      'd4-ok-file',
    );
    await records.approveAction(fileProp.id, fileProp.action_hash, 'd4-ok-file-approve');

    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: MAIL_ID, after_action_id: fileProp.id },
      'Delete after confirmed save',
      null,
      'd4-ok-del',
    );
    await records.approveAction(delProp.id, delProp.action_hash, 'd4-ok-del-approve');

    await devices.enqueueApprovedJob(fileProp.id);
    const claimed = await devices.claimNextJob(paired.device.id);

    // Enable kill switch before receipt arrives -> save is recorded, mail delete is blocked!
    await records.setKillSwitch(true, 'd4-ks-on');
    const deletedUnderKs: string[] = [];
    const ksOutcome = await finalizeFilingJob({
      devices,
      records,
      deviceId: paired.device.id,
      claimedJob: claimed!,
      result: {
        ok: true,
        receipt: {
          saved: true,
          path: 'Clinic/Receipts/2026-11-30_receipt-2.pdf',
          file_name: '2026-11-30_receipt-2.pdf',
          sha256: '4444444444444444444444444444444444444444444444444444444444444444',
          size_bytes: 1234,
          unlocked: false,
        },
      },
      executeMailDelete: async (mailId) => { deletedUnderKs.push(mailId); },
    });
    expect(ksOutcome.job.state).toBe('succeeded');
    expect(deletedUnderKs).toEqual([]);

    // With kill switch OFF -> confirmed save executes the waiting mail delete
    await records.setKillSwitch(false, 'd4-ks-off');
    const fileProp2 = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: MAIL_ID,
        attachment_name: 'receipt2.pdf',
        attachment_hash: '5555555555555555555555555555555555555555555555555555555555555555',
        folder: 'Clinic/Receipts',
        naming: 'iso_date_content',
        file_name: '2026-11-30_receipt2.pdf',
        password_protected: false,
      },
      'File receipt 2',
      null,
      'd4-ok-file-2',
    );
    await records.approveAction(fileProp2.id, fileProp2.action_hash, 'd4-ok-file-2-approve');
    const delProp2 = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: MAIL_ID, after_action_id: fileProp2.id },
      'Delete after confirmed save 2',
      null,
      'd4-ok-del-2',
    );
    await records.approveAction(delProp2.id, delProp2.action_hash, 'd4-ok-del-2-approve');
    await devices.enqueueApprovedJob(fileProp2.id);
    const claimed2 = await devices.claimNextJob(paired.device.id);

    const deleted: string[] = [];
    const outcome = await finalizeFilingJob({
      devices,
      records,
      deviceId: paired.device.id,
      claimedJob: claimed2!,
      result: {
        ok: true,
        receipt: {
          saved: true,
          path: 'Clinic/Receipts/2026-11-30_receipt2.pdf',
          file_name: '2026-11-30_receipt2.pdf',
          sha256: '5555555555555555555555555555555555555555555555555555555555555555',
          size_bytes: 1234,
          unlocked: false,
        },
      },
      executeMailDelete: async (mailId) => { deleted.push(mailId); },
    });

    expect(outcome.job.state).toBe('succeeded');
    expect(outcome.deletedMailIds).toEqual([MAIL_ID]);
    expect(deleted).toEqual([MAIL_ID]);
  });
});
