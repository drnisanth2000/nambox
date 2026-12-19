import { gunzipSync } from 'node:zlib';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { AuthService } from '../auth/AuthService.js';
import { verifyAuditChain } from '../db/audit.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { EventBus } from './events.js';
import { SessionCache } from './sessionCache.js';

const TENANT = '0190f000-0000-7000-8000-00000000c0de';
const SYSTEM = { id: null, kind: 'system' as const };

let db: TestDatabase;
let appSql: Sql;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
  await createTenant(db.as('nambox_migrate'), TENANT, 'V2 Perf Tenant (synthetic)');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('GB2 HTTP perf, compression, session cache, bootstrap, graph & content-free SSE', () => {
  it('compresses JSON, sets Server-Timing, serves bootstrap/slim/body/as-of/relations, and keeps SSE uncompressed & content-free', async () => {
    const nowMs = Date.parse('2026-12-19T12:00:00Z');
    let clockMs = nowMs;
    const api = new ServerApi({
      sql: appSql,
      tenantId: TENANT,
      clock: { now: () => new Date(clockMs) },
    });

    // Seed two synthetic records with distinct version timestamps.
    const r1 = await withTenant(appSql, TENANT, (tx) =>
      createRecord(tx, TENANT, {
        kind: 'mail',
        content: {
          fields: { subject: 'Synthetic First Subject', workspaces: ['finance'] },
          body: 'SECRET-SYNTHETIC-BODY-V1 '.repeat(60),
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );
    const [v1Time] = await withTenant(appSql, TENANT, (tx) =>
      tx<{ created_at: Date }[]>`SELECT created_at FROM record_versions WHERE id = ${r1.versionId}`,
    );
    await new Promise((res) => setTimeout(res, 25));
    await withTenant(appSql, TENANT, (tx) =>
      changeRecord(tx, TENANT, {
        recordId: r1.recordId,
        baseVersionId: r1.versionId,
        content: {
          fields: { subject: 'Synthetic Updated Subject', workspaces: ['finance'] },
          body: 'SECRET-SYNTHETIC-BODY-V2 '.repeat(60),
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'approval',
        action: 'proposal.approve',
      }),
    );
    const r2 = await withTenant(appSql, TENANT, (tx) =>
      createRecord(tx, TENANT, {
        kind: 'mail',
        content: {
          fields: { subject: 'Synthetic Second Subject', workspaces: ['personal'] },
          body: 'Another synthetic message body',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const eventBus = new EventBus();
    const sessionCache = new SessionCache({ maxEntries: 16, ttlMs: 20_000, now: () => clockMs });
    const app = createApp({ records: api, eventBus, sessionCache, secureCookies: false });

    // 1. Gzip compression + Server-Timing on JSON response.
    const slimRes = await app.request('http://localhost/api/v1/records/slim-query', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Accept-Encoding': 'gzip',
      },
      body: JSON.stringify({ kinds: ['mail'], limit: 1 }),
    });
    expect(slimRes.status).toBe(200);
    expect(slimRes.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d+$/);
    const encoding = slimRes.headers.get('content-encoding');
    const slimRaw = encoding === 'gzip'
      ? gunzipSync(Buffer.from(await slimRes.arrayBuffer())).toString('utf8')
      : await slimRes.text();
    const slimPage = JSON.parse(slimRaw) as { items: Array<Record<string, unknown>>; next_cursor: string | null };
    expect(slimPage.items).toHaveLength(1);
    expect(slimPage.next_cursor).toBeTruthy();
    expect('body' in slimPage.items[0]!).toBe(false);

    // Follow cursor for page 2.
    const page2Res = await app.request('http://localhost/api/v1/records/slim-query', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ kinds: ['mail'], limit: 1, cursor: slimPage.next_cursor }),
    });
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as { items: Array<{ id: string }>; next_cursor: string | null };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(slimPage.items[0]!.id);

    // 2. Lazy body fetch.
    const bodyRes = await app.request(`http://localhost/api/v1/records/${r1.recordId}/body`);
    expect(bodyRes.status).toBe(200);
    const bodyJson = (await bodyRes.json()) as { body: string };
    expect(bodyJson.body).toContain('SECRET-SYNTHETIC-BODY-V2');

    // 3. As-of replay returns v1 at v1Time.
    const asOfRes = await app.request(
      `http://localhost/api/v1/records/${r1.recordId}/as-of?at=${encodeURIComponent(v1Time!.created_at.toISOString())}`,
    );
    expect(asOfRes.status).toBe(200);
    const asOfJson = (await asOfRes.json()) as { seq: number; body: string };
    expect(asOfJson.seq).toBe(1);
    expect(asOfJson.body).toContain('SECRET-SYNTHETIC-BODY-V1');

    // 4. Bootstrap endpoint.
    const bootRes = await app.request('http://localhost/api/v1/bootstrap', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d+$/);
    const bootEnc = bootRes.headers.get('content-encoding');
    if (bootEnc) {
      expect(bootEnc).toBe('gzip');
    }
    const bootRaw = bootEnc === 'gzip'
      ? gunzipSync(Buffer.from(await bootRes.arrayBuffer())).toString('utf8')
      : await bootRes.text();
    const bootJson = JSON.parse(bootRaw) as {
      counts: { inbox: number; pending_proposals: number; pending_actions: number };
      initial_records: { items: Array<Record<string, unknown>> };
    };
    expect(bootJson.counts.inbox).toBeGreaterThanOrEqual(2);
    expect(bootJson.initial_records.items.length).toBeGreaterThanOrEqual(2);
    expect('body' in bootJson.initial_records.items[0]!).toBe(false);

    // 5. SSE stream is NOT compressed and delivers content-free invalidation events on relation creation.
    const abortController = new AbortController();
    const sseRes = await app.request('http://localhost/api/v1/events', {
      headers: { Accept: 'text/event-stream', 'Accept-Encoding': 'gzip' },
      signal: abortController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-encoding')).toBeNull();
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain('event: ready');

    // Create relation (writes audit event + publishes content-free SSE event).
    const relRes = await app.request(`http://localhost/api/v1/records/${r1.recordId}/relations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ to_record_id: r2.recordId, relation_type: 'references' }),
    });
    expect(relRes.status).toBe(200);

    const secondChunk = await reader.read();
    const ssePayload = decoder.decode(secondChunk.value);
    expect(ssePayload).toContain('event: records.changed');
    expect(ssePayload).toContain(r1.recordId);
    expect(ssePayload).not.toContain('Synthetic Updated Subject');
    expect(ssePayload).not.toContain('SECRET-SYNTHETIC-BODY');
    abortController.abort();
    await reader.cancel().catch(() => {});

    const relListRes = await app.request(`http://localhost/api/v1/records/${r1.recordId}/relations`);
    expect(relListRes.status).toBe(200);
    const relList = (await relListRes.json()) as Array<{ relation_type: string; to_record_id: string }>;
    expect(relList).toHaveLength(1);
    expect(relList[0]!.relation_type).toBe('references');
    expect(relList[0]!.to_record_id).toBe(r2.recordId);

    // Audit chain remains intact.
    await withTenant(db.as('nambox_verify'), TENANT, async (tx) => {
      expect((await verifyAuditChain(tx)).ok).toBe(true);
    });
  });

  it('caches verified sessions and flushes immediately on logout, device revoke, and 401', async () => {
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT,
      rpID: 'localhost',
      expectedOrigin: 'http://localhost',
      secureCookies: false,
    } as ConstructorParameters<typeof AuthService>[0]);

    const fakeSession = {
      id: '0190f000-0000-7000-8000-000000001111',
      passkeyId: '0190f000-0000-7000-8000-000000002222',
      deviceName: 'Synthetic Mac',
      createdAt: '2026-12-19T12:00:00.000Z',
      expiresAt: '2027-01-18T12:00:00.000Z',
    };
    const verifySpy = vi.spyOn(auth, 'verifySession').mockResolvedValue(fakeSession);
    const logoutSpy = vi.spyOn(auth, 'logout').mockResolvedValue();
    const revokeSpy = vi.spyOn(auth, 'revokeDevice').mockResolvedValue({
      id: fakeSession.passkeyId,
      name: 'Synthetic Mac',
      paired_at: fakeSession.createdAt,
      last_seen_at: fakeSession.createdAt,
      revoked_at: '2026-12-19T12:05:00.000Z',
    });

    const sessionCache = new SessionCache({ maxEntries: 16, ttlMs: 20_000 });
    const app = createApp({
      auth,
      sessionCache,
      secureCookies: false,
      records: new ServerApi({
        sql: appSql,
        tenantId: TENANT,
        clock: { now: () => new Date('2026-12-19T12:00:00Z') },
      }),
    });

    const cookie = 'nambox_session=synthetic-session-token-1';
    const r1 = await app.request('http://localhost/api/v1/account', { headers: { Cookie: cookie } });
    expect(r1.status).toBe(200);
    const r2 = await app.request('http://localhost/api/v1/account', { headers: { Cookie: cookie } });
    expect(r2.status).toBe(200);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(sessionCache.size).toBe(1);

    // Logout flushes immediately.
    const logoutRes = await app.request('http://localhost/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutSpy).toHaveBeenCalledTimes(1);
    expect(sessionCache.size).toBe(0);

    // Re-populate cache and verify device revocation flushes by passkeyId.
    await app.request('http://localhost/api/v1/account', { headers: { Cookie: cookie } });
    expect(sessionCache.size).toBe(1);
    const revokeRes = await app.request(`http://localhost/api/v1/devices/${fakeSession.passkeyId}/revoke`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Idempotency-Key': 'revoke-cache-test-1',
      },
      body: '{}',
    });
    expect(revokeRes.status).toBe(200);
    expect(revokeSpy).toHaveBeenCalledTimes(1);
    expect(sessionCache.size).toBe(0);

    // 401 miss ensures token is absent from cache.
    verifySpy.mockResolvedValueOnce(null);
    const missRes = await app.request('http://localhost/api/v1/account', { headers: { Cookie: cookie } });
    expect(missRes.status).toBe(401);
    expect(sessionCache.size).toBe(0);
  });

  it('disconnects active SSE streams on logout and device revocation and handles metadata edge cases', async () => {
    const { extractCanonicalMetadata } = await import('../db/records.js');

    // Uppercase PHI/Vault never slip into indexed metadata (Decision 155).
    const phiMeta = extractCanonicalMetadata({
      fields: {
        sensitivity: 'PHI',
        retention_mode: 'ARCHIVED',
        workspaces: ['clinic'],
        tags: ['money'],
        people: ['Dr. Meera Nair'],
        source_date: '2026-12-19',
      },
      body: '',
      attachments: [],
      trashed: false,
    });
    expect(phiMeta.sensitivity).toBe('phi');
    expect(phiMeta.retentionMode).toBe('normal');
    expect(phiMeta.workspaces).toEqual([]);
    expect(phiMeta.tags).toEqual([]);
    expect(phiMeta.people).toEqual([]);
    expect(phiMeta.sourceDate).toBeNull();

    // Empty workspaces array falls back to workspace_tags; invalid calendar dates become null.
    const normalMeta = extractCanonicalMetadata({
      fields: {
        workspaces: [],
        workspace_tags: ['finance'],
        source_date: '2026-02-30',
        occurred_at: '2026-13-45T10:00:00Z',
      },
      body: '',
      attachments: [],
      trashed: false,
    });
    expect(normalMeta.workspaces).toEqual(['finance']);
    expect(normalMeta.sourceDate).toBeNull();
    expect(normalMeta.occurredAt).toBeNull();

    // Active SSE stream closes on logout and on device revocation.
    const eventBus = new EventBus();
    const closedIds: string[] = [];
    eventBus.subscribe(() => {}, { sessionId: 'sess-1', passkeyId: 'pk-1', onClose: () => closedIds.push('s1') });
    eventBus.subscribe(() => {}, { sessionId: 'sess-2', passkeyId: 'pk-1', onClose: () => closedIds.push('s2') });
    eventBus.subscribe(() => {}, { sessionId: 'sess-3', passkeyId: 'pk-2', tenantId: 't-other', onClose: () => closedIds.push('s3') });
    expect(eventBus.size).toBe(3);

    eventBus.disconnectBySession('sess-1');
    expect(closedIds).toEqual(['s1']);
    eventBus.disconnectByPasskey('pk-1');
    expect(closedIds).toEqual(['s1', 's2']);
    expect(eventBus.size).toBe(1);
    eventBus.clear();
  });
});
