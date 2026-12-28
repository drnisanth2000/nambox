// Round-3 (R3-04, D1, D2, C5) real Postgres 17 tests for canonical TaxonomyService,
// SecretStore lazy migration, immutable IDs on rename, addTaxonomyItem idempotency,
// centralized INTERNAL_RECORD_KINDS exclusion, and startup ensureRegistryFacets().
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedClock } from '../../../web/src/api/clock.js';
import type { Registry } from '../../../web/src/api/contract.js';
import { verifyAuditChain } from '../db/audit.js';
import { ensureRegistryFacets } from '../db/bootstrap.js';
import { uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { INTERNAL_RECORD_KINDS, INTERNAL_RECORD_KINDS_LIST, isInternalRecordKind } from '../records/internalKinds.js';
import { ServerApi } from '../records/ServerApi.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import { ViewsService } from '../views/service.js';
import { TAXONOMY_CONFIG_SECRET_KEY } from './SettingsConfigService.js';
import { SetupService } from './SetupService.js';
import { TAXONOMY_CONFIG_KIND, TaxonomyService } from './TaxonomyService.js';

describe('Canonical TaxonomyService, INTERNAL_RECORD_KINDS & ensureRegistryFacets', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await startTestDatabase();
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('exports all locked INTERNAL_RECORD_KINDS and excludes them from ServerApi & ViewsService', async () => {
    for (const kind of [
      'taxonomy_config',
      'topic_context_card',
      'person_context_card',
      'decode_mismatch',
      'ai_budget_state',
      'mail_sync',
      'study_entry',
      'workspace_context_card',
      'ml_model_weights',
    ]) {
      expect(INTERNAL_RECORD_KINDS_LIST).toContain(kind);
      expect(INTERNAL_RECORD_KINDS.has(kind)).toBe(true);
      expect(isInternalRecordKind(kind)).toBe(true);
    }
    expect(isInternalRecordKind('mail')).toBe(false);
    expect(isInternalRecordKind('note')).toBe(false);
    expect(isInternalRecordKind('deal')).toBe(false);

    const tenantId = uuidv7();
    await createTenant(db.as('nambox_migrate'), tenantId, 'Synthetic Internal Kinds Tenant');
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-28T10:00:00Z');
    const recordsApi = new ServerApi({ sql: appSql, tenantId, clock });
    const viewsService = new ViewsService({ sql: appSql, tenantId, clock });

    const taxonomyService = new TaxonomyService({ sql: appSql, tenantId });
    const seeded = await taxonomyService.getTaxonomyConfig();
    expect(seeded.workspaces.map((w) => w.name)).toEqual(['Clinic', 'Home & Bills', 'Education', 'Personal']);

    // Also seed a topic_context_card with completed_at to verify ViewsService.getLifeMapHistory excludes it
    const topicId = uuidv7();
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        recordId: topicId,
        kind: 'topic_context_card',
        actor: { id: tenantId, kind: 'owner' },
        source: 'system',
        action: 'context.create',
        content: {
          fields: {
            title: 'Internal Topic Card',
            completed_at: '2026-12-28T09:00:00Z',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
      });
    });

    // Verify taxonomy_config record exists in Postgres records table
    const [rawRow] = await withTenant(appSql, tenantId, (tx) => tx<{ id: string }[]>`
      SELECT id FROM records WHERE kind = ${TAXONOMY_CONFIG_KIND}
    `);
    expect(rawRow?.id).toBeTruthy();

    // ServerApi must hide taxonomy_config and topic_context_card everywhere
    const slim = await recordsApi.queryRecordsSlim({ limit: 50 });
    expect(slim.items).toHaveLength(0);
    expect(slim.total_count).toBe(0);

    await expect(recordsApi.getRecord(rawRow!.id)).rejects.toMatchObject({ status: 404 });
    await expect(recordsApi.getRecord(topicId)).rejects.toMatchObject({ status: 404 });

    // ViewsService.getLifeMapHistory must also exclude internal kinds
    const history = await viewsService.getLifeMapHistory({ limit: 50 });
    expect(history.items).toHaveLength(0);
    expect(history.total_count).toBe(0);
  }, 30_000);

  it('lazily migrates legacy SecretStore taxonomy + SetupService workspaces, preserves immutable IDs on rename, and handles idempotent addTaxonomyItem', async () => {
    const tenantId = uuidv7();
    await createTenant(db.as('nambox_migrate'), tenantId, 'Synthetic Taxonomy Migration Tenant');
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-28T11:00:00Z');
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);

    // Seed legacy SecretStore taxonomy_config
    await secrets.put(
      tenantId,
      TAXONOMY_CONFIG_SECRET_KEY,
      JSON.stringify({
        workspaces: [
          { id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false },
          { id: 'ws-personal', name: 'Personal', color: '#DFF3E9', archived: false },
        ],
        tags: [{ id: 'tag-tax', name: 'Tax', color: '#FAE7E7', archived: false }],
        nb_labels: [{ id: 'lbl-reply', name: 'Needs reply', color: '#E8F0FE', archived: false }],
      }),
      { id: tenantId, kind: 'owner' },
    );

    // Seed an extra workspace in SetupService to verify one-time merge
    const setupService = new SetupService({ sql: appSql, tenantId, clock });
    await setupService.submitSetup(
      {
        workspaces: [
          { name: 'Clinic', addresses: ['clinic@example.test'] },
          { name: 'Research Lab', addresses: ['lab@example.test'] },
        ],
        pdf_folders: [{ path: '/Users/demo/NamBox-PDFs', keep_years: 2 }],
      },
      'tax-test-setup-1',
    );

    const taxonomyService = new TaxonomyService({ sql: appSql, tenantId, secrets });

    // First read triggers lazy migration from SecretStore + merges SetupService workspace
    const migrated = await taxonomyService.getTaxonomyConfig();
    expect(migrated.workspaces.map((w) => w.name)).toEqual(['Clinic', 'Personal', 'Research Lab']);
    expect(migrated.workspaces[0]?.id).toBe('ws-clinic');
    expect(migrated.tags.map((t) => t.name)).toEqual(['Tax']);

    // D2 + Qodo #1: Renaming a workspace preserves its immutable ID verbatim AND records previous name in aliases
    const renamed = await taxonomyService.saveTaxonomyConfig({
      workspaces: [
        { id: 'ws-clinic', name: 'Clinic & OPD', color: '#E8F0FE', archived: false },
        { id: 'ws-personal', name: 'Personal', color: '#DFF3E9', archived: false },
      ],
      tags: migrated.tags,
      nb_labels: migrated.nb_labels,
    });
    expect(renamed.workspaces[0]?.id).toBe('ws-clinic');
    expect(renamed.workspaces[0]?.name).toBe('Clinic & OPD');
    expect(renamed.workspaces[0]?.aliases).toEqual(['Clinic']);

    // addTaxonomyItem: appends new item cleanly
    const added = await taxonomyService.addTaxonomyItem('nb_labels', 'Follow Up', '#FDEFD0');
    expect(added.created).toBe(true);
    expect(added.item.id).toBe('lbl-follow-up');
    expect(added.item.name).toBe('Follow Up');
    expect(added.item.color).toBe('#FDEFD0');
    expect(added.taxonomy.nb_labels.some((l) => l.id === 'lbl-follow-up')).toBe(true);

    // addTaxonomyItem: case-insensitive duplicate returns existing item with created: false
    const dup = await taxonomyService.addTaxonomyItem('nb_labels', '  follow up  ');
    expect(dup.created).toBe(false);
    expect(dup.item.id).toBe('lbl-follow-up');
    expect(dup.taxonomy.nb_labels.filter((l) => l.id === 'lbl-follow-up')).toHaveLength(1);

    // Major #1 regression: archiving an item and re-adding the same name unarchives it in-place preserving immutable ID
    await taxonomyService.saveTaxonomyConfig({
      ...dup.taxonomy,
      nb_labels: dup.taxonomy.nb_labels.map((l) =>
        l.id === 'lbl-follow-up' ? { ...l, archived: true } : l,
      ),
    });
    const readded = await taxonomyService.addTaxonomyItem('nb_labels', 'Follow Up', '#DFF3E9');
    expect(readded.created).toBe(true);
    expect(readded.item.id).toBe('lbl-follow-up');
    expect(readded.item.archived).toBe(false);
    expect(readded.item.color).toBe('#DFF3E9');
    const afterReadd = await taxonomyService.getTaxonomyConfig();
    const followUps = afterReadd.nb_labels.filter((l) => l.name.toLowerCase() === 'follow up');
    expect(followUps).toHaveLength(1);
    expect(followUps[0]).toMatchObject({ id: 'lbl-follow-up', archived: false, color: '#DFF3E9' });

    // Rejects invalid / overly long label
    await expect(taxonomyService.addTaxonomyItem('tags', '   ')).rejects.toMatchObject({ status: 422 });
    await expect(taxonomyService.addTaxonomyItem('tags', 'x'.repeat(61))).rejects.toMatchObject({ status: 422 });

    // Verify immutable record_versions history & hash-chained audit integrity
    const versions = await withTenant(appSql, tenantId, (tx) => tx<{ seq: number }[]>`
      SELECT v.seq
        FROM records r
        JOIN record_versions v ON v.record_id = r.id
       WHERE r.kind = ${TAXONOMY_CONFIG_KIND}
       ORDER BY v.seq ASC
    `);
    expect(versions.map((v) => v.seq)).toEqual([1, 2, 3, 4, 5]);

    const chain = await withTenant(db.as('nambox_verify'), tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  }, 30_000);

  it('syncs active workspaces to registries.workspace_tags options (Qodo #3) and merges late SetupService workspaces (Qodo #2)', async () => {
    const tenantId = uuidv7();
    const migrateSql = db.as('nambox_migrate');
    await createTenant(migrateSql, tenantId, 'Synthetic Registry Sync Qodo Tenant');
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-28T13:00:00Z');

    // Seed initial registry with workspace_tags facet
    await withTenant(migrateSql, tenantId, (tx) => tx`
      INSERT INTO registries (tenant_id, registry)
      VALUES (${tenantId}, ${JSON.stringify({
        kinds: [{ key: 'mail', label: 'Mail' }],
        facets: [{
          key: 'workspace_tags',
          label: 'Workspaces',
          type: 'multi_select',
          cardinality: 'many',
          required: false,
          sensitivity: 'normal',
          applies_to: ['mail'],
          origin: 'core',
          retired_at: null,
          options: [],
        }],
        packs: [],
      })}::text::jsonb)
      ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
    `);

    const taxonomyService = new TaxonomyService({ sql: appSql, tenantId });
    const initial = await taxonomyService.getTaxonomyConfig();

    // Archive Home & Bills, rename Clinic -> Practice, and save
    await taxonomyService.saveTaxonomyConfig({
      ...initial,
      workspaces: initial.workspaces.map((w) => {
        if (w.id === 'ws-clinic') return { ...w, name: 'Practice' };
        if (w.id === 'ws-home-bills') return { ...w, archived: true };
        return w;
      }),
    });

    const readWsOptions = async () => {
      const [row] = await withTenant(appSql, tenantId, (tx) => tx<{ registry: Registry }[]>`
        SELECT registry FROM registries WHERE tenant_id = ${tenantId}
      `);
      return row!.registry.facets.find((f) => f.key === 'workspace_tags')?.options?.map((o) => o.key) ?? [];
    };

    // Qodo #3 + CR Major #1: archived Home & Bills is excluded, while active names + historical
    // rename alias ('Clinic') are preserved in registries workspace_tags options so existing mail stays valid.
    expect(await readWsOptions()).toEqual(['Practice', 'Education', 'Personal', 'Clinic']);

    // Adding a workspace via addTaxonomyItem also updates registries workspace_tags options
    await taxonomyService.addTaxonomyItem('workspaces', 'Studio');
    expect(await readWsOptions()).toEqual(['Practice', 'Education', 'Personal', 'Studio', 'Clinic']);

    // Qodo #2: Late SetupService submitSetup merges new setup workspace into TaxonomyService & registry
    const setupService = new SetupService({ sql: appSql, tenantId, clock });
    const setupState = await setupService.submitSetup(
      {
        workspaces: [
          { name: 'Practice', addresses: ['practice@example.test'] },
          { name: 'Diagnostics', addresses: ['diag@example.test'] },
        ],
        pdf_folders: [{ path: '/Users/demo/NamBox-PDFs', keep_years: 2 }],
      },
      'qodo-2-setup-sync-1',
    );
    await taxonomyService.syncSetupWorkspaces(setupState.workspaces.map((w) => w.name));
    const afterSetup = await taxonomyService.getTaxonomyConfig();
    expect(afterSetup.workspaces.some((w) => w.name === 'Diagnostics' && !w.archived)).toBe(true);
    expect(await readWsOptions()).toContain('Diagnostics');

    // CR Major #2: submitSetup with a subset of ALREADY-existing workspaces overwrites registries.workspace_tags
    // to just ['Practice']; syncSetupWorkspaces must reconcile registries even when taxonomy itself is unchanged!
    const subsetState = await setupService.submitSetup(
      {
        workspaces: [{ name: 'Practice', addresses: ['practice@example.test'] }],
        pdf_folders: [{ path: '/Users/demo/NamBox-PDFs', keep_years: 2 }],
      },
      'cr-major-2-subset-setup-1',
    );
    expect(await readWsOptions()).toEqual(['Practice']);
    await taxonomyService.syncSetupWorkspaces(subsetState.workspaces.map((w) => w.name));
    expect(await readWsOptions()).toEqual(['Practice', 'Education', 'Personal', 'Studio', 'Diagnostics', 'Clinic']);

    // CR Minor #3: creating a new active workspace named 'Clinic' strips 'Clinic' from ws-clinic's historical aliases
    const withNewClinic = await taxonomyService.saveTaxonomyConfig({
      ...afterSetup,
      workspaces: [
        ...afterSetup.workspaces,
        { name: 'Clinic', color: '#E0F2FE', archived: false },
      ],
    });
    const practiceWs = withNewClinic.workspaces.find((w) => w.id === 'ws-clinic');
    expect(practiceWs?.aliases).toBeUndefined();
  }, 30_000);

  it('ensureRegistryFacets idempotently merges Round-3 kinds & facets into an existing tenant registry', async () => {
    const tenantId = uuidv7();
    const migrateSql = db.as('nambox_migrate');
    await createTenant(migrateSql, tenantId, 'Synthetic Registry Sync Tenant');

    const legacyRegistry: Registry = {
      kinds: [{ key: 'mail', label: 'Mail' }],
      facets: [
        {
          key: 'inbox_state',
          label: 'Inbox State',
          type: 'text',
          cardinality: 'one',
          required: false,
          sensitivity: 'normal',
          applies_to: ['note'],
          origin: 'core',
          retired_at: null,
        },
      ],
      packs: [],
    };
    await withTenant(migrateSql, tenantId, (tx) => tx`
      INSERT INTO registries (tenant_id, registry)
      VALUES (${tenantId}, ${JSON.stringify(legacyRegistry)}::text::jsonb)
      ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
    `);

    const appSql = db.as('nambox_app');
    const firstRun = await ensureRegistryFacets(appSql, tenantId);
    expect(firstRun).toBe(true);

    const secondRun = await ensureRegistryFacets(appSql, tenantId);
    expect(secondRun).toBe(false);

    const [row] = await withTenant(appSql, tenantId, (tx) => tx<{ registry: Registry }[]>`
      SELECT registry FROM registries WHERE tenant_id = ${tenantId}
    `);
    const reg = row!.registry;
    expect(reg.kinds.map((k) => k.key)).toEqual(
      expect.arrayContaining(['mail', 'note', 'deal', 'calendar_event', 'person_context_card', 'topic_context_card', 'story']),
    );
    expect(reg.facets.find((f) => f.key === 'inbox_state')?.applies_to).toEqual(
      expect.arrayContaining(['mail', 'note']),
    );
    expect(reg.facets.find((f) => f.key === 'snoozed_until')?.applies_to).toContain('mail');
    expect(reg.facets.find((f) => f.key === 'nb_labels')?.applies_to).toEqual(
      expect.arrayContaining(['mail', 'note', 'deal']),
    );
    expect(reg.facets.find((f) => f.key === 'email_labels')?.applies_to).toContain('mail');
    expect(reg.facets.find((f) => f.key === 'event_start_at')?.applies_to).toContain('calendar_event');
    expect(reg.facets.find((f) => f.key === 'story_status')?.applies_to).toContain('story');
    expect(reg.facets.find((f) => f.key === 'reference_no')?.applies_to).toEqual(
      expect.arrayContaining(['mail', 'story']),
    );
  }, 30_000);

  it('reserves existing IDs regardless of array order and propagates transient SecretStore read errors during migration', async () => {
    const tenantId = uuidv7();
    await createTenant(db.as('nambox_migrate'), tenantId, 'Synthetic CR Major Tenant');
    const appSql = db.as('nambox_app');

    // CR Major #2: transient SecretStore error must propagate without writing defaults
    let secretCalls = 0;
    const flakySecrets = {
      async get(): Promise<string | null> {
        secretCalls += 1;
        if (secretCalls === 1) {
          throw new Error('transient secret store outage');
        }
        return JSON.stringify({
          workspaces: [
            { id: 'ws-clinic', name: 'Medical', color: '#E8F0FE', archived: false },
          ],
          tags: [],
          nb_labels: [],
        });
      },
    };

    const taxonomyService = new TaxonomyService({ sql: appSql, tenantId, secrets: flakySecrets });
    await expect(taxonomyService.getTaxonomyConfig()).rejects.toThrow('transient secret store outage');

    // Confirm NO default taxonomy_config record was written on transient failure
    const rowsAfterErr = await withTenant(appSql, tenantId, (tx) => tx<{ id: string }[]>`
      SELECT id FROM records WHERE kind = ${TAXONOMY_CONFIG_KIND}
    `);
    expect(rowsAfterErr).toHaveLength(0);

    // Retry succeeds and recovers legacy taxonomy from SecretStore
    const recovered = await taxonomyService.getTaxonomyConfig();
    expect(recovered.workspaces).toEqual([
      { id: 'ws-clinic', name: 'Medical', color: '#E8F0FE', archived: false },
    ]);

    // CR Major #1: placing a new item named 'Clinic' BEFORE existing { id: 'ws-clinic', name: 'Medical' }
    // must assign 'ws-clinic-2' to the new item while 'Medical' retains its immutable 'ws-clinic' ID.
    const saved = await taxonomyService.saveTaxonomyConfig({
      workspaces: [
        { name: 'Clinic', color: '#DFF3E9', archived: false },
        { id: 'ws-clinic', name: 'Medical', color: '#E8F0FE', archived: false },
      ],
      tags: [],
      nb_labels: [],
    });
    expect(saved.workspaces.map((w) => ({ id: w.id, name: w.name }))).toEqual([
      { id: 'ws-clinic-2', name: 'Clinic' },
      { id: 'ws-clinic', name: 'Medical' },
    ]);
  }, 30_000);

  it('Qodo #1: preserves recipient_profiles across addTaxonomyItem (new + unarchive) and syncSetupWorkspaces', async () => {
    const tenantId = uuidv7();
    await createTenant(db.as('nambox_migrate'), tenantId, 'Synthetic Recipient Profile Preservation Tenant');
    const appSql = db.as('nambox_app');
    const taxonomyService = new TaxonomyService({ sql: appSql, tenantId });

    const profile = {
      id: 'rcpt-ops',
      email_addresses: ['ops@clinic.example.test'],
      display_label: 'Priya Nair',
      ai_alias: 'PRIMARY_DESK',
      ai_role: 'Shared administrative mailbox',
      default_workspace: 'Clinic',
    };
    await taxonomyService.saveTaxonomyConfig({
      workspaces: [{ id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false }],
      tags: [{ id: 'tag-archived', name: 'OldTag', color: '#FDEFD0', archived: true }],
      nb_labels: [{ id: 'lbl-filed', name: 'Filed', color: '#DFF3E9', archived: false }],
      recipient_profiles: [profile],
    });

    // 1. addTaxonomyItem (new item)
    const added = await taxonomyService.addTaxonomyItem('tags', 'FreshTag');
    expect(added.taxonomy.recipient_profiles).toHaveLength(1);
    expect(added.taxonomy.recipient_profiles![0]!.ai_alias).toBe('PRIMARY_DESK');

    // 2. addTaxonomyItem (unarchive branch)
    const unarchived = await taxonomyService.addTaxonomyItem('tags', 'OldTag');
    expect(unarchived.taxonomy.recipient_profiles).toHaveLength(1);
    expect(unarchived.taxonomy.recipient_profiles![0]!.ai_alias).toBe('PRIMARY_DESK');

    // 3. syncSetupWorkspaces
    const synced = await taxonomyService.syncSetupWorkspaces(['Clinic', 'NewSetupWorkspace']);
    expect(synced.recipient_profiles).toHaveLength(1);
    expect(synced.recipient_profiles![0]!.ai_alias).toBe('PRIMARY_DESK');
  }, 30_000);
});
