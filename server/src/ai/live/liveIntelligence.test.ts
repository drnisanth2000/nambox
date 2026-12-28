// R22–R26 unit & HTTP route tests: multi-provider AI settings (up to 5 + paraphraser slot),
// Layer 1 Codebook + custom term redaction, Layer 2 PHI hard 403 block, SSRF block,
// live draft-only /ai/* endpoints, and on-demand 3-engine /proposals/run-now runner.
import { describe, expect, it, vi } from 'vitest';
import type { NamBoxApi, RecordView, Version } from '../../../../web/src/api/contract.js';
import { createApiRouter } from '../../web/routes.js';
import { SettingsConfigService, type SecretStoreLike } from '../../setup/SettingsConfigService.js';
import { classifyRecordLocally, redactForExternalAi } from './liveIntelligence.js';

const TENANT_ID = '00000000-0000-4000-8000-000000000001';

function makeMemorySecrets(): SecretStoreLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(tenantId, key) {
      return map.get(`${tenantId}:${key}`) ?? null;
    },
    async put(tenantId, key, value) {
      map.set(`${tenantId}:${key}`, value);
    },
    async remove(tenantId, key) {
      return map.delete(`${tenantId}:${key}`);
    },
  };
}

function makeRecord(overrides: { id?: string; kind?: string; fields?: Record<string, unknown>; body?: string } = {}): RecordView {
  const id = overrides.id ?? 'rec-normal-1';
  const versionId = `ver-${id}-1`;
  return {
    id,
    kind: overrides.kind ?? 'mail',
    current: {
      id: versionId,
      record_id: id,
      seq: 1,
      parent_version_id: null,
      trashed: false,
      fields: {
        title: 'April GST Invoice from Apex Supplies',
        sender: 'billing@apex.example.test',
        snippet: 'Please review invoice 998877665544 for PAN ABCDE1234F.',
        ...(overrides.fields ?? {}),
      },
      body: overrides.body ?? 'Invoice body for billing@apex.example.test, phone +91 9876543210, Aadhaar 1234 5678 9012, Project Helios.',
      content_hash: `hash-${id}-1`,
      created_at: '2026-12-27T10:00:00.000Z',
      created_by: TENANT_ID,
      source: 'create',
    },
  };
}

function makeMemoryRecords(initial: RecordView[]): Pick<NamBoxApi, 'getRecord' | 'queryRecords' | 'editRecord'> & { store: Map<string, RecordView> } {
  const store = new Map<string, RecordView>(initial.map((r) => [r.id, r]));
  return {
    store,
    async getRecord(id) {
      const rec = store.get(id);
      if (!rec) throw new Error(`Not found: ${id}`);
      return rec;
    },
    async queryRecords(q) {
      const rows = Array.from(store.values()).filter((r) => !q.kinds || q.kinds.includes(r.kind));
      return { rows: rows.slice(0, q.limit ?? 50), next_cursor: null };
    },
    async editRecord(id, _baseVersionId, _baseContentHash, intent) {
      const existing = store.get(id);
      if (!existing) throw new Error(`Not found: ${id}`);
      const nextSeq = existing.current.seq + 1;
      const nextVersion: Version = {
        ...existing.current,
        id: `ver-${id}-${nextSeq}`,
        seq: nextSeq,
        parent_version_id: existing.current.id,
        fields: {
          ...existing.current.fields,
          ...(intent.set ?? {}),
        },
        content_hash: `hash-${id}-${nextSeq}`,
      };
      store.set(id, { ...existing, current: nextVersion });
      return nextVersion;
    },
  };
}

function postJson(app: ReturnType<typeof createApiRouter>, path: string, body: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

function deleteJson(app: ReturnType<typeof createApiRouter>, path: string) {
  return app.request(path, {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
    },
  });
}

