// GB4 (V2-01, V2-36) tests: owner-visible AES-256-GCM encrypted patient toggle, zero AI calls
// on toggle/approval, HIPAA Safe Harbor residual fail-closed checks, and single-item Delete forever guard.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { StandInApi } from '../../../../web/src/api/standin/StandInApi.js';
import { fixedClock } from '../../../../web/src/api/clock.js';
import { createApp } from '../../app.js';
import { buildPatientCaseQuestion, sendPatientQuestionIfClean } from './patient.js';
import { InMemoryBlockLog } from '../leak/index.js';
import {
  buildOwnerPatientView,
  buildPatientToggleIntent,
  decryptPhiEnvelope,
  encryptPhiEnvelope,
  InMemoryPhiEnvelopeStore,
  validateSingleItemDeleteForever,
} from './toggle.js';

describe('GB4 patient toggle, owner-only encrypted view & routes (V2-01)', () => {
  it('toggles Patient / Classified ON with zero AI calls, empties plaintext body, and encrypts fields_enc/body_enc for owner only', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const phiStore = new InMemoryPhiEnvelopeStore();
    const phiKey = randomBytes(32);
    const aiSpy = vi.fn();
    const app = createApp({
      records: api,
      patient: {
        phiStore,
        phiKey,
        deidentifier: {
          deidentify: async (text) => {
            aiSpy();
            return { text };
          },
        },
      },
    });

    const original = await api.getRecord('mail-1');
    const res = await app.request('http://localhost/api/v1/patient/mail-1/toggle', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'idempotency-key': 'gb4-toggle-on-1',
      },
      body: JSON.stringify({ classified: true }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      version: { body: string };
      view: ReturnType<typeof buildOwnerPatientView>;
    };

    // Plaintext body is emptied, zero AI/deidentifier calls ran, and stored envelope is AES-256-GCM ciphertext.
    expect(json.version.body).toBe('');
    expect(aiSpy).not.toHaveBeenCalled();

    const storedEnc = await phiStore.get('mail-1');
    expect(storedEnc).not.toBeNull();
    expect(storedEnc!.alg).toBe('aes-256-gcm');
    expect(storedEnc!.fields_enc).not.toContain('Invoice for November');
    if (original.current.body) {
      expect(storedEnc!.body_enc).not.toContain(original.current.body);
    }

    // Owner still sees full decrypted subject & body inside NamBox.
    expect(json.view.isPatientClassified).toBe(true);
    expect(json.view.sensitivity).toBe('phi');
    expect(json.view.telemetryExcluded).toBe(true);
    expect(json.view.externalAiAllowed).toBe(false);
    expect(json.view.ownerVisible.subject).toBe('Invoice for November');
    expect(json.view.ownerVisible.body).toBe(original.current.body);
  });

  it('requires explicit confirmation before declassifying a Patient / Classified mail and restores body', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const originalBody = (await api.getRecord('mail-1')).current.body;
    const app = createApp({ records: api });

    await app.request('http://localhost/api/v1/patient/mail-1/toggle', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'idempotency-key': 'gb4-on-2' },
      body: JSON.stringify({ classified: true }),
    });

    const blocked = await app.request('http://localhost/api/v1/patient/mail-1/toggle', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'idempotency-key': 'gb4-off-no-confirm' },
      body: JSON.stringify({ classified: false }),
    });
    expect(blocked.status).toBe(422);

    const allowed = await app.request('http://localhost/api/v1/patient/mail-1/toggle', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'idempotency-key': 'gb4-off-confirm' },
      body: JSON.stringify({ classified: false, confirm_declassify: true }),
    });
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as {
      version: { body: string };
      view: ReturnType<typeof buildOwnerPatientView>;
    };
    expect(body.version.body).toBe(originalBody);
    expect(body.view.sensitivity).toBe('normal');
    expect(body.view.isPatientClassified).toBe(false);
  });

  it('encrypts and decrypts fields_enc/body_enc round-trip with AES-256-GCM and rejects wrong key', () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const enc = encryptPhiEnvelope(
      {
        subject: 'Clinic follow-up',
        body: 'Synthetic clinical note: mild fever for 2 days.',
        sender: 'patient@example.test',
        receivedAt: '2026-12-23T09:00:00Z',
        caseQuestion: null,
      },
      key1,
    );
    expect(enc.body_enc).not.toContain('mild fever');
    const dec = decryptPhiEnvelope(enc, key1);
    expect(dec.subject).toBe('Clinic follow-up');
    expect(dec.body).toContain('mild fever');
    expect(() => decryptPhiEnvelope(enc, key2)).toThrow();
  });

  it('builds anonymous Codebook generic case question and fails closed on HIPAA Safe Harbor residual identifiers', async () => {
    const hipaaResidualSamples: Array<[string, string]> = [
      ['fax', 'Mild fever for 2 days. Fax: +1-555-234-5678 for chest pain report.'],
      ['ssn', 'Persistent cough with fever; SSN 123-45-6789 noted.'],
      ['health_plan', 'Severe headache with nausea; Policy ID: POL-99887766.'],
      ['license', 'Asthma inhaler refill; License No: MCI-445566.'],
      ['vehicle_plate', 'Back pain after driving vehicle KA-01-AB-1234.'],
      ['device_serial', 'Palpitations noted; Serial No: SN-DEV-778899 on pacemaker.'],
      ['ip_address', 'Fever 101 F submitted from 192.0.2.45.'],
      ['biometric', 'Migraine worsening; biometric template: BIO_FP_998122.'],
      ['photo_ref', 'Skin rash worsening; attached full-face photo for review.'],
      ['study_subject_id', 'Diabetes glucose 210 mg/dL; Subject ID: SUBJ-2026-4471.'],
    ];

    for (const [label, body] of hipaaResidualSamples) {
      const result = await buildPatientCaseQuestion({
        body,
        from: { name: 'Rakesh Verma', address: 'patient@example.test' },
        referenceDate: '2026-12-23T09:00:00Z',
      });
      expect(result.ok, `Expected fail-closed block for ${label}`).toBe(false);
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
        deidentifier: { deidentify: async (text) => ({ text }) },
      },
    );
    expect(res.sent).toBe(false);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(blockLog.blocks.length).toBeGreaterThan(0);
  });

  it('enforces single-item explicit confirmation for Delete forever and rejects batches', () => {
    expect(() =>
      validateSingleItemDeleteForever({ mail_ids: ['mail-1', 'mail-2'], explicit_confirm: true }),
    ).toThrow(/never be batched/i);

    expect(() =>
      validateSingleItemDeleteForever({ mail_id: 'mail-1', explicit_confirm: false }),
    ).toThrow(/explicit single-item confirmation/i);

    expect(
      validateSingleItemDeleteForever({ mail_id: 'mail-1', explicit_confirm: true }),
    ).toEqual({ mail_id: 'mail-1' });
  });

  it('buildPatientToggleIntent empties plaintext body and returns phiPlaintext for encryption', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-23T09:00:00Z') });
    const rec = await api.getRecord('mail-1');
    const { intent, phiPlaintext } = buildPatientToggleIntent(rec, { classified: true });
    expect(intent.body).toEqual({ op: 'replace', text: '' });
    expect(phiPlaintext?.body).toBe(rec.current.body);
  });
});
