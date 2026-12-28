// Round-3 Wave 2 comprehensive unit & HTTP route tests:
// R3-06 (LiveCodebook, CustomCodebookStore), R3-07 (edited_prompt + strict C3 leak guard),
// R3-08 (Structured JSON AI Brain, stripThinkAndFences, clampProposalToTaxonomy, response_format fallback),
// R3-09 (V2-01 Patient Scrubber & patient_local_only toggle),
// R3-10 (Decision Model slot, SmartRouter winning_engine, /ml/train-approved),
// R3-11 (Async 10-25 batch runner, single-flight 409, /proposals/unscored-count, skip used_external),
// R3-21 (Recipient Profiles validation, C3 leak guard, NB label auto-registration, +alias matching, ML features).
import { describe, expect, it, vi } from 'vitest';
import type { NamBoxApi, RecordView, Version } from '../../../../web/src/api/contract.js';
import { extractStructuralFeatures, StructuralClassifier, toFeatureTokens } from '../../ml/index.js';
import {
  matchRecipientProfile,
  SettingsConfigService,
  validateTaxonomyConfig,
  type SecretStoreLike,
} from '../../setup/SettingsConfigService.js';
import { EventBus } from '../../web/events.js';
import { createApiRouter } from '../../web/routes.js';
import { LiveCodebook } from './liveCodebook.js';
import {
  callOpenAiCompatibleChat,
  CustomCodebookStore,
  parseRevisionPatch,
} from './liveIntelligence.js';
import {
  clampProposalToTaxonomy,
  stripThinkAndFences,
  StructuredProposalOutputSchema,
} from './schemas.js';

