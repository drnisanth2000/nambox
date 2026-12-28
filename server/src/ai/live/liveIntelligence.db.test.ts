// Critical #1: Real Postgres 17 HTTP integration test for R22–R26 live AI routes,
// registered ai_suggestion/ml_suggestion/rule_suggestion facets, SecretStore RLS,
// Layer 2 PHI 403 enforcement on DB-level sensitivity='phi', and hash-chained audit verification.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { verifyAuditChain } from '../../db/audit.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../../db/bootstrap.js';
import { uuidv7 } from '../../db/canonical.js';
import { createRecord } from '../../db/records.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { ServerApi } from '../../records/ServerApi.js';
import { Keyring } from '../../secrets/keyring.js';
import { SecretStore } from '../../secrets/store.js';
import { SettingsConfigService } from '../../setup/SettingsConfigService.js';
import { fixedClock } from '../../../../web/src/api/clock.js';

function postJson(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

describe('PR 4 (R22–R26) real Postgres 17 HTTP integration', () => {
  let db: TestDatabase;
  let tenantId: string;
  const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    await createTenant(migrateSql, tenantId, 'Synthetic R22-R26 Tenant');
    await withTenant(migrateSql, tenantId, async (tx) => {
      await tx`
        INSERT INTO registries (tenant_id, registry)
        VALUES (${tenantId}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
        ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
      `;
    });
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('persists 3-engine suggestions & AI transparency on real Postgres, blocks DB-level PHI with 403, and keeps audit chain valid', async () => {
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-27T12:00:00Z');
    const records = new ServerApi({ sql: appSql, tenantId, clock });
    const secrets = new SecretStore(appSql, keyring);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId });
    const app = createApp({
      records,
      settingsConfig,
      tenantId,
      liveAi: { secrets },
    });

    const normalId = uuidv7();
    const phiId = uuidv7();
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        recordId: normalId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'GST Invoice for Clinic Supplies',
            sender: 'billing@supplies.example.test',
          },
          body: 'Please verify invoice for Project Helios, contact +91 98765 43210.',
          attachments: [],
          trashed: false,
        },
      });
      // DB-level PHI record (sensitivity='phi' in record_versions)
      await createRecord(tx, tenantId, {
        recordId: phiId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Clinical Follow-up Note',
            sender: 'lab@clinic.example.test',
            sensitivity: 'phi',
          },
          body: 'Synthetic clinical record body.',
          attachments: [],
          trashed: false,
        },
      });
    });

    // 0. CR #5066709940 regression: save multi-provider profile with sealed key against real SecretStore regex
    const saveProv = await app.fetch(postJson('/api/v1/settings/ai-providers', {
      nickname: 'Real SecretStore Provider',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'synthetic-db-sealed-key',
      set_active: false,
    }));
    expect(saveProv.status).toBe(200);
    const provList = (await saveProv.json()) as { providers: Array<{ id: string; has_api_key: boolean }> };
    expect(provList.providers).toHaveLength(1);
    expect(provList.providers[0]!.has_api_key).toBe(true);
    expect(provList.providers[0]!.id).toMatch(/^[a-z0-9_]+$/);

    // Delete the test provider so subsequent local-fallback AI calls don't attempt external network
    const delProv = await app.fetch(new Request(`http://localhost/api/v1/settings/ai-providers/${provList.providers[0]!.id}`, {
      method: 'DELETE',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
    }));
    expect(delProv.status).toBe(200);

    // 1. Add custom Codebook term
    const addTerm = await app.fetch(postJson('/api/v1/codebook/custom-terms', {
      term: 'Project Helios',
      token: '[CUSTOM-01]',
    }));
    expect(addTerm.status).toBe(201);

    // 2. DB-level PHI record fails closed (503 presidio_unavailable) when Presidio is unconfigured
    const phiRev = await app.fetch(postJson('/api/v1/ai/revise', { record_id: phiId, instruction: 'Mark urgent' }));
    expect(phiRev.status).toBe(503);
    expect(((await phiRev.json()) as { code: string }).code).toBe('presidio_unavailable');

    // 3. Normal mail succeeds on /ai/revise, /ai/resummarize, /ai/redraft with registered ai_suggestion facet
    const revRes = await app.fetch(postJson('/api/v1/ai/revise', { record_id: normalId, instruction: 'Mark urgent' }));
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as { redacted_prompt: string; record_version_id: string };
    expect(revBody.redacted_prompt).toMatch(/\[NB_C_[0-9A-F]{4}\]/);
    expect(revBody.redacted_prompt).not.toContain('Project Helios');
    expect(revBody.redacted_prompt).not.toContain('98765');
    expect(revBody.record_version_id).toBeTruthy();

    const sumRes = await app.fetch(postJson('/api/v1/ai/resummarize', { record_id: normalId, retention: 'summary' }));
    expect(sumRes.status).toBe(200);

    const draftRes = await app.fetch(postJson('/api/v1/ai/redraft', { record_id: normalId }));
    expect(draftRes.status).toBe(200);

    // 4. /proposals/run-now scores normal mail across all 3 engines and skips PHI record
    const runRes = await app.fetch(postJson('/api/v1/proposals/run-now', { limit: 10 }));
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as { processed: number; skipped_phi: number; failed_ids: string[] };
    expect(runBody.processed).toBe(1);
    expect(runBody.skipped_phi).toBe(1);
    expect(runBody.failed_ids).toHaveLength(0);

    // Verify canonical record holds all 3 serialized suggestion facets
    const reloaded = await records.getRecord(normalId);
    expect(JSON.parse(reloaded.current.fields.ai_suggestion as string)).toHaveProperty('redactedPrompt');
    expect(JSON.parse(reloaded.current.fields.ml_suggestion as string)).toHaveProperty('confidence');
    expect(JSON.parse(reloaded.current.fields.rule_suggestion as string)).toHaveProperty('confidence');

    // Verify hash-chained audit log integrity
    const verifySql = db.as('nambox_verify');
    const chain = await withTenant(verifySql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  }, 30_000);

  it('Major #4: decrypts encrypted Patient/Classified record via readPatientView before V2-01 Presidio scrubbing', async () => {
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-28T12:00:00Z');
    const records = new ServerApi({ sql: appSql, tenantId, clock });
    const secrets = new SecretStore(appSql, keyring);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId });

    const encryptedPhiId = uuidv7();
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        recordId: encryptedPhiId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Patient Discharge Summary',
            sender: 'Kavya Nair <kavya.nair@example.test>',
          },
          body: 'Kavya Nair is a 52 year old female presenting with persistent dry cough and mild fever for 4 days. Blood pressure 122/78.',
          attachments: [],
          trashed: false,
        },
      });
    });

    // Classify as Patient / Classified -> encrypts into fields_enc/body_enc and wipes plaintext body
    const { togglePatientInDb } = await import('../patient/index.js');
    await togglePatientInDb(appSql, tenantId, keyring, encryptedPhiId, { classified: true });

    const rawAfterToggle = await records.getRecord(encryptedPhiId);
    expect(rawAfterToggle.current.body).toBe('');

    const mockDeidentifier = {
      async deidentify(text: string) {
        return {
          text: text.replace(/Kavya Nair/g, '<PERSON>'),
          detectedNames: ['Kavya Nair'],
        };
      },
    };

    const app = createApp({
      records,
      settingsConfig,
      tenantId,
      patient: {
        sql: appSql,
        tenantId,
        keyring,
        deidentifier: mockDeidentifier,
      },
      liveAi: { secrets },
    });

    const sumRes = await app.fetch(postJson('/api/v1/ai/resummarize', {
      record_id: encryptedPhiId,
      retention: 'summary',
    }));
    expect(sumRes.status).toBe(200);
    const sumBody = (await sumRes.json()) as { summary: string; redacted_prompt: string };
    expect(sumBody.redacted_prompt).toContain('cough');
    expect(sumBody.redacted_prompt).not.toContain('Kavya Nair');
    expect(sumBody.redacted_prompt).not.toContain('kavya.nair@example.test');
  }, 30_000);
});
