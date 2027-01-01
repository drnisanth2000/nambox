import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import {
  createMemorySemanticSearchSource,
  HybridSemanticSearchService,
  isSearchEligible,
  type SearchableDocument,
  type VectorBackend,
} from './semanticSearch.js';

function makeDoc(overrides: Partial<SearchableDocument> & { record_id: string; title: string }): SearchableDocument {
  return {
    kind: 'mail',
    body: '',
    workspaces: ['Clinic'],
    tags: [],
    occurred_at: '2026-05-10T10:00:00.000Z',
    sensitivity: 'normal',
    has_encrypted_fields: false,
    has_encrypted_body: false,
    is_held: false,
    trashed: false,
    ...overrides,
  };
}

describe('Privacy-First Hybrid Semantic Search (V2-37, Decision 86/96)', () => {
  it('excludes phi, vault, encrypted, held, trashed, and internal records BEFORE ranking or IDF', async () => {
    const docs: SearchableDocument[] = [
      makeDoc({
        record_id: 'doc-public-1',
        title: 'Clinic Vendor GST Invoice',
        body: 'Quarterly consumables invoice for clinic operations, total Rs 14,500.',
        tags: ['invoice', 'gst'],
      }),
      makeDoc({
        record_id: 'doc-phi-1',
        title: 'Clinic Vendor GST Invoice PHI Secret',
        body: 'Patient clinical note mentioning clinic vendor gst invoice exact match.',
        sensitivity: 'phi',
      }),
      makeDoc({
        record_id: 'doc-vault-1',
        title: 'Clinic Vendor GST Invoice Vault',
        body: 'Vault password and clinic vendor gst invoice.',
        sensitivity: 'vault',
      }),
      makeDoc({
        record_id: 'doc-enc-fields',
        title: 'Clinic Vendor GST Invoice Encrypted Fields',
        body: 'Encrypted fields record.',
        has_encrypted_fields: true,
      }),
      makeDoc({
        record_id: 'doc-enc-body',
        title: 'Clinic Vendor GST Invoice Encrypted Body',
        body: 'Encrypted body record.',
        has_encrypted_body: true,
      }),
      makeDoc({
        record_id: 'doc-held',
        title: 'Clinic Vendor GST Invoice Held',
        body: 'Held possible patient mail.',
        is_held: true,
      }),
      makeDoc({
        record_id: 'doc-trashed',
        title: 'Clinic Vendor GST Invoice Trashed',
        body: 'Trashed mail.',
        trashed: true,
      }),
      makeDoc({
        record_id: 'doc-internal',
        kind: 'parser_template',
        title: 'Clinic Vendor GST Invoice Template',
        body: 'Internal parser template.',
      }),
    ];

    expect(isSearchEligible(docs[0]!)).toBe(true);
    for (let i = 1; i < docs.length; i += 1) {
      expect(isSearchEligible(docs[i]!)).toBe(false);
    }

    const service = new HybridSemanticSearchService({
      source: createMemorySemanticSearchSource(docs),
    });

    const res = await service.search({ query: 'clinic vendor gst invoice' });
    // Only the single non-PHI, non-vault, non-encrypted, non-held record entered candidate scoring!
    expect(res.total_candidates).toBe(1);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.record_id).toBe('doc-public-1');
    expect(res.results[0]?.score).toBeGreaterThan(0.5);
    expect(res.results[0]?.match_reasons).toContain('title_match');
  });

  it('ranks morphological variants and semantic n-gram overlap cleanly and respects workspace filter', async () => {
    const docs: SearchableDocument[] = [
      makeDoc({
        record_id: 'rec-reconcile',
        title: 'HDFC Bank Statement Reconciliation FY2026-27',
        body: 'Reconciling monthly NEFT credits and UPI settlements for April.',
        workspaces: ['Company'],
        tags: ['finance', 'bank'],
      }),
      makeDoc({
        record_id: 'rec-cme',
        title: 'Cardiology CME Workshop Flyer',
        body: 'Annual education symposium registration and agenda.',
        workspaces: ['Education'],
        tags: ['flyer'],
      }),
      makeDoc({
        record_id: 'rec-invoice',
        title: 'Zoho Reseller Invoicing Summary',
        body: 'Customer deal margin and GST calculation.',
        workspaces: ['Company'],
        tags: ['zoho'],
      }),
    ];

    const service = new HybridSemanticSearchService({
      source: createMemorySemanticSearchSource(docs),
    });

    // Morphological variant: "reconcile" matches "Reconciliation" / "Reconciling" via char n-grams + prefix
    const res = await service.search({ query: 'reconcile hdfc statement', workspace: 'Company' });
    expect(res.total_candidates).toBe(2);
    expect(res.results[0]?.record_id).toBe('rec-reconcile');
    expect(res.results[0]?.semantic_score).toBeGreaterThan(0);
    expect(res.results[0]?.snippet).toContain('Reconciling');
    expect(res.results.every((r) => r.workspaces.includes('Company'))).toBe(true);
  });

  it('supports swapping a custom VectorBackend (future pgvector drop-in contract)', async () => {
    const customBackend: VectorBackend = {
      name: 'mock-pgvector-v1',
      dimensions: 2,
      embed: (text) => {
        const hasTax = text.toLowerCase().includes('tax');
        return new Float32Array(hasTax ? [1, 0] : [0, 1]);
      },
      cosineSimilarity: (a, b) => Math.max(0, (a[0]! * b[0]!) + (a[1]! * b[1]!)),
    };

    const service = new HybridSemanticSearchService({
      source: createMemorySemanticSearchSource([
        makeDoc({ record_id: 'rec-tax', title: 'Advance Tax Filing', body: 'Q2 tax challan.' }),
        makeDoc({ record_id: 'rec-other', title: 'Office Plants', body: 'Watering schedule.' }),
      ]),
      backend: customBackend,
    });

    const res = await service.search({ query: 'tax' });
    expect(res.backend).toBe('mock-pgvector-v1');
    expect(res.results[0]?.record_id).toBe('rec-tax');
    expect(res.results[0]?.semantic_score).toBe(1);
  });

  it('serves POST /api/v1/search/semantic and validates inputs', async () => {
    const service = new HybridSemanticSearchService({
      source: createMemorySemanticSearchSource([
        makeDoc({
          record_id: 'rec-1',
          kind: 'capture',
          title: 'Vendor Equipment Quote',
          body: 'Synthetic quotation for autoclave maintenance.',
          workspaces: ['Clinic'],
        }),
      ]),
    });

    const app = createApp({ semanticSearch: { service } });

    const okRes = await app.request('/api/v1/search/semantic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ query: 'autoclave quote', workspace: 'Clinic', limit: 5 }),
    });
    expect(okRes.status).toBe(200);
    const json = (await okRes.json()) as { results: Array<{ record_id: string }> };
    expect(json.results[0]?.record_id).toBe('rec-1');

    const badQueryRes = await app.request('/api/v1/search/semantic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ query: '   ' }),
    });
    expect(badQueryRes.status).toBe(422);

    const badLimitRes = await app.request('/api/v1/search/semantic', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ query: 'quote', limit: 999 }),
    });
    expect(badLimitRes.status).toBe(422);
  });

  it('preserves Tamil and Malayalam Unicode Indic scripts in tokens and semantic n-grams', async () => {
    const service = new HybridSemanticSearchService({
      source: createMemorySemanticSearchSource([
        makeDoc({
          record_id: 'rec-ta',
          title: 'மருத்துவமனை ரசீது ஏப்ரல்',
          body: 'சென்னை மருத்துவ கருவி பில்',
          workspaces: ['Clinic'],
        }),
        makeDoc({
          record_id: 'rec-ml',
          title: 'ക്ലിനിക് ബിൽ രസീത്',
          body: 'കൊച്ചി ലാബ് ഉപകരണങ്ങൾ',
          workspaces: ['Clinic'],
        }),
      ]),
    });

    const taRes = await service.search({ query: 'மருத்துவமனை ரசீது' });
    expect(taRes.results[0]?.record_id).toBe('rec-ta');
    expect(taRes.results[0]?.score).toBeGreaterThan(0.5);

    const mlRes = await service.search({ query: 'ക്ലിനിക് രസീത്' });
    expect(mlRes.results[0]?.record_id).toBe('rec-ml');
    expect(mlRes.results[0]?.score).toBeGreaterThan(0.5);
  });
});
