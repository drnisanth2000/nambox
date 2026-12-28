// GB4 (V2-01, V2-36) tests: atomic Postgres fields_enc/body_enc persistence with Keyring,
// restart survival via fresh createApp, v_current_records workspace exclusion, fail-closed 503
// when storage or Presidio deidentifier is absent, HIPAA-18 bypass regressions (uppercase VIN,
// lowercase plate, IPv6, Unicode digits in age > 89), and single-item Delete forever HTTP guard.
import { randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fixedClock } from '../../../../web/src/api/clock.js';
import { StandInApi } from '../../../../web/src/api/standin/StandInApi.js';
import { createApp } from '../../app.js';
import { createRecord } from '../../db/records.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { PretendMailbox, syntheticMail } from '../../mail/in/fixtures/pretendMailbox.js';
import { MailImporter } from '../../mail/in/import.js';
import { Keyring } from '../../secrets/index.js';
import { InMemoryBlockLog } from '../leak/index.js';
import { buildPatientCaseQuestion, sendPatientQuestionIfClean } from './patient.js';
import { hasResidualIdentifiers } from './scrub.js';
import {
  createPresidioDeidentifier,
  decryptPhiFromDb,
  encryptPhiForDb,
  validateSingleItemDeleteForever,
  type OwnerPatientView,
} from './toggle.js';

const TENANT_ID = '0190a000-0000-7000-8000-000000000044';
const OWNER = { id: '0190c000-0000-7000-8000-000000000044', kind: 'owner' as const };

