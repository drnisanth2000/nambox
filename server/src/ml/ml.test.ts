import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  ML_WEIGHTS_KIND,
  ModelWeightsStore,
  PHI_CLINICAL_DOMAIN,
  StructuralClassifier,
  assertAllowlistedFeatures,
  auditModelWeightsSnapshot,
  extractSenderDomain,
  extractStructuralFeatures,
  toFeatureTokens,
} from './index.js';

describe('ml: structural-only feature extractor & Local ML (V2-12, V2-38)', () => {
  it('extracts strictly allowlisted structural features and NEVER stores raw subject words or body text', () => {
    const features = extractStructuralFeatures({
      sender: 'Billing Desk <accounts@vendor-supplies.example.test>',
      subject: 'Re: Invoice INV-4021 for ₹12,500 Aarav Mehta SecretTokenXYZ',
      hasPdf: true,
      dept: 'Finance',
      phi: false,
    });
    assertAllowlistedFeatures(features);
    expect(features).toEqual({
      sender_domain: 'vendor-supplies.example.test',
      has_pdf: true,
      dept: 'finance',
      subject_shape: {
        has_digits: true,
        length_bucket: 'medium',
        has_re_prefix: true,
        has_fwd_prefix: false,
        has_currency: true,
        has_invoice_token_shape: true,
      },
    });
    const tokens = toFeatureTokens(features);
    const joined = tokens.join(' ');
    expect(joined).not.toMatch(/aarav|mehta|secrettokenxyz|invoice|accounts@|4021|12,500/i);
  });

  it('buckets clinical, specialty, and private sender domains to phi_clinical_domain on phi=true', () => {
    expect(extractSenderDomain('desk@city-oncology.example.test', true)).toBe(PHI_CLINICAL_DOMAIN);
    expect(extractSenderDomain('lab@sunrise-diagnostics.org', true)).toBe(PHI_CLINICAL_DOMAIN);
    expect(extractSenderDomain('care@hope-ivf.in', true)).toBe(PHI_CLINICAL_DOMAIN);
    expect(extractSenderDomain('info@mindful-psychiatry.clinic', true)).toBe(PHI_CLINICAL_DOMAIN);
    expect(extractSenderDomain('records@apex-hospital.test', true)).toBe(PHI_CLINICAL_DOMAIN);
    expect(extractSenderDomain('desk@private-office.example.test', true)).toBe(PHI_CLINICAL_DOMAIN);
    // Generic public providers remain allowed.
    expect(extractSenderDomain('patient@gmail.com', true)).toBe('gmail.com');
    expect(extractSenderDomain('sender@example.test', true)).toBe('example.test');
  });

  it('trains and predicts purely on structural tokens with zero PHI text inside serialized weights', () => {
    const clf = new StructuralClassifier({ maxVocabSize: 128 });
    for (let i = 0; i < 6; i += 1) {
      clf.train(
        extractStructuralFeatures({
          sender: `patient${i}@apex-oncology-hospital.example.test`,
          subject: `Urgent biopsy report for PatientName${i} MRN-9988${i}`,
          hasPdf: true,
          dept: 'clinic',
          phi: true,
        }),
        { tags: ['Clinic'], action: 'keep' },
      );
    }
    for (let i = 0; i < 6; i += 1) {
      clf.train(
        extractStructuralFeatures({
          sender: `billing${i}@stationery.example.test`,
          subject: `Invoice INV-10${i} Rs 4,500`,
          hasPdf: true,
          dept: 'company',
          phi: false,
        }),
        { tags: ['Company'], action: 'archive' },
      );
    }

    const snap = clf.toSnapshot();
    const audit = auditModelWeightsSnapshot(snap);
    expect(audit.ok).toBe(true);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toMatch(/oncology|hospital|biopsy|patientname|mrn|9988|invoice|billing0|@/i);
    expect(serialized).toContain(`domain:${PHI_CLINICAL_DOMAIN}`);

    const predPhi = clf.predict(
      extractStructuralFeatures({
        sender: 'nurse@fertility-care.org',
        subject: 'Follow-up scan 123',
        hasPdf: true,
        dept: 'clinic',
        phi: true,
      }),
    );
    expect(predPhi).not.toBeNull();
    expect(predPhi?.choice).toEqual({ tags: ['clinic'], action: 'keep' });
    expect(predPhi!.confidence).toBeGreaterThan(0.5);
  });

  it('rejects disallowed keys or raw text passed directly to train()', () => {
    const clf = new StructuralClassifier();
    expect(() =>
      clf.train(
        {
          sender_domain: 'example.test',
          has_pdf: false,
          dept: 'company',
          subject_shape: {
            has_digits: false,
            length_bucket: 'short',
            has_re_prefix: false,
            has_fwd_prefix: false,
            has_currency: false,
            has_invoice_token_shape: false,
          },
          body: 'should be rejected',
        } as unknown as Parameters<StructuralClassifier['train']>[0],
        { tags: ['Company'], action: 'keep' },
      ),
    ).toThrow(TypeError);
  });

  it('enforces bounded vocabulary with deterministic eviction', () => {
    const clf = new StructuralClassifier({ maxVocabSize: 12 });
    for (let i = 0; i < 20; i += 1) {
      clf.train(
        extractStructuralFeatures({
          sender: `u@d${i}.example.test`,
          subject: 'Hi',
          hasPdf: false,
          dept: 'company',
          phi: false,
        }),
        { tags: ['Company'], action: 'keep' },
      );
    }
    expect(clf.vocabSize).toBeLessThanOrEqual(12);
    const snap = clf.toSnapshot();
    const restored = StructuralClassifier.fromSnapshot(snap);
    expect(restored.vocabSize).toBe(clf.vocabSize);
    expect(restored.exampleCount).toBe(20);
  });

  it('caps oversized domains, allowlists dept, strips PII tags from class labels, and rejects invalid snapshot numbers', () => {
    const hugeDomain = `${'a'.repeat(55)}.${'b'.repeat(55)}.${'c'.repeat(55)}.example.test`;
    expect(extractSenderDomain(`u@${hugeDomain}`, false)).toBe('long_domain');
    expect(extractSenderDomain(`u@${hugeDomain}`, true)).toBe(PHI_CLINICAL_DOMAIN);

    const features = extractStructuralFeatures({
      sender: 'desk@vendor.example.test',
      subject: 'Note',
      hasPdf: false,
      dept: 'Patient_Ward_42_Custom',
      phi: true,
    });
    expect(features.dept).toBe('other');

    const c = new StructuralClassifier({ maxClasses: 4, allowedTags: ['company', 'finance'] });
    c.train(features, {
      tags: ['company', '234567890123', 'patient@example.test', 'Aarav Mehta', 'abcpk1234f', 'unlisted'],
      action: 'archive',
    });
    const serialized = JSON.stringify(c.toSnapshot());
    expect(serialized).not.toMatch(/234567890123|patient@example\.test|aarav|mehta|abcpk1234f|unlisted/i);
    expect(serialized).toContain('company');

    const badSnap = c.toSnapshot();
    badSnap.class_counts['["archive",["234567890123"]]'] = 1;
    expect(auditModelWeightsSnapshot(badSnap).ok).toBe(false);
    expect(() => StructuralClassifier.fromSnapshot(badSnap)).toThrow();
  });
});