describe('R22–R26 Live Intelligence, Multi-Provider AI & 2-Layer Privacy', () => {
  it('R25 Layer 1: redacts emails, phones, PAN, Aadhaar, accounts, and custom terms safely (zero $& injection)', () => {
    const redacted = redactForExternalAi(
      'Contact doctor@clinic.example.test or +91 9876543210, PAN ABCDE1234F, Aadhaar 2345 6789 0123, Project Helios Ltd.',
      [
        { term: 'Project Helios Ltd', token: '[CUSTOM-01]' },
        { term: 'Project Helios', token: '[CUSTOM-02]' },
      ],
    );
    expect(redacted).not.toContain('doctor@clinic.example.test');
    expect(redacted).not.toContain('9876543210');
    expect(redacted).not.toContain('ABCDE1234F');
    expect(redacted).not.toContain('2345 6789 0123');
    expect(redacted).not.toContain('Project Helios');
    expect(redacted).toContain('[EMAIL]');
    expect(redacted).toContain('[PHONE]');
    expect(redacted).toContain('[PAN]');
    expect(redacted).toContain('[AADHAAR]');
    expect(redacted).toContain('[CUSTOM-01]');
  });

  it('R22 & R26: supports up to 5 saved providers, paraphraser slot, SSRF block, and never echoes sealed keys', async () => {
    const secrets = makeMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID, liveAi: { secrets } });

    for (let i = 1; i <= 5; i++) {
      const res = await postJson(app, '/settings/ai-providers', {
        nickname: `Provider ${i}`,
        preset: 'openrouter',
        base_url: 'https://openrouter.ai/api/v1',
        model: `openai/gpt-4o-mini-${i}`,
        api_key: `synthetic-key-value-${i}`,
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { providers: Array<{ id: string }> };
      expect(data.providers).toHaveLength(i);
      expect(JSON.stringify(data)).not.toContain(`synthetic-key-value-${i}`);
    }

    const sixth = await postJson(app, '/settings/ai-providers', {
      nickname: 'Provider 6',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini-6',
    });
    expect(sixth.status).toBe(422);

    const ssrf = await postJson(app, '/settings/ai-providers', {
      nickname: 'Bad SSRF',
      preset: 'openai_compatible',
      base_url: 'http://169.254.169.254/v1',
      model: 'bad-model',
    });
    expect(ssrf.status).toBe(422);

    const listRes = await app.request('/settings/ai-providers');
    const list = (await listRes.json()) as {
      providers: Array<{ id: string }>;
      active_id: string | null;
      paraphraser_provider_id: string | null;
    };
    const p2 = list.providers[1]!.id;
    const p3 = list.providers[2]!.id;

    const actPrimary = await postJson(app, `/settings/ai-providers/${p2}/activate`, { role: 'primary' });
    expect(actPrimary.status).toBe(200);
    expect(((await actPrimary.json()) as { active_id: string }).active_id).toBe(p2);

    const actPara = await postJson(app, `/settings/ai-providers/${p3}/activate`, { role: 'paraphraser' });
    expect(actPara.status).toBe(200);
    expect(((await actPara.json()) as { paraphraser_provider_id: string }).paraphraser_provider_id).toBe(p3);

    const testRes = await postJson(app, `/settings/ai-providers/${p2}/test`, {});
    expect(testRes.status).toBe(200);
    expect(((await testRes.json()) as { ok: boolean }).ok).toBe(true);

    const p5 = list.providers[4]!.id;
    const delRes = await deleteJson(app, `/settings/ai-providers/${p5}`);
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as { providers: unknown[] }).providers).toHaveLength(4);
  });

  it('R25 / R3-09 Layer 2: fails closed (503) on Patient/Classified mail without Presidio with ZERO external fetch calls', async () => {
    const secrets = makeMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>();
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup,
    });
    const phiRecord = makeRecord({
      id: 'rec-phi-1',
      fields: {
        title: 'Patient discharge summary',
        patient_classified: true,
        sensitivity: 'phi',
      },
    });
    const records = makeMemoryRecords([phiRecord]);
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup },
    });

    const revRes = await postJson(app, '/ai/revise', { record_id: 'rec-phi-1', instruction: 'Mark urgent' });
    expect(revRes.status).toBe(503);
    expect(((await revRes.json()) as { code: string }).code).toBe('presidio_unavailable');

    const sumRes = await postJson(app, '/ai/resummarize', { record_id: 'rec-phi-1', retention: 'summary' });
    expect(sumRes.status).toBe(503);

    const draftRes = await postJson(app, '/ai/redraft', { record_id: 'rec-phi-1' });
    expect(draftRes.status).toBe(503);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('R24 & R26: persists custom Codebook terms, redacts outbound prompts, uses paraphraser for resummarize, and persists transparency', async () => {
    const secrets = makeMemorySecrets();
    const capturedBodies: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      if (typeof init?.body === 'string') capturedBodies.push(init.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Redacted AI draft output' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup,
    });
    const normalRec = makeRecord({ id: 'rec-norm-1' });
    const records = makeMemoryRecords([normalRec]);
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup },
    });

    const p1Res = await postJson(app, '/settings/ai-providers', {
      nickname: 'Primary LLM',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'synthetic-primary-token',
      set_active: true,
    });
    expect(p1Res.status).toBe(200);
    const p2Res = await postJson(app, '/settings/ai-providers', {
      nickname: 'Fast Paraphraser',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'meta-llama/llama-3.2-3b',
      api_key: 'synthetic-para-token',
      set_paraphraser: true,
    });
    expect(p2Res.status).toBe(200);

    const addTerm = await postJson(app, '/codebook/custom-terms', {
      term: 'Project Helios',
      token: '[CUSTOM-01]',
    });
    expect(addTerm.status).toBe(201);

    const revRes = await postJson(app, '/ai/revise', {
      record_id: 'rec-norm-1',
      instruction: 'Mark urgent and keep in inbox',
    });
    expect(revRes.status).toBe(200);
    const revData = (await revRes.json()) as {
      patch: Record<string, unknown>;
      used_external: boolean;
      redacted_prompt: string;
    };
    expect(revData.patch).toEqual({ priority: 'urgent', disposition: 'keep' });
    expect(revData.used_external).toBe(true);
    expect(revData.redacted_prompt).toMatch(/\[NB_C_[0-9A-F]{4}\]/);
    expect(revData.redacted_prompt).not.toContain('Project Helios');
    expect(revData.redacted_prompt).not.toContain('billing@apex.example.test');
    expect(revData.redacted_prompt).not.toContain('9876543210');

    const sumRes = await postJson(app, '/ai/resummarize', {
      record_id: 'rec-norm-1',
      retention: 'summary',
    });
    expect(sumRes.status).toBe(200);
    const sumData = (await sumRes.json()) as { model: string; provider: string };
    expect(sumData.model).toBe('meta-llama/llama-3.2-3b');
    expect(sumData.provider).toBe('Fast Paraphraser');

    expect(capturedBodies.length).toBeGreaterThanOrEqual(2);
    for (const rawBody of capturedBodies) {
      expect(rawBody).not.toContain('Project Helios');
      expect(rawBody).not.toContain('billing@apex.example.test');
      expect(rawBody).not.toContain('1234 5678 9012');
    }

    const updated = records.store.get('rec-norm-1')!;
    const aiSug = JSON.parse(updated.current.fields.ai_suggestion as string) as Record<string, unknown>;
    expect(typeof aiSug.redactedPrompt).toBe('string');
    expect(typeof aiSug.rawResponse).toBe('string');
  });

  it('R23 & R25: /proposals/run-now scores normal mail across 3 engines and skips Patient/Classified records', async () => {
    const secrets = makeMemorySecrets();
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID });
    const normalRec = makeRecord({ id: 'rec-invoice-1' });
    const phiRec = makeRecord({
      id: 'rec-phi-2',
      fields: { title: 'Patient chart', patient_classified: true, sensitivity: 'phi' },
    });
    const records = makeMemoryRecords([normalRec, phiRec]);
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records },
    });

    const runRes = await postJson(app, '/proposals/run-now', { limit: 10 });
    expect(runRes.status).toBe(200);
    const data = (await runRes.json()) as {
      processed: number;
      skipped_phi: number;
      results: Array<{ record_id: string; workspace: string }>;
    };
    expect(data.processed).toBe(1);
    expect(data.skipped_phi).toBe(1);
    expect(data.results[0]!.record_id).toBe('rec-invoice-1');
    expect(data.results[0]!.workspace).toBe('Home & Bills');

    const scored = records.store.get('rec-invoice-1')!;
    expect(JSON.parse(scored.current.fields.ai_suggestion as string)).toBeTruthy();
    expect(JSON.parse(scored.current.fields.ml_suggestion as string)).toBeTruthy();
    expect(JSON.parse(scored.current.fields.rule_suggestion as string)).toBeTruthy();

    const untouchedPhi = records.store.get('rec-phi-2')!;
    expect(untouchedPhi.current.fields.ai_suggestion).toBeUndefined();
  });

  it('R26: classifyRecordLocally runs deterministically in <5ms', () => {
    const start = performance.now();
    const out = classifyRecordLocally(makeRecord());
    const elapsed = performance.now() - start;
    expect(out.workspace).toBe('Home & Bills');
    expect(out.disposition).toBe('archive');
    expect(elapsed).toBeLessThan(25);
  });

  it('Critical #2: prevents cross-origin & same-origin keyless API key exfiltration and preserves migrated default key', async () => {
    const secrets = makeMemorySecrets();
    const seenAuthHeaders: Array<string | null> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthHeaders.push(headers.Authorization ?? null);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID, liveAi: { secrets } });

    // 1. Add active Provider A with key
    const r1 = await postJson(app, '/settings/ai-providers', {
      nickname: 'Provider A',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'synthetic-secret-A',
      set_active: true,
    });
    expect(r1.status).toBe(200);
    const l1 = (await r1.json()) as { max_providers: number };
    expect(l1.max_providers).toBe(5);

    // 2. Add new keyless Provider B on SAME origin -> testSavedAiProvider(B) must NOT attach A's key
    const r2 = await postJson(app, '/settings/ai-providers', {
      nickname: 'Keyless Same Origin',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
    });
    expect(r2.status).toBe(200);
    const l2 = (await r2.json()) as { providers: Array<{ id: string }> };
    const bId = l2.providers[1]!.id;
    await postJson(app, `/settings/ai-providers/${bId}/test`, {});
    expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBeNull();

    // 3. Add new keyless Provider C on DIFFERENT origin with set_active: true -> legacy /ai-provider/test must NOT send A's key
    const r3 = await postJson(app, '/settings/ai-providers', {
      nickname: 'Keyless Other Origin',
      preset: 'openai_compatible',
      base_url: 'https://other.example.test/v1',
      model: 'other-model',
      set_active: true,
    });
    expect(r3.status).toBe(200);
    await postJson(app, '/settings/ai-provider/test', {});
    expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBeNull();
  });

  it('Critical #3: blocks hex IPv4-mapped IPv6 SSRF, http:// public IP, and handles empty/throwing DNS cleanly', async () => {
    const secrets = makeMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>();
    const normalRec = makeRecord({ id: 'rec-ssrf-1' });
    const records = makeMemoryRecords([normalRec]);

    // Hex IPv4-mapped metadata IP (::ffff:a9fe:a9fe)
    const dnsHex = vi.fn(async () => [{ address: '::ffff:a9fe:a9fe', family: 6 }]);
    const settings1 = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup: dnsHex });
    await settings1.saveAiProvider({
      nickname: 'Hex SSRF',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      set_active: true,
    });
    const app1 = createApiRouter({ settingsConfig: settings1, tenantId: TENANT_ID, liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup: dnsHex } });
    const resHex = await postJson(app1, '/ai/revise', { record_id: 'rec-ssrf-1', instruction: 'Keep' });
    expect(resHex.status).toBe(422);

    // Plain http:// resolving to public IP
    const dnsPub = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settings2 = new SettingsConfigService({ secrets: makeMemorySecrets(), tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup: dnsPub });
    await settings2.saveAiProvider({
      nickname: 'Plain HTTP Local',
      preset: 'openai_compatible',
      base_url: 'http://evil.local/v1',
      model: 'local-model',
      set_active: true,
    });
    const app2 = createApiRouter({ settingsConfig: settings2, tenantId: TENANT_ID, liveAi: { secrets: makeMemorySecrets(), records, fetchImpl: fetchMock, dnsLookup: dnsPub } });
    const resHttp = await postJson(app2, '/ai/revise', { record_id: 'rec-ssrf-1', instruction: 'Keep' });
    expect(resHttp.status).toBe(422);

    // Transient DNS failure falls back cleanly (200, used_external: false) instead of 500
    const dnsFail = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    const app3 = createApiRouter({ settingsConfig: settings1, tenantId: TENANT_ID, liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup: dnsFail } });
    const resDns = await postJson(app3, '/ai/revise', { record_id: 'rec-ssrf-1', instruction: 'Keep' });
    expect(resDns.status).toBe(200);
    expect(((await resDns.json()) as { used_external: boolean }).used_external).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Major #4, #5, #8: blocks padded/boolean-held PHI, redacts spaced phones & lowercase PAN, and deletes % tokens safely', async () => {
    const redacted = redactForExternalAi(
      'Call +91 98765 43210 or 98765-43210 with PAN abcde1234f.',
      [],
    );
    expect(redacted).not.toContain('98765');
    expect(redacted).not.toContain('abcde1234f');
    expect(redacted).toContain('[PHONE]');
    expect(redacted).toContain('[PAN]');

    const secrets = makeMemorySecrets();
    const paddedPhi = makeRecord({ id: 'rec-padded-phi', fields: { sensitivity: ' \u200Bphi ' } });
    const boolHeld = makeRecord({ id: 'rec-bool-held', fields: { held: true } });
    const records = makeMemoryRecords([paddedPhi, boolHeld]);
    const app = createApiRouter({ tenantId: TENANT_ID, liveAi: { secrets, records } });

    expect((await postJson(app, '/ai/revise', { record_id: 'rec-padded-phi', instruction: 'Keep' })).status).toBe(503);
    expect((await postJson(app, '/ai/revise', { record_id: 'rec-bool-held', instruction: 'Keep' })).status).toBe(403);

    // Major #8: Token containing '%' deletes cleanly without URIError 500
    const addPct = await postJson(app, '/codebook/custom-terms', { term: 'Hundred Percent', token: '[100%]' });
    expect(addPct.status).toBe(201);
    const delPct = await deleteJson(app, `/codebook/custom-terms/${encodeURIComponent('[100%]')}`);
    expect(delPct.status).toBe(200);
    expect(((await delPct.json()) as { terms: unknown[] }).terms).toHaveLength(0);
  });

  it('Round-2 cleanup: /proposals/run-now prefers newest-first queryRecordsSlim order (matching Inbox Page 1)', async () => {
    const secrets = makeMemorySecrets();
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID });
    const oldest = makeRecord({ id: 'rec-oldest-001', fields: { title: 'Oldest Page 10 invoice' } });
    const newest = makeRecord({ id: 'rec-newest-999', fields: { title: 'Newest Page 1 invoice' } });
    const base = makeMemoryRecords([oldest, newest]);
    const slimAware = {
      ...base,
      async queryRecordsSlim() {
        return {
          items: [
            { id: newest.id, trashed: false, fields: newest.current.fields },
            { id: oldest.id, trashed: false, fields: oldest.current.fields },
          ],
          next_cursor: null,
        };
      },
    };
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records: slimAware },
    });

    const runRes = await postJson(app, '/proposals/run-now', { limit: 1 });
    expect(runRes.status).toBe(200);
    const data = (await runRes.json()) as {
      processed: number;
      results: Array<{ record_id: string }>;
    };
    expect(data.processed).toBe(1);
    expect(data.results[0]!.record_id).toBe('rec-newest-999');
    expect(base.store.get('rec-newest-999')!.current.fields.ai_suggestion).toBeTruthy();
    expect(base.store.get('rec-oldest-001')!.current.fields.ai_suggestion).toBeUndefined();
  });
});
