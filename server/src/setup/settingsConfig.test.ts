// Unit & HTTP route tests for SettingsConfigService (Send-As + OpenAI-compatible AI provider).
import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../db/records.js';
import { createApiRouter } from '../web/routes.js';
import {
  AI_PROVIDER_API_KEY_SECRET_KEY,
  OPENROUTER_API_KEY_SECRET_KEY,
  OPENROUTER_DEFAULT_BASE_URL,
  SettingsConfigService,
  validateAiProviderBaseUrl,
  type SecretStoreLike,
} from './SettingsConfigService.js';

function createMemorySecrets() {
  const store = new Map<string, string>();
  const actors: Array<{ op: 'put' | 'remove'; tenantId: string; name: string; actor: Actor }> = [];
  const secrets: SecretStoreLike = {
    async get(tenantId, name) {
      return store.get(`${tenantId}:${name}`) ?? null;
    },
    async put(tenantId, name, value, actor) {
      actors.push({ op: 'put', tenantId, name, actor });
      store.set(`${tenantId}:${name}`, value);
    },
    async remove(tenantId, name, actor) {
      actors.push({ op: 'remove', tenantId, name, actor });
      return store.delete(`${tenantId}:${name}`);
    },
  };
  return { store, actors, secrets };
}

const TENANT_ID = '11111111-1111-4111-8111-111111111111';

function postJson(path: string, body: unknown) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

