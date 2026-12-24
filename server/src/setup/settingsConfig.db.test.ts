// Major #7: Real Postgres 17 integration test for SettingsConfigService HTTP routes,
// AES-256-GCM SecretStore persistence under tenant RLS, and hash-chained audit verification.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { verifyAuditChain } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import {
  AI_PROVIDER_API_KEY_SECRET_KEY,
  OPENROUTER_API_KEY_SECRET_KEY,
  SettingsConfigService,
} from './SettingsConfigService.js';

function postJson(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

describe('SettingsConfigService real Postgres integration (SecretStore RLS + audit chain)', () => {
  let db: TestDatabase;
  let tenantId: string;
  let keyring: Keyring;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    await createTenant(migrateSql, tenantId, 'Synthetic Settings Tenant');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('persists Send-As and AI provider config through HTTP routes with real SecretStore AES-256-GCM and valid audit chain', async () => {
    const appSql = db.as('nambox_app');
    const secrets = new SecretStore(appSql, keyring);
    const settingsConfig = new SettingsConfigService({
      secrets,
      tenantId,
      defaultModel: 'openai/gpt-4o-mini',
    });
    const app = createApp({ settingsConfig, tenantId });

    // 1. Unconfigured Send-As fails closed to [] on both routes
    expect(await (await app.request('/api/v1/settings/send-as')).json()).toEqual({ identities: [] });
    expect(await (await app.request('/api/v1/workflows/send-as')).json()).toEqual({ identities: [] });

    // 2. Save Send-As via HTTP and verify immediate propagation to /api/v1/workflows/send-as
    const saveSendAsRes = await app.request(postJson('/api/v1/settings/send-as', {
      identities: [
        { workspace: 'Clinic', address: 'desk@clinic.example.test', display_name: 'Clinic Desk' },
        { workspace: 'Personal', address: 'owner@personal.example.test' },
      ],
    }));
    expect(saveSendAsRes.status).toBe(200);
    const expectedIdentities = [
      { workspace: 'Clinic', address: 'desk@clinic.example.test', display_name: 'Clinic Desk', verified: true },
      { workspace: 'Personal', address: 'owner@personal.example.test', display_name: 'Personal Mailbox', verified: true },
    ];
    expect(await saveSendAsRes.json()).toEqual({ identities: expectedIdentities });
    expect(await (await app.request('/api/v1/workflows/send-as')).json()).toEqual({ identities: expectedIdentities });

    // 3. Save AI provider with sealed API key; verify key is sealed in Postgres and never echoed
    const syntheticApiKey = 'test-ai-key-pg-integration';
    const saveAiRes = await app.request(postJson('/api/v1/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-3.5-sonnet',
      api_key: syntheticApiKey,
    }));
    expect(saveAiRes.status).toBe(200);
    const saveAiText = await saveAiRes.text();
    expect(saveAiText).not.toContain(syntheticApiKey);
    expect(JSON.parse(saveAiText)).toEqual({
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-3.5-sonnet',
      has_api_key: true,
    });

    // Verify GET never echoes the key
    const getAiText = await (await app.request('/api/v1/settings/ai-provider')).text();
    expect(getAiText).not.toContain(syntheticApiKey);
    expect(JSON.parse(getAiText)).toMatchObject({ has_api_key: true, model: 'anthropic/claude-3.5-sonnet' });

    // Verify real SecretStore sealed both keys under tenant RLS
    expect(await secrets.get(tenantId, AI_PROVIDER_API_KEY_SECRET_KEY)).toBe(syntheticApiKey);
    expect(await secrets.get(tenantId, OPENROUTER_API_KEY_SECRET_KEY)).toBe(syntheticApiKey);

    // 4. Clear API key and verify both secrets are removed in Postgres
    const clearAiRes = await app.request(postJson('/api/v1/settings/ai-provider', {
      preset: 'openrouter',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'anthropic/claude-3.5-sonnet',
      clear_api_key: true,
    }));
    expect(clearAiRes.status).toBe(200);
    expect(await clearAiRes.json()).toMatchObject({ has_api_key: false });
    expect(await secrets.get(tenantId, AI_PROVIDER_API_KEY_SECRET_KEY)).toBeNull();
    expect(await secrets.get(tenantId, OPENROUTER_API_KEY_SECRET_KEY)).toBeNull();

    // 5. Verify hash-chained audit log integrity in Postgres (all actions match ^[a-z_]+\.[a-z_]+$ and non-null owner actor_id)
    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
    if (chain.ok) {
      expect(chain.events).toBeGreaterThanOrEqual(5);
    }
  });
});
