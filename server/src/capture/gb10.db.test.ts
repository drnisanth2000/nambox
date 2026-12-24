import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../db/canonical.js';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import { createDbZohoDealStore } from '../zoho/deals.js';
import { createDbCapturePersistence } from './service.js';
import { CaptureTokenService, SecretStoreCaptureTokenStore } from './tokens.js';

describe('GB10 real Postgres integration (audit_events_check, capture tokens, capture records, Zoho deals)', () => {
  let db: TestDatabase;
  let tenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    await createTenant(migrateSql, tenantId, 'Synthetic Staging Clinic');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('mints, verifies, captures (owner & system actors), and revokes tokens against real Postgres', async () => {
    const appSql = db.as('nambox_app');
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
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

  it('creates and updates canonical Zoho deals against real Postgres without violating audit_events_check', async () => {
    const appSql = db.as('nambox_app');
    const store = createDbZohoDealStore(appSql, tenantId);

    const deal = await store.createDeal(
      {
        title: 'Synthetic Zoho Workplace Renewal',
        customer_name: 'Apex Diagnostics',
        sale_amount_paise: 500_000,
        vendor_cost_paise: 380_000,
        gst_fees_paise: 20_000,
        invoice_number: 'INV-SYN-9001',
        po_number: 'PO-SYN-4001',
        phone_context_note: null,
        notes: 'Synthetic test deal',
        workspace: 'Company',
      },
      new Date('2026-12-24T04:05:00Z'),
    );
    expect(deal.stage).toBe('payment_received');
    expect(deal.margin.net_margin_paise).toBe(100_000);

    const updated = await store.updateDeal(deal.record_id, deal.version_id, {
      stage: 'vendor_purchase',
      margin: deal.margin,
      invoice_number: 'INV-SYN-9001',
      po_number: 'PO-SYN-4001',
      phone_context_note: null,
      zoho_filing_proposal_id: null,
      zoho_filing_state: 'not_proposed',
      zoho_filing_receipt: null,
      completed_at: null,
      notes: 'Synthetic vendor PO placed',
      action: 'zoho.deal_advance',
    });
    expect(updated.stage).toBe('vendor_purchase');

    const fetched = await store.getDeal(deal.record_id);
    expect(fetched?.stage).toBe('vendor_purchase');
  });
});
