// GB10 (V2-37): Tests for Quick Capture scoped bearer tokens, revocation, expiry,
// per-token sliding-window rate limits, 64 KiB body cap, CSRF/auth isolation, and canonical Inbox landing.
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AuthService, AuthSession } from '../auth/index.js';
import { EventBus } from '../web/events.js';
import { SessionCache } from '../web/sessionCache.js';
import {
  CAPTURE_TOKEN_PREFIX,
  CaptureTokenService,
  createMemoryCapturePersistence,
  MAX_CAPTURE_BODY_BYTES,
  MemoryCaptureTokenStore,
  SlidingWindowRateLimiter,
} from './index.js';

function makeAuthHarness() {
  const validSession: AuthSession = {
    id: '01950000-0000-7000-8000-000000000001',
    passkeyId: '01950000-0000-7000-8000-000000000002',
    deviceName: 'Owner MacBook',
    createdAt: '2026-12-23T00:00:00.000Z',
    expiresAt: '2027-01-22T00:00:00.000Z',
  };
  const auth = {
    verifySession: vi.fn(async (token: string) => (token === 'owner-cookie-token' ? validSession : null)),
  } as unknown as AuthService;
  return { auth, validSession };
}

describe('GB10 Quick Capture + Scoped Bearer Tokens', () => {
  it('mints hashed scoped tokens (shown once), verifies with timingSafeEqual, revokes, and expires cleanly', async () => {
    let clockMs = Date.parse('2026-12-23T12:00:00.000Z');
    const store = new MemoryCaptureTokenStore();
    const svc = new CaptureTokenService({
      store,
      now: () => new Date(clockMs),
      baseUrl: 'https://nambox.example.test',
    });

    const minted = await svc.mint({ label: 'iPhone Shortcut', ttl_days: 7 });
    expect(minted.token.startsWith(CAPTURE_TOKEN_PREFIX)).toBe(true);
    expect(minted.scope).toBe('capture:write');
    expect(minted.active).toBe(true);
    expect(minted.shortcut_setup.endpoint).toBe('https://nambox.example.test/api/v1/capture');
    expect(minted.shortcut_setup.method).toBe('POST');

    // Stored record never contains plaintext token
    const rawStored = await store.load();
    expect(rawStored).toHaveLength(1);
    expect(JSON.stringify(rawStored)).not.toContain(minted.token);
    expect(rawStored[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);

    // list() never returns plaintext token or hash
    const listed = await svc.list();
    expect(listed.tokens).toHaveLength(1);
    expect('token' in listed.tokens[0]!).toBe(false);
    expect('token_hash' in listed.tokens[0]!).toBe(false);

    // Valid token verifies
    const ok = await svc.verify(minted.token);
    expect(ok?.id).toBe(minted.id);
    expect(ok?.last_used_at).toBe('2026-12-23T12:00:00.000Z');

    // Wrong token fails
    expect(await svc.verify(`${CAPTURE_TOKEN_PREFIX}wrong_token_value_1234567890`)).toBeNull();

    // Advance past 7-day expiry -> fails closed
    clockMs += 8 * 24 * 60 * 60 * 1000;
    expect(await svc.verify(minted.token)).toBeNull();

    // Mint a second token and revoke it -> fails immediately
    const second = await svc.mint({ label: 'iPad Shortcut', ttl_days: 30 });
    expect(await svc.verify(second.token)).not.toBeNull();
    const revoked = await svc.revoke(second.id);
    expect(revoked.revoked).toBe(true);
    expect(await svc.verify(second.token)).toBeNull();
  });

  it('POST /api/v1/capture accepts scoped bearer token without Sec-Fetch-Site, lands in Inbox, and emits EventBus', async () => {
    const fixedNow = new Date('2026-12-23T14:30:00.000Z');
    const store = new MemoryCaptureTokenStore();
    const tokens = new CaptureTokenService({ store, now: () => fixedNow });
    const persistence = createMemoryCapturePersistence();
    const rateLimiter = new SlidingWindowRateLimiter({ maxRequests: 5, windowMs: 60_000, now: () => fixedNow.getTime() });
    const eventBus = new EventBus();
    const receivedEvents: Array<{ type: string; record_id?: string }> = [];
    eventBus.onInternal((ev) => receivedEvents.push(ev));

    const { auth } = makeAuthHarness();
    const sessionCache = new SessionCache();
    const app = createApp({
      auth,
      sessionCache,
      eventBus,
      capture: { tokens, persistence, rateLimiter, now: () => fixedNow },
    });

    // Owner mints token via authenticated same-origin request
    const mintRes = await app.request('/api/v1/capture/tokens', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'iPhone 16 Pro Shortcut', ttl_days: 30 }),
    });
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as { id: string; token: string };

    // iPhone Shortcut posts WITHOUT Sec-Fetch-Site and WITHOUT cookies
    const capRes = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${minted.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'shortcut-req-1',
      },
      body: JSON.stringify({
        text: 'Order 2 boxes of calibration strips from Apex Diagnostics\nRef 4471',
        url: 'https://vendor.example.test/order/4471',
        workspace: 'Clinic',
      }),
    });
    expect(capRes.status).toBe(201);
    const receipt = (await capRes.json()) as {
      record_id: string;
      kind: string;
      record_kind: string;
      inbox_state: string;
      source_channel: string;
      title: string;
    };
    expect(receipt.kind).toBe('note');
    expect(receipt.record_kind).toBe('capture');
    expect(receipt.inbox_state).toBe('triage');
    expect(receipt.source_channel).toBe('iphone_shortcut');
    expect(receipt.title).toBe('Order 2 boxes of calibration strips from Apex Diagnostics');
    expect(persistence.records).toHaveLength(1);
    expect(receivedEvents).toContainEqual(
      expect.objectContaining({ type: 'records.changed', record_id: receipt.record_id }),
    );

    // Idempotent retry with identical payload returns 200 with same record_id and does NOT duplicate
    const retryRes = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${minted.token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'shortcut-req-1',
      },
      body: JSON.stringify({
        text: 'Order 2 boxes of calibration strips from Apex Diagnostics\nRef 4471',
        url: 'https://vendor.example.test/order/4471',
        workspace: 'Clinic',
      }),
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { record_id: string; replayed?: boolean };
    expect(retryBody.record_id).toBe(receipt.record_id);
    expect(retryBody.replayed).toBe(true);
    expect(persistence.records).toHaveLength(1);

    // Bearer token CANNOT access owner-only token management routes
    const listWithBearer = await app.request('/api/v1/capture/tokens', {
      method: 'GET',
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    expect(listWithBearer.status).toBe(401);

    // Invalid bearer token returns 401 and NEVER clears owner's cached session
    // First populate owner session cache via valid GET
    const okOwner = await app.request('/api/v1/capture/tokens', {
      method: 'GET',
      headers: { Cookie: 'nambox_session=owner-cookie-token' },
    });
    expect(okOwner.status).toBe(200);
    expect(sessionCache.get('owner-cookie-token')).not.toBeNull();

    const badBearer = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${CAPTURE_TOKEN_PREFIX}bogus_invalid_token_123456`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Should fail' }),
    });
    expect(badBearer.status).toBe(401);
    expect(sessionCache.get('owner-cookie-token')).not.toBeNull();
  });

  it('enforces per-token sliding-window rate limits (429), 64 KiB body cap (413), URL validation (422), and revocation', async () => {
    let clockMs = Date.parse('2026-12-23T15:00:00.000Z');
    const store = new MemoryCaptureTokenStore();
    const tokens = new CaptureTokenService({ store, now: () => new Date(clockMs) });
    const persistence = createMemoryCapturePersistence();
    const rateLimiter = new SlidingWindowRateLimiter({
      maxRequests: 2,
      windowMs: 60_000,
      now: () => clockMs,
    });
    const { auth } = makeAuthHarness();
    const app = createApp({
      auth,
      capture: { tokens, persistence, rateLimiter, now: () => new Date(clockMs) },
    });

    const minted = await tokens.mint({ label: 'Rate Limit Test' });

    // 1st and 2nd requests succeed
    for (let i = 1; i <= 2; i += 1) {
      const res = await app.request('/api/v1/capture', {
        method: 'POST',
        headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `Capture #${i}` }),
      });
      expect(res.status).toBe(201);
    }

    // 3rd request within window hits 429 with Retry-After
    const limited = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Capture #3' }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);

    // Advance clock past window -> allowed again
    clockMs += 61_000;

    // 64 KiB body cap -> 413
    const oversizedText = 'a'.repeat(MAX_CAPTURE_BODY_BYTES + 128);
    const tooBig = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: oversizedText }),
    });
    expect(tooBig.status).toBe(413);

    // Unsafe URL scheme -> 422
    const badUrl = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check link', url: 'javascript:alert(1)' }),
    });
    expect(badUrl.status).toBe(422);

    // Owner revokes token via DELETE /api/v1/capture/tokens/:id
    const revRes = await app.request(`/api/v1/capture/tokens/${minted.id}`, {
      method: 'DELETE',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    expect(revRes.status).toBe(200);

    // Revoked token is immediately rejected
    clockMs += 61_000;
    const afterRevoke = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'After revoke' }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('requires Sec-Fetch-Site: same-origin for cookie-authenticated web modal captures', async () => {
    const { auth } = makeAuthHarness();
    const persistence = createMemoryCapturePersistence();
    const app = createApp({
      auth,
      capture: { persistence },
    });

    // Missing Sec-Fetch-Site without Authorization header -> 403
    const crossSite = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Cross-site attempt' }),
    });
    expect(crossSite.status).toBe(403);

    // Same-origin with owner session -> 201
    const ok = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Owner web modal note' }),
    });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { source_channel: string };
    expect(body.source_channel).toBe('web_modal');

    // Invalid Idempotency-Key (>255 chars or contains spaces/control chars) -> 422
    const badIdem = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'bad key with spaces',
      },
      body: JSON.stringify({ text: 'Bad idem key' }),
    });
    expect(badIdem.status).toBe(422);

    const longIdem = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'k'.repeat(193),
      },
      body: JSON.stringify({ text: 'Overlong idem key' }),
    });
    expect(longIdem.status).toBe(422);

    // Qodo #11: Reusing an Idempotency-Key with a different payload must return 409 idempotency_conflict
    const firstKeyRes = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'reuse-conflict-key',
      },
      body: JSON.stringify({ text: 'First note body' }),
    });
    expect(firstKeyRes.status).toBe(201);

    const conflictKeyRes = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'reuse-conflict-key',
      },
      body: JSON.stringify({ text: 'Completely different note body' }),
    });
    expect(conflictKeyRes.status).toBe(409);

    // Qodo #07: Token management routes fail closed when no auth middleware / owner session is wired
    const unauthApp = createApp({ capture: { persistence } });
    const unauthTokens = await unauthApp.request('/api/v1/capture/tokens', { method: 'GET' });
    expect(unauthTokens.status).toBe(401);
  });

  it('serializes concurrent verify() + revoke() without losing revocation and retains active tokens past 100+ revocations', async () => {
    const fixedNow = new Date('2026-12-23T17:00:00.000Z');
    const baseStore = new MemoryCaptureTokenStore();
    // Add a tiny async delay on load/save to expose any unsynchronized read-modify-write race
    const slowStore = {
      async load() {
        await new Promise((r) => setTimeout(r, 2));
        return baseStore.load();
      },
      async save(tokens: Awaited<ReturnType<MemoryCaptureTokenStore['load']>>) {
        await new Promise((r) => setTimeout(r, 2));
        return baseStore.save(tokens);
      },
    };
    const svc = new CaptureTokenService({ store: slowStore, now: () => fixedNow });
    const activeKeeper = await svc.mint({ label: 'Long-Lived iPhone' });
    const raceTarget = await svc.mint({ label: 'Race Target' });

    // Fire verify() and revoke() concurrently; serialization guarantees revocation persists
    await Promise.all([svc.verify(raceTarget.token), svc.revoke(raceTarget.id)]);
    expect(await svc.verify(raceTarget.token)).toBeNull();

    // Mint and revoke 105 throwaway tokens: activeKeeper must NEVER be evicted!
    const fastSvc = new CaptureTokenService({ store: baseStore, now: () => fixedNow });
    for (let i = 0; i < 105; i += 1) {
      const tmp = await fastSvc.mint({ label: `Disposable #${i}` });
      await fastSvc.revoke(tmp.id);
    }
    const stillValid = await fastSvc.verify(activeKeeper.token);
    expect(stillValid?.id).toBe(activeKeeper.id);
  });

  it('deduplicates concurrent POST /api/v1/capture requests sharing the same Idempotency-Key', async () => {
    const fixedNow = new Date('2026-12-23T17:30:00.000Z');
    const persistence = createMemoryCapturePersistence();
    const { auth } = makeAuthHarness();
    const app = createApp({ auth, capture: { persistence, now: () => fixedNow } });

    const reqInit: RequestInit = {
      method: 'POST',
      headers: {
        Cookie: 'nambox_session=owner-cookie-token',
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'concurrent-key-4471',
      },
      body: JSON.stringify({ text: 'Concurrent capture test' }),
    };

    const [r1, r2, r3] = await Promise.all([
      app.request('/api/v1/capture', reqInit),
      app.request('/api/v1/capture', reqInit),
      app.request('/api/v1/capture', reqInit),
    ]);
    const bodies = (await Promise.all([r1.json(), r2.json(), r3.json()])) as Array<{ record_id: string }>;
    expect(new Set(bodies.map((b) => b.record_id)).size).toBe(1);
    expect(persistence.records).toHaveLength(1);
  });

  it('registers note and deal kinds in DEFAULT_BOOTSTRAP_REGISTRY and serves .webmanifest with application/manifest+json', async () => {
    const { DEFAULT_BOOTSTRAP_REGISTRY, mergeDefaultRegistryFacets } = await import('../db/bootstrap.js');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');

    // Existing mail-only registry upgrades cleanly & idempotently
    const legacy = {
      kinds: [{ key: 'mail', label: 'Mail' }],
      facets: [
        {
          key: 'tags',
          label: 'Tags',
          type: 'text' as const,
          cardinality: 'many' as const,
          required: false,
          sensitivity: 'normal' as const,
          applies_to: ['mail'],
          origin: 'core' as const,
          retired_at: null,
        },
      ],
      packs: [],
    };
    const merged = mergeDefaultRegistryFacets(legacy);
    expect(merged.changed).toBe(true);
    expect(merged.registry.kinds.map((k) => k.key)).toEqual(expect.arrayContaining(['mail', 'note', 'deal']));
    expect(merged.registry.facets.find((f) => f.key === 'tags')?.applies_to).toEqual(
      expect.arrayContaining(['mail', 'note', 'deal']),
    );
    expect(mergeDefaultRegistryFacets(merged.registry).changed).toBe(false);
    expect(DEFAULT_BOOTSTRAP_REGISTRY.kinds.map((k) => k.key)).toEqual(
      expect.arrayContaining(['mail', 'note', 'deal']),
    );

    // Static client serves .webmanifest with application/manifest+json; charset=utf-8
    const tmpDir = mkdtempSync(join(tmpdir(), 'nambox-manifest-test-'));
    try {
      writeFileSync(join(tmpDir, 'index.html'), '<!doctype html><title>NamBox</title>');
      writeFileSync(join(tmpDir, 'manifest.webmanifest'), JSON.stringify({ name: 'NamBox', display: 'standalone' }));
      const app = createApp({ staticDir: tmpDir });
      const res = await app.request('/manifest.webmanifest');
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
