import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { uuidv7 } from '../db/canonical.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { createPgSemanticSearchSource, HybridSemanticSearchService } from './semanticSearch.js';

describe('Privacy-First Hybrid Semantic Search real Postgres integration (V2-37, Decision 86/96)', () => {
  let db: TestDatabase;
  let tenantId: string;
  let otherTenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    otherTenantId = uuidv7();
    await createTenant(migrateSql, tenantId, 'Synthetic Search Clinic');
    await createTenant(migrateSql, otherTenantId, 'Other Isolated Clinic');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('excludes held: true, held: "patient", patient_classified, is_phi, telemetry_excluded, phi/vault sensitivity, fields_enc, trashed, internal, and other-tenant records in SQL BEFORE IDF/scoring', async () => {
    const appSql = db.as('nambox_app');
    const keyword = 'autoclave calibration invoice';

    const seed = async (
      targetTenant: string,
      kind: string,
      fields: Record<string, import('../db/canonical.js').Json>,
      trashed = false,
      sensitivity?: 'phi' | 'vault',
    ) => {
      const created = await withTenant(appSql, targetTenant, (tx) =>
        createRecord(tx, targetTenant, {
          kind,
          content: {
            fields,
            body: `Synthetic record matching ${keyword} exactly.`,
            attachments: [],
            trashed,
          },
          actor: { id: targetTenant, kind: 'owner' },
          source: 'create',
          action: 'record.create',
        }),
      );
      if (sensitivity) {
        await withTenant(appSql, targetTenant, (tx) =>
          changeRecord(tx, targetTenant, {
            recordId: created.recordId,
            baseVersionId: created.versionId,
            content: {
              fields,
              body: `Synthetic record matching ${keyword} exactly.`,
              attachments: [],
              trashed,
            },
            actor: { id: targetTenant, kind: 'owner' },
            source: 'owner_edit',
            action: 'record.edit',
            encrypted: {
              fieldsEnc: { v: 1, cipher: 'synthetic-ciphertext' },
              bodyEnc: Buffer.from('synthetic-body-cipher', 'utf8'),
              sensitivity,
            },
          }),
        );
      }
      return created.recordId;
    };

    const allowedId = await seed(tenantId, 'capture', {
      title: 'Autoclave Calibration Invoice FY2026-27',
      workspaces: ['Clinic'],
      tags: ['invoice'],
    });

    // All of these MUST be excluded in SQL WHERE BEFORE IDF/scoring:
    await seed(tenantId, 'mail', { title: 'Held Bool', held: true, workspaces: ['Clinic'] });
    await seed(tenantId, 'mail', { title: 'Held Patient Str', held: 'patient', workspaces: ['Clinic'] });
    await seed(tenantId, 'mail', { title: 'Patient Classified', patient_classified: true, workspaces: ['Clinic'] });
    await seed(tenantId, 'mail', { title: 'Is PHI', is_phi: true, workspaces: ['Clinic'] });
    await seed(tenantId, 'mail', { title: 'Telemetry Excluded', telemetry_excluded: true, workspaces: ['Clinic'] });
    await seed(tenantId, 'mail', { title: 'PHI Column', workspaces: ['Clinic'] }, false, 'phi');
    await seed(tenantId, 'mail', { title: 'Vault Column', workspaces: ['Clinic'] }, false, 'vault');
    await seed(tenantId, 'mail', { title: 'Trashed Record', workspaces: ['Clinic'] }, true);
    await seed(tenantId, 'parser_template', { title: 'Internal Template', workspaces: ['Clinic'] });
    await seed(otherTenantId, 'capture', { title: 'Other Tenant Invoice', workspaces: ['Clinic'] });

    const source = createPgSemanticSearchSource(appSql, tenantId);
    // Direct SQL assertion (Finding #12): proves Postgres itself excluded all protected/trashed/internal/other-tenant rows BEFORE JS!
    const directCandidates = await source.loadCandidates({
      workspace: 'clinic', // case-insensitive workspace check (Finding #14)
      maxCandidates: 50,
      queryTokens: ['autoclave', 'calibration', 'invoice'],
    });
    expect(directCandidates).toHaveLength(1);
    expect(directCandidates[0]?.record_id).toBe(allowedId);

    const service = new HybridSemanticSearchService({ source });
    const app = createApp({ semanticSearch: { service } });

    const res = await app.request('/api/v1/search/semantic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ query: keyword, workspace: 'clinic', limit: 20 }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      total_candidates: number;
      results: Array<{ record_id: string; title: string }>;
    };

    // Only the 1 ordinary non-PHI, non-held, same-tenant record entered SQL candidate scoring!
    expect(json.total_candidates).toBe(1);
    expect(json.results).toHaveLength(1);
    expect(json.results[0]?.record_id).toBe(allowedId);
  });

  it('finds an older exact-title record even when more than maxCandidates newer records exist (Finding #6)', async () => {
    const appSql = db.as('nambox_app');
    const oldCreated = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'note',
        content: {
          fields: {
            title: 'Rare Legacy Boiler Certificate 2021',
            workspaces: ['Company'],
            occurred_at: '2021-04-10T00:00:00.000Z',
          },
          body: 'Archived boiler inspection certificate.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantId, kind: 'owner' },
        source: 'create',
        action: 'record.create',
      }),
    );

    // Seed 5 newer unrelated records in the same workspace, then search with maxCandidates: 3
    for (let i = 0; i < 5; i += 1) {
      await withTenant(appSql, tenantId, (tx) =>
        createRecord(tx, tenantId, {
          kind: 'note',
          content: {
            fields: {
              title: `Newer Weekly Update ${i}`,
              workspaces: ['Company'],
              occurred_at: `2026-08-0${i + 1}T00:00:00.000Z`,
            },
            body: 'Routine weekly notes.',
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantId, kind: 'owner' },
          source: 'create',
          action: 'record.create',
        }),
      );
    }

    const service = new HybridSemanticSearchService({
      source: createPgSemanticSearchSource(appSql, tenantId),
      maxCandidates: 3,
    });
    const res = await service.search({ query: 'boiler certificate', workspace: 'company' });
    expect(res.results.some((r) => r.record_id === oldCreated.recordId)).toBe(true);
    expect(res.results[0]?.record_id).toBe(oldCreated.recordId);
  });

  it('prioritizes exact-title older match and includes metadata-only tag/sender matches ahead of partial-token newer records (Item #4)', async () => {
    const appSql = db.as('nambox_app');
    const exactOld = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'note',
        content: {
          fields: {
            title: 'quarterly tds filing',
            workspaces: ['Finance'],
            occurred_at: '2022-01-15T00:00:00.000Z',
          },
          body: 'Old exact-title record.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantId, kind: 'owner' },
        source: 'create',
        action: 'record.create',
      }),
    );

    const metadataOnly = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Routine Check-in',
            sender_name: 'Nambi CA Desk',
            tags: ['zoho-amc-renewal'],
            workspaces: ['Finance'],
            occurred_at: '2022-02-15T00:00:00.000Z',
          },
          body: 'General hello with no matching keywords in body.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantId, kind: 'owner' },
        source: 'create',
        action: 'record.create',
      }),
    );

    // Seed 5 newer partial-token records ("quarterly" only) that would otherwise crowd out maxCandidates: 3
    for (let i = 0; i < 5; i += 1) {
      await withTenant(appSql, tenantId, (tx) =>
        createRecord(tx, tenantId, {
          kind: 'note',
          content: {
            fields: {
              title: `Quarterly Standup Note ${i}`,
              workspaces: ['Finance'],
              occurred_at: `2026-09-0${i + 1}T00:00:00.000Z`,
            },
            body: 'Quarterly team sync.',
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantId, kind: 'owner' },
          source: 'create',
          action: 'record.create',
        }),
      );
    }

    const service = new HybridSemanticSearchService({
      source: createPgSemanticSearchSource(appSql, tenantId),
      maxCandidates: 3,
    });

    const exactRes = await service.search({ query: 'quarterly tds filing', workspace: 'Finance' });
    expect(exactRes.results[0]?.record_id).toBe(exactOld.recordId);

    const metaRes = await service.search({ query: 'zoho-amc-renewal', workspace: 'Finance' });
    expect(metaRes.results[0]?.record_id).toBe(metadataOnly.recordId);
  });
});
