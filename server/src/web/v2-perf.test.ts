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

    const sessionCache = new SessionCache({
      maxEntries: 16,
      ttlMs: 20_000,
      now: () => Date.parse('2026-12-19T12:00:00Z'),
    });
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

  it('prevents an in-flight verifySession from re-caching after logout or passkey revocation (CWE-613)', async () => {
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT,
      rpID: 'localhost',
      expectedOrigin: 'http://localhost',
      secureCookies: false,
    } as ConstructorParameters<typeof AuthService>[0]);

    const revokedSession = {
      id: '0190f000-0000-7000-8000-000000003333',
      passkeyId: '0190f000-0000-7000-8000-000000004444',
      deviceName: 'Synthetic Laptop',
      createdAt: '2026-12-19T12:00:00.000Z',
      expiresAt: '2027-01-18T12:00:00.000Z',
    };
    const freshSession = {
      id: '0190f000-0000-7000-8000-000000005555',
      passkeyId: '0190f000-0000-7000-8000-000000006666',
      deviceName: 'Synthetic New Device',
      createdAt: '2026-12-19T12:01:00.000Z',
      expiresAt: '2027-01-18T12:01:00.000Z',
    };

    const verifySpy = vi.spyOn(auth, 'verifySession');
    vi.spyOn(auth, 'logout').mockResolvedValue();
    vi.spyOn(auth, 'revokeDevice').mockResolvedValue({
      id: revokedSession.passkeyId,
      name: 'Synthetic Laptop',
      paired_at: revokedSession.createdAt,
      last_seen_at: revokedSession.createdAt,
      revoked_at: '2026-12-19T12:05:00.000Z',
    });

    const eventBus = new EventBus();
    const sessionCache = new SessionCache({
      maxEntries: 16,
      ttlMs: 20_000,
      now: () => Date.parse('2026-12-19T12:00:00Z'),
    });
    const app = createApp({
      auth,
      eventBus,
      sessionCache,
      secureCookies: false,
      records: new ServerApi({
        sql: appSql,
        tenantId: TENANT,
        clock: { now: () => new Date('2026-12-19T12:00:00Z') },
      }),
    });

    const cookie = 'nambox_session=synthetic-race-token';
    // 1. Race across logout: stale result triggers re-verification and is rejected with 401.
    let resolveDelayed!: (v: typeof revokedSession | null) => void;
    let startedResolve!: () => void;
    const verifyStarted = new Promise<void>((r) => { startedResolve = r; });
    verifySpy.mockImplementationOnce(() => new Promise((r) => {
      resolveDelayed = r;
      startedResolve();
    }));
    verifySpy.mockResolvedValueOnce(null);

    const inflightReq = app.request('http://localhost/api/v1/account', { headers: { Cookie: cookie } });
    await verifyStarted;
    sessionCache.deleteByToken(cookie.slice('nambox_session='.length));
    resolveDelayed(revokedSession);
    expect((await inflightReq).status).toBe(401);
    expect(sessionCache.size).toBe(0);

    // 2. Race across passkey revocation on /api/v1/events: no SSE subscription may be created.
    const verifyStarted2 = new Promise<void>((r) => { startedResolve = r; });
    verifySpy.mockImplementationOnce(() => new Promise((r) => {
      resolveDelayed = r;
      startedResolve();
    }));
    verifySpy.mockResolvedValueOnce(null);
    const inflightSse = app.request('http://localhost/api/v1/events', { headers: { Cookie: cookie } });
    await verifyStarted2;
    sessionCache.invalidateByPasskey(revokedSession.passkeyId);
    resolveDelayed(revokedSession);
    expect((await inflightSse).status).toBe(401);
    expect(sessionCache.size).toBe(0);
    expect(eventBus.size).toBe(0);

    // 3. A session created afterward is still accepted and cached.
    verifySpy.mockResolvedValueOnce(freshSession);
    const freshRes = await app.request('http://localhost/api/v1/account', {
      headers: { Cookie: 'nambox_session=synthetic-fresh-token' },
    });
    expect(freshRes.status).toBe(200);
    expect(sessionCache.size).toBe(1);
  });

  it('closes SSE /events when session expires and rejects already-expired sessions (CWE-613)', async () => {
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT,
      rpID: 'localhost',
      expectedOrigin: 'http://localhost',
      secureCookies: false,
    } as ConstructorParameters<typeof AuthService>[0]);

    const shortExpiry = new Date(Date.now() + 80).toISOString();
    const verifySpy = vi.spyOn(auth, 'verifySession').mockResolvedValue({
      id: '0190f000-0000-7000-8000-000000007777',
      passkeyId: '0190f000-0000-7000-8000-000000008888',
      deviceName: 'Synthetic Short Session',
      createdAt: new Date().toISOString(),
      expiresAt: shortExpiry,
    });

    const eventBus = new EventBus();
    const app = createApp({
      auth,
      eventBus,
      secureCookies: false,
      records: new ServerApi({
        sql: appSql,
        tenantId: TENANT,
        clock: { now: () => new Date() },
      }),
    });

    const cookie = 'nambox_session=synthetic-expiring-sse';
    const res = await app.request('http://localhost/api/v1/events', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('event: ready');
    expect(eventBus.size).toBe(1);

    // Wait past expiry and confirm the stream closes cleanly and unsubscribes.
    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(eventBus.size).toBe(0);

    // Already-expired session returns 401 before opening SSE.
    verifySpy.mockResolvedValueOnce({
      id: '0190f000-0000-7000-8000-000000009999',
      passkeyId: '0190f000-0000-7000-8000-000000008888',
      deviceName: 'Synthetic Expired Session',
      createdAt: new Date(Date.now() - 10_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const expiredRes = await app.request('http://localhost/api/v1/events', {
      headers: { Cookie: 'nambox_session=synthetic-expired-sse' },
    });
    expect(expiredRes.status).toBe(401);
  });

  it('delivers record.erased via RLS-scoped CommittedAuditFeed only after commit, never on rollback', async () => {
    const { CommittedAuditFeed } = await import('./events.js');
    const { eraseRecordHistory } = await import('../db/erasure.js');

    const eventBus = new EventBus();
    const seen: Array<{ type: string; record_id?: string }> = [];
    eventBus.subscribe((ev) => seen.push(ev), { tenantId: TENANT });
    const feed = new CommittedAuditFeed({ sql: appSql, tenantId: TENANT, eventBus });
    await feed.init();

    const rec = await withTenant(appSql, TENANT, (tx) =>
      createRecord(tx, TENANT, {
        kind: 'mail',
        content: {
          fields: { subject: 'Audit Feed Erasure Test' },
          body: 'Body to erase',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Rollback must NOT emit record.erased.
    await expect(
      withTenant(appSql, TENANT, async (tx) => {
        await eraseRecordHistory(tx, TENANT, {
          recordId: rec.recordId, actor: SYSTEM, keepCurrent: false, reason: 'rollback_test',
        });
        throw new Error('force rollback');
      }),
    ).rejects.toThrow('force rollback');
    await feed.pollOnce();
    expect(seen.some((ev) => ev.type === 'record.erased')).toBe(false);

    // Commit MUST emit record.erased with only record_id.
    await withTenant(appSql, TENANT, (tx) =>
      eraseRecordHistory(tx, TENANT, {
        recordId: rec.recordId, actor: SYSTEM, keepCurrent: false, reason: 'commit_test',
      }),
    );
    await feed.pollOnce();
    expect(seen.some((ev) => ev.type === 'record.erased' && ev.record_id === rec.recordId)).toBe(true);
    await feed.stop();
  });

  it('streams SSE chunks over real HTTP listen() and cleans up subscribers on client disconnect', async () => {
    const { listen } = await import('./listen.js');
    const eventBus = new EventBus();
    const app = createApp({
      eventBus,
      secureCookies: false,
      records: new ServerApi({
        sql: appSql,
        tenantId: TENANT,
        clock: { now: () => new Date() },
      }),
    });
    const running = await listen(app, { host: '127.0.0.1', port: 0 });
    const ac = new AbortController();
    try {
      const res = await fetch(`${running.url}/api/v1/events`, { signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const first = await reader.read();
      expect(decoder.decode(first.value)).toContain('event: ready');
      expect(eventBus.size).toBe(1);

      eventBus.publish('records.changed', '0190f000-0000-7000-8000-00000000beef');
      const second = await reader.read();
      const payload = decoder.decode(second.value);
      expect(payload).toContain('event: records.changed');
      expect(payload).toContain('0190f000-0000-7000-8000-00000000beef');

      ac.abort();
      await reader.cancel().catch(() => {});
      // Give the TCP socket close handler a brief moment to propagate abort + unsubscribe.
      for (let i = 0; i < 20 && eventBus.size > 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(eventBus.size).toBe(0);
    } finally {
      ac.abort();
      await running.close();
    }
  });

  it('handles Round-2 security & streaming edge cases (uppercase revoke, bogus cookies, expiry, tenant isolation, bounds, mid-stream error, audit coalescing)', async () => {
    const { Hono } = await import('hono');
    const { listen } = await import('./listen.js');
    const { CommittedAuditFeed } = await import('./events.js');
    const { appendAuditEvent } = await import('../db/audit.js');

    // 1. Fail-closed EventBus tenant isolation + case-insensitive passkey disconnect.
    const bus = new EventBus();
    const gotA: string[] = [];
    const gotNone: string[] = [];
    bus.subscribe((ev) => gotA.push(ev.type), { tenantId: 'tenant-a', passkeyId: '0190f000-0000-7000-8000-00000000aaaa' });
    bus.subscribe((ev) => gotNone.push(ev.type));
    bus.publish('records.changed', undefined, 'tenant-a');
    expect(gotA).toEqual(['records.changed']);
    expect(gotNone).toEqual([]);
    bus.disconnectByPasskey('0190F000-0000-7000-8000-00000000AAAA', 'tenant-a');
    expect(bus.size).toBe(1);
    bus.clear();

    // 2. Bogus cookies never bump global generation to lock out valid owner; uppercase revoke clears cache & SSE; expired session returns 401.
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT,
      rpID: 'localhost',
      expectedOrigin: 'http://localhost',
      secureCookies: false,
    } as ConstructorParameters<typeof AuthService>[0]);
    const validSess = {
      id: '0190f000-0000-7000-8000-00000000aaaa',
      passkeyId: '0190f000-0000-7000-8000-00000000bbbb',
      deviceName: 'Synthetic Mac',
      createdAt: '2026-12-19T12:00:00.000Z',
      expiresAt: '2027-01-18T12:00:00.000Z',
    };
    const cache = new SessionCache({ maxEntries: 16, ttlMs: 20_000, now: () => Date.parse('2026-12-19T12:00:00Z') });
    const appBus = new EventBus();
    const app = createApp({
      auth,
      tenantId: TENANT,
      eventBus: appBus,
      sessionCache: cache,
      secureCookies: false,
      records: new ServerApi({ sql: appSql, tenantId: TENANT, clock: { now: () => new Date('2026-12-19T12:00:00Z') } }),
    });
    const verifySpy = vi.spyOn(auth, 'verifySession');
    let releaseValid!: (v: typeof validSess) => void;
    let validStarted!: () => void;
    const validReady = new Promise<void>((r) => { validStarted = r; });
    verifySpy.mockImplementation(async (token) => {
      if (token === 'owner-tok') {
        validStarted();
        return new Promise((r) => { releaseValid = r; });
      }
      return null;
    });
    const ownerReq = app.request('http://localhost/api/v1/account', { headers: { Cookie: 'nambox_session=owner-tok' } });
    await validReady;
    expect((await app.request('http://localhost/api/v1/account', { headers: { Cookie: 'nambox_session=junk-1' } })).status).toBe(401);
    expect((await app.request('http://localhost/api/v1/account', { headers: { Cookie: 'nambox_session=junk-2' } })).status).toBe(401);
    releaseValid(validSess);
    expect((await ownerReq).status).toBe(200);
    expect(cache.size).toBe(1);

    // Uppercase UUID revoke still clears lowercase passkey cache & SSE.
    vi.spyOn(auth, 'revokeDevice').mockResolvedValue({
      id: validSess.passkeyId,
      name: 'Synthetic Mac',
      paired_at: validSess.createdAt,
      last_seen_at: validSess.createdAt,
      revoked_at: '2026-12-19T12:05:00.000Z',
    });
    appBus.subscribe(() => {}, { tenantId: TENANT, sessionId: validSess.id, passkeyId: validSess.passkeyId });
    const revRes = await app.request(`http://localhost/api/v1/devices/${validSess.passkeyId.toUpperCase()}/revoke`, {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-tok',
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Idempotency-Key': 'upper-revoke-1',
      },
      body: '{}',
    });
    expect(revRes.status).toBe(200);
    expect(cache.size).toBe(0);
    expect(appBus.size).toBe(0);

    // Expired session returned by verifySession is rejected with 401 (never treated as stored).
    verifySpy.mockResolvedValueOnce({ ...validSess, expiresAt: '2026-12-19T11:59:59.000Z' });
    expect((await app.request('http://localhost/api/v1/account', { headers: { Cookie: 'nambox_session=exp-tok' } })).status).toBe(401);
    expect(cache.size).toBe(0);

    // 3. queryRecordsSlim rejects oversized kinds array and long filter strings.
    const api = new ServerApi({ sql: appSql, tenantId: TENANT, clock: { now: () => new Date('2026-12-19T12:00:00Z') } });
    await expect(api.queryRecordsSlim({ kinds: Array.from({ length: 33 }, (_, i) => `k${i}`) })).rejects.toThrow(/Too many/);
    await expect(api.queryRecordsSlim({ workspace: 'x'.repeat(201) })).rejects.toThrow(/too long/);

    // 4. listen() destroys socket on mid-stream error instead of emitting clean chunked EOF.
    const errApp = new Hono();
    errApp.get('/boom', () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
        setTimeout(() => controller.error(new Error('boom')), 20);
      },
    })));
    const srv = await listen(errApp, { host: '127.0.0.1', port: 0, onError: () => {} });
    try {
      const r = await fetch(`${srv.url}/boom`);
      await expect(r.text()).rejects.toThrow();
    } finally {
      await srv.close();
    }

    // 5. CommittedAuditFeed coalesces non-erasure events, rejects bare record.erase without erased_at, and maps helper completions.
    const feedBus = new EventBus();
    const seen: string[] = [];
    feedBus.subscribe((ev) => seen.push(ev.type), { tenantId: TENANT });
    const feed = new CommittedAuditFeed({ sql: appSql, tenantId: TENANT, eventBus: feedBus });
    await feed.init();
    await withTenant(appSql, TENANT, async (tx) => {
      for (let i = 0; i < 5; i++) {
        await appendAuditEvent(tx, TENANT, { actorId: null, actorKind: 'system', action: 'mail.import', outcome: 'committed' });
      }
      // Bare record.erase without an erased record_versions row must NOT trigger a browser wipe.
      await appendAuditEvent(tx, TENANT, { actorId: null, actorKind: 'system', action: 'record.erase', outcome: 'committed' });
      await appendAuditEvent(tx, TENANT, { actorId: null, actorKind: 'system', action: 'helper.job_succeeded', outcome: 'committed' });
      await appendAuditEvent(tx, TENANT, { actorId: null, actorKind: 'system', action: 'helper.job_failed', outcome: 'failed' });
    });
    expect(await feed.pollOnce()).toBe(8);
    expect(seen).toEqual(['records.changed', 'actions.changed']);
    await feed.stop();
  });
});
