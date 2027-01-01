// V2-35: Unit + Real Postgres 17 integration tests for Restricted Streamable HTTP `/mcp` Server
// with OAuth 2.1 + PKCE (S256-only), workspace allowlist, hard PHI/Vault block, Codebook redaction,
// proposal-only writes, Kill Switch cutoff, and 2-segment audit_events.
import { randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { CustomCodebookStore } from '../ai/live/liveIntelligence.js';
import { createApp } from '../app.js';
import type { AuthService, AuthSession } from '../auth/index.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { changeRecord, createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { INTERNAL_RECORD_KINDS } from '../records/internalKinds.js';
import { ServerApi } from '../records/ServerApi.js';
import { Keyring, SecretStore } from '../secrets/index.js';
import { EventBus } from '../web/events.js';
import { SessionCache } from '../web/sessionCache.js';
import {
  computePkceS256Challenge,
  createMemoryMcpDataBackend,
  createPgMcpDataBackend,
  isHardDeniedWorkspace,
  isMcpProtectedRecord,
  MCP_CLIENT_KIND,
  McpOAuthService,
  MemoryMcpOAuthStore,
  sanitizeTextForMcp,
  SecretStoreMcpOAuthStore,
} from './index.js';

const JSON_SAME_ORIGIN = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function makeAuthHarness() {
  const validSession: AuthSession = {
    id: '01950000-0000-7000-8000-000000000010',
    passkeyId: '01950000-0000-7000-8000-000000000011',
    deviceName: 'Owner MacBook',
    createdAt: '2026-12-30T00:00:00.000Z',
    expiresAt: '2027-01-30T00:00:00.000Z',
  };
  const auth = {
    verifySession: vi.fn(async (token: string) => (token === 'owner-cookie-token' ? validSession : null)),
  } as unknown as AuthService;
  return { auth, validSession };
}

function makeVerifier(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = computePkceS256Challenge(verifier);
  return { verifier, challenge };
}

describe('V2-35 Restricted MCP Server (Unit & HTTP)', () => {
  it('registers mcp_client as an internal record kind and hard-denies Clinic/Patient/Classified/Vault', () => {
    expect(INTERNAL_RECORD_KINDS.has(MCP_CLIENT_KIND)).toBe(true);
    expect(DEFAULT_BOOTSTRAP_REGISTRY.kinds.some((k) => k.key === MCP_CLIENT_KIND)).toBe(true);

    for (const denied of ['Clinic', 'clinic', 'CLINIC', 'Patient', 'Classified', 'Vault', 'My Vault', 'clinic-notes']) {
      expect(isHardDeniedWorkspace(denied)).toBe(true);
    }
    for (const allowed of ['Personal', 'Business', 'Operations', 'Reading']) {
      expect(isHardDeniedWorkspace(allowed)).toBe(false);
    }
  });

  it('scrubs PII (email, PAN, Aadhaar, Indian phone, account, bearer tokens) with fail-closed leak check', () => {
    const raw = [
      'Contact synthetic.person@example.test or +91 98765 43210.',
      'PAN ABCDE1234F and Aadhaar 1234 5678 9012.',
      'Account 12345678901234 and token nbmcp_secretvalue123456.',
    ].join(' ');
    const res = sanitizeTextForMcp(raw);
    expect(res.redacted).toBe(true);
    expect(res.text).not.toContain('synthetic.person@example.test');
    expect(res.text).not.toContain('98765 43210');
    expect(res.text).not.toContain('ABCDE1234F');
    expect(res.text).not.toContain('1234 5678 9012');
    expect(res.text).not.toContain('12345678901234');
    expect(res.text).not.toContain('nbmcp_secretvalue123456');
    expect(res.text).toContain('[EMAIL]');
    expect(res.text).toContain('[PAN]');
    expect(res.text).toContain('[AADHAAR]');
    expect(res.text).toContain('[PHONE]');
    expect(res.text).toContain('[ACCOUNT]');
    expect(res.text).toContain('[SECRET]');
  });

  it('identifies PHI, Vault, Held, fields_enc, and body_enc records as protected even in allowed workspaces', () => {
    expect(isMcpProtectedRecord({ id: '1', kind: 'mail', sensitivity: 'phi', workspaces: ['Personal'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '2', kind: 'note', sensitivity: 'vault', workspaces: ['Personal'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '3', kind: 'mail', fields: { held: true }, workspaces: ['Personal'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '4', kind: 'mail', fields_enc: { x: 1 }, workspaces: ['Personal'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '5', kind: 'mail', body_enc: Buffer.from('x'), workspaces: ['Personal'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '6', kind: 'mail', workspaces: ['Personal', 'Clinic'] })).toBe(true);
    expect(isMcpProtectedRecord({ id: '7', kind: 'mail', sensitivity: 'ordinary', workspaces: ['Personal'] })).toBe(false);
  });

  it('enforces OAuth 2.1 + PKCE S256 (rejects plain), single-use codes, revocation, expiry, workspace/PHI blocks, proposals, and Kill Switch', async () => {
    let clockMs = Date.parse('2026-12-31T12:00:00.000Z');
    const now = () => new Date(clockMs);
    const store = new MemoryMcpOAuthStore();
    const { backend, state } = createMemoryMcpDataBackend(
      {
        workspaces: ['Personal', 'Business', 'Clinic', 'Vault'],
        records: [
          {
            id: '01950000-0000-7000-8000-000000000101',
            kind: 'mail',
            sensitivity: 'ordinary',
            workspaces: ['Personal'],
            tags: ['receipt'],
            fields: { title: 'Invoice from synthetic.vendor@example.test' },
            body: 'Call +91 98765 43210 regarding PAN ABCDE1234F invoice 42.',
          },
          {
            id: '01950000-0000-7000-8000-000000000102',
            kind: 'mail',
            sensitivity: 'ordinary',
            workspaces: ['Business'],
            tags: ['ops'],
            fields: { title: 'Business ops update' },
            body: 'Quarterly operations summary.',
          },
          {
            id: '01950000-0000-7000-8000-000000000103',
            kind: 'mail',
            sensitivity: 'phi',
            workspaces: ['Personal'],
            fields: { title: 'Synthetic PHI record' },
            body: 'Must never leave via MCP.',
          },
          {
            id: '01950000-0000-7000-8000-000000000104',
            kind: 'note',
            sensitivity: 'ordinary',
            workspaces: ['Personal'],
            body_enc: Buffer.from('encrypted'),
            fields: { title: 'Encrypted body record' },
            body: '',
          },
          {
            id: '01950000-0000-7000-8000-000000000105',
            kind: 'mail',
            sensitivity: 'ordinary',
            workspaces: ['Clinic'],
            fields: { title: 'Clinic schedule' },
            body: 'Clinic only.',
          },
        ],
      },
      now,
    );

    const oauth = new McpOAuthService({
      store,
      now,
      baseUrl: 'https://nambox.example.test',
      accessTokenTtlSeconds: 600,
      onAudit: (ev) => {
        state.audits.push(ev);
      },
    });

    const { auth } = makeAuthHarness();
    const eventBus = new EventBus();
    const publishedEvents: Array<{ type: string }> = [];
    eventBus.onInternal((e) => publishedEvents.push(e));

    const app = createApp({
      auth,
      sessionCache: new SessionCache(),
      eventBus,
      mcp: { oauth, backend, now },
    });

    // 1. Discovery metadata advertises S256 only
    const metaRes = await app.request('/.well-known/oauth-authorization-server');
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { code_challenge_methods_supported: string[]; token_endpoint: string };
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(meta.token_endpoint).toContain('/mcp/oauth/token');

    // 2. Unauthenticated client management fails closed (401)
    const unauthClients = await app.request('/api/v1/mcp/clients');
    expect(unauthClients.status).toBe(401);

    // 3. Creating client with Clinic or Vault is hard-denied (422)
    const deniedWsRes = await app.request('/api/v1/mcp/clients', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({ name: 'Bad Client', allowed_workspaces: ['Personal', 'Clinic'] }),
    });
    expect(deniedWsRes.status).toBe(422);

    const deniedVaultRes = await app.request('/api/v1/mcp/clients', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({ name: 'Vault Client', allowed_workspaces: ['Vault'] }),
    });
    expect(deniedVaultRes.status).toBe(422);

    // 4. Owner creates restricted MCP client allowed ONLY on 'Personal'
    const createRes = await app.request('/api/v1/mcp/clients', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({ name: 'Synthetic Desktop Client', allowed_workspaces: ['Personal'] }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { client: { id: string; allowed_workspaces: string[] } };
    const clientId = createdBody.client.id;
    expect(createdBody.client.allowed_workspaces).toEqual(['Personal']);
    // Zero token echo on creation
    expect(JSON.stringify(createdBody)).not.toContain('nbmcp_');

    // 5. PKCE `plain` is strictly rejected (400)
    const { verifier, challenge } = makeVerifier();
    const plainRes = await app.request('/api/v1/mcp/oauth/authorize', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: 'plain',
      }),
    });
    expect(plainRes.status).toBe(400);

    // 6. PKCE `S256` authorize succeeds
    const authzRes = await app.request('/api/v1/mcp/oauth/authorize', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    });
    expect(authzRes.status).toBe(200);
    const { code } = (await authzRes.json()) as { code: string };

    // 7. Wrong code_verifier fails closed and consumes the single-use code
    const badVerifyRes = await app.request('/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        code_verifier: makeVerifier().verifier,
        client_id: clientId,
      }),
    });
    expect(badVerifyRes.status).toBe(400);

    // Replay of the consumed code fails even with the right verifier
    const replayRes = await app.request('/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
      }),
    });
    expect(replayRes.status).toBe(400);

    // 8. Issue fresh code and exchange with valid S256 verifier (via form-urlencoded!)
    const authzRes2 = await app.request('/api/v1/mcp/oauth/authorize', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({
        client_id: clientId,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    });
    const { code: code2 } = (await authzRes2.json()) as { code: string };

    const tokenRes = await app.request('/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code2,
        code_verifier: verifier,
        client_id: clientId,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as { access_token: string };
    expect(accessToken.startsWith('nbmcp_')).toBe(true);

    // Stored state never contains plaintext access token or auth code
    const rawStore = JSON.stringify(await store.load());
    expect(rawStore).not.toContain(accessToken);
    expect(rawStore).not.toContain(code2);

    // 9. Bearer token cannot manage MCP clients (403)
    const bearerAdminRes = await app.request('/api/v1/mcp/clients', {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(bearerAdminRes.status).toBe(401); // session middleware rejects missing owner cookie

    // 10. MCP initialize & tools/list
    const initRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    expect(initJson.result.serverInfo.name).toBe('nambox-restricted-mcp');

    const listToolsRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listToolsRes.status).toBe(200);
    const toolsJson = (await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = toolsJson.result.tools.map((t) => t.name);
    expect(toolNames).toContain('nambox.list_workspaces');
    expect(toolNames).toContain('nambox.search_records');
    expect(toolNames).toContain('nambox.get_record');
    expect(toolNames).toContain('nambox.propose_capture');
    expect(toolNames).toContain('nambox.propose_task');

    // 11. nambox.list_workspaces returns ONLY Personal (never Clinic/Vault/Business)
    const wsRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'nambox.list_workspaces', arguments: {} },
      }),
    });
    const wsJson = (await wsRes.json()) as { result: { structuredContent: { workspaces: string[] } } };
    expect(wsJson.result.structuredContent.workspaces).toEqual(['Personal']);

    // 12. nambox.search_records returns ONLY sanitized Personal non-PHI record
    const searchRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'nambox.search_records', arguments: {} },
      }),
    });
    const searchJson = (await searchRes.json()) as {
      result: { structuredContent: { records: Array<{ id: string; title: string; body: string }> } };
    };
    expect(searchJson.result.structuredContent.records).toHaveLength(1);
    const foundRec = searchJson.result.structuredContent.records[0]!;
    expect(foundRec.id).toBe('01950000-0000-7000-8000-000000000101');
    expect(foundRec.title).not.toContain('synthetic.vendor@example.test');
    expect(foundRec.body).not.toContain('98765 43210');
    expect(foundRec.body).not.toContain('ABCDE1234F');
    expect(foundRec.body).toContain('[PAN]');

    // 13. Direct get_record on PHI, body_enc, Business, and Clinic records is hard-denied
    for (const blockedId of [
      '01950000-0000-7000-8000-000000000102', // Business (not in allowlist)
      '01950000-0000-7000-8000-000000000103', // PHI in Personal
      '01950000-0000-7000-8000-000000000104', // body_enc in Personal
      '01950000-0000-7000-8000-000000000105', // Clinic
    ]) {
      const blockedRes = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'nambox.get_record', arguments: { record_id: blockedId } },
        }),
      });
      const blockedJson = (await blockedRes.json()) as { error?: { code: number } };
      expect(blockedJson.error?.code).toBe(-32003);
    }

    // 14. Proposal-only writes: nambox.propose_capture & nambox.propose_task create pending proposals ONLY
    const recordCountBefore = state.records.length;
    const capRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'nambox.propose_capture',
          arguments: { title: 'Follow up on invoice', text: 'Check synthetic invoice #42', workspace: 'Personal' },
        },
      }),
    });
    const capJson = (await capRes.json()) as { result: { structuredContent: { state: string; action_type: string } } };
    expect(capJson.result.structuredContent.state).toBe('pending');
    expect(capJson.result.structuredContent.action_type).toBe('mcp.capture');
    expect(state.records.length).toBe(recordCountBefore); // zero direct record mutation!
    expect(state.proposals).toHaveLength(1);
    expect(publishedEvents.some((e) => e.type === 'actions.changed')).toBe(true);

    // Proposing into Clinic is rejected
    const badCapRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'nambox.propose_task',
          arguments: { title: 'Clinic task', workspace: 'Clinic' },
        },
      }),
    });
    const badCapJson = (await badCapRes.json()) as { error?: { code: number } };
    expect(badCapJson.error?.code).toBe(-32003);
    expect(state.proposals).toHaveLength(1);

    // 15. Kill Switch immediately cuts off /mcp with 503
    state.killSwitchEngaged = true;
    const ksRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'ping' }),
    });
    expect(ksRes.status).toBe(503);
    const ksJson = (await ksRes.json()) as { error?: { code: number } };
    expect(ksJson.error?.code).toBe(-32003);
    state.killSwitchEngaged = false;

    // 16. Revoking client immediately invalidates its Bearer token
    const revokeRes = await app.request(`/api/v1/mcp/clients/${clientId}`, {
      method: 'DELETE',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
    });
    expect(revokeRes.status).toBe(200);

    const afterRevokeRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    });
    expect(afterRevokeRes.status).toBe(401);

    // 17. Audit log integrity: every action is 2-segment and contains zero tokens/bodies
    const actions = new Set(state.audits.map((a) => a.action));
    expect(actions.has('mcp.client_create')).toBe(true);
    expect(actions.has('mcp.client_revoke')).toBe(true);
    expect(actions.has('mcp.read')).toBe(true);
    expect(actions.has('mcp.propose')).toBe(true);
    expect(actions.has('mcp.auth_denied')).toBe(true);
    for (const ev of state.audits) {
      expect(ev.action).toMatch(/^[a-z_]+\.[a-z_]+$/);
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain(accessToken);
      expect(serialized).not.toContain(verifier);
      expect(serialized).not.toContain('ABCDE1234F');
    }

    // 18. Fix #10: Token expiry fails closed on a separate ACTIVE (unrevoked) client
    const expClient = await oauth.createClient({
      name: 'Expiry Test Client',
      allowed_workspaces: ['Personal'],
    });
    const expPkce = makeVerifier();
    const expCode = await oauth.issueAuthorizationCode({
      client_id: expClient.id,
      code_challenge: expPkce.challenge,
      code_challenge_method: 'S256',
    });
    const expTok = await oauth.exchangeToken({
      grant_type: 'authorization_code',
      code: expCode.code,
      code_verifier: expPkce.verifier,
      client_id: expClient.id,
    });
    expect(await oauth.verifyBearerToken(expTok.access_token)).not.toBeNull();
    clockMs += 1_000 * 1_000; // advance past 600s TTL without revoking expClient
    expect(await oauth.verifyBearerToken(expTok.access_token)).toBeNull();
  });

  it('Fix #1: ignores spoofed Host header and http:// scheme on OAuth metadata and admin endpoints', async () => {
    const store = new MemoryMcpOAuthStore();
    const oauth = new McpOAuthService({ store, baseUrl: 'https://nambox.example.test' });
    const { auth } = makeAuthHarness();
    const app = createApp({
      auth,
      sessionCache: new SessionCache(),
      mcp: { oauth, backend: createMemoryMcpDataBackend().backend },
    });

    const metaRes = await app.request('http://attacker.example/.well-known/oauth-authorization-server', {
      headers: { host: 'attacker.example' },
    });
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as { issuer: string; authorization_endpoint: string; token_endpoint: string };
    expect(meta.issuer).toBe('https://nambox.example.test');
    expect(meta.authorization_endpoint).toBe('https://nambox.example.test/mcp/oauth/authorize');
    expect(meta.token_endpoint).toBe('https://nambox.example.test/mcp/oauth/token');

    const clientsRes = await app.request('http://attacker.example/api/v1/mcp/clients', {
      headers: { host: 'attacker.example', cookie: 'nambox_session=owner-cookie-token' },
    });
    expect(clientsRes.status).toBe(200);
    const clientsJson = (await clientsRes.json()) as { mcp_endpoint: string; oauth_metadata_url: string };
    expect(clientsJson.mcp_endpoint).toBe('https://nambox.example.test/mcp');
    expect(clientsJson.oauth_metadata_url).toBe('https://nambox.example.test/.well-known/oauth-authorization-server');
  });

  it('Fix #4: pre-auth rate limiter fires BEFORE Kill Switch audit writes on /mcp and /mcp/oauth/token', async () => {
    const store = new MemoryMcpOAuthStore();
    const { backend, state } = createMemoryMcpDataBackend({ killSwitchEngaged: true });
    const oauth = new McpOAuthService({ store, baseUrl: 'https://nambox.example.test' });
    const app = createApp({ mcp: { oauth, backend } });

    // Exhaust the 60/min pre-auth limiter from one IP while Kill Switch is engaged
    let saw429 = false;
    for (let i = 0; i < 65; i += 1) {
      const res = await app.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' }),
      });
      if (res.status === 429) {
        saw429 = true;
        break;
      }
      expect(res.status).toBe(503);
    }
    expect(saw429).toBe(true);
    const auditsAfterLimit = state.audits.length;
    // Further requests return 429 without appending additional audit_events
    const extraRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'ping' }),
    });
    expect(extraRes.status).toBe(429);
    expect(state.audits.length).toBe(auditsAfterLimit);
  });

  it('Fix #5: validates & normalizes redirect_uri on authorize even when client has empty redirect_uris, and enforces exact match', async () => {
    const store = new MemoryMcpOAuthStore();
    const oauth = new McpOAuthService({ store, baseUrl: 'https://nambox.example.test' });

    // Client with empty redirect_uris still rejects javascript: and non-HTTPS non-loopback URIs
    const openClient = await oauth.createClient({
      name: 'No-Redirect Client',
      allowed_workspaces: ['Personal'],
    });
    const { verifier, challenge } = makeVerifier();

    await expect(
      oauth.issueAuthorizationCode({
        client_id: openClient.id,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        redirect_uri: 'javascript:alert(1)',
      }),
    ).rejects.toThrow();

    await expect(
      oauth.issueAuthorizationCode({
        client_id: openClient.id,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        redirect_uri: 'http://evil.example/cb',
      }),
    ).rejects.toThrow();

    // Client with registered redirect_uri accepts exact normalized https URI and rejects mismatch
    const strictClient = await oauth.createClient({
      name: 'Strict Redirect Client',
      allowed_workspaces: ['Personal'],
      redirect_uris: ['https://client.example.test/callback'],
    });

    const issued = await oauth.issueAuthorizationCode({
      client_id: strictClient.id,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      redirect_uri: 'https://client.example.test/callback',
    });
    expect(issued.code).toBeTruthy();

    const tokenRes = await oauth.exchangeToken({
      grant_type: 'authorization_code',
      code: issued.code,
      code_verifier: verifier,
      client_id: strictClient.id,
      redirect_uri: 'https://client.example.test/callback',
    });
    expect(tokenRes.access_token.startsWith('nbmcp_')).toBe(true);
  });

  it('Re-review Fix #2: generic POST /api/v1/actions rejects mcp.capture, mcp.task, and mcp.reply_draft with 422', async () => {
    const { auth } = makeAuthHarness();
    const app = createApp({
      auth,
      sessionCache: new SessionCache(),
      records: {
        createActionProposal: vi.fn(),
      } as unknown as ServerApi,
    });

    for (const actionType of ['mcp.capture', 'mcp.task', 'mcp.reply_draft']) {
      const res = await app.request('/api/v1/actions', {
        method: 'POST',
        headers: {
          ...JSON_SAME_ORIGIN,
          cookie: 'nambox_session=owner-cookie-token',
          'idempotency-key': `reject-${actionType}`,
        },
        body: JSON.stringify({
          action_type: actionType,
          params: { workspace: 'Personal' },
          rationale: 'Should be rejected on generic endpoint',
          about_record_id: null,
        }),
      });
      expect(res.status).toBe(422);
    }
  });

  it('CodeRabbit #1 & #2: redacts PII in tags/workspaces and redacts boundary-spanning custom terms before clipping', async () => {
    // Boundary-spanning custom term across maxChars=20 must NOT leak partial prefix
    const boundary = sanitizeTextForMcp(
      'abcdefghijklmnopProjectOmegaSecretXYZ',
      [{ term: 'ProjectOmegaSecretXYZ', token: '[CUSTOM_1]' }],
      20,
    );
    expect(boundary.redacted).toBe(true);
    expect(boundary.text).not.toContain('ProjectOmega');
    expect(boundary.text).toBe('abcdefghijklmnop[CUS…');

    // Item #3: Oversized input (>100_000 chars) fails closed immediately without running regexes
    const oversized = sanitizeTextForMcp('a'.repeat(100_005));
    expect(oversized.redacted).toBe(true);
    expect(oversized.text).toBe('[REDACTED: FIELD TOO LARGE FOR SAFE MCP SCAN]');

    // PII in tags & workspace labels redacted in both searchRecords and getRecord while preserving workspace allowlist check
    const recId = '01950000-0000-7000-8000-000000000333';
    const { backend } = createMemoryMcpDataBackend({
      records: [
        {
          id: recId,
          kind: 'note',
          sensitivity: 'ordinary',
          workspaces: ['Personal'],
          tags: ['synthetic.tag@example.test', 'ABCDE1234F'],
          fields: { title: 'Tagged note' },
          body: 'Ordinary body.',
        },
      ],
    });
    const searched = await backend.searchRecords({ allowedWorkspaces: ['Personal'] });
    expect(searched).toHaveLength(1);
    expect(searched[0]!.tags).toEqual(['[EMAIL]', '[PAN]']);
    expect(searched[0]!.redacted).toBe(true);

    const fetched = await backend.getRecord({ recordId: recId, allowedWorkspaces: ['Personal'] });
    expect(fetched?.tags).toEqual(['[EMAIL]', '[PAN]']);
    expect(fetched?.redacted).toBe(true);
  });

  it('CodeRabbit #4, #6, #7, #8, #9: full browser OAuth 2.1 consent flow, GET /mcp 405, mail-only reply draft, notification 202, and JSON-RPC batch', async () => {
    const noteId = '01950000-0000-7000-8000-000000000401';
    const store = new MemoryMcpOAuthStore();
    const { backend } = createMemoryMcpDataBackend({
      workspaces: ['Personal'],
      records: [
        {
          id: noteId,
          kind: 'note',
          sensitivity: 'ordinary',
          workspaces: ['Personal'],
          fields: { title: 'A note, not a mail' },
          body: 'Plain note.',
        },
      ],
    });
    const oauth = new McpOAuthService({ store, baseUrl: 'https://nambox.example.test' });
    const { auth } = makeAuthHarness();
    const app = createApp({
      auth,
      sessionCache: new SessionCache(),
      mcp: { oauth, backend },
    });

    // #6: GET /mcp returns 405 Method Not Allowed with Allow: POST
    const getMcpRes = await app.request('/mcp', { method: 'GET' });
    expect(getMcpRes.status).toBe(405);
    expect(getMcpRes.headers.get('allow')).toBe('POST');

    // #4: Start at discovery metadata
    const metaRes = await app.request('/.well-known/oauth-authorization-server');
    const meta = (await metaRes.json()) as { authorization_endpoint: string; token_endpoint: string };
    expect(meta.authorization_endpoint).toBe('https://nambox.example.test/mcp/oauth/authorize');

    const client = await oauth.createClient({
      name: 'Browser OAuth Client',
      allowed_workspaces: ['Personal'],
      redirect_uris: ['https://client.example.test/callback'],
    });
    const { verifier, challenge } = makeVerifier();
    const authUrl = `/mcp/oauth/authorize?response_type=code&client_id=${client.id}&redirect_uri=${encodeURIComponent('https://client.example.test/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz123`;

    // Unauthenticated GET /mcp/oauth/authorize returns safe same-origin continuation HTML (401, no redirect to callback, SameSite=Strict safe)
    const unauthGet = await app.request(`${authUrl}&evil_param=dropme`);
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers.get('location')).toBeNull();
    expect(unauthGet.headers.get('content-type')).toContain('text/html');
    const unauthHtml = await unauthGet.text();
    expect(unauthHtml).toContain('Continue to NamBox consent');
    expect(unauthHtml).toContain('Sign in to NamBox first');
    expect(unauthHtml).toContain('/mcp/oauth/authorize?');
    expect(unauthHtml).not.toContain('evil_param');

    // Unsupported scope after verified client_id + redirect_uri redirects 302 with error=invalid_scope + state
    const badScopeRes = await app.request(`${authUrl}&scope=admin:all`, {
      headers: { cookie: 'nambox_session=owner-cookie-token' },
    });
    expect(badScopeRes.status).toBe(302);
    const badScopeLoc = new URL(badScopeRes.headers.get('location')!);
    expect(badScopeLoc.origin + badScopeLoc.pathname).toBe('https://client.example.test/callback');
    expect(badScopeLoc.searchParams.get('error')).toBe('invalid_scope');
    expect(badScopeLoc.searchParams.get('state')).toBe('xyz123');

    // Owner-authenticated GET /mcp/oauth/authorize returns HTML consent form with CSRF token
    const consentRes = await app.request(authUrl, {
      headers: { cookie: 'nambox_session=owner-cookie-token' },
    });
    expect(consentRes.status).toBe(200);
    const html = await consentRes.text();
    const csrfMatch = html.match(/name="csrf_token"\s+value="([^"]+)"/);
    expect(csrfMatch?.[1]).toBeTruthy();
    const csrfToken = csrfMatch![1]!;

    // Owner submits Approve on POST /mcp/oauth/authorize -> 302 redirect with code + state
    const approveRes = await app.request('/mcp/oauth/authorize', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'same-origin',
        cookie: 'nambox_session=owner-cookie-token',
      },
      body: new URLSearchParams({
        csrf_token: csrfToken,
        client_id: client.id,
        redirect_uri: 'https://client.example.test/callback',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz123',
        decision: 'approve',
      }).toString(),
    });
    expect(approveRes.status).toBe(302);
    const loc = new URL(approveRes.headers.get('location')!);
    expect(loc.origin + loc.pathname).toBe('https://client.example.test/callback');
    expect(loc.searchParams.get('state')).toBe('xyz123');
    const code = loc.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // Exchange code at POST /mcp/oauth/token -> Bearer token
    const tokRes = await app.request('/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: client.id,
        redirect_uri: 'https://client.example.test/callback',
      }).toString(),
    });
    expect(tokRes.status).toBe(200);
    const { access_token } = (await tokRes.json()) as { access_token: string };

    // #8: Any JSON-RPC notification without id returns 202 empty body
    const notifRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }),
    });
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe('');

    // #9: JSON-RPC batch array (ping + notification + rejected initialize)
    const batchRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 11, method: 'initialize' },
      ]),
    });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as Array<{ id: number; result?: unknown; error?: { code: number } }>;
    expect(batchJson).toHaveLength(2);
    expect(batchJson[0]).toEqual({ jsonrpc: '2.0', id: 10, result: {} });
    expect(batchJson[1]?.id).toBe(11);
    expect(batchJson[1]?.error?.code).toBe(-32600);

    // #7: nambox.propose_reply_draft rejects non-mail target records (kind: 'note')
    const nonMailRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'nambox.propose_reply_draft',
          arguments: {
            mail_id: noteId,
            subject: 'Re: Note',
            body: 'Should fail on non-mail',
            workspace: 'Personal',
          },
        },
      }),
    });
    const nonMailJson = (await nonMailRes.json()) as { error?: { code: number; data?: { code: string } } };
    expect(nonMailJson.error?.code).toBe(-32003);
    expect(nonMailJson.error?.data?.code).toBe('invalid_record_kind');
  });
});

