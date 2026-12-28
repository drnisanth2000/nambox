// C8 acceptance:
// - $50 ordinary and $50 study budgets, warning at 80%;
// - only the budget at its limit pauses; its calls wait, logged; the owner is asked on Today;
// - declining pauses until next month; skipped study calls are protocol deviations;
// - at month start paused calls run in arrival order;
// - a second model try counts toward the budget;
// - a study call still unsent when the study window ends is a protocol deviation, like a declined one.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { createApiRouter } from '../web/routes.js';
import { BudgetService } from './budget.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xc8000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Budget tenant ${tenants}`);
  return id;
}

describe('AI budgets (C8)', () => {
  it('starts at $50 each with 80% warning, pauses only the budget at its limit, logs waiting calls, and asks on Today', async () => {
    const tenant = await newTenant();
    const now = new Date('2027-01-15T10:00:00Z');
    const service = new BudgetService({ sql: app, tenantId: tenant, now: () => now });

    const initial = await service.getBudgets();
    expect([initial.ordinary.limit_usd, initial.study.limit_usd]).toEqual([50, 50]);
    expect([initial.ordinary.warn_at, initial.study.warn_at]).toEqual([0.8, 0.8]);
    expect(initial.questions).toEqual([]);

    // Spend $40 on study (80%) -> warning triggers, not paused yet.
    const warn = await service.trySpend({ budget: 'study', costUsd: 40, mailId: 'm-1', model: 'synthetic/a', attempt: 1 });
    expect(warn).toEqual({ allowed: true, warning: true, paused: false });

    // A second model try ($10) counts toward the budget -> hits $50 limit -> pauses study ONLY.
    const retry = await service.trySpend({ budget: 'study', costUsd: 10, mailId: 'm-1', model: 'synthetic/b', attempt: 2 });
    expect(retry).toEqual({ allowed: true, warning: true, paused: true });

    // Another study call waits, logged; ordinary budget is still unpaused and allowed!
    const waiting = await service.trySpend({ budget: 'study', costUsd: 1, mailId: 'm-2', model: 'synthetic/a', attempt: 1 });
    expect(waiting.allowed).toBe(false);
    expect(waiting.paused).toBe(true);
    expect(waiting.queuedCallId).toBeTruthy();

    const ordinaryOk = await service.trySpend({ budget: 'ordinary', costUsd: 5, mailId: 'm-ord-1', model: 'synthetic/a', attempt: 1 });
    expect(ordinaryOk).toEqual({ allowed: true, warning: false, paused: false });

    const b = await service.getBudgets();
    expect([b.study.paused, b.ordinary.paused]).toEqual([true, false]);
    expect(b.questions.map((q) => q.budget)).toEqual(['study']);
    expect((await service.listQueuedCalls()).map((c) => c.mail_id)).toEqual(['m-2']);

    // BudgetGate reflects study paused, ordinary allowed.
    const gate = service.asBudgetGate();
    expect((await gate.check('study')).ok).toBe(false);
    expect((await gate.check('ordinary')).ok).toBe(true);
  });

  it('declining pauses until next month and records skipped study calls as protocol deviations; spending more unpauses via HTTP', async () => {
    const tenant = await newTenant();
    const now = new Date('2027-01-20T10:00:00Z');
    const service = new BudgetService({ sql: app, tenantId: tenant, now: () => now });

    await service.trySpend({ budget: 'study', costUsd: 50, mailId: 'm-1', model: 'synthetic/a' });
    await service.trySpend({ budget: 'study', costUsd: 1, mailId: 'm-2', model: 'synthetic/a' });

    const router = createApiRouter({ budgets: service });
    // Invalid limit <= 0 -> 422.
    const badLimit = await router.request('/budgets/ordinary/limit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'lim-0' },
      body: JSON.stringify({ limit_usd: 0 }),
    });
    expect(badLimit.status).toBe(422);

    // Decline study budget via HTTP -> stays paused, queued m-2 becomes protocol deviation.
    const declineRes = await router.request('/budgets/study/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'ans-1' },
      body: JSON.stringify({ pause_until_next_month: true }),
    });
    expect(declineRes.status).toBe(200);
    const afterDecline = await declineRes.json() as { study: { paused: boolean }; ordinary: { paused: boolean }; questions: unknown[] };
    expect([afterDecline.study.paused, afterDecline.ordinary.paused]).toEqual([true, false]);
    expect(afterDecline.questions).toEqual([]);

    // Another study call arriving while declined is also recorded as a protocol deviation.
    const skipped = await service.trySpend({ budget: 'study', costUsd: 1, mailId: 'm-3', model: 'synthetic/a' });
    expect(skipped.allowed).toBe(false);

    const devs = await service.listProtocolDeviations();
    expect(devs.map((d) => ({ mail_id: d.mail_id, reason: d.reason }))).toEqual([
      { mail_id: 'm-2', reason: 'budget_declined' },
      { mail_id: 'm-3', reason: 'budget_declined' },
    ]);

    // Answering ordinary with no open question -> 409.
    const noQ = await router.request('/budgets/ordinary/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'ans-2' },
      body: JSON.stringify({ spend_more_usd: 10 }),
    });
    expect(noQ.status).toBe(409);
  });

  it('at month start drains paused calls in arrival order, and marks study calls still unsent after study window ends as protocol deviations', async () => {
    const tenant = await newTenant();
    let clock = new Date('2027-01-31T23:00:00Z');
    const studyEnd = new Date('2027-07-01T00:00:00Z');
    const service = new BudgetService({ sql: app, tenantId: tenant, now: () => clock, studyEnd });

    // Exhaust ordinary budget and queue 3 calls in arrival order.
    await service.trySpend({ budget: 'ordinary', costUsd: 50, mailId: 'o-0', model: 'synthetic/a' });
    await service.trySpend({ budget: 'ordinary', costUsd: 1, mailId: 'o-1', model: 'synthetic/a' });
    await service.trySpend({ budget: 'ordinary', costUsd: 1, mailId: 'o-2', model: 'synthetic/a' });
    await service.trySpend({ budget: 'ordinary', costUsd: 1, mailId: 'o-3', model: 'synthetic/a' });

    // Month rolls over to February: spend resets, unpauses, and queued calls run in exact arrival order.
    clock = new Date('2027-02-01T00:05:00Z');
    const ranIds: string[] = [];
    const drain1 = await service.drainPausedCalls(async (call) => {
      ranIds.push(call.mail_id);
    });
    expect(ranIds).toEqual(['o-1', 'o-2', 'o-3']);
    expect(drain1.deviations).toEqual([]);

    // Now pause study budget in June with an unsent call, and advance past studyEnd (July 1).
    clock = new Date('2027-06-30T23:00:00Z');
    await service.trySpend({ budget: 'study', costUsd: 50, mailId: 's-0', model: 'synthetic/a' });
    await service.trySpend({ budget: 'study', costUsd: 1, mailId: 's-late', model: 'synthetic/a' });

    clock = new Date('2027-07-01T00:01:00Z');
    const ranStudy: string[] = [];
    const drain2 = await service.drainPausedCalls(async (call) => {
      ranStudy.push(call.mail_id);
    });
    expect(ranStudy).toEqual([]);
    expect(drain2.deviations).toMatchObject([{ mail_id: 's-late', reason: 'study_window_ended' }]);
  });

  it('validates costUsd/amounts, prevents concurrent overspend, drains safely on error/re-pause, enforces idempotency, guards clock/float edge cases, and serves HTTP via createApp', async () => {
    const tenant = await newTenant();
    let clock = new Date('2027-03-15T10:00:00Z');
    const service = new BudgetService({ sql: app, tenantId: tenant, now: () => clock });

    // Negative / NaN / Infinity costUsd rejected 422.
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(service.trySpend({ budget: 'ordinary', costUsd: bad, mailId: 'bad', model: 'm' }))
        .rejects.toMatchObject({ status: 422 });
    }
    // Micro-rounded zero limit rejected 422.
    await expect(service.changeBudgetLimit('ordinary', 0.0000001, 'lim-tiny'))
      .rejects.toMatchObject({ status: 422 });

    // Float-safe isWarning: 0.7 * 0.8 = 0.5599999999999999 vs 0.56.
    expect(service.isWarning({ limit_usd: 0.7, spent_usd: 0.56, warn_at: 0.8, paused: false })).toBe(true);
    expect(service.isWarning({ limit_usd: 0.7, spent_usd: 0.559999, warn_at: 0.8, paused: false })).toBe(false);

    // Concurrent trySpend calls cannot exceed limit_usd ($50).
    const [c1, c2] = await Promise.all([
      service.trySpend({ budget: 'ordinary', costUsd: 35, mailId: 'conc-1', model: 'm' }),
      service.trySpend({ budget: 'ordinary', costUsd: 35, mailId: 'conc-2', model: 'm' }),
    ]);
    expect([c1.allowed, c2.allowed].sort()).toEqual([false, true]);
    expect((await service.getBudgets()).ordinary.spent_usd).toBe(35);

    // Backward clock jump does NOT reset spent_usd.
    clock = new Date('2027-02-01T00:00:00Z');
    expect((await service.getBudgets()).ordinary.spent_usd).toBe(35);
    clock = new Date('2027-03-15T10:05:00Z');

    // Ambiguous answer rejected 422.
    await expect(service.answerBudgetQuestion(
      'ordinary',
      { spend_more_usd: 10, pause_until_next_month: true } as never,
      'ambig-1',
    )).rejects.toMatchObject({ status: 422 });

    // Idempotent spend_more_usd via HTTP + createApp wiring.
    const { createApp } = await import('../app.js');
    const webApp = createApp({ budgets: service });
    const getRes = await webApp.request('/api/v1/budgets');
    expect(getRes.status).toBe(200);

    const ans1 = await webApp.request('/api/v1/budgets/ordinary/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'more-1' },
      body: JSON.stringify({ spend_more_usd: 25 }),
    });
    const ans2 = await webApp.request('/api/v1/budgets/ordinary/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'more-1' },
      body: JSON.stringify({ spend_more_usd: 25 }),
    });
    expect(ans1.status).toBe(200);
    expect(ans2.status).toBe(200);
    // Limit increased once ($50 + $25 = $75), not twice!
    expect((await ans2.json() as { ordinary: { limit_usd: number; paused: boolean } }).ordinary).toMatchObject({
      limit_usd: 75,
      paused: false,
    });

    // Lowering limit below spent_usd ($35) pauses the budget.
    const limRes = await webApp.request('/api/v1/budgets/ordinary/limit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'idempotency-key': 'lim-low' },
      body: JSON.stringify({ limit_usd: 30 }),
    });
    expect(limRes.status).toBe(200);
    expect((await limRes.json() as { ordinary: { paused: boolean } }).ordinary.paused).toBe(true);

    // drainPausedCalls preserves failed calls in queue and stops when budget re-pauses.
    await service.changeBudgetLimit('ordinary', 100, 'lim-100');
    await expect(service.drainPausedCalls(async () => {
      throw new Error('transient provider outage');
    })).rejects.toThrow(/transient provider outage/);
    expect(await service.listQueuedCalls()).toHaveLength(1);
    const drained = await service.drainPausedCalls(async () => {});
    expect(drained.ran).toHaveLength(1);
    expect(await service.listQueuedCalls()).toHaveLength(0);

    // R3-11: queueOnPause: false returns budget_paused without bloating queued_calls
    await service.changeBudgetLimit('ordinary', 30, 'lim-low-noqueue');
    const noQueue = await service.trySpend({
      budget: 'ordinary',
      costUsd: 1,
      mailId: 'mail-no-queue',
      model: 'openai/gpt-4o-mini',
      queueOnPause: false,
    });
    expect(noQueue).toMatchObject({ allowed: false, paused: true, reason: 'budget_paused' });
    expect(noQueue.queuedCallId).toBeUndefined();
    expect(await service.listQueuedCalls()).toHaveLength(0);
  });
});