describe('GB4 patient toggle — fail-closed without storage/Presidio & HIPAA-18 regressions', () => {
  it('fails closed with 503 when persistent Postgres + Keyring storage is not configured', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const app = createApp({ records: api });

    const viewRes = await app.request('http://localhost/api/v1/patient/mail-1/view');
    expect(viewRes.status).toBe(503);

    const toggleRes = await app.request('http://localhost/api/v1/patient/mail-1/toggle', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: true }),
    });
    expect(toggleRes.status).toBe(503);
  });

  it('fails closed with 503 and presidio_error on POST /case-question when deidentifier is absent', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const app = createApp({ records: api });

    const res = await app.request('http://localhost/api/v1/patient/mail-1/case-question', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(503);
    const json = (await res.json()) as { ok: boolean; causes: string[] };
    expect(json.ok).toBe(false);
    expect(json.causes).toContain('presidio_error');
  });

  it('encrypts and decrypts fields_enc/body_enc with Keyring and rejects wrong key', () => {
    const ring1 = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const ring2 = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const { fieldsEnc, bodyEnc } = encryptPhiForDb(
      {
        subject: 'Clinic follow-up',
        body: 'Synthetic clinical note: mild fever for 2 days.',
        sender: 'patient@example.test',
        receivedAt: '2026-12-23T09:00:00Z',
        caseQuestion: null,
      },
      ring1,
    );
    expect(JSON.stringify(fieldsEnc)).not.toContain('Clinic follow-up');
    expect(bodyEnc.toString('utf8')).not.toContain('mild fever');

    const dec = decryptPhiFromDb(fieldsEnc, bodyEnc, ring1);
    expect(dec.subject).toBe('Clinic follow-up');
    expect(dec.body).toContain('mild fever');
    expect(() => decryptPhiFromDb(fieldsEnc, bodyEnc, ring2)).toThrow();
  });

  it('fails closed on uppercase VIN, lowercase Indian plate, IPv6, and Unicode digits in age > 89 (Major #5)', async () => {
    const mustBlock: Array<[string, string]> = [
      ['uppercase_vin', 'Back pain; VIN: 1HGBH41JXMN1091A6'],
      ['lowercase_plate', 'Back pain driving ka-01-ab-1234'],
      ['ipv6', 'Fever 101 F from 2001:db8:85a3::8a2e:370:7334'],
      ['fax', 'Mild fever for 2 days. Fax: +1-555-234-5678 for chest pain report.'],
      ['ssn', 'Persistent cough with fever; SSN 123-45-6789 noted.'],
      ['health_plan', 'Severe headache with nausea; Policy ID: POL-99887766.'],
      ['license', 'Asthma inhaler refill; License No: MCI-445566.'],
      ['device_serial', 'Palpitations noted; Serial No: SN-DEV-778899 on pacemaker.'],
      ['biometric', 'Migraine worsening; biometric template: BIO_FP_998122.'],
      ['photo_ref', 'Skin rash worsening; attached full-face photo for review.'],
      ['study_subject_id', 'Diabetes glucose 210 mg/dL; Subject ID: SUBJ-2026-4471.'],
    ];

    for (const [label, body] of mustBlock) {
      const result = await buildPatientCaseQuestion({
        body,
        from: { name: 'Rakesh Verma', address: 'patient@example.test' },
        referenceDate: '2026-12-23T09:00:00Z',
      });
      expect(result.ok, `Expected fail-closed block for ${label}`).toBe(false);
    }

    // Unicode digits in age > 89: residual check flags raw string AND case question folds ९२ -> 90+ with zero digits leaked.
    const unicodeAgeText = 'Patient is ९२ years old with chest pain';
    expect(hasResidualIdentifiers([unicodeAgeText])).toBe(true);
    const unicodeRes = await buildPatientCaseQuestion({
      body: unicodeAgeText,
      referenceDate: '2026-12-23T09:00:00Z',
    });
    if (unicodeRes.ok) {
      expect(unicodeRes.question.ageBand).toBe('90+');
      expect(unicodeRes.question.clinicalSentences.join(' ')).not.toMatch(/92|९२/);
    }
  });

  it('blocks outgoing sendPatientQuestionIfClean and logs to blockLog when leak hits', async () => {
    const blockLog = new InMemoryBlockLog();
    const sendSpy = vi.fn(async () => 'should-never-run');
    const res = await sendPatientQuestionIfClean(
      {
        body: 'Fever 101 F with cough; SSN 123-45-6789.',
        referenceDate: '2026-12-23T09:00:00Z',
      },
      sendSpy,
      blockLog,
      {
        deidentifier: createPresidioDeidentifier({ analyze: async () => [] }),
      },
    );
    expect(res.sent).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(blockLog.blocks.length).toBeGreaterThan(0);
  });

  it('enforces single-item confirmation for Delete forever both in helper and on POST /api/v1/actions', async () => {
    expect(() =>
      validateSingleItemDeleteForever({ mail_ids: ['mail-1', 'mail-2'], explicit_confirm: true }),
    ).toThrow(/never be batched/i);
    expect(() =>
      validateSingleItemDeleteForever({ mail_id: 'mail-1', explicit_confirm: false }),
    ).toThrow(/explicit single-item confirmation/i);
    expect(
      validateSingleItemDeleteForever({ mail_id: 'mail-1', explicit_confirm: true }),
    ).toEqual({ mail_id: 'mail-1' });

    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const app = createApp({ records: api });
    const batchedRes = await app.request('http://localhost/api/v1/actions', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'idempotency-key': 'del-batch-1' },
      body: JSON.stringify({
        action_type: 'mail.delete_forever',
        params: { mail_ids: ['mail-1', 'mail-2'] },
        rationale: 'Attempted batch delete forever',
        about_record_id: null,
      }),
    });
    expect(batchedRes.status).toBe(422);
  });

  it('merges overlapping and nested Presidio spans and preserves full PERSON detectedNames (Major #2)', async () => {
    const sample = 'From Aarav Sharma regarding mild fever.';
    // "Aarav Sharma" is at [5, 17]; "Sharma" is [11, 17]; nested "v " is [9, 11].
    const deid = createPresidioDeidentifier({
      analyze: async () => [
        { type: 'PERSON', start: 5, end: 17, score: 0.9 },
        { type: 'LOCATION', start: 11, end: 17, score: 0.7 },
        { type: 'ORGANIZATION', start: 9, end: 11, score: 0.6 },
      ],
    });
    const out = await deid.deidentify(sample);
    expect(out.text).toBe('From <PERSON> regarding mild fever.');
    expect(out.text).not.toContain('Aarav');
    expect(out.text).not.toContain('Sharma');
    expect(out.detectedNames).toContain('Aarav Sharma');
  });
});

