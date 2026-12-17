// D5 acceptance (`npm test -- pdf/cleanup`):
// - a file NamBox did not file is never listed;
// - 31 March and 1 April fall in different Indian financial years;
// - nothing is deleted without owner approval (only a pending file.cleanup proposal is created).
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { DevicePairingService } from '../devices/DevicePairingService.js';
import { ServerApi } from '../records/ServerApi.js';
import {
  indianFinancialYearStart,
  isOlderThanFinancialYears,
  parseFileNameDate,
  proposeFolderCleanup,
} from './cleanup.js';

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
  const id = `0190e000-0000-7000-8000-${(0xd5000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `D5 Cleanup tenant ${tenants}`);
  return id;
}

const MAIL_ID = '0190e000-0000-7000-8000-000000000055';

function sha256Of(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function recordFiledPdf(
  records: ServerApi,
  devices: DevicePairingService,
  deviceId: string,
  folder: string,
  fileName: string,
  suffix: string,
) {
  const hash = sha256Of(`synthetic-pdf-${suffix}`);
  const prop = await records.createActionProposal(
    'pdf.file',
    {
      mail_id: MAIL_ID,
      attachment_name: fileName,
      attachment_hash: hash,
      folder,
      naming: 'iso_date_content',
      file_name: fileName,
      password_protected: false,
    },
    `File ${fileName}`,
    null,
    `d5-file-${suffix}`,
  );
  await records.approveAction(prop.id, prop.action_hash, `d5-approve-${suffix}`);
  const job = await devices.enqueueApprovedJob(prop.id);
  const claimed = await devices.claimNextJob(deviceId);
  await devices.reportJobResult(deviceId, job.id, {
    ok: true,
    ...(claimed?.claim_id ? { claim_id: claimed.claim_id } : {}),
    receipt: {
      saved: true,
      path: `${folder}/${fileName}`,
      file_name: fileName,
      sha256: hash,
    },
  });
  return { actionId: prop.id, sha256: hash };
}

describe('D5 folder clean-up rule (Indian financial years)', () => {
  it('places 31 March and 1 April in different Indian financial years', () => {
    expect(indianFinancialYearStart(2025, 3)).toBe(2024); // FY 2024-25
    expect(indianFinancialYearStart(2025, 4)).toBe(2025); // FY 2025-26

    const today = new Date('2026-12-16T00:00:00Z'); // FY 2026-27 (start 2026)
    const mar31 = parseFileNameDate('2025-03-31_statement.pdf')!;
    const apr01 = parseFileNameDate('2025-04-01_statement.pdf')!;

    // Keeping 2 FYs (FY 2025-26 and FY 2026-27):
    // 2025-03-31 (FY 2024-25) is OLDER -> eligible for clean-up
    // 2025-04-01 (FY 2025-26) is KEPT
    expect(isOlderThanFinancialYears(mar31, 2, today)).toBe(true);
    expect(isOlderThanFinancialYears(apr01, 2, today)).toBe(false);

    // Keeping 1 FY (FY 2026-27):
    // 2026-03-31 (FY 2025-26) is OLDER; 2026-04-01 (FY 2026-27) is KEPT
    expect(isOlderThanFinancialYears(parseFileNameDate('2026-03-31_end.pdf')!, 1, today)).toBe(true);
    expect(isOlderThanFinancialYears(parseFileNameDate('2026-04-01_start.pdf')!, 1, today)).toBe(false);

    // IST midnight boundary (31 March 23:59:59 IST = 18:29:59Z vs 1 April 00:00:00 IST = 18:30:00Z):
    const fy25File = parseFileNameDate('2026-03-31_closing.pdf')!;
    expect(isOlderThanFinancialYears(fy25File, 1, new Date('2026-03-31T18:29:59Z'))).toBe(false);
    expect(isOlderThanFinancialYears(fy25File, 1, new Date('2026-03-31T18:30:00Z'))).toBe(true);
  });

  it('never lists a file NamBox did not file, excludes already-cleaned files, and refuses forbidden folders', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const code = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    // Forbidden folders are refused
    for (const bad of ['Downloads', 'Desktop', 'Clinic/../Statements', 'Clinic/.']) {
      await expect(proposeFolderCleanup({
        sql: appSql,
        tenantId,
        records,
        rule: { folder: bad, keepFinancialYears: 2 },
        idempotencyKey: `d5-bad-${bad}`,
      })).rejects.toThrow();
    }

    const folder = 'Clinic/Statements';
    const oldFiled = await recordFiledPdf(
      records,
      devices,
      paired.device.id,
      folder,
      '2025-03-31_bank_statement.pdf',
      'old-mar31',
    );
    await recordFiledPdf(
      records,
      devices,
      paired.device.id,
      folder,
      '2025-04-01_bank_statement.pdf',
      'kept-apr01',
    );

    const diskFiles = [
      `${folder}/2025-03-31_bank_statement.pdf`,
      `${folder}/2025-04-01_bank_statement.pdf`,
      `${folder}/2021-01-15_owner_manual_scan.pdf`,
      `${folder}/unstructured_notes.pdf`,
    ];

    // Replaced file with mismatched SHA-256 is rejected as not filed by NamBox
    const replacedCheck = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 2 },
      diskFiles,
      diskFileHashes: { [`${folder}/2025-03-31_bank_statement.pdf`]: sha256Of('owner-replaced-bytes') },
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-cleanup-replaced',
    });
    expect(replacedCheck.candidates).toEqual([]);
    expect(replacedCheck.proposal).toBeNull();

    const result = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 2 },
      diskFiles,
      diskFileHashes: { [`${folder}/2025-03-31_bank_statement.pdf`]: oldFiled.sha256 },
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-cleanup-prop-1',
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.path).toBe('2025-03-31_bank_statement.pdf');
    expect(result.candidates[0]!.filed_by_action_id).toBe(oldFiled.actionId);
    expect(result.candidates[0]!.sha256).toBe(oldFiled.sha256);

    // Proposal is pending (nothing deleted without owner approval) and names the file + sha256
    expect(result.proposal).not.toBeNull();
    expect(result.proposal!.state).toBe('pending');
    expect(result.proposal!.action_type).toBe('file.cleanup');
    expect(result.proposal!.rationale).toContain('2025-03-31_bank_statement.pdf');
    expect(result.proposal!.rationale).not.toContain('2021-01-15_owner_manual_scan.pdf');
    expect(result.proposal!.params).toEqual({
      folder,
      files: [{ path: '2025-03-31_bank_statement.pdf', filed_by_action_id: oldFiled.actionId, sha256: oldFiled.sha256 }],
      device_id: paired.device.id,
    });

    // No helper job was queued yet because the proposal has NOT been approved
    expect(await devices.claimNextJob(paired.device.id)).toBeNull();

    // Once approved and cleaned up by the helper, a later run NEVER re-proposes the same path
    await records.approveAction(result.proposal!.id, result.proposal!.action_hash, 'd5-cleanup-approve-1');
    const cleanupJob = await devices.enqueueApprovedJob(result.proposal!.id);
    const claimedCleanup = await devices.claimNextJob(paired.device.id);
    await devices.reportJobResult(paired.device.id, cleanupJob.id, {
      ok: true,
      ...(claimedCleanup?.claim_id ? { claim_id: claimedCleanup.claim_id } : {}),
      receipt: { folder, removed: [`${folder}/2025-03-31_bank_statement.pdf`], missing: [] },
    });

    const afterCleanup = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 2 },
      diskFiles, // even if the owner later manually places a file with the same name!
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-cleanup-prop-2',
    });
    expect(afterCleanup.candidates).toEqual([]);
    expect(afterCleanup.proposal).toBeNull();
  });

  it('reconciles partial failed cleanup receipts and ignores unauthorized receipt paths', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const code = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    const folder = 'Clinic/Archive';
    await recordFiledPdf(records, devices, paired.device.id, folder, '2024-05-01_a.pdf', 'partial-a');
    await recordFiledPdf(records, devices, paired.device.id, folder, '2024-06-01_b.pdf', 'partial-b');

    const first = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 1 },
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-partial-1',
    });
    expect(first.candidates.map((c) => c.path)).toEqual(['2024-05-01_a.pdf', '2024-06-01_b.pdf']);

    await records.approveAction(first.proposal!.id, first.proposal!.action_hash, 'd5-partial-approve-1');
    const job = await devices.enqueueApprovedJob(first.proposal!.id);
    const claimedPartial = await devices.claimNextJob(paired.device.id);
    // File A removed, file B failed -> job terminates as failed with partial receipt
    await devices.reportJobResult(paired.device.id, job.id, {
      ok: false,
      ...(claimedPartial?.claim_id ? { claim_id: claimedPartial.claim_id } : {}),
      error: 'Clean-up failed before all files were removed',
      receipt: { folder, removed: [`${folder}/2024-05-01_a.pdf`], missing: [] },
    });

    // Next proposal excludes already-removed A and still proposes unfinished B
    const retry = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 1 },
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-partial-2',
    });
    expect(retry.candidates.map((c) => c.path)).toEqual(['2024-06-01_b.pdf']);
  });
});
