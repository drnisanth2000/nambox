import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { ParsedInvoice } from '../../accounting/types.js';
import { PhiLocalOnlyError } from '../../ai/live/liveIntelligence.js';
import { createApp } from '../../app.js';
import { RecordConflict } from '../../db/records.js';
import { createApiRouter } from '../../web/routes.js';
import {
  ImprintLeakBlockedError,
  ImprintLinkerError,
  ImprintRecipeService,
  ImprintRegexUnsafeError,
  assertSafeImprintRegex,
  createMemoryImprintRecipeStore,
  mountImprintAndAccountingRoutes,
  normalizeInvoiceDate,
  parseInrToPaise,
  runImprintRecipe,
  verifyImprintArithmeticAndAgreement,
  type ImprintPdfRecipe,
} from './index.js';

const SYNTHETIC_PDF_PAGES = [
  [
    'TAX INVOICE',
    'Northwind Supplies Pvt Ltd',
    'Vendor GSTIN: 29AAACN0001A1Z5',
    'Buyer GSTIN: 29AABCB0002B1Z9',
    'Invoice No: INV-2026-0042',
    'Invoice Date: 14-05-2026',
    '--- LINE ITEMS ---',
    'ITEM | Modular Rack Unit | 2 | 5000.00 | 0.00 | 10000.00',
    'ITEM | Patch Cable Pack | 5 | 200.00 | 20.00 | 900.00',
    '--- TOTALS ---',
    'Subtotal: ₹10,900.00',
    'CGST: ₹981.00',
    'SGST: ₹981.00',
    'Total Tax: ₹1,962.00',
    'Grand Total: ₹12,862.00',
  ].join('\n'),
];

const SYNTHETIC_REDACTED_PAGES = [
  [
    'TAX INVOICE',
    'Northwind Supplies Pvt Ltd',
    'Vendor GSTIN: [GSTIN_1]',
    'Buyer GSTIN: [GSTIN_2]',
    'Invoice No: [INV_1]',
    'Invoice Date: [DATE_1]',
    '--- LINE ITEMS ---',
    'ITEM | Modular Rack Unit | 2 | [AMT_1] | [AMT_2] | [AMT_3]',
    'ITEM | Patch Cable Pack | 5 | [AMT_4] | [AMT_5] | [AMT_6]',
    '--- TOTALS ---',
    'Subtotal: [AMT_7]',
    'CGST: [AMT_8]',
    'SGST: [AMT_9]',
    'Total Tax: [AMT_10]',
    'Grand Total: [AMT_11]',
  ].join('\n'),
];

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
    vendor_gstin: { mode: 'prefix', pattern: 'Vendor GSTIN:' },
    subtotal: { mode: 'prefix', pattern: 'Subtotal:' },
    cgst: { mode: 'prefix', pattern: 'CGST:' },
    sgst: { mode: 'prefix', pattern: 'SGST:' },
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

const SYNTHETIC_LLM_TRANSCRIPTION: ParsedInvoice = {
  vendor_name: 'Northwind Supplies Pvt Ltd',
  vendor_gstin: '29AAACN0001A1Z5',
  buyer_gstin: '29AABCB0002B1Z9',
  invoice_number: 'INV-2026-0042',
  invoice_date: '2026-05-14',
  currency: 'INR',
  line_items: [
    {
      description: 'Modular Rack Unit',
      quantity: 2,
      unit_price_paise: 500_000,
      discount_paise: 0,
      line_net_paise: 1_000_000,
    },
    {
      description: 'Patch Cable Pack',
      quantity: 5,
      unit_price_paise: 20_000,
      discount_paise: 2_000,
      line_net_paise: 90_000,
    },
  ],
  subtotal_paise: 1_090_000,
  cgst_paise: 98_100,
  sgst_paise: 98_100,
  total_tax_paise: 196_200,
  grand_total_paise: 1_286_200,
};

