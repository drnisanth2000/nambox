import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createApp } from '../app.js';
import type { AuthService } from '../auth/index.js';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { DevicePairingService } from './DevicePairingService.js';

function stubOwnerAuth(): AuthService {
  return {
    verifySession: async (token: string | null) =>
      token === 'owner-test-session-token'
        ? { sessionId: '0190e000-0000-7000-8000-0000000000aa', deviceId: '0190e000-0000-7000-8000-0000000000bb' }
        : null,
    listDevices: async () => [],
  } as unknown as AuthService;
}

let db: TestDatabase;
let appSql: Sql;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('GET /api/v1/helper/jobs/:id/attachment', () => {
  it('streams verified PDF bytes only for a claimed pdf.file job with matching X-NamBox-Claim-Id', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000d3001';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Attachment Test Tenant');
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic-server-attachment\n%%EOF');
    const pdfHash = createHash('sha256').update(pdfBytes).digest('hex');
    const mailId = '0190e000-0000-7000-8000-000000000077';

    let returnCorrupt = false;
    const app = createApp({
      records,
      auth: stubOwnerAuth(),
      devices,
      verifyCloudflareAccess: ({ clientId, clientSecret }) =>
        clientId === 'cf-id-ok' && clientSecret === 'cf-secret-ok',
      fetchJobAttachment: async ({ mailId: reqMailId, attachmentHash }) => {
        if (reqMailId !== mailId || attachmentHash !== pdfHash) return null;
        return returnCorrupt ? Buffer.from('%PDF-1.4\n%corrupt\n') : pdfBytes;
      },
    });

    // Pair one helper device.
    const { code } = await devices.createPairingCode();

    const pairRes = await app.request('/api/v1/helper/pair', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
      },
      body: JSON.stringify({ code, device_name: 'Clinic Mac' }),
    });
    expect(pairRes.status).toBe(200);
    const { device_token: token } = (await pairRes.json()) as { device_token: string };

    // Create & approve a pdf.file proposal so it queues a helper job.
    const proposal = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: mailId,
        attachment_name: 'statement.pdf',
        attachment_hash: pdfHash,
        folder: 'Clinic/Statements',
        naming: 'iso_date_content',
        file_name: '2026-12-17_statement.pdf',
        password_protected: false,
      },
      'File synthetic PDF',
      null,
      'att-test-1',
    );
    await records.approveAction(proposal.id, proposal.action_hash, 'att-test-approve-1');

    // Claim the job.
    const claimRes = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action_types: ['pdf.file'] }),
    });
    expect(claimRes.status).toBe(200);
    const { job } = (await claimRes.json()) as { job: { id: string; claim_id: string } };
    expect(job.id).toBeTruthy();
    expect(job.claim_id).toBeTruthy();

    // Missing X-NamBox-Claim-Id -> 400.
    const missingClaim = await app.request(`/api/v1/helper/jobs/${job.id}/attachment`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
      },
    });
    expect(missingClaim.status).toBe(400);

    // Wrong X-NamBox-Claim-Id -> 409.
    const wrongClaim = await app.request(`/api/v1/helper/jobs/${job.id}/attachment`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
        'X-NamBox-Claim-Id': '0190e000-0000-7000-8000-000000000099',
      },
    });
    expect(wrongClaim.status).toBe(409);

    // Valid download -> 200 with exact bytes & no-store headers.
    const okRes = await app.request(`/api/v1/helper/jobs/${job.id}/attachment`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
        'X-NamBox-Claim-Id': job.claim_id,
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toBe('application/pdf');
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await okRes.arrayBuffer())).toEqual(pdfBytes);

    // Corrupt bytes from upstream fetcher -> 502 hash_mismatch.
    returnCorrupt = true;
    const corruptRes = await app.request(`/api/v1/helper/jobs/${job.id}/attachment`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
        'X-NamBox-Claim-Id': job.claim_id,
      },
    });
    expect(corruptRes.status).toBe(502);

    // Turning the kill switch ON blocks attachment downloads even mid-lease -> 409 kill_switch.
    returnCorrupt = false;
    await records.setKillSwitch(true, 'att-test-ks-on');
    const ksRes = await app.request(`/api/v1/helper/jobs/${job.id}/attachment`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': 'cf-id-ok',
        'CF-Access-Client-Secret': 'cf-secret-ok',
        'X-NamBox-Claim-Id': job.claim_id,
      },
    });
    expect(ksRes.status).toBe(409);
  });
});
