import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { createApp } from '../app.js';
import { verifyAuditChain } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { FakeGDriveClient } from '../filing/index.js';
import { ServerApi } from '../records/ServerApi.js';
import {
  createDbGDriveDropStore,
  extractDropHints,
  GDriveInboxDropService,
  INBOX_DROP_FOLDER_PATH,
} from './gdriveDrop.js';

describe('Google Drive Inbox-Drop real Postgres integration (W2-D7, RLS, §11 approval & execution)', () => {
  let db: TestDatabase;
  let tenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    await createTenant(migrateSql, tenantId, 'Synthetic Inbox-Drop Clinic');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('runs full sync -> advisory-lock concurrent dedup -> propose -> approve (outcome=null) -> execute (real Drive upload) -> 409 double-execute -> refuse/re-propose -> 423 kill switch', async () => {
    const appSql = db.as('nambox_app');
    const serverApi = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const gdrive = new FakeGDriveClient();
    const store = createDbGDriveDropStore(appSql, tenantId, serverApi);
    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      now: () => new Date('2026-07-15T10:00:00.000Z'),
    });
    const app = createApp({
      records: serverApi,
      inboxDrop: { service },
    });

    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'pg-drop-file-1',
      name: 'vendor_invoice_july.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Tax Invoice #INV-770\nDate: 2026-07-14\nTotal: ₹8,400.00\n', 'utf8'),
    });

    // 1. Sync from Drive into canonical `records`
    const syncRes = await app.request('/api/v1/inbox-drop/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as {
      imported: number;
      records: Array<{ record_id: string }>;
    };
    expect(syncJson.imported).toBe(1);
    const recordId = syncJson.records[0]!.record_id;

    // 2. Concurrent DB createDropRecord calls for same gdrive_file_id serialize via pg_advisory_xact_lock
    const now = new Date('2026-07-15T10:05:00.000Z');
    const hints = extractDropHints('Concurrent test', 'concurrent.txt');
    const [c1, c2] = await Promise.all([
      store.createDropRecord({
        title: 'Concurrent Drop',
        body: 'Concurrent test',
        gdrive_file_id: 'pg-race-file-1',
        drop_filename: 'concurrent.txt',
        drop_mime_type: 'text/plain',
        drop_size_bytes: 15,
        drop_modified_time: null,
        ocr_text: 'Concurrent test',
        text_extraction_method: 'direct_text',
        extracted_hints: hints,
        now,
      }),
      store.createDropRecord({
        title: 'Concurrent Drop',
        body: 'Concurrent test',
        gdrive_file_id: 'pg-race-file-1',
        drop_filename: 'concurrent.txt',
        drop_mime_type: 'text/plain',
        drop_size_bytes: 15,
        drop_modified_time: null,
        ocr_text: 'Concurrent test',
        text_extraction_method: 'direct_text',
        extracted_hints: hints,
        now,
      }),
    ]);
    expect(c1.record_id).toBe(c2.record_id);
    expect([Boolean(c1.deduplicated), Boolean(c2.deduplicated)].sort()).toEqual([false, true]);

    // 3. Propose OCR -> Doc export (zero Drive uploads)
    const propRes = await app.request(`/api/v1/inbox-drop/${recordId}/propose-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ format: 'google_doc' }),
    });
    expect(propRes.status).toBe(201);
    const propJson = (await propRes.json()) as {
      proposal: { id: string; action_type: string; action_hash: string; state: string; outcome: string | null };
    };
    expect(propJson.proposal.action_type).toBe('doc.export_gdrive');
    expect(propJson.proposal.state).toBe('pending');
    expect(gdrive.uploadCalls).toBe(0);

    // 4. Executing BEFORE approval is rejected with 409
    const preExecRes = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(preExecRes.status).toBe(409);
    expect(gdrive.uploadCalls).toBe(0);

    // 5. Approve via §11 ServerApi -> MUST leave outcome === null (NO fabricated server receipt!)
    const approved = await serverApi.approveAction(
      propJson.proposal.id,
      propJson.proposal.action_hash,
      `approve-${uuidv7()}`,
    );
    expect(approved.state).toBe('approved');
    expect(approved.outcome).toBeNull();
    expect(approved.receipt).toBeNull();
    expect(gdrive.uploadCalls).toBe(0);

    // 6. Kill Switch ON blocks execution with 423
    await serverApi.setKillSwitch(true, `ks-on-${uuidv7()}`);
    const ksRes = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(ksRes.status).toBe(423);
    expect(gdrive.uploadCalls).toBe(0);
    await serverApi.setKillSwitch(false, `ks-off-${uuidv7()}`);

    // 7. Execute approved export -> uploads to Drive and settles outcome = 'committed' with real receipt
    const execRes = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(execRes.status).toBe(200);
    const execJson = (await execRes.json()) as {
      proposal_id: string;
      outcome: string;
      receipt: { provider: string; gdrive_file_id: string; folder_path: string };
    };
    expect(execJson.outcome).toBe('committed');
    expect(execJson.receipt.provider).toBe('gdrive');
    expect(execJson.receipt.gdrive_file_id).toMatch(/^gdrive-doc-/);
    expect(gdrive.uploadCalls).toBe(1);

    // 8. Double-execute is rejected with 409 and does NOT upload again
    const doubleExecRes = await app.request(`/api/v1/inbox-drop/exports/${propJson.proposal.id}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: '{}',
    });
    expect(doubleExecRes.status).toBe(409);
    expect(gdrive.uploadCalls).toBe(1);

    // 9. Refuse -> re-propose succeeds cleanly (no static idempotency key deadlock)
    const prop2Res = await app.request(`/api/v1/inbox-drop/${recordId}/propose-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ format: 'markdown' }),
    });
    expect(prop2Res.status).toBe(201);
    const prop2 = ((await prop2Res.json()) as { proposal: { id: string } }).proposal;
    await serverApi.refuseAction(prop2.id, 'not_now', 'Try again later', `refuse-${uuidv7()}`);

    const prop3Res = await app.request(`/api/v1/inbox-drop/${recordId}/propose-doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ format: 'markdown' }),
    });
    expect(prop3Res.status).toBe(201);
    const prop3 = ((await prop3Res.json()) as { proposal: { id: string } }).proposal;
    expect(prop3.id).not.toBe(prop2.id);

    // 10. Audit hash chain remains intact across the entire lifecycle
    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });

  it('blocks held: true, held: "patient", patient_classified: true, is_phi: true, and telemetry_excluded: true in propose-doc with 403', async () => {
    const appSql = db.as('nambox_app');
    const serverApi = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const gdrive = new FakeGDriveClient();
    const store = createDbGDriveDropStore(appSql, tenantId, serverApi);
    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });
    const app = createApp({ inboxDrop: { service } });

    const protectedCases: Array<{ label: string; fields: Record<string, unknown> }> = [
      { label: 'held_bool', fields: { title: 'Held Bool', held: true } },
      { label: 'held_str', fields: { title: 'Held String', held: 'patient' } },
      { label: 'patient_classified', fields: { title: 'Patient Classified', patient_classified: true } },
      { label: 'is_phi', fields: { title: 'Is PHI', is_phi: true } },
      { label: 'telemetry_excluded', fields: { title: 'Telemetry Excluded', telemetry_excluded: true } },
    ];

    for (const tc of protectedCases) {
      const created = await withTenant(appSql, tenantId, (tx) =>
        createRecord(tx, tenantId, {
          kind: 'capture',
          content: {
            fields: tc.fields as Record<string, import('../db/canonical.js').Json>,
            body: `Synthetic protected content for ${tc.label}`,
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantId, kind: 'owner' },
          source: 'create',
          action: 'capture.create',
        }),
      );

      const res = await app.request(`/api/v1/inbox-drop/${created.recordId}/propose-doc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
        body: JSON.stringify({ format: 'markdown' }),
      });
      expect(res.status, `case ${tc.label} must return 403`).toBe(403);
    }
  });

  it('enforces mutual exclusion between cancelAction and executeApprovedDocExport in Postgres', async () => {
    const appSql = db.as('nambox_app');
    const serverApi = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const gdrive = new FakeGDriveClient();
    const store = createDbGDriveDropStore(appSql, tenantId, serverApi);
    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
    });

    await gdrive.seedDropFile({
      folderPath: INBOX_DROP_FOLDER_PATH,
      fileId: 'pg-cancel-race-file',
      name: 'cancel_race.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('Cancel race test', 'utf8'),
    });
    const synced = await service.syncNow();
    const recId = synced.records[0]!.record_id;

    // Order A: Cancel wins first -> execute returns 409 and uploads 0 times
    const { proposal: pA } = await service.proposeOcrDocExport(recId, { format: 'markdown' });
    await serverApi.approveAction(pA.id, pA.action_hash, `app-a-${uuidv7()}`);
    await serverApi.cancelAction(pA.id, 'Changed mind', `cancel-a-${uuidv7()}`);
    await expect(service.executeApprovedDocExport(pA.id)).rejects.toThrow(/already been executed/i);
    expect(gdrive.uploadCalls).toBe(0);

    // Order B: Execution claim wins first -> cancelAction fails with 409
    const { proposal: pB } = await service.proposeOcrDocExport(recId, { format: 'markdown' });
    await serverApi.approveAction(pB.id, pB.action_hash, `app-b-${uuidv7()}`);
    const claimed = await store.claimDocExportProposal(pB.id);
    expect(claimed).toBe(true);
    await expect(
      serverApi.cancelAction(pB.id, 'Too late', `cancel-b-${uuidv7()}`),
    ).rejects.toThrow(/already executing/i);
    await store.releaseDocExportClaim(pB.id);
  });

  it('persists PUT /api/v1/inbox-drop/settings in real Postgres via SettingsConfigService and preserves audit chain integrity', async () => {
    const { randomBytes } = await import('node:crypto');
    const { Keyring, SecretStore } = await import('../secrets/index.js');
    const { SettingsConfigService } = await import('../setup/SettingsConfigService.js');
    const { GDRIVE_REQUIRED_SCOPE } = await import('../filing/index.js');

    const appSql = db.as('nambox_app');
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId });
    const serverApi = new ServerApi({ sql: appSql, tenantId, clock: systemClock });
    const gdrive = new FakeGDriveClient();
    const store = createDbGDriveDropStore(appSql, tenantId, serverApi);
    const service = new GDriveInboxDropService({
      gdrive,
      store,
      isConnected: async () => true,
      allowGDriveReadonly: async () => (await settingsConfig.getGDriveReadonlySettings()).allow_gdrive_readonly,
      getConnectedScope: async () => GDRIVE_REQUIRED_SCOPE,
    });
    const app = createApp({
      tenantId,
      settingsConfig,
      inboxDrop: { service },
    });

    // Enable opt-in -> persisted in real Postgres SecretStore
    const enableRes = await app.request('/api/v1/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ allow_gdrive_readonly: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toEqual({
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: GDRIVE_REQUIRED_SCOPE,
      reconnect_required: true,
    });

    // GET /api/v1/inbox-drop/status reads persisted true
    const statusAfterEnable = await app.request('/api/v1/inbox-drop/status');
    expect(statusAfterEnable.status).toBe(200);
    expect(await statusAfterEnable.json()).toMatchObject({
      connected: true,
      allow_gdrive_readonly: true,
      has_readonly_scope: false,
      scope: GDRIVE_REQUIRED_SCOPE,
    });

    // Disable opt-in -> persisted false
    const disableRes = await app.request('/api/v1/inbox-drop/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ allow_gdrive_readonly: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(await disableRes.json()).toEqual({
      allow_gdrive_readonly: false,
      has_readonly_scope: false,
      scope: GDRIVE_REQUIRED_SCOPE,
      reconnect_required: false,
    });

    const statusAfterDisable = await app.request('/api/v1/inbox-drop/status');
    expect(statusAfterDisable.status).toBe(200);
    expect(await statusAfterDisable.json()).toMatchObject({
      allow_gdrive_readonly: false,
      has_readonly_scope: false,
    });

    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });
});
