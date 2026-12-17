// Tests for MailWorker (zero idle IMAP connections, kill-switch hold, approved action + cleanup execution, clean shutdown).
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../../web/src/api/clock.js';
import { createTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { DevicePairingService } from '../../devices/DevicePairingService.js';
import { ServerApi } from '../../records/ServerApi.js';
import { createApp } from '../../app.js';
import { PretendMailbox, syntheticMail } from '../in/fixtures/pretendMailbox.js';
import { MailImporter } from '../in/import.js';
import { MailWorker, type ManagedGmailWriter } from './worker.js';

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
  const id = `0190f000-0000-7000-8000-${(0xf1000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `MailWorker tenant ${tenants}`);
  return id;
}

describe('MailWorker background runner & HTTP password-PDF mismatch recovery', () => {
  it('opens zero IMAP connections when idle or kill-switch is ON, then executes approved mail changes and logs out', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1, { body: 'Ordinary invoice notification.' }));
    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();
    const [mail] = (await records.queryRecords({ kinds: ['mail'] })).rows;
    expect(mail).toBeDefined();

    let connectCount = 0;
    let logoutCount = 0;
    const worker = new MailWorker({
      sql: appSql,
      tenantId,
      pollIntervalMs: 500,
      connectWriter: async (): Promise<ManagedGmailWriter> => {
        connectCount += 1;
        return {
          apply: (gmailId, change) => box.apply(gmailId, change),
          saveDraft: (draft) => box.saveDraft(draft),
          logout: async () => {
            logoutCount += 1;
          },
        };
      },
    });

    // Idle: zero approved actions -> zero IMAP connections
    expect(await worker.tick()).toEqual({ ran: false });
    expect(connectCount).toBe(0);

    // Propose & approve mail.archive, then turn kill switch ON -> still zero IMAP connections
    const prop = await records.createActionProposal(
      'mail.archive',
      { mail_id: mail!.id },
      'Archive invoice',
      mail!.id,
      'worker-archive-1',
    );
    await records.approveAction(prop.id, prop.action_hash, 'worker-archive-approve-1');
    await records.setKillSwitch(true, 'worker-ks-on');
    expect(await worker.tick()).toEqual({ ran: false });
    expect(connectCount).toBe(0);

    // Turn kill switch OFF -> worker connects once, executes archive, logs out
    await records.setKillSwitch(false, 'worker-ks-off');
    const result = await worker.tick();
    expect(result.ran).toBe(true);
    expect(result.actions?.committed).toBe(1);
    expect(connectCount).toBe(1);
    expect(logoutCount).toBe(1);

    const updated = (await records.listActionProposals({ include: 'all' })).find((p) => p.id === prop.id)!;
    expect(updated.outcome).toBe('committed');

    // Subsequent tick is idle again -> no extra IMAP connection
    expect(await worker.tick()).toEqual({ ran: false });
    expect(connectCount).toBe(1);

    worker.start();
    await worker.stop();
  });

  it('creates a follow-up pdf.file proposal over HTTP when a password PDF reports folder_mismatch', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    const app = createApp({ records, devices });

    const code = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    const prop = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: '0190f000-0000-7000-8000-000000000077',
        attachment_name: 'locked.pdf',
        attachment_hash: 'c'.repeat(64),
        folder: 'Clinic/Statements',
        naming: 'iso_date_content',
        file_name: null,
        password_protected: true,
      },
      'File locked PDF',
      null,
      'http-mismatch-1',
    );
    await records.approveAction(prop.id, prop.action_hash, 'http-mismatch-approve-1');

    const claimed = await devices.claimNextJob(paired.device.id);
    expect(claimed).not.toBeNull();

    const res = await app.request(`/api/v1/helper/jobs/${claimed!.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${paired.device_token}`,
      },
      body: JSON.stringify({
        ok: false,
        claim_id: claimed!.claim_id,
        error: 'Unlocked PDF matched another folder',
        receipt: {
          saved: false,
          folder_mismatch: true,
          actual_folder: 'Tax/2026',
          suggested_file_name: '2026-12-17_tax_notice.pdf',
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      job: { state: string };
      follow_up_proposal: { state: string; params: { folder: string } } | null;
    };
    expect(body.job.state).toBe('failed');
    expect(body.follow_up_proposal).not.toBeNull();
    expect(body.follow_up_proposal!.state).toBe('pending');
    expect(body.follow_up_proposal!.params.folder).toBe('Tax/2026');
  });
});