describe('Imprint PDF JSON Recipe Engine (W2-D5)', () => {
  it('blocks ReDoS nested quantifiers, optional quantifiers in groups, adjacent quantifiers, backreferences, and lookbehinds', () => {
    expect(() => assertSafeImprintRegex('(a+)+$')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('((a+))+$')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('(a|a)+$')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('((a|b)+)*')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('([a-z]+)*')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('(\\d?\\d?)+$')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('(\\s?,?)*x')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('^a*a*a*b$')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('\\s*\\s*\\s*x')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('(foo)\\1')).toThrow(ImprintRegexUnsafeError);
    expect(() => assertSafeImprintRegex('(?<=foo)bar')).toThrow(ImprintRegexUnsafeError);
    expect(assertSafeImprintRegex('^INV-[0-9]{4}$')).toBeInstanceOf(RegExp);
    expect(assertSafeImprintRegex('^([A-Z]{2}[0-9]{4})$')).toBeInstanceOf(RegExp);
    expect(assertSafeImprintRegex('^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$')).toBeInstanceOf(RegExp);
  });

  it('rejects impossible calendar dates in normalizeInvoiceDate', () => {
    expect(normalizeInvoiceDate('2026-02-31')).toBeNull();
    expect(normalizeInvoiceDate('31-04-2026')).toBeNull();
    expect(normalizeInvoiceDate('29 Feb 2026')).toBeNull();
    expect(normalizeInvoiceDate('29 Feb 2028')).toBe('2028-02-29');
    expect(normalizeInvoiceDate('14-05-2026')).toBe('2026-05-14');
  });

  it('converts INR strings to exact integer paise with zero floating-point drift', () => {
    expect(parseInrToPaise('₹19.99')).toBe(1999);
    expect(parseInrToPaise('INR 1,25,000.5')).toBe(12_500_050);
    expect(parseInrToPaise('Rs. 10,900.00')).toBe(1_090_000);
    expect(parseInrToPaise('not-a-number')).toBeNull();
  });

  it('runs pure-TS recipe and passes fail-closed Arithmetic Linker with 0-paise tolerance', () => {
    const run = runImprintRecipe(SYNTHETIC_RECIPE, SYNTHETIC_PDF_PAGES);
    expect(run.matched).toBe(true);
    expect(run.invoice).not.toBeNull();
    expect(run.invoice?.grand_total_paise).toBe(1_286_200);
    expect(run.invoice?.line_items).toHaveLength(2);

    const linked = verifyImprintArithmeticAndAgreement(SYNTHETIC_LLM_TRANSCRIPTION, run.invoice!);
    expect(linked.ok).toBe(true);

    // 1-paise drift MUST fail closed
    const drift1Paise = verifyImprintArithmeticAndAgreement(
      SYNTHETIC_LLM_TRANSCRIPTION,
      { ...run.invoice!, grand_total_paise: 1_286_201 },
    );
    expect(drift1Paise.ok).toBe(false);
    expect(drift1Paise.failures).toContain('recipe:grand_total_arithmetic_mismatch');

    // buyer_gstin mismatch MUST fail closed
    const gstinMismatch = verifyImprintArithmeticAndAgreement(
      { ...SYNTHETIC_LLM_TRANSCRIPTION, buyer_gstin: '27ZZZZZ9999Z1Z1' },
      run.invoice!,
    );
    expect(gstinMismatch.ok).toBe(false);
    expect(gstinMismatch.failures).toContain('buyer_gstin_mismatch');
  });

  it('compiles once via Codebook-redacted LLM, parses future PDFs in pure TS, and demotes at 2 overrides', async () => {
    const compileSpy = vi.fn(async () => ({
      recipe: SYNTHETIC_RECIPE,
      transcription: SYNTHETIC_LLM_TRANSCRIPTION,
    }));
    const service = new ImprintRecipeService({
      store: createMemoryImprintRecipeStore(),
      compiler: { compile: compileSpy },
    });

    const compiled = await service.compileFromPdf({
      pdf_pages_text: SYNTHETIC_PDF_PAGES,
      redacted_pages_text: SYNTHETIC_REDACTED_PAGES,
      vendor_hint: 'Northwind Supplies',
    });
    expect(compileSpy).toHaveBeenCalledTimes(1);
    expect(compiled.recipe.status).toBe('active');
    expect(compiled.recipe.subtype).toBe('imprint_pdf_recipe');

    // Future invoice runs in pure TS with zero LLM calls
    const nextPdf = [
      SYNTHETIC_PDF_PAGES[0]!
        .replace('INV-2026-0042', 'INV-2026-0099')
        .replace('14-05-2026', '21-05-2026'),
    ];
    const parsed = await service.parsePdf(nextPdf);
    expect(parsed.matched).toBe(true);
    expect(parsed.invoice?.invoice_number).toBe('INV-2026-0099');
    expect(parsed.invoice?.invoice_date).toBe('2026-05-21');
    expect(compileSpy).toHaveBeenCalledTimes(1);

    // Self-healing drift demotion at DRIFT_CONSECUTIVE_TRIGGER = 2
    const ov1 = await service.recordOverride(compiled.recipe.id, { reason: 'layout_shift_1' });
    expect(ov1.demoted).toBe(false);
    expect(ov1.recipe.status).toBe('active');

    const ov2 = await service.recordOverride(compiled.recipe.id, { reason: 'layout_shift_2' });
    expect(ov2.demoted).toBe(true);
    expect(ov2.recipe.status).toBe('demoted');

    // Demoted recipe is no longer matched by parsePdf
    const afterDemote = await service.parsePdf(nextPdf);
    expect(afterDemote.matched).toBe(false);
  });

  it('hard-blocks Patient/Classified/Vault PDFs (403) and strict C3 PII leaks before LLM & persistence', async () => {
    const compileSpy = vi.fn(async () => ({
      recipe: SYNTHETIC_RECIPE,
      transcription: SYNTHETIC_LLM_TRANSCRIPTION,
    }));
    const service = new ImprintRecipeService({
      store: createMemoryImprintRecipeStore(),
      compiler: { compile: compileSpy },
    });

    await expect(
      service.compileFromPdf({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        redacted_pages_text: SYNTHETIC_REDACTED_PAGES,
        is_patient_or_classified: true,
      }),
    ).rejects.toBeInstanceOf(PhiLocalOnlyError);
    expect(compileSpy).not.toHaveBeenCalled();

    // Unredacted email in redacted_pages_text MUST fail C3 strict leak check before LLM call
    await expect(
      service.compileFromPdf({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        redacted_pages_text: ['Contact: billing@example.test for invoice'],
      }),
    ).rejects.toBeInstanceOf(ImprintLeakBlockedError);
    expect(compileSpy).not.toHaveBeenCalled();

    // Linker mismatch MUST fail closed and never save
    await expect(
      service.compileFromPdf({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: {
          ...SYNTHETIC_LLM_TRANSCRIPTION,
          invoice_number: 'INV-WRONG',
        },
      }),
    ).rejects.toBeInstanceOf(ImprintLinkerError);
    expect(await service.listRecipes()).toHaveLength(0);

    // Recipe embedding a PII email MUST fail C3 strict leak check before persistence
    await expect(
      service.compileFromPdf({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: {
          ...SYNTHETIC_RECIPE,
          recipe_name: 'Invoice for billing@example.test',
        },
        llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
      }),
    ).rejects.toBeInstanceOf(ImprintLeakBlockedError);
    expect(await service.listRecipes()).toHaveLength(0);
  });

  it('serves auth-gated Imprint & Accounting HTTP routes and rejects unauthenticated requests with 401', async () => {
    const imprint = new ImprintRecipeService({ store: createMemoryImprintRecipeStore() });
    const app = new Hono();
    mountImprintAndAccountingRoutes(app, { imprint });

    const connRes = await app.request('/accounting/connectors');
    expect(connRes.status).toBe(200);
    const connBody = (await connRes.json()) as { connectors: Array<{ provider: string }> };
    expect(connBody.connectors.map((c) => c.provider)).toEqual(['zoho_books', 'odoo', 'tally_prime']);

    const compileRes = await app.request('/finance/imprint/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
      }),
    });
    expect(compileRes.status).toBe(200);

    // Auth gate check via full createApiRouter with auth enabled
    const authedApi = createApiRouter({
      auth: {
        verifySession: async () => null,
        hasExpiredSession: async () => false,
      } as never,
      imprintAndAccounting: { imprint },
    });
    const unauth1 = await authedApi.request('/api/v1/finance/imprint/recipes');
    expect(unauth1.status).toBe(401);
    const unauth2 = await authedApi.request('/api/v1/accounting/connectors');
    expect(unauth2.status).toBe(401);

    // Malformed llm_transcription: {} MUST return 422 (never crash with 500)
    const badTranscriptionRes = await app.request('/finance/imprint/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: {},
      }),
    });
    expect(badTranscriptionRes.status).toBe(422);

    // Non-object JSON body on /demote MUST return 400 invalid_json
    const compiled = (await compileRes.json()) as { recipe: { id: string } };
    for (const rawBody of ['[]', '"str"', '123']) {
      const badDemote = await app.request(`/finance/imprint/recipes/${compiled.recipe.id}/demote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      expect(badDemote.status).toBe(400);
    }

    // createApp forwards imprintAndAccounting so GET /api/v1/finance/imprint/recipes returns 200 (not 501)
    const fullApp = createApp({ imprintAndAccounting: { imprint } });
    const appRes = await fullApp.request('/api/v1/finance/imprint/recipes');
    expect(appRes.status).toBe(200);
    const appBody = (await appRes.json()) as { recipes: unknown[] };
    expect(appBody.recipes).toHaveLength(1);
  });

  it('enforces optimistic concurrency (RecordConflict) on stale expectedVersionId', async () => {
    const store = createMemoryImprintRecipeStore();
    const saved = await store.saveRecipe(SYNTHETIC_RECIPE, new Date('2026-05-14T10:00:00Z'));
    await store.updateRecipe(
      saved.id,
      saved.version_id,
      { consecutive_overrides: 1 },
      new Date('2026-05-14T10:01:00Z'),
    );
    await expect(
      store.updateRecipe(
        saved.id,
        saved.version_id,
        { consecutive_overrides: 2 },
        new Date('2026-05-14T10:02:00Z'),
      ),
    ).rejects.toBeInstanceOf(RecordConflict);
  });

  it('rejects missing capture groups, failed configured GST extractors, rounded quantities, mismatched items, sensitivity=phi, escaped PII regexes, and server-side PHI record_id', async () => {
    // 1. Missing capture group does not fall back to group 1 or full match
    const badGroupRecipe: ImprintPdfRecipe = {
      ...SYNTHETIC_RECIPE,
      field_extractors: {
        ...SYNTHETIC_RECIPE.field_extractors,
        invoice_number: { mode: 'regex', pattern: 'Invoice No:\\s*([A-Z0-9-]+)', group: 3 },
      },
    };
    const badGroupRun = runImprintRecipe(badGroupRecipe, SYNTHETIC_PDF_PAGES);
    expect(badGroupRun.invoice).toBeNull();
    expect(badGroupRun.missing_fields).toContain('invoice_number');

    // 2. Configured cgst/sgst returning non-numeric fails parse instead of omitting tax components
    const brokenGstPages = [
      SYNTHETIC_PDF_PAGES[0]!
        .replace('CGST: ₹981.00', 'CGST: not-a-number')
        .replace('SGST: ₹981.00', 'SGST: not-a-number'),
    ];
    const brokenGstRun = runImprintRecipe(SYNTHETIC_RECIPE, brokenGstPages);
    expect(brokenGstRun.invoice).toBeNull();
    expect(brokenGstRun.missing_fields).toContain('cgst');
    expect(brokenGstRun.missing_fields).toContain('sgst');

    // 3. Quantity requiring rounding (1.0000000005) MUST be rejected
    const roundedQty = verifyImprintArithmeticAndAgreement(
      {
        ...SYNTHETIC_LLM_TRANSCRIPTION,
        line_items: [
          {
            description: 'Modular Rack Unit',
            quantity: 1.0000000005,
            unit_price_paise: 2_000_000_000,
            discount_paise: 0,
            line_net_paise: 2_000_000_000,
          },
        ],
        subtotal_paise: 2_000_000_000,
        cgst_paise: 0,
        sgst_paise: 0,
        total_tax_paise: 0,
        grand_total_paise: 2_000_000_000,
      },
      {
        ...SYNTHETIC_LLM_TRANSCRIPTION,
        line_items: [
          {
            description: 'Modular Rack Unit',
            quantity: 1.0000000005,
            unit_price_paise: 2_000_000_000,
            discount_paise: 0,
            line_net_paise: 2_000_000_000,
          },
        ],
        subtotal_paise: 2_000_000_000,
        cgst_paise: 0,
        sgst_paise: 0,
        total_tax_paise: 0,
        grand_total_paise: 2_000_000_000,
      },
    );
    expect(roundedQty.ok).toBe(false);

    // 4. Different line item description with same totals MUST fail agreement
    const diffDesc = verifyImprintArithmeticAndAgreement(
      {
        ...SYNTHETIC_LLM_TRANSCRIPTION,
        line_items: [
          { ...SYNTHETIC_LLM_TRANSCRIPTION.line_items[0]!, description: 'Completely Different Item' },
          SYNTHETIC_LLM_TRANSCRIPTION.line_items[1]!,
        ],
      },
      SYNTHETIC_LLM_TRANSCRIPTION,
    );
    expect(diffDesc.ok).toBe(false);
    expect(diffDesc.failures).toContain('line_item_0_agreement_mismatch');

    // 5. sensitivity: 'phi' without record_fields MUST be hard-blocked with 403 PhiLocalOnlyError
    const service = new ImprintRecipeService({ store: createMemoryImprintRecipeStore() });
    await expect(
      service.compileFromPdf({
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
        sensitivity: 'phi',
      }),
    ).rejects.toBeInstanceOf(PhiLocalOnlyError);

    // 6. Encoded regex literals (`\.`, `[.]`, `\x2e`) MUST fail strict C3 leak check
    for (const encodedEmail of [
      '(billing@example\\.test)',
      '(billing@example[.]test)',
      '(billing@example\\x2etest)',
    ]) {
      await expect(
        service.compileFromPdf({
          pdf_pages_text: SYNTHETIC_PDF_PAGES,
          candidate_recipe: {
            ...SYNTHETIC_RECIPE,
            field_extractors: {
              ...SYNTHETIC_RECIPE.field_extractors,
              po_number: { mode: 'regex', pattern: encodedEmail },
            },
          },
          llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
        }),
      ).rejects.toBeInstanceOf(ImprintLeakBlockedError);
    }

    // 7. Route derives PHI from stored record_id server-side AND never downgrades caller sensitivity='vault'
    const app = new Hono();
    mountImprintAndAccountingRoutes(app, {
      imprint: service,
      records: {
        getRecord: async (id: string) =>
          (id.endsWith('777')
            ? {
                id,
                kind: 'mail',
                sensitivity: 'phi',
                current: { fields: { sensitivity: 'phi', patient_classified: true } },
              }
            : {
                id,
                kind: 'mail',
                sensitivity: 'sensitive',
                current: { fields: { sensitivity: 'sensitive' } },
              }) as never,
      },
    });
    const phiRecRes = await app.request('/finance/imprint/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record_id: '01950000-0000-7000-8000-000000000777',
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
      }),
    });
    expect(phiRecRes.status).toBe(403);

    const vaultNotDowngradedRes = await app.request('/finance/imprint/compile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record_id: '01950000-0000-7000-8000-000000000888',
        sensitivity: 'vault',
        pdf_pages_text: SYNTHETIC_PDF_PAGES,
        candidate_recipe: SYNTHETIC_RECIPE,
        llm_transcription: SYNTHETIC_LLM_TRANSCRIPTION,
      }),
    });
    expect(vaultNotDowngradedRes.status).toBe(403);
  });
});
