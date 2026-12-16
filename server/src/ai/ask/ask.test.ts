// C5 acceptance: no zero-retention flag -> nothing sent; malformed answer -> no suggestion;
// unknown code -> owner card; a second try uses fresh codes, re-runs the leak check and goes
// through the budget; no lasting code map in stored tables; exact request/answer stored per tenant
// under RLS (encrypted for patient mail); fixed request opening byte-for-byte identical across mails.
// No test calls the real OpenRouter.
import { randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { createApp } from '../../app.js';
import { Keyring } from '../../secrets/keyring.js';
import { createApiRouter } from '../../web/routes.js';
import { CodeSpellingMemory, decodeText } from '../decode/decoder.js';
import type { PresidioClient } from '../encode/presidio.js';
import { InMemoryBlockLog } from '../leak/leak.js';
import { AiAsker, type AskInput, type BudgetGate } from './ask.js';
import { FakeOpenRouterTransport, HttpOpenRouterTransport } from './openrouter.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const emptyPresidio: PresidioClient = {
  analyze: async () => [],
};

const FIXED_NOW = new Date('2027-02-01T09:00:00Z');
const WORKSPACE_TAGS = ['Clinic', 'Company', 'Personal'];
const GENERAL_RULES = ['Keep routine updates in archive.'];

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xc5000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `OpenRouter tenant ${tenants}`);
  return id;
}

function makeKeyring(): Keyring {
  return new Keyring([{ version: 1, key: randomBytes(32) }]);
}

function sampleInput(overrides: Partial<AskInput> = {}): AskInput {
  return {
    mailId: '0190e000-0000-7000-8000-000000000001',
    model: 'synthetic/model-a',
    budget: 'ordinary',
    phi: false,
    zeroDataRetention: true,
    promptConfig: {
      workspaceTags: WORKSPACE_TAGS,
      generalRules: GENERAL_RULES,
    },
    encodeInput: {
      parties: [
        { kind: 'person', names: ['Asha Menon'], addresses: ['asha@vendor.example.test'], role: 'vendor' },
        { kind: 'org', names: ['Kaveri Labs'], addresses: ['billing@kaveri.example.test'], role: 'supplier' },
      ],
      fields: {
        subject: 'Invoice from Kaveri Labs',
        firstLines: 'Asha Menon from Kaveri Labs sent the monthly invoice for Rs 12,500.',
      },
    },
    ...overrides,
  };
}

function extractCodes(userContent: string): { person: string; org: string } {
  const parsed = JSON.parse(userContent) as { parties: { code: string; kind: string }[] };
  return {
    person: parsed.parties.find((p) => p.kind === 'person')!.code,
    org: parsed.parties.find((p) => p.kind === 'org')!.code,
  };
}

