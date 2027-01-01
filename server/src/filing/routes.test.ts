import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ActionProposal, ActionType } from '../../../web/src/api/contract.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import {
  FakeGDriveClient,
  GDRIVE_READONLY_SCOPE,
  GDRIVE_REQUIRED_SCOPE,
  GDRIVE_TOKEN_SECRET_NAME,
} from './gdrive.js';
import { mountFilingRoutes } from './routes.js';

function makeTestApp(opts: { allowGDriveReadonly?: boolean | (() => boolean | Promise<boolean>) } = {}) {
  const secrets = new Map<string, string>();
  const tenantId = '0190e000-0000-7000-8000-000000000099';
  const secretStore = {
    async put(_t: string, name: string, value: string) {
      secrets.set(name, value);
    },
    async get(_t: string, name: string) {
      return secrets.get(name) ?? null;
    },
    async remove(_t: string, name: string) {
      return secrets.delete(name);
    },
  };
  const gdrive = new FakeGDriveClient('NamBox');
  gdrive.cache.set('NamBox/Clinic', 'folder-1');

  const createdProposals: ActionProposal[] = [];
  const records = {
    async createActionProposal(
      actionType: ActionType,
      params: object,
      rationale: string,
      aboutRecordId: string | null,
    ): Promise<ActionProposal> {
      const validated = checkActionParams(actionType, params as Record<string, unknown>);
      const row: ActionProposal = {
        id: '0190e000-0000-7000-8000-000000000101',
        action_type: actionType,
        params: validated,
        action_hash: createHash('sha256').update(JSON.stringify(validated)).digest('hex'),
        state: 'pending',
        origin: 'owner',
        on_behalf_of: null,
        rationale,
        expires_at: '2027-01-15T00:00:00.000Z',
        about_record_id: aboutRecordId,
        created_at: '2026-12-22T10:00:00.000Z',
        decided_at: null,
        outcome: null,
        receipt: null,
        owner_note: null,
      };
      createdProposals.push(row);
      return row;
    },
  };

  const pkceSeen: { state: string; verifier: string }[] = [];
  const api = new Hono();
  mountFilingRoutes(api, {
    records,
    secretStore,
    tenantId,
    gdrive,
    oauthClientId: 'synthetic-client.apps.example.test',
    oauthRedirectUri: 'https://nambox.example.test/oauth/callback',
    macAvailable: true,
    ...(opts.allowGDriveReadonly !== undefined ? { allowGDriveReadonly: opts.allowGDriveReadonly } : {}),
    onPkceCreated: (state, verifier) => {
      pkceSeen.push({ state, verifier });
    },
  });

  const app = new Hono();
  app.route('/api/v1', api);
  return { app, secrets, gdrive, createdProposals, pkceSeen };
}

