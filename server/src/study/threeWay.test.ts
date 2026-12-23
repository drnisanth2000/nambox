import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { StudyService } from './study.js';
import { ThreeWayStudyService, permuteOptionLabels } from './threeWay.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;
const STUDY_START = new Date('2027-01-01T00:00:00Z');

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xd6000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `ThreeWay tenant ${tenants}`);
  return id;
}

describe('study: 3-Way Blind Shadow Study (V2-04, V2-15, STATUS.md)', () => {
  it('CSPRNG permutation produces all 3 unique engines under neutral Option A/B/C labels', () => {
    const seenOrders = new Set<string>();
    for (let i = 0; i < 120; i += 1) {
      const map = permuteOptionLabels();
      const engines = [map['Option A'], map['Option B'], map['Option C']];
      expect(new Set(engines).size).toBe(3);
      seenOrders.add(engines.join('|'));
    }
    // Over 120 CSPRNG draws across 6 permutations, all 6 should appear with near-certainty.
    expect(seenOrders.size).toBeGreaterThanOrEqual(4);
  });

  it('hides engine identities before decide, hides ALL 3 proposals on 1-in-10 blind_all, and reveals after decide', async () => {
    const tenant = await newTenant();
    // Deterministic rngInt: 0 -> blind_all=true, then permutation indices.
    const seq = [0, 1, 0];
    let idx = 0;
    const svc = new ThreeWayStudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      randomInt: (max) => (seq[idx++] ?? 0) % max,
      now: () => new Date('2027-01-03T10:00:00Z'),
    });

    const enrolled = await svc.enrollThreeWayMail({
      mailId: 'tw-blind-1',
      phi: false,
      arrivedAt: new Date('2027-01-03T09:55:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 450, costMicros: 900, model: 'anthropic/claude-3.5-haiku-20241022', promptTokens: 300, completionTokens: 40 },
        decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 140, costMicros: 300, model: 'decision/openai/gpt-4o-mini-2024-07-18', promptTokens: 200, completionTokens: 30 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Personal'], action: 'keep' }, latencyMs: 0.4, costMicros: 0, confidence: 0.72 },
      },
    });
    expect(enrolled.in_study).toBe(true);
    expect(enrolled.blind_all).toBe(true);
    expect(enrolled.decided).toBe(false);
    expect(enrolled.options).toBeNull();
    expect(enrolled.option_map).toBeNull();

    const decided = await svc.decideThreeWayMail(
      'tw-blind-1',
      { tags: ['Company'], action: 'archive' },
      'tw-key-blind-1',
    );
    expect(decided.decided).toBe(true);
    expect(decided.option_map).not.toBeNull();
    expect(decided.outcomes).toEqual({
      generative_llm_matched: true,
      decision_model_matched: true,
      local_ml_rules_matched: false,
    });
    expect(decided.options?.every((o) => o.engine !== null && o.latency_ms !== null)).toBe(true);
  });

  it('strictly excludes phi=true records from enrollment, records table, and telemetry', async () => {
    const tenant = await newTenant();
    const svc = new ThreeWayStudyService({ sql: app, tenantId: tenant, studyStart: STUDY_START });

    const res = await svc.enrollThreeWayMail({
      mailId: 'tw-phi-1',
      phi: true,
      arrivedAt: new Date('2027-01-04T09:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Clinic'], action: 'keep' }, latencyMs: 400, costMicros: 800 },
        decision_model: { status: 'completed', choice: { tags: ['Clinic'], action: 'keep' }, latencyMs: 120, costMicros: 200 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Clinic'], action: 'keep' }, latencyMs: 0.3, costMicros: 0, confidence: 0.8 },
      },
    });
    expect(res.in_study).toBe(false);

    const counts = await withTenant(app, tenant, async (tx) => {
      const [rec] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM records WHERE kind = 'study_entry'`;
      const [ev] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM telemetry.engine_events`;
      return { records: rec?.n ?? 0, events: ev?.n ?? 0 };
    });
    expect(counts).toEqual({ records: 0, events: 0 });
  });

  it('records null (never false) for paused/declined/leak_blocked calls, skips telemetry.owner_decisions for nulls, and excludes incomplete rows from 8-subset denominator', async () => {
    const tenant = await newTenant();
    const deviations: string[] = [];
    const svc = new ThreeWayStudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      randomInt: (max) => Math.min(1, max - 1), // non-blind (1 !== 0)
      onProtocolDeviation: (d) => {
        deviations.push(`${d.engine}:${d.reason}`);
      },
    });

    // Mail 1: COMPLETE (all 3 completed -> T, T, F)
    const c1 = await svc.enrollThreeWayMail({
      mailId: 'tw-complete-1',
      phi: false,
      arrivedAt: new Date('2027-01-05T10:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 500, costMicros: 1000, model: 'anthropic/claude-3.5-haiku-20241022' },
        decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 150, costMicros: 300, model: 'openai/gpt-4o-mini-2024-07-18' },
        local_ml_rules: { status: 'completed', choice: { tags: ['Personal'], action: 'keep' }, latencyMs: 0.5, costMicros: 0, confidence: 0.6 },
      },
    });
    // Before decision: engine identity MUST be hidden!
    expect(c1.options?.every((o) => o.engine === null)).toBe(true);
    await svc.decideThreeWayMail('tw-complete-1', { tags: ['Company'], action: 'archive' }, 'tw-k-1');

    // Mail 2: INCOMPLETE (Decision Model paused due to budget -> null!)
    await svc.enrollThreeWayMail({
      mailId: 'tw-incomplete-1',
      phi: false,
      arrivedAt: new Date('2027-01-05T11:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, latencyMs: 420, costMicros: 800, model: 'anthropic/claude-3.5-haiku-20241022' },
        decision_model: { status: 'paused', choice: null, latencyMs: 0, costMicros: 0, deviationReason: 'budget_paused' },
        local_ml_rules: { status: 'completed', choice: { tags: ['Finance'], action: 'keep' }, latencyMs: 0.4, costMicros: 0, confidence: 0.9 },
      },
    });
    const d2 = await svc.decideThreeWayMail('tw-incomplete-1', { tags: ['Finance'], action: 'keep' }, 'tw-k-2');
    expect(d2.outcomes).toEqual({
      generative_llm_matched: true,
      decision_model_matched: null,
      local_ml_rules_matched: true,
    });
    expect(deviations).toEqual(['decision_model:budget_paused']);

    // Verify telemetry.engine_events & telemetry.owner_decisions strictly omit the paused null call!
    const tel = await withTenant(app, tenant, async (tx) => {
      const events = await tx<{ engine: string; attempt_seq: number; confidence: string | null; model: string | null; phi: boolean }[]>`
        SELECT engine, attempt_seq, confidence, model, phi
        FROM telemetry.engine_events
        ORDER BY attempt_seq ASC`;
      const decisions = await tx<{ matched_proposal: boolean }[]>`
        SELECT matched_proposal FROM telemetry.owner_decisions`;
      return { events, decisions };
    });
    // 3 events for Mail 1 + 2 events for Mail 2 = 5 events (Decision Model skipped on Mail 2).
    expect(tel.events).toHaveLength(5);
    expect(tel.decisions).toHaveLength(5);
    expect(tel.events.every((e) => e.phi === false)).toBe(true);
    expect(tel.events.filter((e) => e.engine === 'llm').every((e) => e.confidence === null)).toBe(true);

    // Scorecard MUST put ONLY Mail 1 into the complete 8-subset denominator!
    const scorecard = await svc.getStudyScorecard();
    expect(scorecard.total_enrolled).toBe(2);
    expect(scorecard.total_decided).toBe(2);
    expect(scorecard.complete_three_engine_rows).toBe(1);
    expect(scorecard.incomplete_rows).toBe(1);
    expect(scorecard.complete_denominator).toBe(1);
    expect(scorecard.eight_subset_matrix.gen_and_decision).toBe(1);
    const subsetSum = Object.values(scorecard.eight_subset_matrix).reduce((a, b) => a + b, 0);
    expect(subsetSum).toBe(1);
    expect(scorecard.per_engine.decision_model).toMatchObject({
      matched: 1,
      missed: 0,
      skipped: 1,
      match_rate: 1, // 1 / (1 + 0), null excluded!
      total_cost_micros: 300,
    });
    expect(scorecard.per_engine.generative_llm.total_cost_micros).toBe(1800);
    expect(scorecard.total_cost_micros).toBe(2100);
    expect(scorecard.protocol_deviation_count).toBe(1);
  });

  it('keeps existing 2-way StudyService fully backwards-compatible on the same tenant', async () => {
    const tenant = await newTenant();
    const twoWay = new StudyService({ sql: app, tenantId: tenant, studyStart: STUDY_START });
    const threeWay = new ThreeWayStudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      randomInt: (max) => Math.min(1, max - 1), // deterministic non-blind (1 !== 0)
    });

    const card2 = await twoWay.enrollMail({
      mailId: 'legacy-2way-1',
      phi: false,
      arrivedAt: new Date('2027-01-06T09:00:00Z'),
      rulesChoice: { tags: ['Company'], action: 'archive' },
      aiChoice: { tags: ['Company'], action: 'archive' },
    });
    expect(card2.in_study).toBe(true);

    const scorecard = await threeWay.getStudyScorecard();
    expect(scorecard.total_enrolled).toBe(0);

    // Reverse direction: enroll a 3-way mail and verify legacy 2-way StudyService ignores it completely.
    const c3 = await threeWay.enrollThreeWayMail({
      mailId: 'three-way-only-1',
      phi: false,
      arrivedAt: new Date('2027-01-06T10:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 300, costMicros: 500 },
        decision_model: { status: 'paused', choice: null, latencyMs: 0, costMicros: 0 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 0.3, costMicros: 0 },
      },
    });
    // Pre-decision: paused status reason must be masked as 'unavailable' AND protocol_deviations hidden.
    expect(c3.options?.some((o) => o.status === 'unavailable')).toBe(true);
    expect(c3.options?.some((o) => o.status === 'paused')).toBe(false);
    expect(c3.protocol_deviations).toEqual([]);

    const legacyLookup = await twoWay.getStudyCard('three-way-only-1');
    expect(legacyLookup.in_study).toBe(false);
    const interim = await twoWay.interimLook(30);
    expect(interim.enrolled).toBe(1);

    // Deciding with mismatched chosen_option records 'edited' and reveals protocol_deviations.
    const decidedMismatch = await threeWay.decideThreeWayMail(
      'three-way-only-1',
      { tags: ['Finance'], action: 'keep' },
      'tw-mismatch-key-1',
      'Option A',
    );
    expect(decidedMismatch.chosen_option).toBe('edited');
    expect(decidedMismatch.options?.some((o) => o.status === 'paused')).toBe(true);
    expect(decidedMismatch.protocol_deviations).toHaveLength(1);
    expect(decidedMismatch.protocol_deviations[0]?.engine).toBe('decision_model');
  });

  it('matches tags case-insensitively between canonical display casing and lowercase ML predictions', async () => {
    const tenant = await newTenant();
    const svc = new ThreeWayStudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      randomInt: (max) => Math.min(1, max - 1),
    });
    await svc.enrollThreeWayMail({
      mailId: 'tw-case-1',
      phi: false,
      arrivedAt: new Date('2027-01-07T09:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 300, costMicros: 500 },
        decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'archive' }, latencyMs: 120, costMicros: 200 },
        local_ml_rules: { status: 'completed', choice: { tags: ['company'], action: 'archive' }, latencyMs: 0.3, costMicros: 0, confidence: 0.9 },
      },
    });
    const decided = await svc.decideThreeWayMail(
      'tw-case-1',
      { tags: ['Company'], action: 'archive' },
      'tw-case-key-1',
    );
    expect(decided.outcomes).toEqual({
      generative_llm_matched: true,
      decision_model_matched: true,
      local_ml_rules_matched: true,
    });
  });

  it('enforces 2-hosted-call cap, monthly study spend cap, and suppresses duplicate retry deviations', async () => {
    const tenant = await newTenant();
    let callbackCalls = 0;
    const svc = new ThreeWayStudyService({
      sql: app,
      tenantId: tenant,
      studyStart: STUDY_START,
      monthlyStudyCapUsd: 0.001, // $0.001 = 1000 micros for fast test
      randomInt: (max) => Math.min(1, max - 1),
      onProtocolDeviation: async () => {
        callbackCalls += 1;
        throw new Error('CallbackTransientError');
      },
    });

    // Rejects hostedCallCount > 2.
    await expect(
      svc.enrollThreeWayMail({
        mailId: 'tw-too-many-calls',
        phi: false,
        arrivedAt: new Date('2027-01-08T09:00:00Z'),
        hostedCallCount: 3,
        engines: {
          generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 100, costMicros: 100 },
          decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 50, costMicros: 100 },
          local_ml_rules: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 0.2, costMicros: 0 },
        },
      }),
    ).rejects.toThrow(/cannot exceed 2/);

    // First mail spends 800 micros (600 + 200 <= 1000).
    await svc.enrollThreeWayMail({
      mailId: 'tw-cap-1',
      phi: false,
      arrivedAt: new Date('2027-01-08T09:00:00Z'),
      engines: {
        generative_llm: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 100, costMicros: 600 },
        decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 50, costMicros: 200 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 0.2, costMicros: 0 },
      },
    });

    // Retry of tw-cap-1 with different paused status must NOT emit protocol deviation callback.
    await svc.enrollThreeWayMail({
      mailId: 'tw-cap-1',
      phi: false,
      arrivedAt: new Date('2027-01-08T09:00:00Z'),
      engines: {
        generative_llm: { status: 'paused', choice: null, latencyMs: 0, costMicros: 0 },
        decision_model: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 50, costMicros: 200 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 0.2, costMicros: 0 },
      },
    });
    expect(callbackCalls).toBe(0);

    // Pre-dispatch checkHostedCallAdmission blocks excess spend BEFORE dispatch (800 + 500 > 1000).
    const admitGen = await svc.checkHostedCallAdmission({
      arrivedAt: new Date('2027-01-08T10:00:00Z'),
      estimatedCostMicros: 500,
      hostedCallsAlreadyUsed: 0,
    });
    expect(admitGen).toEqual({ allowed: false, status: 'paused', reason: 'budget_paused' });

    const admitDm = await svc.checkHostedCallAdmission({
      arrivedAt: new Date('2027-01-08T10:00:00Z'),
      estimatedCostMicros: 150,
      hostedCallsAlreadyUsed: 0,
    });
    expect(admitDm).toEqual({ allowed: true, remainingMicros: 200 });

    // Enrolling paused generative + completed decision + errored cost preserves all supplied costs and fires callback once without failing.
    const cap2 = await svc.enrollThreeWayMail({
      mailId: 'tw-cap-2',
      phi: false,
      arrivedAt: new Date('2027-01-08T10:00:00Z'),
      engines: {
        generative_llm: { status: 'paused', choice: null, latencyMs: 0, costMicros: 0, deviationReason: 'budget_paused' },
        decision_model: { status: 'error', choice: null, latencyMs: 50, costMicros: 150 },
        local_ml_rules: { status: 'completed', choice: { tags: ['Company'], action: 'keep' }, latencyMs: 0.2, costMicros: 0 },
      },
    });
    expect(cap2.in_study).toBe(true);
    expect(callbackCalls).toBe(2);

    const decided2 = await svc.decideThreeWayMail('tw-cap-2', { tags: ['Company'], action: 'keep' }, 'tw-cap-2-key');
    expect(decided2.outcomes?.generative_llm_matched).toBeNull();
    expect(decided2.outcomes?.decision_model_matched).toBeNull();
    expect(decided2.protocol_deviations.some((d) => d.engine === 'generative_llm' && d.reason === 'budget_paused')).toBe(true);
    const scorecard = await svc.getStudyScorecard();
    // 600 + 200 (tw-cap-1) + 150 (charged error on tw-cap-2) = 950 micros preserved in scorecard.
    expect(scorecard.total_cost_micros).toBe(950);
  });
});
