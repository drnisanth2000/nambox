// D5 acceptance (`npm test -- pdf/cleanup`):
// - a file NamBox did not file is never listed;
// - 31 March and 1 April fall in different Indian financial years;
// - nothing is deleted without owner approval (only a pending file.cleanup proposal is created).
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

async function recordFiledPdf(
  records: ServerApi,
  devices: DevicePairingService,
  deviceId: string,
  folder: string,
  fileName: string,
  suffix: string,
) {
  const prop = await records.createActionProposal(
    'pdf.file',
    {
      mail_id: MAIL_ID,
      attachment_name: fileName,
      attachment_hash: `sha256-${suffix}`,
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
  await devices.claimNextJob(deviceId);
  await devices.reportJobResult(deviceId, job.id, {
    ok: true,
    receipt: {
      saved: true,
      path: `${folder}/${fileName}`,
      file_name: fileName,
      sha256: `sha256-${suffix}`,
    },
  });
  return prop.id;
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
  });

  it('never lists a file NamBox did not file, and creates one pending proposal naming every eligible file', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const code = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    const folder = 'Clinic/Statements';
    // 1. Old file filed by NamBox (FY 2024-25, March 31) -> SHOULD be listed
    const oldActionId = await recordFiledPdf(
      records,
      devices,
      paired.device.id,
      folder,
      '2025-03-31_bank_statement.pdf',
      'old-mar31',
    );
    // 2. Kept file filed by NamBox (FY 2025-26, April 1) -> SHOULD NOT be listed
    await recordFiledPdf(
      records,
      devices,
      paired.device.id,
      folder,
      '2025-04-01_bank_statement.pdf',
      'kept-apr01',
    );

    // Disk also contains an ancient file the owner placed manually (NOT filed by NamBox!)
    const diskFiles = [
      `${folder}/2025-03-31_bank_statement.pdf`,
      `${folder}/2025-04-01_bank_statement.pdf`,
      `${folder}/2021-01-15_owner_manual_scan.pdf`,
      `${folder}/unstructured_notes.pdf`,
    ];

    const result = await proposeFolderCleanup({
      sql: appSql,
      tenantId,
      records,
      rule: { folder, keepFinancialYears: 2 },
      diskFiles,
      now: new Date('2026-12-16T00:00:00Z'),
      idempotencyKey: 'd5-cleanup-prop-1',
    });

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]!.path).toBe('2025-03-31_bank_statement.pdf');
    expect(result.candidates[0]!.filed_by_action_id).toBe(oldActionId);

    // Proposal is pending (nothing deleted without owner approval) and names the file
    expect(result.proposal).not.toBeNull();
    expect(result.proposal!.state).toBe('pending');
    expect(result.proposal!.action_type).toBe('file.cleanup');
    expect(result.proposal!.rationale).toContain('2025-03-31_bank_statement.pdf');
    expect(result.proposal!.rationale).not.toContain('2021-01-15_owner_manual_scan.pdf');
    expect(result.proposal!.params).toEqual({
      folder,
      files: [{ path: '2025-03-31_bank_statement.pdf', filed_by_action_id: oldActionId }],
    });

    // No helper job was queued yet because the proposal has NOT been approved
    expect(await devices.claimNextJob(paired.device.id)).toBeNull();
  });
});