describe('Filing HTTP routes (GB5)', () => {
  it('returns status without leaking OAuth tokens and disconnects with cache flush', async () => {
    const { app, secrets, gdrive } = makeTestApp();
    const tokenVal = 'synthetic-secret-access-token';
    secrets.set(
      GDRIVE_TOKEN_SECRET_NAME,
      JSON.stringify({ access_token: tokenVal, scope: GDRIVE_REQUIRED_SCOPE, root_folder_name: 'NamBox' }),
    );

    const statusRes = await app.request('/api/v1/filing/status');
    expect(statusRes.status).toBe(200);
    const statusText = await statusRes.text();
    expect(statusText).not.toContain(tokenVal);
    expect(JSON.parse(statusText)).toEqual({
      gdrive: {
        connected: true,
        scope: GDRIVE_REQUIRED_SCOPE,
        has_readonly_scope: false,
        root_folder_name: 'NamBox',
      },
      mac: { available: true },
    });

    const discRes = await app.request('/api/v1/filing/drive/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(discRes.status).toBe(200);
    expect(secrets.has(GDRIVE_TOKEN_SECRET_NAME)).toBe(false);
    expect(gdrive.cache.size).toBe(0);
  });

  it('previews FY rollover and rejects Downloads/Desktop with 422', async () => {
    const { app } = makeTestApp();

    const okRes = await app.request('/api/v1/filing/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: 'Clinic',
        category: 'Tax & GST',
        document_date: '2026-03-31',
        entity: 'Horizon',
        doc_type: 'Invoice',
        short_ref: 'INV-12',
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      fy_folder: 'FY2025-26',
      folder_path: 'Clinic/FY2025-26/Tax & GST',
      file_name: '2026-03-31 Horizon Invoice INV-12.pdf',
    });

    const badRes = await app.request('/api/v1/filing/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace: 'Clinic',
        custom_folder_path: '~/Downloads',
        document_date: '2026-04-01',
        entity: 'Horizon',
        doc_type: 'Invoice',
      }),
    });
    expect(badRes.status).toBe(422);
  });

  it('issues PKCE S256 drive.file auth URL without returning code_verifier and rejects broader scope', async () => {
    const { app, pkceSeen } = makeTestApp();

    const res = await app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.scope).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(json.code_challenge_method).toBe('S256');
    expect(json).not.toHaveProperty('code_verifier');
    expect(pkceSeen).toHaveLength(1);
    expect(pkceSeen[0]!.state).toBe(json.state);

    const bad = await app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'https://www.googleapis.com/auth/drive' }),
    });
    expect(bad.status).toBe(422);
  });

  it('creates pending pdf.file proposal on /filing/propose and rejects passwords or Downloads', async () => {
    const { app, createdProposals, gdrive } = makeTestApp();
    const fakeHash = 'a'.repeat(64);

    const pwRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pw-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        password_protected: true,
        password: 'must-never-be-sent',
      }),
    });
    expect(pwRes.status).toBe(422);

    const nestedPwRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'pw-2' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        meta: { pdf_pw: 'must-never-be-sent' },
      }),
    });
    expect(nestedPwRes.status).toBe(422);

    const badHashRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'hash-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'bill.pdf',
        attachment_hash: 'not-a-sha256-hash',
        target: 'gdrive',
        workspace: 'Clinic',
        document_date: '2026-04-01',
        entity: 'Apex',
        doc_type: 'Bill',
      }),
    });
    expect(badHashRes.status).toBe(422);

    const nonStringScopeRes = await app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: ['https://www.googleapis.com/auth/drive'] }),
    });
    expect(nonStringScopeRes.status).toBe(422);

    const okRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'ok-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'bill.pdf',
        attachment_hash: fakeHash,
        target: 'both',
        workspace: 'Clinic',
        category: 'Invoices & Receipts',
        document_date: '2026-04-01',
        entity: 'Apex',
        doc_type: 'Bill',
        short_ref: 'B-9',
        password_protected: false,
      }),
    });
    expect(okRes.status).toBe(201);

    const lockedMetaRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'ok-locked' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        password_protected: true,
      }),
    });
    expect(lockedMetaRes.status).toBe(201);

    const badBoolRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'bad-bool' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        password_protected: 'secret',
      }),
    });
    expect(badBoolRes.status).toBe(422);

    const pdfPasswordRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'bad-pw-camel' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        pdfPassword: 'nope',
      }),
    });
    expect(pdfPasswordRes.status).toBe(422);

    const nestedUnderFlagRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'nested-under-flag' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        meta: { password_protected: { pdf_password: 'nope' } },
      }),
    });
    expect(nestedUnderFlagRes.status).toBe(422);

    const nestedStringFlagRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'nested-string-flag' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'mac',
        workspace: 'Personal',
        document_date: '2026-04-01',
        meta: { password_protected: 'secret' },
      }),
    });
    expect(nestedStringFlagRes.status).toBe(422);

    const gdriveOnlyLockedRes = await app.request('/api/v1/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'gdrive-locked-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'locked.pdf',
        attachment_hash: fakeHash,
        target: 'gdrive',
        workspace: 'Personal',
        document_date: '2026-04-01',
        password_protected: true,
      }),
    });
    expect(gdriveOnlyLockedRes.status).toBe(422);

    expect(createdProposals).toHaveLength(2);
    expect(createdProposals[0]!.state).toBe('pending');
    expect(gdrive.uploadCalls).toBe(0); // never files directly!

    // Auth URL without onPkceCreated MUST fail closed with 503.
    let hookCalls = 0;
    const noPkceApi = new Hono();
    mountFilingRoutes(noPkceApi, {
      oauthClientId: 'synthetic-client.apps.example.test',
      oauthRedirectUri: 'https://nambox.example.test/oauth/callback',
      onProposalCreated: () => { hookCalls += 1; },
    });
    const noPkceRes = await noPkceApi.request('/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noPkceRes.status).toBe(503);
    expect(await noPkceRes.json()).toMatchObject({ code: 'gdrive_oauth_not_configured' });

    // Disconnect without gdrive client reports cache_cleared: false honestly.
    const noClientApi = new Hono();
    const createdHooks: number[] = [];
    mountFilingRoutes(noClientApi, {
      records: {
        async createActionProposal(
          actionType: ActionType,
          params: object,
          rationale: string,
          aboutRecordId: string | null,
        ): Promise<ActionProposal> {
          createdHooks.push(1);
          return {
            id: '0190e000-0000-7000-8000-000000000999',
            action_type: actionType,
            params: params as Record<string, unknown>,
            action_hash: 'h',
            state: 'pending',
            origin: 'owner',
            on_behalf_of: null,
            rationale,
            expires_at: '2027-01-15T00:00:00.000Z',
            about_record_id: aboutRecordId,
            created_at: '2026-12-22T10:00:00.000Z',
            decided_at: null,
            outcome: null,
            receipt: null,
            owner_note: null,
          };
        },
      },
      onProposalCreated: () => { hookCalls += 1; },
    });
    const hookRes = await noClientApi.request('/filing/propose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'hook-1' },
      body: JSON.stringify({
        mail_id: 'mail-1',
        attachment_name: 'bill.pdf',
        attachment_hash: fakeHash,
        target: 'gdrive',
        workspace: 'Clinic',
        document_date: '2026-04-01',
        entity: 'Apex',
        doc_type: 'Bill',
      }),
    });
    expect(hookRes.status).toBe(201);
    expect(hookCalls).toBe(1);
    expect(createdHooks).toHaveLength(1);

    const noClientRes = await noClientApi.request('/filing/drive/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noClientRes.status).toBe(200);
    expect(await noClientRes.json()).toMatchObject({ ok: true, cache_cleared: false });
  });

  it('enforces tenant drive.readonly opt-in on POST /filing/drive/auth-url and reports has_readonly_scope on status', async () => {
    // 1. Opt-in disabled (default): requesting include_readonly or drive.readonly scope fails closed with 422
    const denied = makeTestApp({ allowGDriveReadonly: false });
    const deniedFlagRes = await denied.app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_readonly: true }),
    });
    expect(deniedFlagRes.status).toBe(422);
    expect(await deniedFlagRes.json()).toEqual({
      code: 'invalid_scope',
      message: 'Enable the Inbox-Drop drive.readonly opt-in in Settings first.',
    });

    const deniedScopeRes = await denied.app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}` }),
    });
    expect(deniedScopeRes.status).toBe(422);
    expect(await deniedScopeRes.json()).toEqual({
      code: 'invalid_scope',
      message: 'Enable the Inbox-Drop drive.readonly opt-in in Settings first.',
    });

    // 2. Opt-in enabled: auth-url includes drive.readonly by default and when include_readonly: true
    const allowed = makeTestApp({ allowGDriveReadonly: async () => true });
    const expectedCombined = `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`;
    const okRes = await allowed.app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_readonly: true }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { auth_url: string; scope: string };
    expect(okJson.scope).toBe(expectedCombined);
    expect(new URL(okJson.auth_url).searchParams.get('scope')).toBe(expectedCombined);

    // Explicitly passing include_readonly: false downgrades to drive.file only
    const downgradeRes = await allowed.app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ include_readonly: false }),
    });
    expect(downgradeRes.status).toBe(200);
    const downgradeJson = (await downgradeRes.json()) as { auth_url: string; scope: string };
    expect(downgradeJson.scope).toBe(GDRIVE_REQUIRED_SCOPE);
    expect(new URL(downgradeJson.auth_url).searchParams.get('scope')).toBe(GDRIVE_REQUIRED_SCOPE);

    // Broad write-all scope is STILL rejected even when opt-in is enabled
    const broadRes = await allowed.app.request('/api/v1/filing/drive/auth-url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'https://www.googleapis.com/auth/drive' }),
    });
    expect(broadRes.status).toBe(422);

    // Status reflects actual connected token scope and has_readonly_scope: true
    allowed.secrets.set(
      GDRIVE_TOKEN_SECRET_NAME,
      JSON.stringify({ access_token: 'synthetic-tok', scope: expectedCombined, root_folder_name: 'NamBox' }),
    );
    const statusRes = await allowed.app.request('/api/v1/filing/status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      gdrive: {
        connected: true,
        scope: expectedCombined,
        has_readonly_scope: true,
        root_folder_name: 'NamBox',
      },
      mac: { available: true },
    });
  });
});