describe('SettingsConfigService & /api/v1/settings/* routes', () => {
  it('returns [] when Send-As is unconfigured (never synthetic defaults) and wires saved addresses to /workflows/send-as', async () => {
    const { secrets, actors } = createMemorySecrets();
    const updatedCalls: number[] = [];
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      onSendAsUpdated: (items) => updatedCalls.push(items.length),
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    // Unconfigured: both settings and workflows endpoints return []
    const r0 = await app.request('/settings/send-as');
    expect(r0.status).toBe(200);
    expect(await r0.json()).toEqual({ identities: [] });

    const w0 = await app.request('/workflows/send-as');
    expect(w0.status).toBe(200);
    expect(await w0.json()).toEqual({ identities: [] });

    // Save two workspaces
    const saveRes = await app.request(postJson('/settings/send-as', {
      identities: [
        { workspace: 'Clinic', address: 'Desk@Clinic.Example.Test', display_name: 'Clinic Desk' },
        { workspace: 'Personal', address: 'me@personal.example.test' },
      ],
    }));
    expect(saveRes.status).toBe(200);
    const savedBody = await saveRes.json() as { identities: Array<Record<string, unknown>> };
    expect(savedBody.identities).toEqual([
      { workspace: 'Clinic', address: 'desk@clinic.example.test', display_name: 'Clinic Desk', verified: true },
      { workspace: 'Personal', address: 'me@personal.example.test', display_name: 'Personal Mailbox', verified: true },
    ]);
    expect(updatedCalls).toEqual([2]);
    // Every SecretStore write must carry a non-null owner actor_id
    expect(actors.every((a) => a.actor.kind === 'owner' && a.actor.id === TENANT_ID)).toBe(true);

    // /workflows/send-as immediately reflects the saved addresses
    const w1 = await app.request('/workflows/send-as');
    expect(w1.status).toBe(200);
    expect(await w1.json()).toEqual(savedBody);

    // Clearing restores []
    const clearRes = await app.request(postJson('/settings/send-as', { identities: [] }));
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ identities: [] });
    expect(updatedCalls).toEqual([2, 0]);
    expect(await (await app.request('/workflows/send-as')).json()).toEqual({ identities: [] });
  });

  it('rejects invalid or duplicate Send-As entries with 422', async () => {
    const { secrets } = createMemorySecrets();
    const settingsConfig = new SettingsConfigService({ secrets, tenantId: TENANT_ID });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    for (const bad of [
      { identities: 'not-an-array' },
      { identities: [{ workspace: '', address: 'a@b.example.test' }] },
      { identities: [{ workspace: 'Clinic', address: 'not-an-email' }] },
      {
        identities: [
          { workspace: 'Clinic', address: 'desk@clinic.example.test' },
          { workspace: 'clinic', address: 'DESK@clinic.example.test' },
        ],
      },
    ]) {
      const res = await app.request(postJson('/settings/send-as', bad));
      expect(res.status).toBe(422);
    }
  });

  it('persists AI provider config with sealed API key, never echoes the key, and supports clear_api_key', async () => {
    const { secrets, store } = createMemorySecrets();
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      defaultModel: 'anthropic/claude-3.5-sonnet',
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    // Initial default state
    const g0 = await app.request('/settings/ai-provider');
    expect(g0.status).toBe(200);
    expect(await g0.json()).toEqual({
      preset: 'openrouter',
      base_url: OPENROUTER_DEFAULT_BASE_URL,
      model: 'anthropic/claude-3.5-sonnet',
      has_api_key: false,
    });

    // Save OpenRouter with synthetic test key
    const fakeKey = 'test-ai-key-synthetic-000000000000';
    const p1 = await app.request(postJson('/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1/',
      model: 'openai/gpt-4o-mini',
      api_key: fakeKey,
    }));
    expect(p1.status).toBe(200);
    const p1Text = await p1.text();
    expect(p1Text).not.toContain(fakeKey);
    expect(JSON.parse(p1Text)).toEqual({
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      has_api_key: true,
    });
    expect(store.get(`${TENANT_ID}:${AI_PROVIDER_API_KEY_SECRET_KEY}`)).toBe(fakeKey);
    expect(store.get(`${TENANT_ID}:${OPENROUTER_API_KEY_SECRET_KEY}`)).toBe(fakeKey);

    // Updating model on the SAME origin without api_key preserves the sealed key
    const p2 = await app.request(postJson('/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-3.5-sonnet',
    }));
    expect(p2.status).toBe(200);
    expect(await p2.json()).toEqual({
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-3.5-sonnet',
      has_api_key: true,
    });

    // Qodo #7: Changing base_url to a DIFFERENT origin without api_key automatically clears the old provider's sealed keys
    const pOriginChange = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
    }));
    expect(pOriginChange.status).toBe(200);
    expect(await pOriginChange.json()).toEqual({
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      has_api_key: false,
    });
    expect(store.has(`${TENANT_ID}:${AI_PROVIDER_API_KEY_SECRET_KEY}`)).toBe(false);
    expect(store.has(`${TENANT_ID}:${OPENROUTER_API_KEY_SECRET_KEY}`)).toBe(false);

    // Save a new key on localhost, then clear_api_key removes it
    const p3 = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      api_key: 'test-ai-key-local-2',
    }));
    expect(p3.status).toBe(200);
    expect(await p3.json()).toMatchObject({ has_api_key: true });

    const p4 = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      clear_api_key: true,
    }));
    expect(p4.status).toBe(200);
    expect(await p4.json()).toEqual({
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      has_api_key: false,
    });
  });

  it('blocks SSRF cloud metadata and unsafe URLs while allowing localhost and https endpoints', () => {
    expect(validateAiProviderBaseUrl('http://localhost:11434/v1/', 'openai_compatible')).toBe('http://localhost:11434/v1');
    expect(validateAiProviderBaseUrl('http://127.0.0.1:1234/v1', 'openai_compatible')).toBe('http://127.0.0.1:1234/v1');
    expect(validateAiProviderBaseUrl('http://[::1]:8000/v1', 'openai_compatible')).toBe('http://[::1]:8000/v1');
    expect(validateAiProviderBaseUrl('https://api.example.test/v1', 'openai_compatible')).toBe('https://api.example.test/v1');
    expect(validateAiProviderBaseUrl('', 'openrouter')).toBe(OPENROUTER_DEFAULT_BASE_URL);

    const blocked = [
      'http://169.254.169.254/latest/meta-data',
      'http://169.254.170.2/v2/credentials',
      'http://metadata.google.internal/computeMetadata/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[fe80::1]:8080/v1',
      'http://0.0.0.0:11434/v1',
      'file:///etc/passwd',
      'https://user:secret@api.example.test/v1',
      'http://public-api.example.test/v1',
      'https://api.example.test/v1?foo=bar',
    ];
    for (const url of blocked) {
      expect(() => validateAiProviderBaseUrl(url, 'openai_compatible'), `expected blocked: ${url}`).toThrow();
    }
    expect(() => validateAiProviderBaseUrl('http://localhost:11434/v1', 'openrouter')).toThrow();
  });

  it('tests AI provider connection cleanly without leaking keys and rejects SSRF targets before fetching', async () => {
    const { secrets } = createMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>();
    const dnsMock = vi.fn(async (hostname: string) => {
      if (hostname === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
      if (hostname === 'openrouter.ai') return [{ address: '104.18.2.115', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    });
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup: dnsMock,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    // SSRF URL must fail with 422 and never invoke fetch
    const ssrfRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openai_compatible',
      base_url: 'http://169.254.169.254/v1',
    }));
    expect(ssrfRes.status).toBe(422);
    expect(fetchMock).not.toHaveBeenCalled();

    // 200 OK — verify response body is cancelled cleanly
    const cancelSpy = vi.fn(async () => {});
    const okResp = new Response(JSON.stringify({ data: [] }), { status: 200 });
    Object.defineProperty(okResp, 'body', { value: { cancel: cancelSpy } });
    fetchMock.mockResolvedValueOnce(okResp);
    const okRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      api_key: 'test-ai-key-local-synthetic',
    }));
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain('test-ai-key-local-synthetic');
    expect(JSON.parse(okText)).toMatchObject({ ok: true, status: 200 });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:11434/v1/models',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );

    // 401 Unauthorized
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    const unauthRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      api_key: 'test-ai-key-bad-synthetic',
    }));
    expect(unauthRes.status).toBe(200);
    const unauthBody = await unauthRes.json() as { ok: boolean; status: number; message: string };
    expect(unauthBody.ok).toBe(false);
    expect(unauthBody.status).toBe(401);
    expect(unauthBody.message).toMatch(/authentication failed/i);

    // Network failure
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const errRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openai_compatible',
      base_url: 'http://127.0.0.1:11434/v1',
    }));
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toMatchObject({ ok: false, status: null });
  });

  it('Critical #1: never sends saved SecretStore API key to a different origin during connection test', async () => {
    const { secrets } = createMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>();
    const dnsMock = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup: dnsMock,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    // Save OpenRouter with a synthetic sealed key
    const saveRes = await app.request(postJson('/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'test-ai-key-do-not-exfil',
    }));
    expect(saveRes.status).toBe(200);

    // Testing a DIFFERENT origin without explicit api_key must NOT send Authorization header
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const diffRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openai_compatible',
      base_url: 'https://other-host.example.test/v1',
    }));
    expect(diffRes.status).toBe(200);
    const diffHeaders = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(diffHeaders.Authorization).toBeUndefined();

    // Testing the SAME saved origin without explicit api_key DOES attach the saved key
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const sameRes = await app.request(postJson('/settings/ai-provider/test', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
    }));
    expect(sameRes.status).toBe(200);
    const sameHeaders = (fetchMock.mock.calls[1]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(sameHeaders.Authorization).toBe('Bearer test-ai-key-do-not-exfil');
  });

  it('Critical #2: blocks DNS-rebinding and metadata.local SSRF targets before invoking fetch', async () => {
    const { secrets } = createMemorySecrets();
    const fetchMock = vi.fn<typeof fetch>();
    const dnsMock = vi.fn(async (hostname: string) => {
      if (hostname === 'rebind.example.test') return [{ address: '169.254.169.254', family: 4 }];
      if (hostname === 'metadata.local') return [{ address: '::ffff:169.254.169.254', family: 6 }];
      if (hostname === 'public-via-local.local') return [{ address: '93.184.216.34', family: 4 }];
      return [{ address: '127.0.0.1', family: 4 }];
    });
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
      fetchImpl: fetchMock,
      dnsLookup: dnsMock,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    for (const url of [
      'https://rebind.example.test/v1',
      'http://metadata.local/v1',
      'http://public-via-local.local/v1',
    ]) {
      const res = await app.request(postJson('/settings/ai-provider/test', {
        preset: 'openai_compatible',
        base_url: url,
      }));
      expect(res.status, `expected 422 for ${url}`).toBe(422);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Major #3: validates api_key before writing config and deletes both secrets on clear_api_key', async () => {
    const { secrets, store } = createMemorySecrets();
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId: TENANT_ID,
    });
    const app = createApiRouter({ settingsConfig, tenantId: TENANT_ID });

    // Save initial valid OpenRouter config + key
    const r1 = await app.request(postJson('/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      api_key: 'test-ai-key-valid-1',
    }));
    expect(r1.status).toBe(200);
    expect(store.get(`${TENANT_ID}:${AI_PROVIDER_API_KEY_SECRET_KEY}`)).toBe('test-ai-key-valid-1');
    expect(store.get(`${TENANT_ID}:${OPENROUTER_API_KEY_SECRET_KEY}`)).toBe('test-ai-key-valid-1');

    // Attempt save with invalid api_key (control char) — must reject 422 and leave config unchanged!
    const badRes = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      api_key: 'bad\nkey',
    }));
    expect(badRes.status).toBe(422);
    expect(await (await app.request('/settings/ai-provider')).json()).toEqual({
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      has_api_key: true,
    });

    // Clear key while switching to openai_compatible — must remove BOTH secrets so openrouter_api_key never resurrects
    const clearRes = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'http://localhost:11434/v1',
      model: 'llama3.2:latest',
      clear_api_key: true,
    }));
    expect(clearRes.status).toBe(200);
    expect(store.has(`${TENANT_ID}:${AI_PROVIDER_API_KEY_SECRET_KEY}`)).toBe(false);
    expect(store.has(`${TENANT_ID}:${OPENROUTER_API_KEY_SECRET_KEY}`)).toBe(false);

    // Switching back to openrouter must still show has_api_key: false
    const backRes = await app.request(postJson('/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
    }));
    expect(backRes.status).toBe(200);
    expect(await backRes.json()).toMatchObject({ preset: 'openrouter', has_api_key: false });

    // Saving openai_compatible with an api_key must NEVER populate openrouter_api_key (prevents cross-provider key leakage)
    const compatRes = await app.request(postJson('/settings/ai-provider', {
      preset: 'openai_compatible',
      base_url: 'https://private-llm.example.test/v1',
      model: 'custom-model',
      api_key: 'test-ai-key-private-endpoint',
    }));
    expect(compatRes.status).toBe(200);
    expect(await secrets.get(TENANT_ID, AI_PROVIDER_API_KEY_SECRET_KEY)).toBe('test-ai-key-private-endpoint');
    expect(await secrets.get(TENANT_ID, OPENROUTER_API_KEY_SECRET_KEY)).toBeNull();
  });
});

