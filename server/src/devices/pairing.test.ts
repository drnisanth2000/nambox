// D2 acceptance:
// - an unpaired helper gets nothing (401);
// - a pairing code is single-use and expires;
// - only approved action proposals can be queued as helper jobs (§11.3, §11.8);
// - a job is handed out once even with two helpers polling concurrently (FOR UPDATE SKIP LOCKED);
// - revoking either the device token or the Cloudflare Access service token returns 401;
// - every pairing / revocation / job event is audited and tenant-isolated under RLS (§11.4, §11.5).
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createApp } from '../app.js';
import type { AuthService } from '../auth/index.js';
import { verifyAuditChain } from '../db/audit.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { DevicePairingService } from './DevicePairingService.js';

const OWNER_COOKIE = 'nambox_session=owner-test-session-token';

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
  const id = `0190e000-0000-7000-8000-${(0xd2000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Devices tenant ${tenants}`);
  return id;
}

const VALID_PDF_FILE = {
  mail_id: '0190e000-0000-7000-8000-000000000001',
  attachment_name: 'statement.pdf',
  attachment_hash: 'a'.repeat(64),
  folder: '[STATEMENTS FOLDER]',
  naming: 'iso_date_content',
  file_name: '2026-11-30_vendor_invoice.pdf',
  password_protected: false,
} as const;

async function createApprovedPdfJob(records: ServerApi, devices: DevicePairingService, suffix: string) {
  const created = await records.createActionProposal(
    'pdf.file',
    { ...VALID_PDF_FILE, file_name: `2026-11-30_report_${suffix}.pdf` },
    `File lab report ${suffix}`,
    null,
    `create-pdf-${suffix}`,
  );
  await records.approveAction(created.id, created.action_hash, `approve-pdf-${suffix}`);
  return devices.enqueueApprovedJob(created.id);
}

