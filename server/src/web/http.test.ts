// A4 acceptance: the §11.7 API over HTTP + HttpApi against a running Hono server and Postgres,
// plus first-run setup, route coverage (35 API_METHODS), §11.7 boundary checks, and static serving.
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_METHODS, WRITE_METHODS, type NamBoxApi } from '../../../web/src/api/contract.js';
import { NetworkError } from '../../../web/src/api/errors.js';
import { HttpApi, HttpError } from '../../../web/src/api/http/HttpApi.js';
import { actionWritesSuite } from '../../../web/src/api/contract-suite/action-writes.js';
import { batchAuditSuite } from '../../../web/src/api/contract-suite/batch-audit.js';
import { builderRulesSuite } from '../../../web/src/api/contract-suite/builder-rules.js';
import { contentWritesSuite } from '../../../web/src/api/contract-suite/content-writes.js';
import type { HarnessOptions, MakeHarness } from '../../../web/src/api/contract-suite/harness.js';
import { messagesSuite } from '../../../web/src/api/contract-suite/messages.js';
import { pagingSuite } from '../../../web/src/api/contract-suite/paging.js';
import { readsSuite } from '../../../web/src/api/contract-suite/reads.js';
import { rulesSuite } from '../../../web/src/api/contract-suite/rules.js';
import { callWrite } from '../../../web/src/api/write.js';
import { createApp } from '../app.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import type { ServerApi } from '../records/ServerApi.js';
import { serverHarness } from '../records/serverHarness.js';
import { RulesService } from '../rules/RulesService.js';
import { SetupService } from '../setup/SetupService.js';
import { listen, type RunningServer } from './listen.js';
import { API_ROUTES } from './routes.js';

let db: TestDatabase | undefined;
const servers: RunningServer[] = [];

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  await db?.stop();
});