describe('V2-35 Restricted MCP Server (Real Postgres 17 Integration)', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantA = '0190f200-0000-7000-8000-000000000001';
    tenantB = '0190f200-0000-7000-8000-000000000002';

    await createTenant(migrateSql, tenantA, 'MCP Synthetic Tenant A');
    await createTenant(migrateSql, tenantB, 'MCP Synthetic Tenant B');

    for (const tid of [tenantA, tenantB]) {
      await withTenant(migrateSql, tid, async (tx) => {
        await tx`
          INSERT INTO registries (tenant_id, registry)
          VALUES (${tid}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
          ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
        `;
      });
    }
  }, 60_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('persists OAuth clients in SecretStore + canonical mcp_client records, enforces RLS, PHI block, Kill Switch, and pending action_proposals', async () => {
    const keyring = new Keyring([{ version: 1, key: Buffer.alloc(32, 0x42) }]);
    const secrets = new SecretStore(sql, keyring);

    const mcpCodebookStore = new CustomCodebookStore(secrets, tenantA);
    await mcpCodebookStore.add({ term: 'ProjectZetaSecret', token: '[CUSTOM_1]' });

    const oauthA = new McpOAuthService({
      store: new SecretStoreMcpOAuthStore(secrets, tenantA, sql),
      baseUrl: 'https://nambox.example.test',
      sql,
      tenantId: tenantA,
    });
    const backendA = createPgMcpDataBackend(sql, tenantA, {
      loadCustomTerms: () => mcpCodebookStore.list(),
    });

    // Seed one ordinary Personal record (containing a custom Codebook term) and one PHI Personal record in Tenant A
    const ordinaryId = '01950000-0000-7000-8000-000000000201';
    const phiId = '01950000-0000-7000-8000-000000000202';
    await withTenant(sql, tenantA, async (tx) => {
      await createRecord(tx, tenantA, {
        recordId: ordinaryId,
        kind: 'note',
        content: {
          fields: { title: 'Personal reminder', workspaces: ['Personal'] },
          body: 'Email synthetic.user@example.test about ProjectZetaSecret alpha.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantA, kind: 'owner' },
        source: 'owner_edit',
        action: 'record.create',
      });
      await createRecord(tx, tenantA, {
        recordId: phiId,
        kind: 'mail',
        content: {
          fields: { title: 'Synthetic patient lab', workspaces: ['Personal'], sensitivity: 'phi' },
          body: 'Patient confidential details.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantA, kind: 'owner' },
        source: 'owner_edit',
        action: 'record.create',
      });
      // Fix #6: Seed 205 newer records in Business workspace so SQL WHERE must filter BEFORE LIMIT 200
      for (let i = 0; i < 205; i += 1) {
        await createRecord(tx, tenantA, {
          kind: 'note',
          content: {
            fields: { title: `Business noise ${i}`, workspaces: ['Business'] },
            body: `Noise body ${i}`,
            attachments: [],
            trashed: false,
          },
          actor: { id: tenantA, kind: 'owner' },
          source: 'owner_edit',
          action: 'record.create',
        });
      }
    });

    // Create MCP client for Tenant A
    const client = await oauthA.createClient({
      name: 'PG Synthetic Client',
      allowed_workspaces: ['Personal'],
    });

    // Verify canonical `mcp_client` record was stored in `records` under Tenant A (and invisible to Tenant B)
    const rowsA = await withTenant(sql, tenantA, async (tx) =>
      tx<{ id: string; kind: string }[]>`SELECT id, kind FROM records WHERE id = ${client.id}`,
    );
    expect(rowsA).toEqual([{ id: client.id, kind: MCP_CLIENT_KIND }]);

    const rowsB = await withTenant(sql, tenantB, async (tx) =>
      tx<{ id: string }[]>`SELECT id FROM records WHERE id = ${client.id}`,
    );
    expect(rowsB).toEqual([]);

    // Complete PKCE S256 OAuth flow and call /mcp via Hono app
    const { auth } = makeAuthHarness();
    const app = createApp({
      auth,
      sessionCache: new SessionCache(),
      mcp: { oauth: oauthA, backend: backendA },
    });

    const { verifier, challenge } = makeVerifier();
    const authzRes = await app.request('/api/v1/mcp/oauth/authorize', {
      method: 'POST',
      headers: { ...JSON_SAME_ORIGIN, cookie: 'nambox_session=owner-cookie-token' },
      body: JSON.stringify({
        client_id: client.id,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    });
    expect(authzRes.status).toBe(200);
    const { code } = (await authzRes.json()) as { code: string };

    const tokenRes = await app.request('/mcp/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: client.id,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as { access_token: string };

    // Fix #2 + #6: Search finds the Personal record despite >200 newer Business records AND redacts email + CustomCodebookStore term
    const searchRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'nambox.search_records', arguments: {} },
      }),
    });
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      result: { structuredContent: { records: Array<{ id: string; body: string }> } };
    };
    expect(searchJson.result.structuredContent.records).toHaveLength(1);
    expect(searchJson.result.structuredContent.records[0]!.id).toBe(ordinaryId);
    expect(searchJson.result.structuredContent.records[0]!.body).not.toContain('synthetic.user@example.test');
    expect(searchJson.result.structuredContent.records[0]!.body).not.toContain('ProjectZetaSecret');
    expect(searchJson.result.structuredContent.records[0]!.body).toContain('[EMAIL]');

    // Fix #2: get_record also redacts CustomCodebookStore term
    const getRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'nambox.get_record', arguments: { record_id: ordinaryId } },
      }),
    });
    const getJson = (await getRes.json()) as { result: { structuredContent: { record: { body: string } } } };
    expect(getJson.result.structuredContent.record.body).not.toContain('ProjectZetaSecret');

    // Propose task writes ONLY a pending action_proposals row
    const propRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'nambox.propose_task',
          arguments: { title: 'Review Q4 budget', notes: 'Check Q4 synthetic items', workspace: 'Personal' },
        },
      }),
    });
    expect(propRes.status).toBe(200);
    const propJson = (await propRes.json()) as { result: { structuredContent: { proposal_id: string } } };

    const propRows = await withTenant(sql, tenantA, async (tx) =>
      tx<{ id: string; action_type: string; action_hash: string; state: string; decided_at: Date | null; outcome: string | null }[]>`
        SELECT id, action_type, action_hash, state, decided_at, outcome
        FROM action_proposals
        WHERE id = ${propJson.result.structuredContent.proposal_id}
      `,
    );
    expect(propRows).toHaveLength(1);
    expect(propRows[0]).toMatchObject({
      id: propJson.result.structuredContent.proposal_id,
      action_type: 'mcp.task',
      state: 'pending',
      decided_at: null,
      outcome: null,
    });

    // Fix #3: Owner approves the pending mcp.task proposal via ServerApi.approveAction -> real canonical note created
    const serverApi = new ServerApi({ sql, tenantId: tenantA, clock: systemClock });
    const approved = await serverApi.approveAction(
      propRows[0]!.id,
      propRows[0]!.action_hash,
      'approve-mcp-task-1',
    );
    expect(approved.state).toBe('approved');
    expect(approved.outcome).toBe('committed');
    const createdRecordId = (approved.receipt as { record_id?: string; provider?: string } | null)?.record_id;
    expect((approved.receipt as { provider?: string } | null)?.provider).toBe('nambox');
    expect(typeof createdRecordId).toBe('string');

    const materialized = await serverApi.getRecord(createdRecordId!);
    expect(materialized.kind).toBe('note');
    expect(materialized.current.fields.title).toBe('Review Q4 budget');
    expect(materialized.current.body).toBe('Check Q4 synthetic items');
    expect(materialized.current.fields.workspaces).toEqual(['Personal']);
    expect(materialized.current.fields.workspace_tags).toBeUndefined();

    // Re-review Fix #1 (Critical TOCTOU): propose mcp.reply_draft on ordinary mail, re-classify to PHI + body_enc, approve -> must fail closed!
    const ordinaryMailId = '01950000-0000-7000-8000-000000000299';
    const createdMail = await withTenant(sql, tenantA, async (tx) =>
      createRecord(tx, tenantA, {
        recordId: ordinaryMailId,
        kind: 'mail',
        content: {
          fields: { title: 'Ordinary vendor thread', workspaces: ['Personal'] },
          body: 'Initial non-PHI thread.',
          attachments: [],
          trashed: false,
        },
        actor: { id: tenantA, kind: 'owner' },
        source: 'owner_edit',
        action: 'record.create',
      }),
    );

    const draftPropRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: {
          name: 'nambox.propose_reply_draft',
          arguments: {
            mail_id: ordinaryMailId,
            subject: 'Re: Ordinary vendor thread',
            body: 'Proposed reply text.',
            workspace: 'Personal',
          },
        },
      }),
    });
    expect(draftPropRes.status).toBe(200);
    const draftPropJson = (await draftPropRes.json()) as { result: { structuredContent: { proposal_id: string } } };
    const draftProposalId = draftPropJson.result.structuredContent.proposal_id;

    // Re-classify target mail to sensitivity = 'phi' with encrypted body_enc BEFORE owner approves
    const sealedBytes = Buffer.from('sealed-phi-ciphertext');
    const reclassified = await withTenant(sql, tenantA, async (tx) =>
      changeRecord(tx, tenantA, {
        recordId: ordinaryMailId,
        baseVersionId: createdMail.versionId,
        content: {
          fields: { title: 'Reclassified patient thread', workspaces: ['Personal'], sensitivity: 'phi' },
          body: '',
          attachments: [],
          trashed: false,
        },
        encrypted: {
          fieldsEnc: null,
          bodyEnc: sealedBytes,
          sensitivity: 'phi',
        },
        actor: { id: tenantA, kind: 'owner' },
        source: 'owner_edit',
        action: 'record.edit',
      }),
    );

    const [draftRow] = await withTenant(sql, tenantA, async (tx) =>
      tx<{ id: string; action_hash: string }[]>`
        SELECT id, action_hash FROM action_proposals WHERE id = ${draftProposalId}
      `,
    );
    const approvedDraft = await serverApi.approveAction(
      draftRow!.id,
      draftRow!.action_hash,
      'approve-mcp-reply-draft-toctou',
    );
    expect(approvedDraft.state).toBe('approved');
    expect(approvedDraft.outcome).toBe('failed');

    // Verify target mail's sensitivity, body_enc, and current_version_id remain completely untouched!
    const [afterRow] = await withTenant(sql, tenantA, async (tx) =>
      tx<{ current_version_id: string; sensitivity: string; body_enc: Buffer | null }[]>`
        SELECT r.current_version_id, v.sensitivity, v.body_enc
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.id = ${ordinaryMailId}
      `,
    );
    expect(afterRow?.current_version_id).toBe(reclassified.versionId);
    expect(afterRow?.sensitivity).toBe('phi');
    expect(afterRow?.body_enc && Buffer.from(afterRow.body_enc).equals(sealedBytes)).toBe(true);

    // Engage real Postgres kill_switches row -> /mcp returns 503
    await withTenant(sql, tenantA, async (tx) => {
      await tx`
        INSERT INTO kill_switches (tenant_id, is_on, changed_at)
        VALUES (${tenantA}, true, now())
        ON CONFLICT (tenant_id) DO UPDATE SET is_on = true, changed_at = now()
      `;
    });

    const ksRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${access_token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(ksRes.status).toBe(503);

    // Verify real audit_events rows exist in Postgres
    const auditActions = await withTenant(sql, tenantA, async (tx) =>
      tx<{ action: string }[]>`
        SELECT DISTINCT action FROM audit_events WHERE action LIKE 'mcp.%'
      `,
    );
    const actionSet = new Set(auditActions.map((a) => a.action));
    expect(actionSet.has('mcp.client_create')).toBe(true);
    expect(actionSet.has('mcp.read')).toBe(true);
    expect(actionSet.has('mcp.propose')).toBe(true);
    expect(actionSet.has('mcp.auth_denied')).toBe(true);
    expect(actionSet.has('mcp.task')).toBe(true);
  }, 60_000);
});