describe('OpenRouter: ask, validate, decode (C5)', () => {
  it('refuses to send anything when zero data retention is not set', async () => {
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport(() => '{"tags":["Company"],"action":"archive","summary":"ok"}');
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW });

    const res = await asker.ask(sampleInput({ zeroDataRetention: false }));
    expect(res).toEqual({ ok: false, reason: 'zero_data_retention_required' });
    expect(transport.sent).toHaveLength(0);
  });

  it('produces no suggestion for a malformed answer, and keeps out-of-list tags as new suggestions', async () => {
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport(() => 'not valid json at all');
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW });

    const bad = await asker.ask(sampleInput());
    expect(bad).toMatchObject({ ok: false, reason: 'malformed_answer' });

    // Valid answer with one known tag, one new suggestion, and a code spelling variant (space instead of underscore).
    transport.setHandler((req) => {
      const { person, org } = extractCodes(req.messages[1]!.content);
      const spacedOrg = org.replace('_', ' ').toLowerCase();
      return JSON.stringify({
        tags: ['Company', 'Tax Filing'],
        action: 'archive',
        summary: `Invoice from ${spacedOrg} sent by ${person}.`,
      });
    });

    const good = await asker.ask(sampleInput());
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.suggestion.knownTags).toEqual(['Company']);
      expect(good.suggestion.newSuggestions).toEqual(['Tax Filing']);
      expect(good.suggestion.action).toBe('archive');
      expect(good.suggestion.summary).toBe('Invoice from Kaveri Labs sent by Asha Menon.');
    }
  });

  it('creates a DecodeMismatch owner card on an unknown code and resolves it via HTTP without leaking names to audit', async () => {
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport(() => JSON.stringify({
      tags: ['Company'],
      action: 'keep',
      summary: 'Follow up with PERSON_999 about the invoice.',
    }));
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW });

    const res = await asker.ask(sampleInput());
    expect(res.ok).toBe(false);
    if (res.ok || res.reason !== 'unmatched_code') throw new Error('expected unmatched_code');

    expect(res.mismatch).toMatchObject({
      unmatched_code: 'PERSON_999',
      state: 'open',
      candidates: expect.arrayContaining(['Asha Menon', 'Kaveri Labs']),
    });

    // Wire through the A4 HTTP router and test GET + POST /decode-mismatches.
    const router = createApiRouter({ decode: asker.decodeMismatches });
    const listRes = await router.request('/decode-mismatches');
    expect(listRes.status).toBe(200);
    const list = await listRes.json() as { id: string; state: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(res.mismatch.id);

    // Invalid candidate -> 422.
    const badRes = await router.request(`/decode-mismatches/${res.mismatch.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'k1' },
      body: JSON.stringify({ map_to: 'Someone Not In Mail' }),
    });
    expect(badRes.status).toBe(422);

    // Valid resolution -> 200 mapped; repeat -> 409.
    const okRes = await router.request(`/decode-mismatches/${res.mismatch.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'k2' },
      body: JSON.stringify({ map_to: 'Asha Menon' }),
    });
    expect(okRes.status).toBe(200);
    expect((await okRes.json() as { state: string }).state).toBe('mapped');

    const dupRes = await router.request(`/decode-mismatches/${res.mismatch.id}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'k3' },
      body: JSON.stringify({ made_up: true }),
    });
    expect(dupRes.status).toBe(409);

    // Audit events must never contain the real name.
    const auditDump = await withTenant(app, tenant, (tx) => tx<{ dump: string }[]>`
      SELECT coalesce(string_agg(row_to_json(a)::text, ' '), '') AS dump FROM audit_events a`);
    expect(auditDump[0]!.dump).not.toContain('Asha Menon');
  });

  it('a second try uses fresh codes, re-runs the leak check, and goes through the budget gate', async () => {
    const tenant = await newTenant();
    let allowBudget = true;
    const budgetGate: BudgetGate = {
      check: async () => (allowBudget ? { ok: true } : { ok: false, reason: 'monthly limit reached' }),
    };
    const transport = new FakeOpenRouterTransport((req) => {
      const { person } = extractCodes(req.messages[1]!.content);
      return JSON.stringify({ tags: ['Company'], action: 'keep', summary: `Check with ${person}.` });
    });
    const blockLog = new InMemoryBlockLog();
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog, budgetGate, now: () => FIXED_NOW });

    const first = await asker.ask(sampleInput({ model: 'synthetic/model-a' }));
    expect(first.ok).toBe(true);
    const firstCodes = extractCodes(transport.sent[0]!.messages[1]!.content);

    // Budget switched to refuse -> second try blocked before calling OpenRouter.
    allowBudget = false;
    const refused = await asker.ask(sampleInput({ model: 'synthetic/model-b' }));
    expect(refused).toEqual({ ok: false, reason: 'budget_refused', detail: 'monthly limit reached' });
    expect(transport.sent).toHaveLength(1);

    // Budget re-enabled -> second try uses fresh codes and re-runs leak check.
    allowBudget = true;
    const leaked = await asker.ask(sampleInput({
      model: 'synthetic/model-b',
      promptConfig: { workspaceTags: WORKSPACE_TAGS, generalRules: ['Always escalate Asha Menon'] },
    }));
    expect(leaked).toMatchObject({ ok: false, reason: 'leak_blocked' });
    expect(blockLog.blocks).toHaveLength(1);
    expect(transport.sent).toHaveLength(1);

    const second = await asker.ask(sampleInput({ model: 'synthetic/model-b' }));
    expect(second.ok).toBe(true);
    expect(transport.sent).toHaveLength(2);
    const secondCodes = extractCodes(transport.sent[1]!.messages[1]!.content);
    expect(secondCodes.person).not.toBe(firstCodes.person);
    expect(secondCodes.org).not.toBe(firstCodes.org);
  });

  it('stores no lasting code-to-name map in Postgres after a request ends', async () => {
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport((req) => {
      const { person, org } = extractCodes(req.messages[1]!.content);
      return JSON.stringify({ tags: ['Company'], action: 'archive', summary: `Archive ${org} mail from ${person}.` });
    });
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW });

    const res = await asker.ask(sampleInput());
    expect(res.ok).toBe(true);

    // Scan every stored record version and audit event: real names must never appear alongside codes.
    const dump = await withTenant(app, tenant, (tx) => tx<{ versions: string; audit: string }[]>`
      SELECT
        (SELECT coalesce(string_agg(v::text, ' '), '') FROM record_versions v) AS versions,
        (SELECT coalesce(string_agg(a::text, ' '), '') FROM audit_events a) AS audit`);
    for (const realName of ['Asha Menon', 'Kaveri Labs', 'asha@vendor.example.test', 'billing@kaveri.example.test']) {
      expect(dump[0]!.versions).not.toContain(realName);
      expect(dump[0]!.audit).not.toContain(realName);
    }
  });

  it('stores exact request and answer per tenant under RLS, encrypted for patient mail', async () => {
    const tenantA = await newTenant();
    const tenantB = await newTenant();
    const keyring = makeKeyring();
    const transport = new FakeOpenRouterTransport(() => JSON.stringify({
      tags: ['Clinic'],
      action: 'keep',
      summary: 'Synthetic clinical case review.',
    }));
    const askerA = new AiAsker({ sql: app, tenantId: tenantA, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), keyring, now: () => FIXED_NOW });
    const askerB = new AiAsker({ sql: app, tenantId: tenantB, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), keyring, now: () => FIXED_NOW });

    const res = await askerA.ask(sampleInput({
      phi: true,
      encodeInput: {
        parties: [],
        fields: { caseQuestion: 'Adult in fifties with synthetic chronic cough for two weeks.' },
      },
    }));
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected ok');

    // Raw DB rows must not contain plaintext of the patient exchange.
    const rawDump = await withTenant(app, tenantA, (tx) => tx<{ dump: string }[]>`
      SELECT coalesce(string_agg(v::text, ' '), '') AS dump FROM record_versions v`);
    expect(rawDump[0]!.dump).not.toContain('synthetic chronic cough');
    expect(rawDump[0]!.dump).not.toContain('Synthetic clinical case review.');

    // Tenant A can decrypt it; Tenant B cannot see it under RLS.
    const loadedA = await askerA.exchanges.get(res.suggestion.exchangeId);
    expect(loadedA).toMatchObject({ phi: true });
    expect(loadedA!.sent).toContain('synthetic chronic cough');
    expect(loadedA!.answer).toContain('Synthetic clinical case review.');
    expect(await askerB.exchanges.get(res.suggestion.exchangeId)).toBeNull();
  });

  it('keeps the shared request opening byte-for-byte identical across different mails (decision 241)', async () => {
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport(() => JSON.stringify({
      tags: ['Personal'],
      action: 'keep',
      summary: 'Summary.',
    }));
    const asker = new AiAsker({ sql: app, tenantId: tenant, presidio: emptyPresidio, transport, blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW });

    await asker.ask(sampleInput({
      mailId: '0190e000-0000-7000-8000-000000000010',
      encodeInput: { parties: [], fields: { subject: 'First synthetic mail', firstLines: 'Body one.' } },
    }));
    await asker.ask(sampleInput({
      mailId: '0190e000-0000-7000-8000-000000000011',
      encodeInput: { parties: [], fields: { subject: 'Second synthetic mail', firstLines: 'Body two.' } },
    }));

    expect(transport.sent).toHaveLength(2);
    // Shared opening (system message) is byte-for-byte identical; mail part (user message) differs.
    expect(transport.sent[0]!.messages[0]!.content).toBe(transport.sent[1]!.messages[0]!.content);
    expect(transport.sent[0]!.messages[1]!.content).not.toBe(transport.sent[1]!.messages[1]!.content);
    // Wire payload always pins ZDR.
    expect(transport.payloads[0]!.provider).toEqual({ data_collection: 'deny', zdr: true });
  });

  it('seals PHI decode mismatches, enforces idempotency without leaking PHI, and wires decode routes in createApp', async () => {
    const tenant = await newTenant();
    const keyring = makeKeyring();
    const transport = new FakeOpenRouterTransport(() => JSON.stringify({
      tags: ['Clinic'],
      action: 'keep',
      summary: 'Follow up with PERSON_UNKNOWN1 about lab.',
    }));
    const asker = new AiAsker({
      sql: app, tenantId: tenant, presidio: emptyPresidio, transport,
      blockLog: new InMemoryBlockLog(), keyring, now: () => FIXED_NOW,
    });

    const res = await asker.ask(sampleInput({
      phi: true,
      encodeInput: {
        parties: [{ kind: 'person', role: 'patient', names: ['Mira Rao'] }],
        fields: { caseQuestion: 'Mira Rao has mild cough.' },
      },
    }));
    expect(res.ok).toBe(false);
    if (res.ok || res.reason !== 'unmatched_code') throw new Error(`expected unmatched_code, got ${res.ok ? 'ok' : res.reason}`);

    // Raw DB rows (record_versions and idempotency_keys) must not contain plaintext candidate names.
    const rawBefore = await withTenant(app, tenant, (tx) => tx<{ dump: string }[]>`
      SELECT coalesce(string_agg(v::text, ' '), '') AS dump FROM record_versions v`);
    expect(rawBefore[0]!.dump).not.toContain('Mira Rao');

    // Listing decrypts the sealed mismatch card.
    const listed = await asker.decodeMismatches.listDecodeMismatches();
    expect(listed[0]?.candidates).toContain('Mira Rao');

    // Ambiguous multi-key resolution is rejected 422.
    await expect(asker.decodeMismatches.resolveDecodeMismatch(
      res.mismatch.id,
      { made_up: true, retry_model: 'model-b' } as never,
      'ambiguous-1',
    )).rejects.toMatchObject({ status: 422 });

    // Resolving with the same idempotency key replays cleanly without 409 and never leaks PHI into idempotency_keys.
    const r1 = await asker.decodeMismatches.resolveDecodeMismatch(
      res.mismatch.id, { map_to: 'Mira Rao' }, 'resolve-idem-1',
    );
    const r2 = await asker.decodeMismatches.resolveDecodeMismatch(
      res.mismatch.id, { map_to: 'Mira Rao' }, 'resolve-idem-1',
    );
    expect(r1.state).toBe('mapped');
    expect(r2).toEqual(r1);

    const idemDump = await withTenant(app, tenant, (tx) => tx<{ dump: string }[]>`
      SELECT coalesce(string_agg(response::text, ' '), '') AS dump FROM idempotency_keys`);
    expect(idemDump[0]!.dump).not.toContain('Mira Rao');

    // createApp forwards opts.decode to /api/v1/decode-mismatches.
    const webApp = createApp({ decode: asker.decodeMismatches });
    const httpRes = await webApp.request('/api/v1/decode-mismatches');
    expect(httpRes.status).toBe(200);
    const body = await httpRes.json() as { id: string }[];
    expect(body[0]?.id).toBe(res.mismatch.id);
  });

  it('decodes newSuggestions, handles markdown-wrapped codes without false-positives on prose, fails fast without PHI keyring, and validates HttpOpenRouterTransport', async () => {
    // Decoder: markdown underscores and non-alphanumeric boundaries decode; ordinary English prose is untouched.
    const codebook = new Map([['PERSON_K7Q2M', 'Asha Rao']]);
    const memory = new CodeSpellingMemory(2);
    expect(decodeText('Ask _PERSON_K7Q2M_ and the person who replied from org admin.', codebook, memory)).toEqual({
      ok: true,
      text: 'Ask _Asha Rao_ and the person who replied from org admin.',
    });
    expect(decodeText('ref_PERSON_999', codebook, memory)).toEqual({
      ok: false,
      unmatchedCode: 'PERSON_999',
    });
    memory.remember('person a', 'PERSON_A');
    memory.remember('person b', 'PERSON_B');
    memory.remember('person c', 'PERSON_C');
    expect(memory.size).toBe(2);

    // Fail fast on phi without keyring before touching OpenRouter; also check non-UUID store.get().
    const tenant = await newTenant();
    const transport = new FakeOpenRouterTransport(() => JSON.stringify({
      tags: ['Clinic', 'Followup PERSON_UNKNOWN2'],
      action: 'keep',
      summary: 'Routine update.',
    }));
    const noKeyringAsker = new AiAsker({
      sql: app, tenantId: tenant, presidio: emptyPresidio, transport,
      blockLog: new InMemoryBlockLog(), now: () => FIXED_NOW,
    });
    await expect(noKeyringAsker.ask(sampleInput({ phi: true }))).rejects.toThrow(/Keyring/);
    expect(transport.sent).toHaveLength(0);
    expect(await noKeyringAsker.exchanges.get('not-a-uuid')).toBeNull();

    // Unmatched code inside newSuggestions triggers DecodeMismatch.
    const badTagRes = await noKeyringAsker.ask(sampleInput({ phi: false }));
    expect(badTagRes.ok).toBe(false);
    if (badTagRes.ok) throw new Error('expected unmatched_code');
    expect(badTagRes.reason).toBe('unmatched_code');

    // HttpOpenRouterTransport: blank API key, malformed JSON, and happy path with timeout signal.
    const blankKeyTransport = new HttpOpenRouterTransport({ getApiKey: async () => '   ' });
    await expect(blankKeyTransport.send({ model: 'm', messages: [], zeroDataRetention: true }))
      .rejects.toThrow(/API key/);

    let sawSignal = false;
    const malformedTransport = new HttpOpenRouterTransport({
      getApiKey: async () => 'sk-synthetic',
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        sawSignal = init?.signal instanceof AbortSignal;
        return new Response('not-json', { status: 200 });
      }) as typeof fetch,
    });
    await expect(malformedTransport.send({ model: 'm', messages: [], zeroDataRetention: true }))
      .rejects.toThrow(/malformed JSON/);
    expect(sawSignal).toBe(true);
  });
});