function lossyHttp(api: NamBoxApi, lose: (method: string) => boolean): NamBoxApi {
  const writes = new Set<string>(WRITE_METHODS);
  const wrapped = Object.create(api) as Record<string, unknown>;
  for (const name of API_METHODS) {
    const original = (api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!.bind(api);
    wrapped[name] = async (...args: unknown[]) => {
      const result = await original(...args);
      if (writes.has(name) && lose(name)) throw new NetworkError('The response was lost on the way');
      return result;
    };
  }
  return wrapped as unknown as NamBoxApi;
}

const makeHttpHarness: MakeHarness = async (opts: HarnessOptions = {}) => {
  const base = await serverHarness(db!)({});
  const tenantId = (base as typeof base & { tenantId: string }).tenantId;
  const setup = new SetupService({ sql: db!.as('nambox_app'), tenantId, clock: base.clock });
  const rules = new RulesService({ sql: db!.as('nambox_app'), tenantId, clock: base.clock });
  const app = createApp({ records: base.api as ServerApi, setup, rules });
  const running = await listen(app);
  servers.push(running);
  const client = new HttpApi({
    baseUrl: running.url,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  const api = opts.loseResponseAfterWrite ? lossyHttp(client, opts.loseResponseAfterWrite) : client;
  return {
    api,
    clock: base.clock,
    id: base.id,
    provider: base.provider,
    url: running.url,
  } as Awaited<ReturnType<MakeHarness>> & { url: string };
};

// Shared §11.7 contract suite executed over HTTP + HttpApi against Hono + Postgres.
readsSuite(makeHttpHarness);
pagingSuite(makeHttpHarness);
contentWritesSuite(makeHttpHarness);
builderRulesSuite(makeHttpHarness);
batchAuditSuite(makeHttpHarness);
actionWritesSuite(makeHttpHarness);
messagesSuite(makeHttpHarness);
rulesSuite(makeHttpHarness);

describe('HTTP API + HttpApi (A4)', () => {
  it('runs first-run setup over HTTP, validates inputs, syncs registry tags, and retries lost responses', async () => {
    const h = await makeHttpHarness();
    const api = h.api;

    expect(await api.getSetup()).toEqual({ done: false, workspaces: [], pdf_folders: [] });
    await expect(api.finishSetup('fin-empty')).rejects.toMatchObject({ status: 422, code: 'setup_incomplete' });

    for (const [i, input] of [
      { workspaces: [{ name: 'Company', addresses: [] }], pdf_folders: [{ path: '/Users/[YOU]/Downloads', keep_years: 1 as const }] },
      { workspaces: [{ name: 'Company', addresses: [] }], pdf_folders: [{ path: '/Users/[YOU]/desktop/bills', keep_years: 1 as const }] },
      { workspaces: [{ name: 'Company', addresses: [] }], pdf_folders: [{ path: '[FOLDER]', keep_years: 3 as unknown as 1 }] },
      { workspaces: [{ name: 'Company', addresses: [] }, { name: 'Company', addresses: [] }], pdf_folders: [] },
      { workspaces: [{ name: 'Company', addresses: ['missing-at'] }], pdf_folders: [] },
    ].entries()) {
      await expect(api.submitSetup(input, `bad-${i}`)).rejects.toMatchObject({ status: 422, code: 'invalid_params' });
    }

    let loseOnce = true;
    const lossy = await makeHttpHarness({
      loseResponseAfterWrite: (m) => {
        if (m === 'submitSetup' && loseOnce) {
          loseOnce = false;
          return true;
        }
        return false;
      },
    });
    const saved = await callWrite((key) =>
      lossy.api.submitSetup({
        workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }],
        pdf_folders: [{ path: '[STATEMENTS FOLDER]', keep_years: 2 }],
      }, key));
    expect(loseOnce).toBe(false);
    expect(saved).toEqual({
      done: false,
      workspaces: [{ name: 'Research', addresses: ['me@research.example.test'] }],
      pdf_folders: [{ path: '[STATEMENTS FOLDER]', keep_years: 2 }],
    });

    const reg = await lossy.api.getRegistry();
    const tags = reg.facets.find((f) => f.key === 'workspace_tags')!.options!.map((o) => o.key);
    expect(tags).toContain('Research');
    expect(tags).toContain('Company');

    const finished = await lossy.api.finishSetup('fin-ok');
    expect(finished.done).toBe(true);
    expect((await lossy.api.getSetup()).done).toBe(true);
  });

  it('creates and edits rules over HTTP with lost-response idempotency retry', async () => {
    let loseCreate = true;
    const h = await makeHttpHarness({
      loseResponseAfterWrite: (m) => {
        if (m === 'createRule' && loseCreate) {
          loseCreate = false;
          return true;
        }
        return false;
      },
    });
    const created = await callWrite((key) =>
      h.api.createRule({
        name: 'Lab reports',
        when: { sender: 'lab@clinic.example.test', subject_has: 'Result' },
        then: { add_tags: ['Clinic'] },
      }, key));
    expect(loseCreate).toBe(false);
    expect(created).toMatchObject({ name: 'Lab reports', source: 'owner', enabled: true });
    expect((await h.api.listRules()).filter((r) => r.name === 'Lab reports')).toHaveLength(1);
  });

  it('gives every method in API_METHODS an HTTP route and answers 501 not_built for unbuilt A7 methods', async () => {
    expect(Object.keys(API_ROUTES).sort()).toEqual([...API_METHODS].sort());

    const h = await makeHttpHarness();
    const api = h.api;

    const unbuiltCalls: [keyof NamBoxApi, () => Promise<unknown>][] = [
      ['getStudyCard', () => api.getStudyCard(h.id('mail-2'))],
      ['decideStudyMail', () => api.decideStudyMail(h.id('mail-2'), { tags: ['College'], action: 'keep' }, 'k4')],
      ['listDecodeMismatches', () => api.listDecodeMismatches()],
      ['resolveDecodeMismatch', () => api.resolveDecodeMismatch('decode-1', { made_up: true }, 'k5')],
      ['getBudgets', () => api.getBudgets()],
      ['changeBudgetLimit', () => api.changeBudgetLimit('ordinary', 60, 'k6')],
      ['answerBudgetQuestion', () => api.answerBudgetQuestion('study', { spend_more_usd: 10 }, 'k7')],
      ['listDevices', () => api.listDevices()],
      ['revokeDevice', () => api.revokeDevice('device-1', 'k8')],
      ['tagMail', () => api.tagMail(h.id('mail-1'), 'v1', 'h1', ['Company'], 'k9')],
    ];

    const unbuiltExpected = Object.entries(API_ROUTES)
      .filter(([, spec]) => !spec.built)
      .map(([name]) => name)
      .sort();
    expect(unbuiltCalls.map(([name]) => name).sort()).toEqual(unbuiltExpected);

    for (const [name, call] of unbuiltCalls) {
      await expect(call(), name).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(501);
        expect((err as HttpError).code).toBe('not_built');
        return true;
      });
    }
  });

  it('enforces §11.7 Sec-Fetch-Site and Content-Type checks on POST routes and handles bad JSON cleanly', async () => {
    const h = await makeHttpHarness();
    const url = (h as typeof h & { url: string }).url;

    // Missing Sec-Fetch-Site -> 403
    const missingSite = await fetch(`${url}/api/v1/kill-switch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'b1' },
      body: JSON.stringify({ on: true }),
    });
    expect(missingSite.status).toBe(403);
    expect(await missingSite.json()).toMatchObject({ code: 'forbidden' });

    // cross-site / same-site -> 403
    for (const site of ['cross-site', 'same-site']) {
      const res = await fetch(`${url}/api/v1/records/query`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': site, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kinds: ['matter'] }),
      });
      expect(res.status, site).toBe(403);
    }

    // Non-JSON Content-Type -> 415
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded']) {
      const res = await fetch(`${url}/api/v1/kill-switch`, {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': ct, 'Idempotency-Key': 'b2' },
        body: 'on=true',
      });
      expect(res.status, ct).toBe(415);
      expect(await res.json()).toMatchObject({ code: 'unsupported_media_type' });
    }

    // Malformed JSON -> 400 without stack trace
    const badJson = await fetch(`${url}/api/v1/kill-switch`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'Idempotency-Key': 'b3' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ code: 'invalid_json', message: 'The request body must be valid JSON' });

    // Unknown /api/v1 route -> 404
    const missing = await fetch(`${url}/api/v1/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ code: 'not_found', message: 'No such endpoint' });
  });

  it('serves the static web client, SPA routes, /health, and /api/v1 at the same origin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nambox-web-dist-'));
    try {
      mkdirSync(join(dir, 'assets'));
      writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>NamBox</body></html>');
      writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("nambox");');

      const base = await serverHarness(db!)({});
      const tenantId = (base as typeof base & { tenantId: string }).tenantId;
      const setup = new SetupService({ sql: db!.as('nambox_app'), tenantId, clock: base.clock });
      const app = createApp({ records: base.api as ServerApi, setup, staticDir: dir });
      const running = await listen(app);
      servers.push(running);

      const rootRes = await fetch(`${running.url}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('content-type')).toContain('text/html');
      expect(await rootRes.text()).toContain('NamBox');

      const assetRes = await fetch(`${running.url}/assets/app.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('content-type')).toContain('text/javascript');
      expect(assetRes.headers.get('cache-control')).toContain('immutable');
      expect(await assetRes.text()).toBe('console.log("nambox");');

      const spaRes = await fetch(`${running.url}/setup`);
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get('content-type')).toContain('text/html');

      const missingAsset = await fetch(`${running.url}/assets/missing.js`);
      expect(missingAsset.status).toBe(404);

      const traversal = await fetch(`${running.url}/%2e%2e/package.json`);
      expect(traversal.status).toBe(404);

      const healthRes = await fetch(`${running.url}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      const apiClient = new HttpApi({ baseUrl: running.url, headers: { 'Sec-Fetch-Site': 'same-origin' } });
      expect(await apiClient.getAccount()).toEqual({ display_name: '[YOUR NAME]', initials: 'YN' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects invalid refusal reasons, unknown action types, malformed payloads, and non-ASCII idempotency keys with 422', async () => {
    const h = await serverHarness(db!)({});
    const tenantId = (h as typeof h & { tenantId: string }).tenantId;
    const setup = new SetupService({ sql: db!.as('nambox_app'), tenantId, clock: h.clock });
    const app = createApp({ records: h.api as ServerApi, setup });
    const running = await listen(app);
    servers.push(running);
    const url = running.url;
    const httpApi = new HttpApi({ baseUrl: url, headers: { 'Sec-Fetch-Site': 'same-origin' } });
    const headers = {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      'idempotency-key': 'val-1',
    };

    // Invalid refusal reason must be rejected with 422 and never written to audit_events.
    const auditBefore = await h.api.getAudit();
    const badPropRefuse = await fetch(`${url}/api/v1/proposals/${h.id('proposal-1')}/refuse`, {
      method: 'POST', headers, body: JSON.stringify({ reason: 'free text PHI', note: '' }),
    });
    expect(badPropRefuse.status).toBe(422);
    const badActRefuse = await fetch(`${url}/api/v1/actions/${h.id('action-1')}/refuse`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'val-2' },
      body: JSON.stringify({ reason: 'free text PHI', note: '' }),
    });
    expect(badActRefuse.status).toBe(422);
    expect((await h.api.getAudit()).length).toBe(auditBefore.length);

    // Unknown action_type must return 422 (never 500 or 200).
    for (const badType of ['not_valid', 'shell.exec']) {
      const r = await fetch(`${url}/api/v1/actions`, {
        method: 'POST', headers: { ...headers, 'idempotency-key': `act-${badType}` },
        body: JSON.stringify({ action_type: badType, params: {}, rationale: 'r', about_record_id: null }),
      });
      expect(r.status).toBe(422);
    }

    // Malformed /proposals, /records/query, and /records/:id/edit must return 422 (never 500).
    const badProposals = await fetch(`${url}/api/v1/proposals`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'prop-bad' },
      body: JSON.stringify({ origin: 'agent', rationale: 'r', items: [null] }),
    });
    expect(badProposals.status).toBe(422);

    const badQuery = await fetch(`${url}/api/v1/records/query`, {
      method: 'POST', headers, body: JSON.stringify({ kinds: ['matter'], where: { all: 'bad' } }),
    });
    expect(badQuery.status).toBe(422);

    const badEdit = await fetch(`${url}/api/v1/records/${h.id('matter-1')}/edit`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'edit-bad' },
      body: JSON.stringify({ base_version_id: 'v1', base_content_hash: 'h1', intent: { unset: 'stage' } }),
    });
    expect(badEdit.status).toBe(422);

    // Non-ASCII idempotency key fails immediately with ApiError (422 invalid_key), not NetworkError.
    await expect(httpApi.setKillSwitch(true, 'key-\u2603')).rejects.toMatchObject({
      status: 422,
      code: 'invalid_key',
    });

    // Multi-kind query must return 422 instead of silently dropping extra kinds.
    const multiKind = await fetch(`${url}/api/v1/records/query`, {
      method: 'POST', headers, body: JSON.stringify({ kinds: ['matter', 'mail'] }),
    });
    expect(multiKind.status).toBe(422);

    // Proposal item missing record_id/base_version_id keys must return 422.
    const missingRecordId = await fetch(`${url}/api/v1/proposals`, {
      method: 'POST', headers: { ...headers, 'idempotency-key': 'prop-missing-id' },
      body: JSON.stringify({ origin: 'agent', rationale: 'r', items: [{ intent: { set: {} } }] }),
    });
    expect(missingRecordId.status).toBe(422);
  });

  it('enforces body size cap (413), Host header allowlist (421), and static symlink confinement (404)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nambox-sec-dist-'));
    const outside = mkdtempSync(join(tmpdir(), 'nambox-sec-out-'));
    try {
      mkdirSync(join(dir, 'assets'));
      writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>NamBox</body></html>');
      writeFileSync(join(outside, 'secret.txt'), 'not-for-serving');
      symlinkSync(join(outside, 'secret.txt'), join(dir, 'assets', 'leak.txt'));

      const app = createApp({ staticDir: dir });
      const running = await listen(app, { maxBodyBytes: 128 });
      servers.push(running);

      // Symlink escaping staticDir must never be served.
      const symlinkRes = await fetch(`${running.url}/assets/leak.txt`);
      expect(symlinkRes.status).toBe(404);

      // Request body exceeding maxBodyBytes must be rejected with 413.
      const tooLarge = await fetch(`${running.url}/api/v1/kill-switch`, {
        method: 'POST',
        headers: {
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ padding: 'x'.repeat(256) }),
      });
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.json()).toMatchObject({ code: 'payload_too_large' });

      // Unexpected Host header (DNS rebinding) must be rejected with 421.
      const parsed = new URL(running.url);
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({
          hostname: parsed.hostname,
          port: Number(parsed.port),
          path: '/health',
          method: 'GET',
          headers: { Host: 'rebind.example.test' },
        }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
      expect(badHostStatus).toBe(421);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