describe('ml: ModelWeightsStore canonical records persistence', () => {
  let db: TestDatabase;
  let app: Sql;
  let tenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    app = db.as('nambox_app');
    tenantId = '0190e000-0000-7000-8000-00000006b001';
    await createTenant(db.as('nambox_migrate'), tenantId, 'ML Store Tenant');
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('saves and reloads validated structural weights in records/record_versions with audit trail', async () => {
    const store = new ModelWeightsStore({ sql: app, tenantId, modelKey: 'test_nb' });
    const clf = new StructuralClassifier({ maxVocabSize: 64 });
    clf.train(
      extractStructuralFeatures({
        sender: 'desk@vendor.example.test',
        subject: 'INV-9001 ₹500',
        hasPdf: true,
        dept: 'company',
        phi: false,
      }),
      { tags: ['Company'], action: 'archive' },
    );

    const saved1 = await store.save(clf);
    clf.train(
      extractStructuralFeatures({
        sender: 'care@example-clinic.org',
        subject: 'Report',
        hasPdf: true,
        dept: 'clinic',
        phi: true,
      }),
      { tags: ['Clinic'], action: 'keep' },
    );
    const saved2 = await store.save(clf);
    expect(saved2.recordId).toBe(saved1.recordId);
    expect(saved2.versionId).not.toBe(saved1.versionId);

    const loaded = await store.load();
    expect(loaded.classifier.exampleCount).toBe(2);

    const rows = await withTenant(app, tenantId, async (tx) => tx<{ kind: string; action: string }[]>`
      SELECT r.kind, a.action
      FROM records r
      JOIN audit_events a ON a.record_id = r.id
      WHERE r.kind = ${ML_WEIGHTS_KIND}
      ORDER BY a.seq ASC`);
    expect(rows.map((r) => r.action)).toEqual(['ml.weights_created', 'ml.weights_updated']);

    // Round-trip save() -> load({ allowedTags }) preserves allowlist across restart and drops 'aarav_mehta'.
    const restrictedStore = new ModelWeightsStore({ sql: app, tenantId, modelKey: 'restricted_nb' });
    const allowed = ['company', 'finance'];
    const rClf = new StructuralClassifier({ allowedTags: allowed });
    rClf.train(
      extractStructuralFeatures({ sender: 'a@vendor.example.test', subject: 'Hi', hasPdf: false, dept: 'company', phi: false }),
      { tags: ['company', 'aarav_mehta'], action: 'archive' },
    );
    await restrictedStore.save(rClf);
    const reloaded = await restrictedStore.load({ allowedTags: allowed });
    reloaded.classifier.train(
      extractStructuralFeatures({ sender: 'b@vendor.example.test', subject: 'Hi', hasPdf: false, dept: 'company', phi: false }),
      { tags: ['aarav_mehta'], action: 'keep' },
    );
    expect(JSON.stringify(reloaded.classifier.toSnapshot())).not.toContain('aarav_mehta');

    // Tampered snapshot containing 'aarav_mehta' must be rejected when loaded with allowedTags.
    const tampered = rClf.toSnapshot();
    tampered.class_counts['["keep",["aarav_mehta"]]'] = 1;
    expect(() => StructuralClassifier.fromSnapshot(tampered, { allowedTags: allowed })).toThrow();

    // Empty allowedTags fails closed (denies all tags in class labels).
    const denyAll = new StructuralClassifier({ allowedTags: [] });
    denyAll.train(
      extractStructuralFeatures({ sender: 'c@vendor.example.test', subject: 'Hi', hasPdf: false, dept: 'company', phi: false }),
      { tags: ['company'], action: 'keep' },
    );
    expect(Object.keys(denyAll.toSnapshot().class_counts)).toEqual(['["keep",[]]']);

    // Oversized class key (>512 chars) is rejected before mutating counts so model stays savable.
    const bigClf = new StructuralClassifier();
    const longTags = Array.from({ length: 16 }, (_, i) => `workspace_tag_${String(i).padStart(2, '0')}_${'a'.repeat(15)}`);
    expect(() =>
      bigClf.train(
        extractStructuralFeatures({ sender: 'c@vendor.example.test', subject: 'Hi', hasPdf: false, dept: 'company', phi: false }),
        { tags: longTags, action: 'keep' },
      ),
    ).toThrow(RangeError);
    expect(bigClf.exampleCount).toBe(0);
    expect(() => bigClf.toSnapshot()).not.toThrow();
  });
});
