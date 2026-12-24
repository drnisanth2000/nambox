import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { assertValidAuditAction, assertValidAuditActor, verifyAuditChain } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import { createDbZohoDealStore, createMemoryZohoDealStore } from '../zoho/deals.js';
import { createDbCapturePersistence } from './service.js';
import { CaptureTokenService, SecretStoreCaptureTokenStore } from './tokens.js';

describe('GB10 real Postgres integration (audit_events_check, audit_events_action_check, full HTTP Capture & Zoho lifecycle)', () => {
  let db: TestDatabase;
  let tenantId: string;
  let keyring: Keyring;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    await createTenant(migrateSql, tenantId, 'Synthetic Staging Clinic');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('validates Postgres audit constraints early in assertValidAuditAction, assertValidAuditActor, and memory store', async () => {
    expect(() => assertValidAuditAction('zoho.deal_stage_vendor_purchase')).not.toThrow();
    expect(() => assertValidAuditAction('zoho.deal_stage.vendor_purchase')).toThrow(/audit_events_action_check/);
    expect(() => assertValidAuditAction('invalidAction')).toThrow(/audit_events_action_check/);
    expect(() => assertValidAuditActor('system', null)).not.toThrow();
    expect(() => assertValidAuditActor('owner', tenantId)).not.toThrow();
    expect(() => assertValidAuditActor('owner', null)).toThrow(/audit_events_check/);

    const memStore = createMemoryZohoDealStore();
    const deal = await memStore.createDeal(
      { customer_name: 'Synthetic Mem Co', sale_amount_paise: 100_000 },
      new Date('2026-12-24T04:00:00Z'),
    );
    await expect(
      memStore.updateDeal(deal.record_id, deal.version_id, {
        stage: 'vendor_purchase',
        margin: deal.margin,
        invoice_number: null,
        po_number: null,
        phone_context_note: null,
        zoho_filing_proposal_id: null,
        zoho_filing_state: 'not_proposed',
        zoho_filing_receipt: null,
        completed_at: null,
        notes: '',
        action: 'zoho.deal_stage.vendor_purchase',
      }),
    ).rejects.toThrow(/audit_events_action_check/);
  });

  it('mints, verifies, captures (owner & system actors), and revokes tokens against real Postgres', async () => {
    const appSql = db.as('nambox_app');
    const secretStore = new SecretStore(appSql, keyring);
    const tokenStore = new SecretStoreCaptureTokenStore(secretStore, tenantId, appSql);
    const tokens = new CaptureTokenService({
      store: tokenStore,
      now: () => new Date('2026-12-24T04:00:00Z'),
    });
    const persistence = createDbCapturePersistence(appSql, tenantId);

    const minted = await tokens.mint({ label: 'iPhone Shortcut Synthetic' });
    expect(minted.token.startsWith('nbcap_')).toBe(true);

    const verified = await tokens.verify(minted.token);
    expect(verified?.id).toBe(minted.id);

    // Bearer-token capture (actorKind: 'system')
    const sysCapture = await persistence.createCaptureRecord({
      input: {
        text: 'Synthetic quick capture from iPhone Shortcut',
        title: 'Synthetic Shortcut Capture',
        workspace: 'Personal',
        url: null,
        source: 'iphone_shortcut',
        tags: ['quick-capture'],
      },
      actorKind: 'system',
      tokenId: verified!.id,
      idempotencyKey: 'db-test-sys-1',
      now: new Date('2026-12-24T04:01:00Z'),
    });
    expect(sysCapture.record_id).toBeTruthy();

    // Owner web session capture (actorKind: 'owner' — must set actor_id = tenantId for audit_events_check)
    const ownerCapture = await persistence.createCaptureRecord({
      input: {
        text: 'Synthetic quick capture from web modal',
        title: 'Synthetic Web Capture',
        workspace: 'Company',
        url: null,
        source: 'web_modal',
        tags: ['quick-capture'],
      },
      actorKind: 'owner',
      tokenId: null,
      idempotencyKey: 'db-test-owner-1',
      now: new Date('2026-12-24T04:02:00Z'),
    });
    expect(ownerCapture.record_id).toBeTruthy();

    // Revoke token and confirm replay fails
    const revoked = await tokens.revoke(minted.id);
    expect(revoked.revoked).toBe(true);
    expect(await tokens.verify(minted.token)).toBeNull();
  });

  it('runs the full HTTP Capture and 4-stage Zoho deal lifecycle + §11 approval + settlement against real Postgres 17', async () => {
    const appSql = db.as('nambox_app');
    const fixedNow = new Date('2026-12-24T04:10:00Z');
    const secretStore = new SecretStore(appSql, keyring);
    const tokenStore = new SecretStoreCaptureTokenStore(secretStore, tenantId, appSql);
    const records = new ServerApi({
      sql: appSql,
      tenantId,
      clock: { now: () => fixedNow },
    });
    const tokens = new CaptureTokenService({
      store: tokenStore,
      now: () => fixedNow,
    });
    const app = createApp({
      tenantId,
      records,
      capture: {
        tokens,
        persistence: createDbCapturePersistence(appSql, tenantId),
        isOwnerSession: (req) => req.headers.get('x-test-owner') === '1',
        now: () => fixedNow,
      },
      zoho: {
        store: createDbZohoDealStore(appSql, tenantId),
        now: () => fixedNow,
      },
    });

    const ownerHeaders = {
      'Content-Type': 'application/json',
      'Sec-Fetch-Site': 'same-origin',
      'X-Test-Owner': '1',
    };

    // 1. Capture token validation edge case (non-numeric ttl_days -> 422, not silently defaulted)
    const badTtlRes = await app.request('/api/v1/capture/tokens', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ label: 'Bad TTL', ttl_days: '30' }),
    });
    expect(badTtlRes.status).toBe(422);

    // 2. Capture token mint -> Bearer capture -> revoke -> Bearer 401
    const mintRes = await app.request('/api/v1/capture/tokens', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ label: 'HTTP Shortcut Synthetic', ttl_days: 30 }),
    });
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as { id: string; token: string };

    const bearerCapRes = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${minted.token}`,
        'Idempotency-Key': 'http-cap-1',
      },
      body: JSON.stringify({ text: 'Synthetic HTTP bearer capture', source: 'iphone_shortcut' }),
    });
    expect(bearerCapRes.status).toBe(201);

    const revokeRes = await app.request(`/api/v1/capture/tokens/${minted.id}`, {
      method: 'DELETE',
      headers: ownerHeaders,
      body: '{}',
    });
    expect(revokeRes.status).toBe(200);

    const replayAfterRevoke = await app.request('/api/v1/capture', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${minted.token}`,
      },
      body: JSON.stringify({ text: 'Should fail after revoke' }),
    });
    expect(replayAfterRevoke.status).toBe(401);

    // 3. Zoho GET edge cases: huge offset (1e30 -> 422, not 500 Postgres bigint overflow), empty query params -> 200
    const overflowOffset = await app.request('/api/v1/zoho/deals?offset=1e30');
    expect(overflowOffset.status).toBe(422);
    const emptyParams = await app.request('/api/v1/zoho/deals?limit=&offset=');
    expect(emptyParams.status).toBe(200);

    // 4. Zoho invalid UUID edge case -> 422 (not 500 22P02)
    const badUuidAdvance = await app.request('/api/v1/zoho/deals/not-a-uuid/advance', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ target_stage: 'vendor_purchase' }),
    });
    expect(badUuidAdvance.status).toBe(422);

    // 5. Full 4-stage Zoho HTTP lifecycle against real Postgres 17
    const createRes = await app.request('/api/v1/zoho/deals', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        title: 'Synthetic Zoho One Renewal',
        customer_name: 'Meridian Labs',
        sale_amount_paise: 600_000,
        vendor_cost_paise: 450_000,
        gst_fees_paise: 25_000,
        invoice_number: 'INV-SYN-2026-01',
        po_number: 'PO-SYN-2026-01',
        workspace: 'Company',
      }),
    });
    expect(createRes.status).toBe(201);
    const deal = (await createRes.json()) as { record_id: string; stage: string };
    expect(deal.stage).toBe('payment_received');

    // Stage 2: vendor_purchase (exercises zoho.deal_stage_vendor_purchase against audit_events_action_check)
    const adv2 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ target_stage: 'vendor_purchase', notes: 'Vendor PO placed' }),
    });
    expect(adv2.status).toBe(200);
    expect(((await adv2.json()) as { stage: string }).stage).toBe('vendor_purchase');

    // Stage 3: cost_receipt
    const adv3 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ target_stage: 'cost_receipt', notes: 'Cost receipt received' }),
    });
    expect(adv3.status).toBe(200);
    expect(((await adv3.json()) as { stage: string }).stage).toBe('cost_receipt');

    // Propose §11 zoho.file_deal action
    const propRes = await app.request(`/api/v1/zoho/deals/${deal.record_id}/propose-filing`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Idempotency-Key': 'zoho-prop-1' },
      body: '{}',
    });
    expect(propRes.status).toBe(201);
    const propBody = (await propRes.json()) as {
      action_proposal: { id: string; action_hash: string; state: string };
    };
    expect(propBody.action_proposal.state).toBe('pending');

    // Approve §11 action proposal via canonical /api/v1/actions/:id/approve
    const approveRes = await app.request(`/api/v1/actions/${propBody.action_proposal.id}/approve`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'Idempotency-Key': 'zoho-approve-1' },
      body: JSON.stringify({ shown_action_hash: propBody.action_proposal.action_hash }),
    });
    expect(approveRes.status).toBe(200);

    // Stage 4: approved_zoho_filing with confirmed zoho_filing_ref -> settles action_proposals.outcome = 'committed'
    const adv4 = await app.request(`/api/v1/zoho/deals/${deal.record_id}/advance`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        target_stage: 'approved_zoho_filing',
        approved_action_proposal_id: propBody.action_proposal.id,
        zoho_filing_ref: 'ZOHO-SYN-2026-001',
      }),
    });
    expect(adv4.status).toBe(200);
    const finalDeal = (await adv4.json()) as { stage: string; zoho_filing_state: string; zoho_filing_receipt: string };
    expect(finalDeal.stage).toBe('approved_zoho_filing');
    expect(finalDeal.zoho_filing_state).toBe('approved_filed');
    expect(finalDeal.zoho_filing_receipt).toBe('ZOHO-SYN-2026-001');

    // Verify action_proposals row was settled with committed outcome and receipt
    const actions = await records.listActionProposals({ include: 'all' });
    const settled = actions.find((a) => a.id === propBody.action_proposal.id);
    expect(settled?.outcome).toBe('committed');
    expect((settled?.receipt as { filing_ref?: string } | null)?.filing_ref).toBe('ZOHO-SYN-2026-001');

    // Verify entire Postgres audit chain hash integrity
    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });
});
