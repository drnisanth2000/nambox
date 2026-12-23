// GB9 live Postgres integration tests for /api/v1/views/* over canonical security_invoker SQL VIEWs.
// Verifies V2-25 single source of truth, vanish-to-History lifecycle, Outbox tabs + live summary edits,
// keyset cursor pagination, PHI exclusion, fail-closed 401 owner auth, Server-Timing, and tenant RLS.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { AuthService } from '../auth/AuthService.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { ViewsService } from './service.js';
import type { LifeMapHistoryResponse, LifeMapResponse, OutboxViewResponse } from './types.js';

const TENANT_A = '0190f000-0000-7000-8000-00000000b901';
const TENANT_B = '0190f000-0000-7000-8000-00000000b902';
const SYSTEM = { id: null, kind: 'system' as const };
const FIXED_NOW = new Date('2026-12-23T12:00:00.000Z');

let db: TestDatabase;
let appSql: Sql;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
  await createTenant(db.as('nambox_migrate'), TENANT_A, 'GB9 Synthetic Tenant A');
  await createTenant(db.as('nambox_migrate'), TENANT_B, 'GB9 Synthetic Tenant B');

  // Seed canonical DEFAULT_BOOTSTRAP_REGISTRY on TENANT_A so ServerApi.editRecord accepts V2-18..V2-22 facets.
  await withTenant(db.as('nambox_migrate'), TENANT_A, async (tx) => {
    await tx`
      INSERT INTO registries (tenant_id, registry)
      VALUES (${TENANT_A}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
      ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
    `;
  });
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('GB9 ViewsService & /api/v1/views/* over canonical SQL VIEWs', () => {
  it('serves all 4 LifeMap views, reflects canonical summary edits across MyBox/Outbox/search, and vanishes completed loops & deals to History', async () => {
    const clock = { now: () => FIXED_NOW };
    const recordsApi = new ServerApi({ sql: appSql, tenantId: TENANT_A, clock });
    const viewsService = new ViewsService({ sql: appSql, tenantId: TENANT_A, clock });
    const app = createApp({ records: recordsApi, views: { service: viewsService }, secureCookies: false });

    // Seed synthetic records directly into canonical tables (zero duplicate tables).
    const upiNoNote = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Snack Corner · ₹250',
            record_kind: 'upi_transaction',
            workspaces: ['Personal'],
            tags: ['money', 'upi'],
            upi_merchant: 'Snack Corner',
            upi_amount_inr: 250,
            upi_display_label: 'Snack Corner · ₹250',
            occurred_at: '2026-12-22T10:00:00.000Z',
          },
          body: 'Synthetic UPI debit alert',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const bankReceipt = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Clinic Utility Payment',
            record_kind: 'receipt',
            workspaces: ['Clinic'],
            tags: ['money'],
            amount_inr: 1840,
            kept_summary: 'Initial clinic utility note',
            occurred_at: '2026-12-21T10:00:00.000Z',
          },
          body: 'Synthetic utility receipt',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const subRecord = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cloud Storage Pro',
            record_kind: 'subscription',
            workspaces: ['Clinic'],
            tags: ['subscription'],
            subscription_service: 'Cloud Storage Pro',
            subscription_status: 'Active',
            subscription_amount: 999,
            subscription_currency: 'INR',
            due_at: '2027-01-05T09:00:00.000Z',
          },
          body: 'Synthetic subscription renewal notice',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const openLoop = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Coastal Utility Bill Follow-up',
            record_kind: 'open_loop',
            workspaces: ['Clinic'],
            tags: ['open_loop'],
            waiting_on: 'Waiting for Receipt',
            due_at: '2026-12-20T09:00:00.000Z', // overdue vs FIXED_NOW (Dec 23)
            expected_merchant: 'Coastal Utility',
            kept_summary: 'Awaiting invoice confirmation',
          },
          body: 'Synthetic open loop message',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const dealRecord = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Diagnostic Analyzer Purchase',
            record_kind: 'deal',
            workspaces: ['Clinic'],
            tags: ['deal'],
            expected_amount_inr: 45000,
            kept_summary: 'Quote stage with Vendor Alpha',
            occurred_at: '2026-12-22T08:00:00.000Z',
          },
          body: 'Synthetic deal quote',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Seed a PHI/held record — must NEVER appear in LifeMap or History views and must be masked in Outbox.
    const phiRecord = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'SYNTHETIC-PHI-RECORD-SHOULD-NOT-LEAK',
            held: 'possible patient mail',
            record_kind: 'open_loop',
            waiting_on: 'Waiting for Lab',
            tags: ['money', 'deal', 'subscription'],
          },
          body: 'Synthetic held body',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Seed Outbox actions linked to bankReceipt and phiRecord across Scheduled, Queue, Done tabs.
    const pendingAction = await recordsApi.createActionProposal(
      'mail.archive',
      { mail_id: bankReceipt.recordId },
      'Archive utility receipt after review',
      bankReceipt.recordId,
      'gb9-act-pending-1',
    );
    const queuedAction = await recordsApi.createActionProposal(
      'mail.mark_read',
      { mail_id: bankReceipt.recordId },
      'Mark utility receipt read',
      bankReceipt.recordId,
      'gb9-act-queued-1',
    );
    await recordsApi.approveAction(queuedAction.id, queuedAction.action_hash, 'gb9-act-queued-approve-1');

    const doneAction = await recordsApi.createActionProposal(
      'mail.trash',
      { mail_id: phiRecord.recordId },
      'Move held synthetic item to Trash',
      phiRecord.recordId,
      'gb9-act-done-1',
    );
    await recordsApi.refuseAction(doneAction.id, 'not_wanted', 'Keep for now', 'gb9-act-done-refuse-1');

    // 1. Verify GET /api/v1/views/lifemap
    const lmRes = await app.request('http://localhost/api/v1/views/lifemap');
    expect(lmRes.status).toBe(200);
    expect(lmRes.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d+$/);
    const lm = (await lmRes.json()) as LifeMapResponse;

    expect(lm.money.kpi.total_count).toBe(2);
    expect(lm.money.kpi.total_amount_inr).toBe(2090);
    expect(lm.money.kpi.needs_note_count).toBe(1);
    expect(lm.money.needs_note_items.map((i) => i.id)).toEqual([upiNoNote.recordId]);

    expect(lm.subscriptions.kpi.active_count).toBe(1);
    expect(lm.subscriptions.kpi.upcoming_renewals_count).toBe(1);
    expect(lm.subscriptions.kpi.monthly_total_inr).toBe(999);
    expect(lm.subscriptions.items[0]!.id).toBe(subRecord.recordId);

    expect(lm.open_loops.kpi.open_count).toBe(2); // openLoop + subRecord (due_at is not null!)
    expect(lm.open_loops.kpi.overdue_count).toBe(1);
    expect(lm.open_loops.items.some((i) => i.id === openLoop.recordId)).toBe(true);

    expect(lm.deals.kpi.active_count).toBe(1);
    expect(lm.deals.kpi.total_value_inr).toBe(45000);
    expect(lm.deals.items[0]!.id).toBe(dealRecord.recordId);

    // PHI record must NEVER appear in any LifeMap section.
    const allLifeMapIds = [
      ...lm.money.items.map((i) => i.id),
      ...lm.subscriptions.items.map((i) => i.id),
      ...lm.open_loops.items.map((i) => i.id),
      ...lm.deals.items.map((i) => i.id),
    ];
    expect(allLifeMapIds).not.toContain(phiRecord.recordId);

    // Workspace filter works cleanly.
    const personalLmRes = await app.request('http://localhost/api/v1/views/lifemap?workspace=Personal');
    expect(personalLmRes.status).toBe(200);
    const personalLm = (await personalLmRes.json()) as LifeMapResponse;
    expect(personalLm.money.items.map((i) => i.id)).toEqual([upiNoNote.recordId]);
    expect(personalLm.deals.items).toHaveLength(0);

    // 2. Acceptance Check #1: Editing a canonical note/summary writes a new immutable record_versions row
    //    and immediately reflects across MyBox (lifemap), Outbox (views/outbox), and search (slim-query).
    const bankBefore = await recordsApi.getRecord(bankReceipt.recordId);
    const editedVersion = await recordsApi.editRecord(
      bankReceipt.recordId,
      bankBefore.current.id,
      bankBefore.current.content_hash,
      { set: { kept_summary: 'Verified Q4 clinic utility bill — paid via NEFT' } },
      'gb9-edit-summary-1',
    );
    expect(editedVersion.seq).toBe(2);

    const lmAfterEdit = (await (await app.request('http://localhost/api/v1/views/lifemap')).json()) as LifeMapResponse;
    const editedMoneyItem = lmAfterEdit.money.items.find((i) => i.id === bankReceipt.recordId);
    expect(editedMoneyItem?.seq).toBe(2);
    expect(editedMoneyItem?.summary).toBe('Verified Q4 clinic utility bill — paid via NEFT');

    const outboxAfterEdit = (await (await app.request('http://localhost/api/v1/views/outbox')).json()) as OutboxViewResponse;
    expect(outboxAfterEdit.counts).toEqual({ scheduled: 1, queue: 1, done: 1, total: 3 });
    const pendingOutboxItem = outboxAfterEdit.items.find((i) => i.id === pendingAction.id);
    expect(pendingOutboxItem?.tab).toBe('scheduled');
    expect(pendingOutboxItem?.linked_record?.kept_summary).toBe('Verified Q4 clinic utility bill — paid via NEFT');
    expect(pendingOutboxItem?.linked_record?.seq).toBe(2);
    expect(pendingOutboxItem?.linked_record?.can_edit).toBe(true);

    // PHI linked record in Outbox is strictly masked and non-editable.
    const phiOutboxItem = outboxAfterEdit.items.find((i) => i.id === doneAction.id);
    expect(phiOutboxItem?.tab).toBe('done');
    expect(phiOutboxItem?.linked_record?.title).toBe('Held: possible patient mail');
    expect(phiOutboxItem?.linked_record?.kept_summary).toBeNull();
    expect(phiOutboxItem?.linked_record?.can_edit).toBe(false);

    // Search / slim-query also immediately reflects the canonical edit (zero duplicate tables).
    const slimRes = await app.request('http://localhost/api/v1/records/slim-query', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ kinds: ['mail'], limit: 20 }),
    });
    expect(slimRes.status).toBe(200);
    const slimBody = (await slimRes.json()) as { items: Array<{ id: string; fields: Record<string, unknown> }> };
    const slimBank = slimBody.items.find((i) => i.id === bankReceipt.recordId);
    expect(slimBank?.fields.kept_summary).toBe('Verified Q4 clinic utility bill — paid via NEFT');

    // 3. Acceptance Check #2: Completing an open loop and a deal flips status on their single canonical
    //    records so they vanish from active LifeMap while remaining immediately searchable in History.
    const loopBefore = await recordsApi.getRecord(openLoop.recordId);
    await recordsApi.editRecord(
      openLoop.recordId,
      loopBefore.current.id,
      loopBefore.current.content_hash,
      { set: { completed_at: FIXED_NOW.toISOString(), loop_status: 'closed' }, unset: ['waiting_on'] },
      'gb9-complete-loop-1',
    );

    const dealBefore = await recordsApi.getRecord(dealRecord.recordId);
    await recordsApi.editRecord(
      dealRecord.recordId,
      dealBefore.current.id,
      dealBefore.current.content_hash,
      { set: { completed_at: FIXED_NOW.toISOString() } },
      'gb9-complete-deal-1',
    );

    const lmAfterComplete = (await (await app.request('http://localhost/api/v1/views/lifemap')).json()) as LifeMapResponse;
    expect(lmAfterComplete.open_loops.items.some((i) => i.id === openLoop.recordId)).toBe(false);
    expect(lmAfterComplete.open_loops.kpi.overdue_count).toBe(0);
    expect(lmAfterComplete.deals.items).toHaveLength(0);
    expect(lmAfterComplete.deals.kpi.active_count).toBe(0);

    const historyRes = await app.request('http://localhost/api/v1/views/lifemap/history?q=Coastal');
    expect(historyRes.status).toBe(200);
    expect(historyRes.headers.get('server-timing')).toMatch(/^app;dur=\d+\.\d+$/);
    const history = (await historyRes.json()) as LifeMapHistoryResponse;
    expect(history.total_count).toBe(1);
    expect(history.items.map((i) => i.id)).toEqual([openLoop.recordId]);
    expect(history.items[0]!.completed_at).toBe(FIXED_NOW.toISOString());

    const allHistoryRes = await app.request('http://localhost/api/v1/views/lifemap/history?limit=1');
    const allHistoryPage1 = (await allHistoryRes.json()) as LifeMapHistoryResponse;
    expect(allHistoryPage1.total_count).toBe(2);
    expect(allHistoryPage1.items).toHaveLength(1);
    expect(allHistoryPage1.next_cursor).toBeTruthy();

    const allHistoryPage2 = (await (
      await app.request(`http://localhost/api/v1/views/lifemap/history?limit=1&cursor=${encodeURIComponent(allHistoryPage1.next_cursor!)}`)
    ).json()) as LifeMapHistoryResponse;
    expect(allHistoryPage2.items).toHaveLength(1);
    expect(allHistoryPage2.items[0]!.id).not.toBe(allHistoryPage1.items[0]!.id);
    expect(allHistoryPage2.next_cursor).toBeNull();

    // 4. Cursor pagination on Outbox + invalid cursor 422
    const outboxP1 = (await (await app.request('http://localhost/api/v1/views/outbox?limit=1')).json()) as OutboxViewResponse;
    expect(outboxP1.items).toHaveLength(1);
    expect(outboxP1.next_cursor).toBeTruthy();
    const outboxP2 = (await (
      await app.request(`http://localhost/api/v1/views/outbox?limit=1&cursor=${encodeURIComponent(outboxP1.next_cursor!)}`)
    ).json()) as OutboxViewResponse;
    expect(outboxP2.items).toHaveLength(1);
    expect(outboxP2.items[0]!.id).not.toBe(outboxP1.items[0]!.id);

    const badCursorRes = await app.request('http://localhost/api/v1/views/outbox?cursor=not-valid-base64-json');
    expect(badCursorRes.status).toBe(422);

    // 5. Cross-tenant RLS isolation: Tenant B sees zero rows from Tenant A.
    const tenantBViews = new ViewsService({ sql: appSql, tenantId: TENANT_B, clock });
    const tenantBLifeMap = await tenantBViews.getLifeMap();
    expect(tenantBLifeMap.money.kpi.total_count).toBe(0);
    expect(tenantBLifeMap.open_loops.kpi.open_count).toBe(0);
    expect(tenantBLifeMap.deals.kpi.active_count).toBe(0);
    const tenantBOutbox = await tenantBViews.getOutbox();
    expect(tenantBOutbox.counts.total).toBe(0);
  });

  it('enforces fail-closed 401 owner auth on /api/v1/views/* endpoints', async () => {
    const auth = new AuthService({
      sql: appSql,
      tenantId: TENANT_A,
      rpID: 'localhost',
      expectedOrigin: 'http://localhost',
      secureCookies: false,
    } as ConstructorParameters<typeof AuthService>[0]);
    vi.spyOn(auth, 'verifySession').mockResolvedValue(null);

    const viewsService = new ViewsService({ sql: appSql, tenantId: TENANT_A, clock: { now: () => FIXED_NOW } });
    const app = createApp({ auth, views: { service: viewsService }, secureCookies: false });

    for (const path of ['/api/v1/views/lifemap', '/api/v1/views/lifemap/history', '/api/v1/views/outbox']) {
      const noCookie = await app.request(`http://localhost${path}`);
      expect(noCookie.status).toBe(401);
      const badCookie = await app.request(`http://localhost${path}`, {
        headers: { Cookie: 'nambox_session=invalid-token' },
      });
      expect(badCookie.status).toBe(401);
    }
  });

  it('rejects non-ISO-8601 cursor timestamps with 422 and preserves microsecond precision across keyset pages', async () => {
    const viewsService = new ViewsService({ sql: appSql, tenantId: TENANT_A, clock: { now: () => FIXED_NOW } });
    const app = createApp({ views: { service: viewsService }, secureCookies: false });

    // #5 & #12: Non-ISO-8601 and calendar-invalid cursor timestamps must return 422 (never 500).
    for (const badTs of ['foo 2026-01-01', '2026', 'Dec 23, 2026', '2026-02-30T12:00:00Z', '2026-02-31T00:00:00Z']) {
      const badDesc = Buffer.from(
        JSON.stringify({ t: badTs, id: '0190f000-0000-7000-8000-00000000aaaa' }),
        'utf8',
      ).toString('base64url');
      const res1 = await app.request(`http://localhost/api/v1/views/outbox?cursor=${encodeURIComponent(badDesc)}`);
      expect(res1.status).toBe(422);
      const res2 = await app.request(`http://localhost/api/v1/views/lifemap/history?cursor=${encodeURIComponent(badDesc)}`);
      expect(res2.status).toBe(422);

      const badDue = Buffer.from(
        JSON.stringify({ d: badTs, v: '2026-12-23T12:00:00.000000Z', id: '0190f000-0000-7000-8000-00000000aaaa' }),
        'utf8',
      ).toString('base64url');
      const res3 = await app.request(`http://localhost/api/v1/views/lifemap?open_loops_cursor=${encodeURIComponent(badDue)}`);
      expect(res3.status).toBe(422);
    }

    // #6: Two money records without occurred_at fall back to Postgres version_created_at (microsecond precision).
    // Verify the keyset cursor preserves exact 6-digit Postgres microseconds and paginates without skipping/duplicating.
    const us1 = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Microsecond Receipt A',
            record_kind: 'receipt',
            workspaces: ['MicroTest'],
            tags: ['money'],
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );
    const us2 = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Microsecond Receipt B',
            record_kind: 'receipt',
            workspaces: ['MicroTest'],
            tags: ['money'],
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const [us2Row] = await withTenant(appSql, TENANT_A, (tx) =>
      tx<{ ts: string }[]>`
        SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts
          FROM record_versions
         WHERE id = ${us2.versionId}
      `,
    );

    const p1 = (await (
      await app.request('http://localhost/api/v1/views/lifemap?workspace=MicroTest&limit=1')
    ).json()) as LifeMapResponse;
    expect(p1.money.items.map((i) => i.id)).toEqual([us2.recordId]);
    expect(p1.money.next_cursor).toBeTruthy();

    // Decoded cursor preserves exact 6-digit Postgres microsecond precision (not truncated to JS milliseconds).
    const decoded = JSON.parse(Buffer.from(p1.money.next_cursor!, 'base64url').toString('utf8')) as { t: string };
    expect(decoded.t).toBe(us2Row!.ts);
    expect(decoded.t).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);

    const p2 = (await (
      await app.request(
        `http://localhost/api/v1/views/lifemap?workspace=MicroTest&limit=1&money_cursor=${encodeURIComponent(p1.money.next_cursor!)}`,
      )
    ).json()) as LifeMapResponse;
    expect(p2.money.items.map((i) => i.id)).toEqual([us1.recordId]);
    expect(p2.money.next_cursor).toBeNull();
  });

  it('excludes bank closing balances, normalizes subscription cadence, excludes cancelled subscriptions, paginates UPI needs-note queue, and expires stale Scheduled actions', async () => {
    const clock = { now: () => FIXED_NOW };
    const recordsApi = new ServerApi({ sql: appSql, tenantId: TENANT_A, clock });
    const viewsService = new ViewsService({ sql: appSql, tenantId: TENANT_A, clock });
    const app = createApp({ records: recordsApi, views: { service: viewsService }, secureCookies: false });

    // Bank statement with closing_balance_inr=500000 must NOT inflate total_amount_inr.
    await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Monthly Bank Statement',
            record_kind: 'bank_statement',
            workspaces: ['AuditBatch'],
            tags: ['money'],
            closing_balance_inr: 500000,
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Two UPI items needing notes -> verify needs_note_next_cursor pagination with limit=1.
    const upi1 = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cafe One · ₹150',
            record_kind: 'upi_transaction',
            workspaces: ['AuditBatch'],
            tags: ['money', 'upi'],
            upi_amount_inr: 150,
            occurred_at: '2026-12-22T09:00:00Z',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );
    const upi2 = await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cafe Two · ₹250',
            record_kind: 'upi_transaction',
            workspaces: ['AuditBatch'],
            tags: ['money', 'upi'],
            upi_amount_inr: 250,
            occurred_at: '2026-12-22T10:00:00Z',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Yearly subscription (₹1200/year -> ₹100/month) + Cancelled subscription (excluded).
    await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Annual Domain Plan',
            record_kind: 'subscription',
            workspaces: ['AuditBatch'],
            tags: ['subscription'],
            subscription_status: 'Active',
            subscription_amount: 1200,
            subscription_currency: 'INR',
            subscription_cadence: 'yearly',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );
    await withTenant(appSql, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cancelled Streaming Plan',
            record_kind: 'subscription',
            workspaces: ['AuditBatch'],
            tags: ['subscription'],
            subscription_status: 'Cancelled',
            subscription_amount: 799,
            subscription_currency: 'INR',
            subscription_cadence: 'monthly',
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const lmPage1 = (await (
      await app.request('http://localhost/api/v1/views/lifemap?workspace=AuditBatch&limit=1')
    ).json()) as LifeMapResponse;
    expect(lmPage1.money.kpi.total_amount_inr).toBe(400); // 150 + 250, excludes 500000 closing_balance_inr
    expect(lmPage1.money.kpi.needs_note_count).toBe(2);
    expect(lmPage1.money.needs_note_items.map((i) => i.id)).toEqual([upi2.recordId]);
    expect(lmPage1.money.needs_note_next_cursor).toBeTruthy();

    const lmPage2 = (await (
      await app.request(
        `http://localhost/api/v1/views/lifemap?workspace=AuditBatch&limit=1&needs_note_cursor=${encodeURIComponent(lmPage1.money.needs_note_next_cursor!)}`,
      )
    ).json()) as LifeMapResponse;
    expect(lmPage2.money.needs_note_items.map((i) => i.id)).toEqual([upi1.recordId]);
    expect(lmPage2.money.needs_note_next_cursor).toBeNull();

    // Subscriptions: 1 active (cancelled excluded), monthly total = 1200 / 12 = 100
    expect(lmPage1.subscriptions.kpi.active_count).toBe(1);
    expect(lmPage1.subscriptions.kpi.monthly_total_inr).toBe(100);

    // #15: Expired pending action moves out of Scheduled and is projected as expired in Done / History.
    const pastApi = new ServerApi({
      sql: appSql,
      tenantId: TENANT_A,
      clock: { now: () => new Date(FIXED_NOW.getTime() - 10 * 24 * 60 * 60 * 1000) },
    });
    const expiredAct = await pastApi.createActionProposal(
      'mail.mark_read',
      { mail_id: upi1.recordId },
      'Mark read before expiry',
      upi1.recordId,
      'gb9-expired-act-1',
    );

    const schedRes = (await (
      await app.request('http://localhost/api/v1/views/outbox?tab=scheduled')
    ).json()) as OutboxViewResponse;
    expect(schedRes.items.some((i) => i.id === expiredAct.id)).toBe(false);

    const doneRes = (await (
      await app.request('http://localhost/api/v1/views/outbox?tab=done')
    ).json()) as OutboxViewResponse;
    const foundExpired = doneRes.items.find((i) => i.id === expiredAct.id);
    expect(foundExpired?.state).toBe('expired');
    expect(foundExpired?.tab).toBe('done');
  });
});