describe('D2 pairing and helper job channel', () => {
  it('refuses unpaired helpers with 401 and hands out nothing', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });
    await createApprovedPdfJob(records, devices, 'unpaired');

    const app = createApp({ records, devices });

    // Missing Authorization header
    const noAuth = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(noAuth.status).toBe(401);

    // Unknown Bearer token
    const badAuth = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer not-a-paired-helper-token-000000',
      },
      body: '{}',
    });
    expect(badAuth.status).toBe(401);
  });

  it('refuses to queue an unapproved action proposal (nothing leaves without the person)', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const pending = await records.createActionProposal(
      'pdf.file',
      { ...VALID_PDF_FILE, file_name: '2026-11-30_unapproved.pdf' },
      'Unapproved filing',
      null,
      'create-unapproved-1',
    );
    await expect(devices.enqueueApprovedJob(pending.id)).rejects.toMatchObject({
      status: 409,
      code: 'not_approved',
    });
  });

  it('pairs via single-use code, claims once under concurrent polling, and records receipt', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    // CWE-306: owner device routes fail closed (401) when AuthService is not wired.
    const unauthApp = createApp({ records, devices });
    const unauthPairCode = await unauthApp.request('/api/v1/devices/pair-code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ device_name: 'Clinic MacBook' }),
    });
    expect(unauthPairCode.status).toBe(401);

    const app = createApp({ records, devices, auth: stubOwnerAuth() });

    // Owner creates two pairing codes for two Mac helpers
    const code1Res = await app.request('/api/v1/devices/pair-code', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: OWNER_COOKIE,
      },
      body: JSON.stringify({ device_name: 'Clinic MacBook' }),
    });
    expect(code1Res.status).toBe(200);
    const code1 = (await code1Res.json()) as { code: string };

    const code2 = await devices.createPairingCode({ deviceName: 'Home Mac Mini' });

    // Pair helper 1
    const pair1Res = await app.request('/api/v1/helper/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code1.code }),
    });
    expect(pair1Res.status).toBe(200);
    const pair1 = (await pair1Res.json()) as { device: { id: string; name: string }; device_token: string };
    expect(pair1.device.name).toBe('Clinic MacBook');

    // Replaying the same pairing code fails with 401
    const replayRes = await app.request('/api/v1/helper/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code1.code }),
    });
    expect(replayRes.status).toBe(401);

    // Pair helper 2
    const pair2 = await devices.exchangePairingCode({ code: code2.code });

    // Queue a single approved job
    const queued = await createApprovedPdfJob(records, devices, 'concurrent');

    // Both helpers poll concurrently — job MUST be handed out exactly once!
    const [claim1Res, claim2Res] = await Promise.all([
      app.request('/api/v1/helper/jobs/claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pair1.device_token}`,
        },
        body: '{}',
      }),
      app.request('/api/v1/helper/jobs/claim', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pair2.device_token}`,
        },
        body: '{}',
      }),
    ]);

    expect(claim1Res.status).toBe(200);
    expect(claim2Res.status).toBe(200);
    const body1 = (await claim1Res.json()) as { job: { id: string; claim_id: string | null } | null };
    const body2 = (await claim2Res.json()) as { job: { id: string; claim_id: string | null } | null };

    const claimed = [
      { token: pair1.device_token, job: body1.job },
      { token: pair2.device_token, job: body2.job },
    ].filter((x) => x.job !== null);
    const idle = [
      { token: pair1.device_token, job: body1.job },
      { token: pair2.device_token, job: body2.job },
    ].filter((x) => x.job === null);

    expect(claimed).toHaveLength(1);
    expect(idle).toHaveLength(1);
    expect(claimed[0]!.job!.id).toBe(queued.id);

    // The other helper cannot report a result for a job it did not claim (409)
    const wrongReporter = await app.request(`/api/v1/helper/jobs/${queued.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idle[0]!.token}`,
      },
      body: JSON.stringify({ ok: true, claim_id: claimed[0]!.job!.claim_id, receipt: { filed: true } }),
    });
    expect(wrongReporter.status).toBe(409);

    // The claiming helper reports completion with its claim_id and a verified filing receipt
    const okReport = await app.request(`/api/v1/helper/jobs/${queued.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${claimed[0]!.token}`,
      },
      body: JSON.stringify({
        ok: true,
        claim_id: claimed[0]!.job!.claim_id,
        receipt: {
          saved: true,
          path: `${VALID_PDF_FILE.folder}/report-concurrent.pdf`,
          sha256: VALID_PDF_FILE.attachment_hash,
        },
      }),
    });
    expect(okReport.status).toBe(200);
    const completed = (await okReport.json()) as { job: { state: string; receipt: Record<string, unknown> } };
    expect(completed.job.state).toBe('succeeded');
    expect(completed.job.receipt).toEqual({
      saved: true,
      path: `${VALID_PDF_FILE.folder}/report-concurrent.pdf`,
      sha256: VALID_PDF_FILE.attachment_hash,
    });

    // CWE-532: never-purged audit_events carries metadata only, not raw helper receipt content
    const auditRows = await withTenant(appSql, tenantId, (tx) => tx<{ receipt: unknown; detail: Record<string, unknown> }[]>`
      SELECT receipt, detail FROM audit_events WHERE action = 'helper.job_succeeded'
    `);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.receipt).toBeNull();
    expect(auditRows[0]!.detail).not.toHaveProperty('error_message');

    // Audit chain is intact
    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });

  it('revoking either the device token or Cloudflare Access service token cuts the helper off (401)', async () => {
    const tenantId = await newTenant();
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    let cfSecret = 'cf-secret-active-synthetic';
    const app = createApp({
      devices,
      auth: stubOwnerAuth(),
      verifyCloudflareAccess: ({ clientId, clientSecret }) =>
        clientId === 'cf-id-synthetic' && clientSecret === cfSecret,
    });

    const cfHeaders = {
      'Content-Type': 'application/json',
      'CF-Access-Client-Id': 'cf-id-synthetic',
      'CF-Access-Client-Secret': 'cf-secret-active-synthetic',
    };

    const code1 = await devices.createPairingCode({ deviceName: 'Revokable Mac' });
    const pair1 = await devices.exchangePairingCode({ code: code1.code });

    // Active helper with valid CF Access token succeeds
    const okPoll = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: { ...cfHeaders, Authorization: `Bearer ${pair1.device_token}` },
      body: '{}',
    });
    expect(okPoll.status).toBe(200);

    // Owner revokes the helper device via /api/v1/devices/:id/revoke (requires authenticated owner session)
    const revokeRes = await app.request(`/api/v1/devices/${pair1.device.id}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Idempotency-Key': 'revoke-helper-1',
        Cookie: OWNER_COOKIE,
      },
      body: '{}',
    });
    expect(revokeRes.status).toBe(200);
    expect(((await revokeRes.json()) as { revoked_at: string | null }).revoked_at).not.toBeNull();

    // Repeat revoke with new key -> 409 already_revoked
    const repeatRevoke = await app.request(`/api/v1/devices/${pair1.device.id}/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Idempotency-Key': 'revoke-helper-2',
        Cookie: OWNER_COOKIE,
      },
      body: '{}',
    });
    expect(repeatRevoke.status).toBe(409);

    // Revoked device token is immediately cut off (401)
    const afterDeviceRevoke = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: { ...cfHeaders, Authorization: `Bearer ${pair1.device_token}` },
      body: '{}',
    });
    expect(afterDeviceRevoke.status).toBe(401);

    // Pair a second helper, then revoke the Cloudflare Access service token -> 401
    const code2 = await devices.createPairingCode({ deviceName: 'Second Mac' });
    const pair2 = await devices.exchangePairingCode({ code: code2.code });
    const beforeCfRevoke = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: { ...cfHeaders, Authorization: `Bearer ${pair2.device_token}` },
      body: '{}',
    });
    expect(beforeCfRevoke.status).toBe(200);

    cfSecret = 'cf-secret-rotated-synthetic';
    const afterCfRevoke = await app.request('/api/v1/helper/jobs/claim', {
      method: 'POST',
      headers: { ...cfHeaders, Authorization: `Bearer ${pair2.device_token}` },
      body: '{}',
    });
    expect(afterCfRevoke.status).toBe(401);
  });

  it('enforces tenant isolation under RLS across helper tables', async () => {
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const devicesA = new DevicePairingService({ sql: appSql, tenantId: tenantA });
    const devicesB = new DevicePairingService({ sql: appSql, tenantId: tenantB });

    const codeA = await devicesA.createPairingCode({ deviceName: 'Tenant A Mac' });
    const pairA = await devicesA.exchangePairingCode({ code: codeA.code });

    // Tenant B cannot see or authenticate Tenant A's helper device
    expect(await devicesB.listDevices()).toEqual([]);
    expect(await devicesB.authenticateHelper(pairA.device_token)).toBeNull();

    const rowsInB = await withTenant(appSql, tenantB, (tx) => tx`SELECT id FROM helper_devices`);
    expect(rowsInB).toHaveLength(0);
  });

  it('halts job claims while kill switch is ON and handles concurrent idempotent revokes cleanly', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const code = await devices.createPairingCode({ deviceName: 'KillSwitch Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });
    const queued = await createApprovedPdfJob(records, devices, 'killswitch');

    // Kill switch ON -> helper gets null and job stays queued
    await records.setKillSwitch(true, 'ks-on-1');
    expect(await devices.claimNextJob(paired.device.id)).toBeNull();

    // Kill switch OFF -> helper can claim
    await records.setKillSwitch(false, 'ks-off-1');
    const claimed = await devices.claimNextJob(paired.device.id);
    expect(claimed?.id).toBe(queued.id);

    // Concurrent idempotent revokes with the same key both succeed without 500
    const [r1, r2] = await Promise.all([
      devices.revokeDevice(paired.device.id, 'same-revoke-key'),
      devices.revokeDevice(paired.device.id, 'same-revoke-key'),
    ]);
    expect(r1.revoked_at).not.toBeNull();
    expect(r2.revoked_at).toBe(r1.revoked_at);
  });

  it('atomically queues helper_jobs on approveAction and cascades helper failure to dependent after_action_id actions', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const code = await devices.createPairingCode({ deviceName: 'Wired Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    // Create a pdf.file proposal and a dependent mail.delete_forever waiting on it
    const fileProp = await records.createActionProposal(
      'pdf.file',
      { ...VALID_PDF_FILE, file_name: '2026-12-01_wired.pdf' },
      'File statement',
      null,
      'wired-file-1',
    );
    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: VALID_PDF_FILE.mail_id, after_action_id: fileProp.id },
      'Delete after filing',
      null,
      'wired-del-1',
    );

    // Approving pdf.file atomically queues a helper_jobs row (no manual enqueueApprovedJob needed!)
    // and leaves action_proposals.outcome = null until the Mac helper reports back.
    const approvedFile = await records.approveAction(fileProp.id, fileProp.action_hash, 'wired-file-approve');
    expect(approvedFile.state).toBe('approved');
    expect(approvedFile.outcome).toBeNull();

    const approvedDel = await records.approveAction(delProp.id, delProp.action_hash, 'wired-del-approve');
    expect(approvedDel.state).toBe('approved');
    expect(approvedDel.outcome).toBeNull();

    // Helper claims the automatically-queued job and reports failure
    const claimed = await devices.claimNextJob(paired.device.id);
    expect(claimed?.action_proposal_id).toBe(fileProp.id);

    await devices.reportJobResult(paired.device.id, claimed!.id, {
      ok: false,
      ...(claimed?.claim_id ? { claim_id: claimed.claim_id } : {}),
      error: 'Disk full',
    });

    // Both the pdf.file proposal AND the waiting mail.delete_forever settle as failed!
    const all = await records.listActionProposals({ include: 'all' });
    const finalFile = all.find((a) => a.id === fileProp.id)!;
    const finalDel = all.find((a) => a.id === delProp.id)!;
    expect(finalFile.outcome).toBe('failed');
    expect(finalDel.outcome).toBe('failed');
    expect(finalDel.receipt?.response).toBe('the action it waited for did not succeed');
  });

  it('refuses to commit pdf.file or release mail.delete_forever on an unverified helper receipt', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId });

    const code = await devices.createPairingCode({ deviceName: 'Unverified Mac' });
    const paired = await devices.exchangePairingCode({ code: code.code });

    const fileProp = await records.createActionProposal(
      'pdf.file',
      { ...VALID_PDF_FILE, file_name: '2026-12-01_unverified.pdf' },
      'File statement',
      null,
      'unverified-file-1',
    );
    const delProp = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: VALID_PDF_FILE.mail_id, after_action_id: fileProp.id },
      'Delete after filing',
      null,
      'unverified-del-1',
    );

    await records.approveAction(fileProp.id, fileProp.action_hash, 'unverified-file-approve');
    await records.approveAction(delProp.id, delProp.action_hash, 'unverified-del-approve');

    const claimed = await devices.claimNextJob(paired.device.id);
    // Helper claims ok: true, but omits saved: true and valid sha256 -> server MUST fail it!
    const settled = await devices.reportJobResult(paired.device.id, claimed!.id, {
      ok: true,
      ...(claimed?.claim_id ? { claim_id: claimed.claim_id } : {}),
      receipt: { path: 'Clinic/2026/2026-12-01_unverified.pdf' },
    });
    expect(settled.state).toBe('failed');

    const all = await records.listActionProposals({ include: 'all' });
    expect(all.find((a) => a.id === fileProp.id)!.outcome).toBe('failed');
    expect(all.find((a) => a.id === delProp.id)!.outcome).toBe('failed');
  });

  it('routes targeted jobs only to target_device_id and fences stale/omitted claim_id reports', async () => {
    const tenantId = await newTenant();
    const records = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const devices = new DevicePairingService({ sql: appSql, tenantId, jobLeaseMs: 1_000 });
    const app = createApp({ devices, auth: stubOwnerAuth() });

    const code1 = await devices.createPairingCode({ deviceName: 'Clinic Mac' });
    const pair1 = await devices.exchangePairingCode({ code: code1.code });
    const code2 = await devices.createPairingCode({ deviceName: 'Home Mac' });
    const pair2 = await devices.exchangePairingCode({ code: code2.code });

    // Unknown or non-UUID device_id is rejected at proposal creation (422)
    await expect(
      records.createActionProposal(
        'agent.handoff',
        {
          filed_action_id: VALID_PDF_FILE.mail_id,
          document: 'bank_statement',
          device_id: '0190e000-0000-7000-8000-999999999999',
        },
        'Unknown device',
        null,
        'targeted-unknown-device',
      ),
    ).rejects.toThrow(/not paired/i);

    // Create an agent.handoff proposal targeted specifically at Home Mac (pair2)
    const prop = await records.createActionProposal(
      'agent.handoff',
      {
        filed_action_id: VALID_PDF_FILE.mail_id,
        document: 'bank_statement',
        device_id: pair2.device.id,
      },
      'Targeted handoff',
      null,
      'targeted-handoff-1',
    );
    await records.approveAction(prop.id, prop.action_hash, 'targeted-handoff-approve');

    // Clinic Mac (pair1) cannot claim a job targeted at Home Mac (pair2)
    expect(await devices.claimNextJob(pair1.device.id)).toBeNull();

    // Home Mac (pair2) claims it and receives a fresh claim_id
    const claim1 = await devices.claimNextJob(pair2.device.id);
    expect(claim1).not.toBeNull();
    expect(claim1!.target_device_id).toBe(pair2.device.id);
    expect(claim1!.claim_id).toMatch(/^[0-9a-f-]{36}$/i);

    // Expire the lease and re-claim on Home Mac -> gets a new claim_id
    await withTenant(appSql, tenantId, (tx) => tx`
      UPDATE helper_jobs
         SET lease_expires_at = NOW() - INTERVAL '5 seconds'
       WHERE id = ${claim1!.id}
    `);
    const claim2 = await devices.claimNextJob(pair2.device.id);
    expect(claim2).not.toBeNull();
    expect(claim2!.id).toBe(claim1!.id);
    expect(claim2!.claim_id).not.toBe(claim1!.claim_id);

    // Omitting claim_id cannot bypass fencing (409), and non-string claim_id returns 400
    const omittedRes = await app.request(`/api/v1/helper/jobs/${claim1!.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pair2.device_token}`,
      },
      body: JSON.stringify({ ok: true, receipt: { ok: true } }),
    });
    expect(omittedRes.status).toBe(409);

    const nullClaimRes = await app.request(`/api/v1/helper/jobs/${claim1!.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pair2.device_token}`,
      },
      body: JSON.stringify({ ok: true, claim_id: null, receipt: { ok: true } }),
    });
    expect(nullClaimRes.status).toBe(400);

    // Stale report with claim1.claim_id is rejected with 409 via HTTP route
    const staleRes = await app.request(`/api/v1/helper/jobs/${claim1!.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pair2.device_token}`,
      },
      body: JSON.stringify({ ok: true, claim_id: claim1!.claim_id, receipt: { ok: true } }),
    });
    expect(staleRes.status).toBe(409);

    // Current report with claim2.claim_id succeeds
    const freshRes = await app.request(`/api/v1/helper/jobs/${claim1!.id}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pair2.device_token}`,
      },
      body: JSON.stringify({ ok: true, claim_id: claim2!.claim_id, receipt: { ok: true } }),
    });
    expect(freshRes.status).toBe(200);
    const done = (await freshRes.json()) as { job: { state: string } };
    expect(done.job.state).toBe('succeeded');

    // Uppercase device_id is canonicalized to lowercase and accepted; revoking that device
    // fails its targeted queued jobs and transitively fails waiting after_action_id dependents.
    const upperProp = await records.createActionProposal(
      'agent.handoff',
      {
        filed_action_id: VALID_PDF_FILE.mail_id,
        document: 'invoice',
        device_id: pair1.device.id.toUpperCase(),
      },
      'Uppercase targeted handoff',
      null,
      'targeted-upper-1',
    );
    expect(upperProp.params.device_id).toBe(pair1.device.id.toLowerCase());
    const waitingDel = await records.createActionProposal(
      'mail.delete_forever',
      { mail_id: VALID_PDF_FILE.mail_id, after_action_id: upperProp.id },
      'Delete after targeted handoff',
      null,
      'targeted-upper-del-1',
    );
    await records.approveAction(upperProp.id, upperProp.action_hash, 'targeted-upper-approve');
    await records.approveAction(waitingDel.id, waitingDel.action_hash, 'targeted-upper-del-approve');

    await devices.revokeDevice(pair1.device.id, 'revoke-targeted-pair1');

    const settledProposals = await records.listActionProposals({ include: 'all' });
    expect(settledProposals.find((p) => p.id === upperProp.id)!.outcome).toBe('failed');
    expect(settledProposals.find((p) => p.id === waitingDel.id)!.outcome).toBe('failed');
  });
});
