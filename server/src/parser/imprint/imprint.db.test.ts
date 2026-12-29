// Real Postgres 17 integration test for ImprintRecipeService (`createPgImprintRecipeStore`)
// verifying canonical `records` / `record_versions` persistence, tenant RLS, audit_events_check,
// optimistic concurrency (`RecordConflict`), drift demotion, and strict isolation from
// `TemplateParserService.listTemplates()`.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../../db/bootstrap.js';
import { RecordConflict } from '../../db/records.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { TemplateParserService } from '../templateParser.js';
import {
  createPgImprintRecipeStore,
  ImprintRecipeService,
  type ImprintPdfRecipe,
} from './index.js';

const SYNTHETIC_RECIPE: ImprintPdfRecipe = {
  schema_version: 1,
  recipe_name: 'Northwind Supplies Tax Invoice',
  currency: 'INR',
  vendor_fingerprint: {
    vendor_name: 'Northwind Supplies Pvt Ltd',
    must_contain: ['TAX INVOICE', 'Northwind Supplies Pvt Ltd'],
  },
  field_extractors: {
    invoice_number: { mode: 'prefix', pattern: 'Invoice No:' },
    invoice_date: { mode: 'prefix', pattern: 'Invoice Date:' },
    buyer_gstin: { mode: 'prefix', pattern: 'Buyer GSTIN:' },
    subtotal: { mode: 'prefix', pattern: 'Subtotal:' },
    total_tax: { mode: 'prefix', pattern: 'Total Tax:' },
    grand_total: { mode: 'prefix', pattern: 'Grand Total:' },
  },
  line_items_rule: {
    start_anchor: '--- LINE ITEMS ---',
    end_anchor: '--- TOTALS ---',
    row_regex: '^ITEM\\s*\\|\\s*([^|]+?)\\s*\\|\\s*(\\d+)\\s*\\|\\s*([0-9,.]+)\\s*\\|\\s*([0-9,.]+)\\s*\\|\\s*([0-9,.]+)$',
    columns: {
      description: 1,
      quantity: 2,
      unit_price: 3,
      discount: 4,
      line_net: 5,
    },
  },
};

describe('ImprintRecipeService Postgres 17 integration (createPgImprintRecipeStore)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantId = '0190e000-0000-7000-8000-000000090009';
    await createTenant(migrateSql, tenantId, 'Imprint PG Integration Tenant');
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

  it('persists, lists, gets, overrides, demotes, enforces RecordConflict, and stays isolated from TemplateParserService', async () => {
    const store = createPgImprintRecipeStore(sql, tenantId);
    const imprint = new ImprintRecipeService({ store });
    const templateParser = new TemplateParserService({ sql, tenantId });

    // 1. saveRecipe -> listRecipes -> getRecipe
    const saved = await store.saveRecipe(SYNTHETIC_RECIPE, new Date('2026-05-14T10:00:00.000Z'));
    expect(saved.status).toBe('active');
    expect(saved.subtype).toBe('imprint_pdf_recipe');

    const listed = await imprint.listRecipes();
    expect(listed.map((r) => r.id)).toContain(saved.id);

    const fetched = await imprint.getRecipe(saved.id);
    expect(fetched?.id).toBe(saved.id);
    expect(fetched?.recipe_name).toBe('Northwind Supplies Tax Invoice');

    // 2. TemplateParserService.listTemplates() MUST NOT return Imprint recipes
    const emailTemplates = await templateParser.listTemplates();
    expect(emailTemplates.some((t) => t.id === saved.id)).toBe(false);

    // 3. Optimistic concurrency: stale expectedVersionId throws RecordConflict
    const ov1 = await imprint.recordOverride(saved.id, { reason: 'layout_shift_1' });
    expect(ov1.demoted).toBe(false);
    expect(ov1.recipe.consecutive_overrides).toBe(1);

    await expect(
      store.updateRecipe(
        saved.id,
        saved.version_id, // stale version id from before ov1
        { consecutive_overrides: 99 },
        new Date('2026-05-14T10:05:00.000Z'),
      ),
    ).rejects.toBeInstanceOf(RecordConflict);

    // 4. 2nd override triggers automatic drift demotion
    const ov2 = await imprint.recordOverride(saved.id, { reason: 'layout_shift_2' });
    expect(ov2.demoted).toBe(true);
    expect(ov2.recipe.status).toBe('demoted');
    expect(ov2.recipe.demoted_at).not.toBeNull();

    // 5. Explicit demoteRecipe works on a fresh recipe
    const saved2 = await store.saveRecipe(
      { ...SYNTHETIC_RECIPE, recipe_name: 'Contoso Logistics Tax Invoice' },
      new Date('2026-05-14T11:00:00.000Z'),
    );
    const demoted2 = await imprint.demoteRecipe(saved2.id, 'owner_manual_demote');
    expect(demoted2.status).toBe('demoted');
    expect(demoted2.last_override_reason).toBe('owner_manual_demote');
  });
});