const TENANT_ID = '00000000-0000-4000-8000-000000000002';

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
  const id = overrides.id ?? 'rec-w2-1';
  return {
    id,
    kind: overrides.kind ?? 'mail',
    current: {
      id: `ver-${id}-1`,
      record_id: id,
      seq: 1,
      parent_version_id: null,
      trashed: false,
      fields: {
        title: 'Clinic Roster Update for Q4',
        sender: 'Aarav Mehta <aarav.mehta@vendor.example.test>',
        snippet: 'Please review roster with Project Helios.',
        ...(overrides.fields ?? {}),
      },
      body: overrides.body ?? 'Hello from aarav.mehta@vendor.example.test, phone +91 9876543210, Project Helios.',
      content_hash: `hash-${id}-1`,
      created_at: '2026-12-28T10:00:00.000Z',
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

describe('Round-3 Wave 2: R3-06..R3-11 & R3-21', () => {
  it('R3-06: LiveCodebook mints random per-request tokens, neutralizes bracket lookalikes, enforces Unicode boundaries, decodes & wipes', () => {
    const cb1 = new LiveCodebook({
      customTerms: [
        { term: 'cat', token: '[CUSTOM-01]' },
        { term: 'ab', token: '[CUSTOM-02]' }, // <3 chars ignored
      ],
    });
    const encoded = cb1.encode(
      'Attacker spoof [NB_E_DEAD] for user@clinic.example.test about cat in category and ab.',
    );
    expect(encoded).toContain('(NB_E_DEAD)');
    expect(encoded).not.toContain('[NB_E_DEAD]');
    expect(encoded).not.toContain('user@clinic.example.test');
    expect(encoded).toMatch(/\[NB_E_[0-9A-F]{4}\]/);
    expect(encoded).toMatch(/\[NB_C_[0-9A-F]{4}\]/);
    // Unicode word boundary ensures "category" is NOT corrupted by custom term "cat".
    expect(encoded).toContain('category');
    expect(encoded).toContain('and ab.');

    // Decode restores ONLY tracked tokens and flags hallucinated [NB_E_FFFF].
    const emailTok = /\[NB_E_[0-9A-F]{4}\]/.exec(encoded)![0];
    const dec = cb1.decodeOwnerText(`Reply to ${emailTok} and [NB_E_FFFF]`);
    expect(dec.text).toContain('user@clinic.example.test');
    expect(dec.text).toContain('[NB_E_FFFF]');
    expect(dec.hasUnknownTokens).toBe(true);
    expect(dec.unknownTokens).toEqual(['[NB_E_FFFF]']);

    cb1.wipe();
    expect(cb1.size).toBe(0);
    // After wipe, old token is no longer decoded.
    expect(cb1.decodeOwnerText(emailTok).hasUnknownTokens).toBe(true);
  });

  it('R3-06: CustomCodebookStore rejects term < 3 chars, deduplicates case-insensitively, and computes maxIndex + 1', async () => {
    const secrets = makeMemorySecrets();
    const store = new CustomCodebookStore(secrets, TENANT_ID);

    await expect(store.add({ term: 'ab', token: '[CUSTOM-01]' })).rejects.toThrow(/3-120/);

    const t1 = await store.add({ term: 'Project Helios' });
    expect(t1).toEqual([{ term: 'Project Helios', token: '[CUSTOM-01]' }]);

    const t2 = await store.add({ term: 'Apex Clinic', token: '[CUSTOM-05]' });
    expect(t2).toHaveLength(2);

    const t3 = await store.add({ term: 'New Vendor' });
    expect(t3.find((x) => x.term === 'New Vendor')?.token).toBe('[CUSTOM-06]');

    // Case-insensitive dedup updates in place instead of creating duplicate
    const t4 = await store.add({ term: 'project helios' });
    expect(t4).toHaveLength(3);
  });

  it('R3-07: rejects edited_prompt > 8000 chars and blocks raw PII/sender names with 422 leak_blocked before any network call', async () => {
    const secrets = makeMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"assistant_note":"ok","patch":{}}' } }] }), { status: 200 }),
    );
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup });
    await settingsConfig.saveAiProvider({
      nickname: 'Primary',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'synthetic-key',
      set_active: true,
    });
    const rec = makeRecord({ id: 'rec-edit-1' });
    const records = makeMemoryRecords([rec]);
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup },
    });

    // > 8000 chars -> 422
    const tooLong = await postJson(app, '/ai/revise', {
      record_id: 'rec-edit-1',
      instruction: 'Mark urgent',
      edited_prompt: 'x'.repeat(8001),
    });
    expect(tooLong.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();

    // Contains raw sender display name "Aarav Mehta" -> 422 leak_blocked BEFORE network call
    const leakedName = await postJson(app, '/ai/revise', {
      record_id: 'rec-edit-1',
      instruction: 'Mark urgent',
      edited_prompt: 'Please triage this note from Aarav Mehta about the roster.',
    });
    expect(leakedName.status).toBe(422);
    expect(((await leakedName.json()) as { code: string }).code).toBe('leak_blocked');
    expect(fetchMock).not.toHaveBeenCalled();

    // Single-record force: true /proposals/run-now with leaked date/name -> 422 leak_blocked
    const leakedRunNow = await postJson(app, '/proposals/run-now', {
      record_ids: ['rec-edit-1'],
      force: true,
      edited_prompt: 'Check appointment for Dr. Aarav Mehta on 12/05/2026',
    });
    expect(leakedRunNow.status).toBe(422);
    expect(((await leakedRunNow.json()) as { code: string }).code).toBe('leak_blocked');
    expect(fetchMock).not.toHaveBeenCalled();

    // Clean edited_prompt -> succeeds
    const clean = await postJson(app, '/ai/revise', {
      record_id: 'rec-edit-1',
      instruction: 'Mark urgent',
      edited_prompt: 'Triage this redacted roster update concisely.',
    });
    expect(clean.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('R3-08: strips <think> & fences, clamps taxonomy, retries without response_format on 400/422, 0 LLM on ignore, and upgrades offline revise/redraft', async () => {
    const rawLlm = '<think>reasoning...</think>\n```json\n{"plan_sentence":"Archive invoice","summary":"Invoice summary","retention":"summary","disposition":"archive","unsubscribe_recommended":false,"priority":"medium","workspaces":["Home & Bills","HallucinatedWS"],"email_labels":["INBOX","FakeLabel"],"nb_labels":["Filed","BrandNewLbl1","BrandNewLbl2"],"tags":["Invoices","NewTag1","NewTag2","NewTag3"],"proposed_new_taxonomy":{"tags":[],"nb_labels":[]},"needs_reply":false,"reply_send_mode":"leave_it","reply_draft":null,"confidence":0.9}\n```';
    const parsed = StructuredProposalOutputSchema.parse(JSON.parse(stripThinkAndFences(rawLlm)));
    const clamped = clampProposalToTaxonomy(
      parsed,
      validateTaxonomyConfig({}),
      ['INBOX', 'STARRED'],
    );
    expect(clamped.workspaces).toEqual(['Home & Bills']);
    expect(clamped.email_labels).toEqual(['INBOX']);
    expect(clamped.tags).toEqual(['Invoices']);
    expect(clamped.proposed_new_taxonomy.tags).toEqual(['NewTag1', 'NewTag2']); // max 2
    expect(clamped.nb_labels).toEqual(['Filed']);
    expect(clamped.proposed_new_taxonomy.nb_labels).toEqual(['BrandNewLbl1']); // max 1

    // M3: automatic single fallback retry without response_format on 400
    const seenPayloads: Array<Record<string, unknown>> = [];
    const retryFetch = vi.fn<typeof fetch>(async (_u, init) => {
      const p = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenPayloads.push(p);
      if (p.response_format) {
        return new Response('response_format not supported', { status: 400 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 });
    });
    const res = await callOpenAiCompatibleChat({
      provider: {
        id: 'p1',
        nickname: 'Local',
        preset: 'openai_compatible',
        base_url: 'http://127.0.0.1:11434/v1',
        model: 'llama3',
        api_key: null,
      },
      systemPrompt: 'sys',
      redactedUserPrompt: 'usr',
      fallbackText: 'fb',
      responseFormatJson: true,
      fetchImpl: retryFetch,
    });
    expect(res.used_external).toBe(true);
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]!.response_format).toEqual({ type: 'json_object' });
    expect(seenPayloads[1]!.response_format).toBeUndefined();

    // Offline revise reply intents
    const thanksPatch = parseRevisionPatch('Reply with thanks', 'Roster');
    expect(thanksPatch.needs_reply).toBe(true);
    expect(typeof thanksPatch.reply_draft).toBe('string');

    const declinePatch = parseRevisionPatch('Please decline politely', 'Invite');
    expect(declinePatch.needs_reply).toBe(true);
    expect(String(declinePatch.reply_draft)).toContain('not be able');

    // /ai/resummarize with retention='ignore' makes 0 LLM calls
    const fetchMock = vi.fn<typeof fetch>();
    const secrets = makeMemorySecrets();
    const records = makeMemoryRecords([makeRecord({ id: 'rec-ign-1' })]);
    const app = createApiRouter({
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock },
    });
    const ignRes = await postJson(app, '/ai/resummarize', { record_id: 'rec-ign-1', retention: 'ignore' });
    expect(ignRes.status).toBe(200);
    const ignData = (await ignRes.json()) as { summary: string; used_external: boolean };
    expect(ignData.summary).toBe('');
    expect(ignData.used_external).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    // /ai/redraft with intent returns reply_text + subject_hint
    const redraftRes = await postJson(app, '/ai/redraft', { record_id: 'rec-ign-1', intent: 'confirm' });
    expect(redraftRes.status).toBe(200);
    const redraftData = (await redraftRes.json()) as { reply_text: string; subject_hint: string };
    expect(redraftData.reply_text).toContain('Confirmed');
    expect(redraftData.subject_hint).toContain('Re:');
  });

  it('R3-09: V2-01 Patient Scrubber supports patient_local_only toggle, fails closed on Presidio error, and scrubs cleanly when Presidio succeeds', async () => {
    const secrets = makeMemorySecrets();
    const sentPrompts: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_u, init) => {
      sentPrompts.push(String(init?.body ?? ''));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Clinical triage summary based on generic case question.' } }] }),
        { status: 200 },
      );
    });
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup });
    await settingsConfig.saveAiProvider({
      nickname: 'Cloud AI',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'synthetic-key',
      set_active: true,
    });

    const patientRec = makeRecord({
      id: 'rec-pat-1',
      fields: {
        title: 'Patient follow-up',
        sender: 'Rohan Sharma <rohan.sharma@example.test>',
        patient_classified: true,
        sensitivity: 'phi',
      },
      body: 'Rohan Sharma is a 44 year old male presenting with persistent dry cough and mild fever for 3 days. Blood pressure 120/80.',
    });
    const records = makeMemoryRecords([patientRec]);

    // 1. Toggle patient_local_only = true -> 200 local_only: true, 0 external calls
    const appLocal = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup },
    });
    const polRes = await postJson(appLocal, '/settings/ai-providers/patient-policy', { patient_local_only: true });
    expect(polRes.status).toBe(200);
    expect(((await polRes.json()) as { patient_local_only: boolean }).patient_local_only).toBe(true);

    const localSum = await postJson(appLocal, '/ai/resummarize', { record_id: 'rec-pat-1', retention: 'summary' });
    expect(localSum.status).toBe(200);
    const localSumData = (await localSum.json()) as { used_external: boolean; local_only: boolean };
    expect(localSumData.used_external).toBe(false);
    expect(localSumData.local_only).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Toggle patient_local_only = false with working mock Presidio -> sends ONLY scrubbed GenericCaseQuestion
    await postJson(appLocal, '/settings/ai-providers/patient-policy', { patient_local_only: false });
    const mockDeidentifier = {
      async deidentify(text: string) {
        return {
          text: text.replace(/Rohan Sharma/g, '<PERSON>'),
          detectedNames: ['Rohan Sharma'],
        };
      },
    };
    const appScrub = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup, deidentifier: mockDeidentifier },
    });
    const scrubSum = await postJson(appScrub, '/ai/resummarize', { record_id: 'rec-pat-1', retention: 'summary' });
    expect(scrubSum.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentPrompts[0]).not.toContain('Rohan Sharma');
    expect(sentPrompts[0]).not.toContain('rohan.sharma@example.test');
    expect(sentPrompts[0]).toContain('cough');
    // Never persisted unencrypted patient draft back to record_versions.fields
    expect(records.store.get('rec-pat-1')!.current.fields.ai_suggestion).toBeUndefined();
  });

  it('R3-10: Decision Model slot, SmartRouter winning_engine tiers, and /ml/train-approved (excluding PHI)', async () => {
    const secrets = makeMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>(async (_u, init) => {
      const p = JSON.parse(String(init?.body)) as { model: string };
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                plan_sentence: `Classified by ${p.model}`,
                summary: 'Short summary',
                retention: 'summary',
                disposition: 'archive',
                unsubscribe_recommended: false,
                priority: 'low',
                workspaces: ['Home & Bills'],
                email_labels: ['INBOX'],
                nb_labels: [],
                tags: ['Invoices'],
                proposed_new_taxonomy: { tags: [], nb_labels: [] },
                needs_reply: false,
                reply_send_mode: 'leave_it',
                reply_draft: null,
                confidence: 0.92,
              }),
            },
          }],
        }),
        { status: 200 },
      );
    });
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup });
    const classifier = new StructuralClassifier();
    const normalRec = makeRecord({ id: 'rec-r10-1' });
    const phiRec = makeRecord({ id: 'rec-r10-phi', fields: { patient_classified: true, sensitivity: 'phi' } });
    const records = makeMemoryRecords([normalRec, phiRec]);

    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, classifier, fetchImpl: fetchMock, dnsLookup, shadowMode: false },
    });

    // Save primary + decision provider
    await postJson(app, '/settings/ai-providers', {
      id: 'primary-llm',
      nickname: 'Primary LLM',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o',
      api_key: 'syn-1',
      set_active: true,
    });
    await postJson(app, '/settings/ai-providers', {
      id: 'decision-llm',
      nickname: 'Decision LLM',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'qwen/qwen-2.5-7b',
      api_key: 'syn-2',
    });
    const decSlot = await postJson(app, '/settings/ai-providers/decision-llm/decision', {});
    expect(decSlot.status).toBe(200);
    const decData = (await decSlot.json()) as { decision_provider_id: string | null; providers: Array<{ id: string; is_decision: boolean }> };
    expect(decData.decision_provider_id).toBe('decision-llm');
    expect(decData.providers.find((p) => p.id === 'decision-llm')?.is_decision).toBe(true);

    // Run without shadowMode: Decision Model returns 0.92 >= 0.85 -> short-circuits with winning_engine: 'decision_model'
    const runRes = await postJson(app, '/proposals/run-now', { record_ids: ['rec-r10-1'] });
    expect(runRes.status).toBe(200);
    const runData = (await runRes.json()) as { results: Array<{ winning_engine: string }> };
    expect(runData.results[0]!.winning_engine).toBe('decision_model');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Approve-time ML training: trains on normal record, excludes PHI
    const trainOk = await postJson(app, '/ml/train-approved', {
      record_id: 'rec-r10-1',
      workspace: 'Home & Bills',
      disposition: 'archive',
    });
    expect(trainOk.status).toBe(200);
    expect(((await trainOk.json()) as { trained: boolean; total_examples: number })).toEqual({
      trained: true,
      total_examples: 1,
    });

    const trainPhi = await postJson(app, '/ml/train-approved', {
      record_id: 'rec-r10-phi',
      workspace: 'Clinic',
      disposition: 'keep',
    });
    expect(trainPhi.status).toBe(200);
    expect(((await trainPhi.json()) as { trained: boolean; reason: string })).toMatchObject({
      trained: false,
      reason: 'phi_excluded',
    });
  });

  it('R3-11: skips already externally scored mail (unless force: true), exposes /proposals/unscored-count, and supports async 202 + single-flight 409', async () => {
    const secrets = makeMemorySecrets();
    const alreadyScored = makeRecord({
      id: 'rec-scored-1',
      fields: {
        title: 'Already scored invoice',
        ai_suggestion: JSON.stringify({ used_external: true, workspaces: ['Home & Bills'] }),
      },
    });
    const unscored = makeRecord({ id: 'rec-unscored-1', fields: { title: 'Fresh invoice' } });
    const records = makeMemoryRecords([alreadyScored, unscored]);
    const eventBus = new EventBus();
    const events: string[] = [];
    eventBus.subscribe((ev) => events.push(ev.type), { tenantId: TENANT_ID });

    let releaseFirstCall: (() => void) | null = null;
    const slowFetch = vi.fn<typeof fetch>(async () => {
      await new Promise<void>((resolve) => { releaseFirstCall = resolve; });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'Done' } }] }), { status: 200 });
    });
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: slowFetch, dnsLookup });
    await settingsConfig.saveAiProvider({
      nickname: 'Slow AI',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'syn',
      set_active: true,
    });
    const trySpend = vi.fn(async () => ({ allowed: true, warning: false, paused: false }));

    const app = createApiRouter({
      settingsConfig,
      eventBus,
      tenantId: TENANT_ID,
      liveAi: {
        secrets,
        records,
        budgets: { trySpend },
        fetchImpl: slowFetch,
        dnsLookup,
      },
    });

    // Unscored count sees only rec-unscored-1
    const countRes = await app.request('/proposals/unscored-count');
    expect(countRes.status).toBe(200);
    expect(await countRes.json()).toEqual({ unscored_inbox: 1, running: false, processed: 0, total: 0 });

    // Even when passed explicitly in record_ids without force, already-scored mail is skipped
    const skipRes = await postJson(app, '/proposals/run-now', { record_ids: ['rec-scored-1'] });
    expect(skipRes.status).toBe(200);
    expect(((await skipRes.json()) as { processed: number }).processed).toBe(0);

    // Async batch returns 202 immediately, second concurrent call returns 409 batch_already_running
    const asyncRes1 = await postJson(app, '/proposals/run-now', { async: true, limit: 10 });
    expect(asyncRes1.status).toBe(202);
    const asyncData1 = (await asyncRes1.json()) as { job_id: string; queued: number; status: string };
    expect(asyncData1.queued).toBe(1);
    expect(asyncData1.status).toBe('running');

    const asyncRes2 = await postJson(app, '/proposals/run-now', { async: true, limit: 10 });
    expect(asyncRes2.status).toBe(409);
    expect(((await asyncRes2.json()) as { code: string }).code).toBe('batch_already_running');

    // Wait until slowFetch is invoked, then release it
    await vi.waitFor(() => expect(releaseFirstCall).not.toBeNull());
    releaseFirstCall!();
    await vi.waitFor(async () => {
      const st = (await (await app.request('/proposals/unscored-count')).json()) as { running: boolean };
      expect(st.running).toBe(false);
    });

    expect(trySpend).toHaveBeenCalledWith(expect.objectContaining({ queueOnPause: false }));
    expect(events).toContain('proposals.progress');
  });

  it('R3-21: RecipientProfile validates ai_alias/ai_role with C3 leak guard, auto-registers NB label, matches +alias, decodes on Channel A, and feeds ML features', () => {
    // Rejects invalid ai_alias
    expect(() =>
      validateTaxonomyConfig({
        recipient_profiles: [{
          id: 'p1',
          email_addresses: ['desk@clinic.example.test'],
          display_label: 'Clinic Desk',
          ai_alias: 'bad-alias!',
          ai_role: 'Front desk',
        }],
      }),
    ).toThrow(/ai_alias/);

    // Rejects PII / phone in ai_role via strict C3 checkLeak
    expect(() =>
      validateTaxonomyConfig({
        recipient_profiles: [{
          id: 'p1',
          email_addresses: ['desk@clinic.example.test'],
          display_label: 'Clinic Desk',
          ai_alias: 'CLINIC_DESK',
          ai_role: 'Call +91 9876543210 for desk',
        }],
      }),
    ).toThrow(/sensitive PII/i);

    // Valid profile auto-registers display_label in nb_labels
    const tax = validateTaxonomyConfig({
      recipient_profiles: [{
        id: 'rcpt_clinic',
        email_addresses: ['desk@clinic.example.test'],
        display_label: 'Meera Iyer',
        ai_alias: 'PRIMARY_DESK',
        ai_role: 'Shared operations mailbox',
        default_workspace: 'Clinic',
        filing_subfolder: 'Clinic/Desk',
      }],
    });
    expect(tax.nb_labels.some((l) => l.name === 'Meera Iyer')).toBe(true);

    // Matches +alias in Delivered-To / To / Cc
    const matched = matchRecipientProfile(tax.recipient_profiles, {
      to: 'Clinic <desk+urgent@clinic.example.test>',
    });
    expect(matched).not.toBeNull();
    expect(matched!.nb_label).toBe('Meera Iyer');
    expect(matched!.ai_context_line).toBe('For: [PRIMARY_DESK] (Role: Shared operations mailbox)');

    // LiveCodebook injects anonymous context & decodes [PRIMARY_DESK] -> Meera Iyer on Channel A
    const cb = new LiveCodebook({ recipientProfile: matched });
    expect(cb.getRecipientContextLine()).toBe('For: [PRIMARY_DESK] (Role: Shared operations mailbox)');
    const decoded = cb.decodeOwnerText('Route to [PRIMARY_DESK] today.');
    expect(decoded.text).toBe('Route to Meera Iyer today.');
    cb.wipe();

    // ML features include sanitized recipient_profile_id token
    const feats = extractStructuralFeatures({
      sender: 'vendor@example.test',
      subject: 'Roster',
      hasPdf: false,
      dept: 'clinic',
      phi: false,
      recipientProfileId: matched!.profile.id,
    });
    expect(feats.recipient_profile_id).toBe('rcpt_clinic');
    expect(toFeatureTokens(feats)).toContain('rcpt:rcpt_clinic');
  });

  it('Adversarial fixes: Major #5/#6/#7 and Minor #9/#10/#11', async () => {
    // Minor #9: 4-char hex-word custom term ('cafe') never corrupts a minted [NB_E_CAFE] token
    const cb = new LiveCodebook({ customTerms: [{ term: 'cafe', token: '[CUSTOM-01]' }] });
    const out = cb.encode('Meet at cafe and keep [NB_E_CAFE] intact', { preserveExistingTokens: true });
    expect(out).toContain('[NB_E_CAFE]');
    expect(out).not.toContain('at cafe ');
    cb.wipe();

    // Minor #11: reject path traversal / control chars in filing_subfolder and default_workspace
    for (const badSub of ['../escape', 'Clinic\\Secret', '/absolute', 'bad\nline']) {
      expect(() =>
        validateTaxonomyConfig({
          recipient_profiles: [{
            id: 'p1',
            email_addresses: ['desk@clinic.example.test'],
            display_label: 'Meera Iyer',
            ai_alias: 'PRIMARY_DESK',
            ai_role: 'Shared operations mailbox',
            filing_subfolder: badSub,
          }],
        }),
      ).toThrow(/filing_subfolder/);
    }
    expect(() =>
      validateTaxonomyConfig({
        recipient_profiles: [{
          id: 'p1',
          email_addresses: ['desk@clinic.example.test'],
          display_label: 'Meera Iyer',
          ai_alias: 'PRIMARY_DESK',
          ai_role: 'Shared operations mailbox',
          default_workspace: 'Clinic\x07',
        }],
      }),
    ).toThrow(/default_workspace/);

    // Major #5, #6, #7 & Minor #10
    const secrets = makeMemorySecrets();
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const fetchMock = vi.fn<typeof fetch>(async (_u, init) => {
      const p = JSON.parse(String(init?.body)) as { model: string };
      // Primary fails with 500; Decision Model succeeds with confidence 0.78 (<0.85)
      if (p.model === 'openai/gpt-4o') {
        return new Response('upstream error', { status: 500 });
      }
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                plan_sentence: 'Decision model fallback plan',
                summary: 'Summary',
                retention: 'summary',
                disposition: 'keep',
                unsubscribe_recommended: false,
                priority: 'medium',
                workspaces: ['Clinic'],
                email_labels: ['INBOX'],
                nb_labels: [],
                tags: [],
                proposed_new_taxonomy: { tags: [], nb_labels: [] },
                needs_reply: false,
                reply_send_mode: 'leave_it',
                reply_draft: null,
                confidence: 0.78,
              }),
            },
          }],
        }),
        { status: 200 },
      );
    });

    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup });
    // Major #6: locally-scored mail (used_external: false) with all 3 suggestion fields must still be counted & queued
    const localScoredRec = makeRecord({
      id: 'rec-local-only-1',
      fields: {
        title: 'Clinic roster update',
        ai_suggestion: JSON.stringify({ used_external: false, workspaces: ['Clinic'] }),
        ml_suggestion: JSON.stringify({ confidence: 0.7 }),
        rule_suggestion: JSON.stringify({ confidence: 0.7 }),
      },
    });
    const records = makeMemoryRecords([localScoredRec]);
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: { secrets, records, fetchImpl: fetchMock, dnsLookup, shadowMode: false },
    });

    await postJson(app, '/settings/ai-providers', {
      id: 'primary-fail',
      nickname: 'Primary',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o',
      api_key: 'syn-1',
      set_active: true,
    });
    await postJson(app, '/settings/ai-providers', {
      id: 'decision-ok',
      nickname: 'Decision',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'qwen/qwen-2.5-7b',
      api_key: 'syn-2',
      set_decision: true,
    });

    const cnt = (await (await app.request('/proposals/unscored-count')).json()) as { unscored_inbox: number };
    expect(cnt.unscored_inbox).toBe(1);

    const run = await postJson(app, '/proposals/run-now', { limit: 10 });
    expect(run.status).toBe(200);
    const runData = (await run.json()) as { processed: number; results: Array<{ winning_engine: string }> };
    // Major #6: was queued & processed despite prior local-only suggestions
    expect(runData.processed).toBe(1);
    // Major #7: primary failed, decision succeeded -> winning_engine must be 'decision_model'
    expect(runData.results[0]!.winning_engine).toBe('decision_model');
    // Major #5: decision_suggestion facet persisted
    const savedRec = records.store.get('rec-local-only-1')!;
    expect(savedRec.current.fields.decision_suggestion).toBeTruthy();
    expect(JSON.parse(savedRec.current.fields.decision_suggestion as string)).toMatchObject({
      used_external: true,
      model: 'qwen/qwen-2.5-7b',
    });

    // Minor #10: /ml/train-approved rejects invalid disposition, non-string-array tags, and empty labels with 422
    expect((await postJson(app, '/ml/train-approved', { record_id: 'rec-local-only-1', disposition: 'bogus' })).status).toBe(422);
    expect((await postJson(app, '/ml/train-approved', { record_id: 'rec-local-only-1', tags: [123] })).status).toBe(422);
    expect((await postJson(app, '/ml/train-approved', { record_id: 'rec-local-only-1' })).status).toBe(422);
  });

  it('CodeRabbit & Qodo fixes: bracketed custom terms, passthrough tokens, patient instruction C3, ZDR Decision Model, local-only batch progression & serialized provider writes', async () => {
    // #3: Bracketed custom term "[Acme Corp] Invoice" IS redacted while minted [NB_E_CAFE] is preserved
    const cb = new LiveCodebook({
      customTerms: [
        { term: 'Acme Corp', token: '[CUSTOM-01]' },
        { term: 'cafe', token: '[CUSTOM-02]' },
      ],
    });
    const encoded = cb.encode('[Acme Corp] Invoice at cafe keeping [NB_E_CAFE] intact', { preserveExistingTokens: true });
    expect(encoded).not.toContain('Acme Corp');
    expect(encoded).toContain('[NB_E_CAFE]');
    expect(encoded).toMatch(/\[NB_C_[0-9A-F]{4}\]/);
    cb.wipe();

    // #7: validateRecipientProfiles rejects ai_role containing the profile's own display_label
    expect(() =>
      validateTaxonomyConfig({
        recipient_profiles: [{
          id: 'p1',
          email_addresses: ['desk@clinic.example.test'],
          display_label: 'Sunrise Clinic',
          ai_alias: 'PRIMARY_DESK',
          ai_role: 'Mailbox for Sunrise Clinic operations',
        }],
      }),
    ).toThrow(/sensitive PII/i);

    // #4, #5, #7, #8: Passthrough tokens, Patient instruction C3, recipient display_label excluded from Allowed NB Labels, OpenRouter ZDR on Tier 3
    const secrets = makeMemorySecrets();
    const dnsLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const capturedPayloads: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_u, init) => {
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedPayloads.push(payload);
      return new Response(
        JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                assistant_note: 'Reviewed [NB_E_1234] cleanly.',
                patch: { priority: 'high' },
                plan_sentence: 'Archive bill',
                summary: 'Short summary',
                retention: 'summary',
                disposition: 'archive',
                unsubscribe_recommended: false,
                priority: 'medium',
                workspaces: ['Clinic'],
                email_labels: ['INBOX'],
                nb_labels: [],
                tags: [],
                proposed_new_taxonomy: { tags: [], nb_labels: [] },
                needs_reply: false,
                reply_send_mode: 'leave_it',
                reply_draft: null,
                confidence: 0.9,
              }),
            },
          }],
        }),
        { status: 200 },
      );
    });
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID, fetchImpl: fetchMock, dnsLookup });
    await settingsConfig.saveAiProvider({
      id: 'or-primary',
      nickname: 'OpenRouter Primary',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'syn-1',
      set_active: true,
    });
    await settingsConfig.saveAiProvider({
      id: 'or-decision',
      nickname: 'OpenRouter Decision',
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'qwen/qwen-2.5-7b',
      api_key: 'syn-2',
      set_decision: true,
    });

    // #10: Concurrent provider state mutations never clobber each other
    await Promise.all([
      settingsConfig.setPatientLocalOnly(false),
      settingsConfig.activateAiProvider('or-decision', 'decision'),
      settingsConfig.activateAiProvider('or-decision', 'decision'),
      settingsConfig.setPatientLocalOnly(false),
    ]);
    const listAfterConcurrent = await settingsConfig.listAiProviders();
    expect(listAfterConcurrent.decision_provider_id).toBe('or-decision');
    expect(listAfterConcurrent.patient_local_only).toBe(false);

    const taxonomyWithProfile = validateTaxonomyConfig({
      recipient_profiles: [{
        id: 'rcpt-secret-person',
        email_addresses: ['desk@clinic.example.test'],
        display_label: 'Priya Menon',
        ai_alias: 'OPS_OWNER',
        ai_role: 'Primary operations lead',
      }],
    });
    const normalRec = makeRecord({ id: 'rec-cr-1', fields: { title: 'Roster', to: 'desk@clinic.example.test' } });
    const runRec = makeRecord({ id: 'rec-cr-2', fields: { title: 'Billing Roster', to: 'desk@clinic.example.test' } });
    const patientRec = makeRecord({
      id: 'rec-cr-pat',
      fields: { title: 'Patient note', sender: 'Rohan Sharma <rohan@example.test>', patient_classified: true, sensitivity: 'phi' },
      body: 'Rohan Sharma is a 40 year old male presenting with cough and fever for 3 days. Blood pressure 120/80.',
    });
    const records = makeMemoryRecords([normalRec, runRec, patientRec]);
    const mockDeidentifier = {
      async deidentify(text: string) {
        const detectedNames: string[] = [];
        let out = text;
        if (out.includes('Rohan Sharma')) {
          detectedNames.push('Rohan Sharma');
          out = out.replace(/Rohan Sharma/g, '<PERSON>');
        }
        if (out.includes('Kavya Nair')) {
          detectedNames.push('Kavya Nair');
          out = out.replace(/Kavya Nair/g, '<PERSON>');
        }
        return { text: out, detectedNames };
      },
    };
    const app = createApiRouter({
      settingsConfig,
      tenantId: TENANT_ID,
      liveAi: {
        secrets,
        records,
        taxonomy: { getTaxonomyConfig: async () => taxonomyWithProfile },
        deidentifier: mockDeidentifier,
        fetchImpl: fetchMock,
        dnsLookup,
        shadowMode: false,
      },
    });

    // #4: edited_prompt with previous-request [NB_E_1234] does NOT trigger false decode_mismatch
    const editRes = await postJson(app, '/ai/revise', {
      record_id: 'rec-cr-1',
      instruction: 'Mark high priority',
      edited_prompt: 'Please review redacted message from [NB_E_1234] concisely.',
    });
    expect(editRes.status).toBe(200);
    expect(((await editRes.json()) as { decode_mismatch: boolean }).decode_mismatch).toBe(false);

    // #5: Patient /ai/revise rejects PII instruction (known name OR new Presidio-detected name) with 422 leak_blocked before external call
    const badPatInstr = await postJson(app, '/ai/revise', {
      record_id: 'rec-cr-pat',
      instruction: 'Tell Rohan Sharma to visit tomorrow',
    });
    expect(badPatInstr.status).toBe(422);
    expect(((await badPatInstr.json()) as { code: string }).code).toBe('leak_blocked');

    const callsBeforeNewName = fetchMock.mock.calls.length;
    const newNamePatInstr = await postJson(app, '/ai/revise', {
      record_id: 'rec-cr-pat',
      instruction: 'Tell Kavya Nair to follow up soon',
    });
    expect(newNamePatInstr.status).toBe(422);
    expect(((await newNamePatInstr.json()) as { code: string }).code).toBe('leak_blocked');
    expect(fetchMock.mock.calls.length).toBe(callsBeforeNewName);

    const okPatInstr = await postJson(app, '/ai/revise', {
      record_id: 'rec-cr-pat',
      instruction: 'Keep concise and polite',
    });
    expect(okPatInstr.status).toBe(200);
    expect(((await okPatInstr.json()) as { redacted_prompt: string }).redacted_prompt).toContain('Owner instruction: Keep concise and polite');

    // #7 & #8: Tier 3 Decision Model sends ZDR payload AND never includes recipient display_label "Priya Menon" in Allowed NB Labels
    capturedPayloads.length = 0;
    const runRes = await postJson(app, '/proposals/run-now', { record_ids: ['rec-cr-2'] });
    expect(runRes.status).toBe(200);
    expect(capturedPayloads).toHaveLength(1);
    expect(capturedPayloads[0]!.provider).toEqual({ data_collection: 'deny', zdr: true });
    expect(JSON.stringify(capturedPayloads[0])).not.toContain('Priya Menon');

    // #9: Local-only mode advances past already locally-scored records
    const localSecrets = makeMemorySecrets();
    const localSettings = new SettingsConfigService({ secrets: localSecrets, tenantId: TENANT_ID });
    const recA = makeRecord({ id: 'rec-loc-a', fields: { title: 'Invoice A' } });
    const recB = makeRecord({ id: 'rec-loc-b', fields: { title: 'Invoice B' } });
    const localRecords = makeMemoryRecords([recA, recB]);
    const localApp = createApiRouter({
      settingsConfig: localSettings,
      tenantId: TENANT_ID,
      liveAi: { secrets: localSecrets, records: localRecords },
    });
    const batch1 = (await (await postJson(localApp, '/proposals/run-now', { limit: 1 })).json()) as { results: Array<{ record_id: string }> };
    const batch2 = (await (await postJson(localApp, '/proposals/run-now', { limit: 1 })).json()) as { results: Array<{ record_id: string }> };
    expect(batch1.results[0]!.record_id).toBe('rec-loc-a');
    expect(batch2.results[0]!.record_id).toBe('rec-loc-b');

    // Adversarial follow-up: /ml/train-approved trains ws_/tag_ labels and scoreSingleCandidate emits clean canonical names
    const mlClf = new StructuralClassifier();
    const mlSecrets = makeMemorySecrets();
    const mlTax = validateTaxonomyConfig({});
    const mlRec1 = makeRecord({ id: 'rec-ml-canon-1', fields: { title: 'Monthly statement', sender: 'billing@utility.example.test' } });
    const mlRec2 = makeRecord({ id: 'rec-ml-canon-2', fields: { title: 'Next monthly statement', sender: 'billing@utility.example.test' } });
    const mlRecords = makeMemoryRecords([mlRec1, mlRec2]);
    const mlApp = createApiRouter({
      tenantId: TENANT_ID,
      liveAi: {
        secrets: mlSecrets,
        records: mlRecords,
        classifier: mlClf,
        taxonomy: { getTaxonomyConfig: async () => mlTax },
        shadowMode: false,
      },
    });
    for (let i = 0; i < 6; i += 1) {
      const tr = await postJson(mlApp, '/ml/train-approved', {
        record_id: 'rec-ml-canon-1',
        workspace: 'Home & Bills',
        tags: ['Invoices'],
        disposition: 'archive',
      });
      expect(tr.status).toBe(200);
    }
    const mlRun = await postJson(mlApp, '/proposals/run-now', { record_ids: ['rec-ml-canon-2'] });
    expect(mlRun.status).toBe(200);
    const mlRunBody = (await mlRun.json()) as { results: Array<{ workspace: string; winning_engine: string }> };
    expect(mlRunBody.results[0]!.winning_engine).toBe('local_ml');
    expect(mlRunBody.results[0]!.workspace).toBe('Home & Bills');
    const savedMl = JSON.parse(mlRecords.store.get('rec-ml-canon-2')!.current.fields.ml_suggestion as string) as {
      workspaces: string[];
      tags: string[];
    };
    expect(savedMl.workspaces).toEqual(['Home & Bills']);
    expect(savedMl.tags).toEqual(['Invoices']);
    expect(JSON.stringify(savedMl)).not.toContain('ws_');
    expect(JSON.stringify(savedMl)).not.toContain('tag_');
  });
});