describe('GB4 atomic Postgres fields_enc/body_enc persistence & restart survival (Critical #1)', () => {
  let db: TestDatabase;
  let appSql: Sql;
  let keyring: Keyring;
  let mailRecordId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    appSql = db.as('nambox_app');
    keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    await createTenant(db.as('nambox_migrate'), TENANT_ID, 'GB4 Synthetic Tenant');

    const created = await withTenant(appSql, TENANT_ID, (tx) =>
      createRecord(tx, TENANT_ID, {
        kind: 'mail',
        actor: OWNER,
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Synthetic Clinic Lab Follow-Up',
            sender: 'Dr. Meera Nair <clinic@example.test>',
            workspace_tags: ['Clinic'],
            received_at: '2026-12-23T09:00:00Z',
            gmail: { message_key: 'msg-synth-1', gmail_id: 'gid-synth-1', folder_kind: 'inbox' },
          },
          body: 'Synthetic patient note: mild fever for 3 days, HbA1c 6.8%.',
          attachments: [],
          trashed: false,
        },
      }),
    );
    mailRecordId = created.recordId;
  }, 60_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('persists sensitivity=phi, body="", non-null fields_enc/body_enc, excludes from v_current_records workspaces, and decrypts across fresh createApp restart', async () => {
    const aiSpy = vi.fn();
    const app1 = createApp({
      tenantId: TENANT_ID,
      patient: {
        sql: appSql,
        tenantId: TENANT_ID,
        keyring,
        deidentifier: {
          deidentify: async (text) => {
            aiSpy();
            return { text };
          },
        },
      },
    });

    // Toggle ON
    const onRes = await app1.request(`http://localhost/api/v1/patient/${mailRecordId}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: true }),
    });
    expect(onRes.status).toBe(200);
    expect(aiSpy).not.toHaveBeenCalled();

    // Verify raw Postgres record_versions row & v_current_records workspace exclusion
    const dbState = await withTenant(appSql, TENANT_ID, async (tx) => {
      const [ver] = await tx<{
        sensitivity: string;
        body: string;
        fields_enc: unknown;
        body_enc: Buffer | null;
      }[]>`
        SELECT v.sensitivity, v.body, v.fields_enc, v.body_enc
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id AND v.tenant_id = r.tenant_id
         WHERE r.id = ${mailRecordId}::uuid
      `;
      const [viewRow] = await tx<{ sensitivity: string; workspaces: string[] }[]>`
        SELECT sensitivity, workspaces
          FROM v_current_records
         WHERE id = ${mailRecordId}::uuid
      `;
      return { ver, viewRow };
    });

    expect(dbState.ver?.sensitivity).toBe('phi');
    expect(dbState.ver?.body).toBe('');
    expect(dbState.ver?.fields_enc).not.toBeNull();
    expect(dbState.ver?.body_enc).not.toBeNull();
    expect(JSON.stringify(dbState.ver?.fields_enc)).not.toContain('Synthetic Clinic Lab Follow-Up');
    expect(dbState.ver?.body_enc?.toString('utf8')).not.toContain('mild fever');
    expect(dbState.viewRow?.sensitivity).toBe('phi');
    expect(dbState.viewRow?.workspaces).toEqual([]);

    // Simulate server restart with a brand new createApp() instance using the same Postgres + Keyring
    const app2 = createApp({
      tenantId: TENANT_ID,
      patient: { sql: appSql, tenantId: TENANT_ID, keyring },
    });
    const restartedViewRes = await app2.request(`http://localhost/api/v1/patient/${mailRecordId}/view`);
    expect(restartedViewRes.status).toBe(200);
    const restartedView = (await restartedViewRes.json()) as OwnerPatientView;
    expect(restartedView.isPatientClassified).toBe(true);
    expect(restartedView.ownerVisible.subject).toBe('Synthetic Clinic Lab Follow-Up');
    expect(restartedView.ownerVisible.body).toBe('Synthetic patient note: mild fever for 3 days, HbA1c 6.8%.');

    // Declassify without confirmation -> 422
    const blockedOff = await app2.request(`http://localhost/api/v1/patient/${mailRecordId}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: false }),
    });
    expect(blockedOff.status).toBe(422);

    // Declassify with confirm_declassify: true -> 200 and restores plaintext body
    const confirmedOff = await app2.request(`http://localhost/api/v1/patient/${mailRecordId}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: false, confirm_declassify: true }),
    });
    expect(confirmedOff.status).toBe(200);
    const offJson = (await confirmedOff.json()) as { version: { body: string }; view: OwnerPatientView };
    expect(offJson.version.body).toBe('Synthetic patient note: mild fever for 3 days, HbA1c 6.8%.');
    expect(offJson.view.isPatientClassified).toBe(false);
    expect(offJson.view.sensitivity).toBe('normal');
  });

  it('preserves encrypted PHI fields_enc/body_enc when MailImporter sees the same mail relocated to another folder', async () => {
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(901));
    const inboxImporter = new MailImporter({
      sql: appSql,
      tenantId: TENANT_ID,
      client: box,
      gate: () => 'ordinary',
      folder: 'INBOX',
    });
    const imported = await inboxImporter.importUnread();
    expect(imported.imported).toBe(1);

    const [row] = await withTenant(appSql, TENANT_ID, (tx) => tx<{ id: string }[]>`
      SELECT r.id FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail' AND v.fields->>'title' = 'Synthetic mail 901'
      LIMIT 1
    `);
    expect(row?.id).toBeTruthy();

    const app = createApp({
      tenantId: TENANT_ID,
      patient: { sql: appSql, tenantId: TENANT_ID, keyring },
    });
    const toggleRes = await app.request(`http://localhost/api/v1/patient/${row!.id}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: true }),
    });
    expect(toggleRes.status).toBe(200);

    // Move mail in Gmail to [Gmail]/All Mail and run importer on that folder
    box.move('INBOX', uid, '[Gmail]/All Mail');
    const allMailImporter = new MailImporter({
      sql: appSql,
      tenantId: TENANT_ID,
      client: box,
      gate: () => 'ordinary',
      folder: '[Gmail]/All Mail',
    });
    const relocateRun = await allMailImporter.importUnread();
    expect(relocateRun.alreadyHad).toBe(1);

    // Verify encrypted PHI version was NOT overwritten by mail.relocate
    const ver = await withTenant(appSql, TENANT_ID, async (tx) => {
      const [v] = await tx<{
        sensitivity: string;
        body: string;
        fields_enc: unknown;
        body_enc: Buffer | null;
      }[]>`
        SELECT v.sensitivity, v.body, v.fields_enc, v.body_enc
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id AND v.tenant_id = r.tenant_id
         WHERE r.id = ${row!.id}::uuid
      `;
      return v;
    });
    expect(ver?.sensitivity).toBe('phi');
    expect(ver?.body).toBe('');
    expect(ver?.fields_enc).not.toBeNull();
    expect(ver?.body_enc).not.toBeNull();

    // Owner view still decrypts the original subject and body cleanly
    const viewRes = await app.request(`http://localhost/api/v1/patient/${row!.id}/view`);
    expect(viewRes.status).toBe(200);
    const view = (await viewRes.json()) as OwnerPatientView;
    expect(view.isPatientClassified).toBe(true);
    expect(view.ownerVisible.subject).toBe('Synthetic mail 901');
    expect(view.ownerVisible.body).toBe('Body of synthetic mail 901.');

    // R3-06: Prior plaintext versions must be erased immediately when classified
    const priorVersions = await withTenant(appSql, TENANT_ID, async (tx) => tx<{
      body: string;
      erased_at: Date | null;
    }[]>`
      SELECT v.body, v.erased_at
        FROM record_versions v
        JOIN records r ON r.id = v.record_id AND r.tenant_id = v.tenant_id
       WHERE v.record_id = ${row!.id}::uuid
         AND v.id <> r.current_version_id
    `);
    expect(priorVersions.length).toBeGreaterThanOrEqual(1);
    for (const pv of priorVersions) {
      expect(pv.erased_at).not.toBeNull();
      expect(pv.body).toBe('');
    }
  });

  it('retains current inbox_state and cleared snooze fields on PHI declassification (CodeRabbit Re-Review #4)', async () => {
    const app = createApp({
      tenantId: TENANT_ID,
      patient: { sql: appSql, tenantId: TENANT_ID, keyring },
    });
    const snoozed = await withTenant(appSql, TENANT_ID, (tx) =>
      createRecord(tx, TENANT_ID, {
        kind: 'mail',
        actor: OWNER,
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Synthetic Clinic Snoozed',
            sender: 'Dr. Test <clinic@example.test>',
            inbox_state: 'snoozed',
            snoozed_until: '2027-03-01T09:00:00.000Z',
            snooze_note: 'Original note',
          },
          body: 'Synthetic patient follow-up.',
          attachments: [],
          trashed: false,
        },
      }),
    );

    // 1. Classify as PHI (snapshots originalFields containing snoozed_until)
    const onRes = await app.request(`http://localhost/api/v1/patient/${snoozed.recordId}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: true }),
    });
    expect(onRes.status).toBe(200);

    // 2. Simulate unsnooze while classified (updates current version's inbox_state to 'triage' and clears snooze fields)
    const [cur] = await withTenant(appSql, TENANT_ID, (tx) => tx<{
      version_id: string; fields: Record<string, unknown>; fields_enc: unknown; body_enc: Buffer | null;
    }[]>`
      SELECT v.id AS version_id, v.fields, v.fields_enc, v.body_enc
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${snoozed.recordId}::uuid`);
    const { changeRecord } = await import('../../db/records.js');
    await withTenant(appSql, TENANT_ID, (tx) =>
      changeRecord(tx, TENANT_ID, {
        recordId: snoozed.recordId,
        baseVersionId: cur!.version_id,
        content: {
          fields: { ...(cur!.fields as Record<string, any>), inbox_state: 'triage' },
          body: '',
          attachments: [],
          trashed: false,
        },
        encrypted: { fieldsEnc: cur!.fields_enc, bodyEnc: cur!.body_enc, sensitivity: 'phi' },
        actor: OWNER,
        source: 'owner_edit',
        action: 'mail.unsnooze',
      }),
    );

    // 3. Declassify: must retain inbox_state='triage' and NOT resurrect stale snoozed_until/snooze_note
    const offRes = await app.request(`http://localhost/api/v1/patient/${snoozed.recordId}/toggle`, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ classified: false, confirm_declassify: true }),
    });
    expect(offRes.status).toBe(200);

    const [afterOff] = await withTenant(appSql, TENANT_ID, (tx) => tx<{ fields: Record<string, unknown> }[]>`
      SELECT v.fields FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${snoozed.recordId}::uuid`);
    expect(afterOff!.fields.inbox_state).toBe('triage');
    expect(afterOff!.fields.snoozed_until).toBeUndefined();
    expect(afterOff!.fields.snooze_note).toBeUndefined();
  });
});