describe('seed-staging synthetic attachments (#7)', () => {
  it('attaches deterministic PDF, password-protected PDF, DOCX, and XLSX metadata to 15-20% of 1,000 synthetic emails', async () => {
    const { buildSyntheticEmails, DEFAULT_SYNTHETIC_COUNT } = await import('../../scripts/seed-staging.js');
    const rows = buildSyntheticEmails(DEFAULT_SYNTHETIC_COUNT);
    expect(rows).toHaveLength(1000);

    const withAtts = rows.filter((r) => Array.isArray(r.content.fields.attachments) && r.content.fields.attachments.length > 0);
    expect(withAtts.length).toBeGreaterThanOrEqual(150);
    expect(withAtts.length).toBeLessThanOrEqual(200);

    const mimes = new Set<string>();
    let passwordProtectedCount = 0;
    const hex64 = /^[0-9a-f]{64}$/;

    for (const row of withAtts) {
      const atts = row.content.fields.attachments as Array<Record<string, unknown>>;
      for (const att of atts) {
        expect(typeof att.name).toBe('string');
        expect((att.name as string).length).toBeGreaterThan(4);
        expect(typeof att.mime).toBe('string');
        mimes.add(att.mime as string);
        expect(typeof att.size).toBe('number');
        expect(att.size as number).toBeGreaterThan(0);
        expect(typeof att.sha256).toBe('string');
        expect(hex64.test(att.sha256 as string)).toBe(true);
        expect('password' in att).toBe(false);
        if (att.password_protected === true) {
          passwordProtectedCount += 1;
          expect(att.mime).toBe('application/pdf');
        }
      }
      expect(row.content.fields.has_pdf).toBe(atts.some((a) => a.mime === 'application/pdf'));
    }

    expect(mimes.has('application/pdf')).toBe(true);
    expect(mimes.has('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe(true);
    expect(mimes.has('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')).toBe(true);
    expect(passwordProtectedCount).toBeGreaterThan(0);

    // Deterministic across runs
    const rows2 = buildSyntheticEmails(DEFAULT_SYNTHETIC_COUNT);
    expect(rows2[0]!.content.fields.attachments).toEqual(rows[0]!.content.fields.attachments);
  });
});

