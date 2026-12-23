import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { ContextCardPiiBlockedError } from '../context/cards.js';
import { StructuralClassifier, extractStructuralFeatures } from '../ml/index.js';
import type { EvaluationResult } from '../rules/types.js';
import { createApiRouter } from '../web/routes.js';
import {
  DEFAULT_DM_THRESHOLD,
  DEFAULT_ML_THRESHOLD,
  SmartRouter,
  calibrateThreshold,
  type DecisionRunner,
  type GenerativeRunner,
  type RouterCalibrationObservation,
} from './index.js';

function emptyRuleEval(): EvaluationResult {
  return {
    choice: { tags: [], action: null },
    tags_authority: null,
    action_authority: null,
    suggestions: [],
    suppressed: [],
  };
}

function ownerRuleEval(): EvaluationResult {
  return {
    choice: { tags: ['Company'], action: 'archive' },
    tags_authority: 'owner',
    action_authority: 'owner',
    suggestions: [],
    suppressed: [],
  };
}

describe('router: 4-Tier Smart Router (V2-03, V2-12, V2-15, V2-16)', () => {
  it('runs Tier 1 & Tier 2 fast path locally (<5ms) and short-circuits outside shadow mode', async () => {
    const clf = new StructuralClassifier();
    const dmSpy = vi.fn<DecisionRunner['classify']>();
    const genSpy = vi.fn<GenerativeRunner['ask']>();

    const router = new SmartRouter({
      rules: { evaluateMail: () => ownerRuleEval() },
      classifier: clf,
      decisionModel: { pinnedModel: 'openai/gpt-4o-mini-2024-07-18', classify: dmSpy },
      generativeModel: { ask: genSpy },
      generativeModelId: 'anthropic/claude-3.5-haiku-20241022',
      shadowMode: false,
    });

    const res = await router.route({
      mailId: 'mail-r1',
      phi: false,
      budget: 'ordinary',
      sender: 'billing@vendor.example.test',
      subject: 'INV-100',
      workspaceTags: ['Company'],
      encodeInput: { parties: [], fields: { subject: 'INV-100', body: 'Hello' } },
    });

    expect(res.chosenTier).toBe('rule');
    expect(res.shortCircuited).toBe(true);
    expect(res.proposal).toEqual({ tags: ['Company'], action: 'archive' });
    expect(dmSpy).not.toHaveBeenCalled();
    expect(genSpy).not.toHaveBeenCalled();
    expect(res.fastPathMs).toBeLessThan(10);
    // DB-CHECK compliance on emitted telemetry events.
    for (const ev of res.telemetryEvents) {
      expect(ev.phi).toBe(false);
      if (ev.engine !== 'learned') expect(ev.confidence).toBeNull();
      if (ev.engine !== 'llm') {
        expect(ev.model).toBeNull();
        expect(ev.prompt_tokens).toBeNull();
        expect(ev.completion_tokens).toBeNull();
      }
    }
  });

  it('short-circuits at Tier 2 ML when confidence >= threshold outside shadow mode, and logs all tiers in shadow mode', async () => {
    const clf = new StructuralClassifier();
    for (let i = 0; i < 12; i += 1) {
      clf.train(
        extractStructuralFeatures({
          sender: 'alerts@bank.example.test',
          subject: `Statement ${i} INR 5000`,
          hasPdf: true,
          dept: 'finance',
          phi: false,
        }),
        { tags: ['Finance'], action: 'archive' },
      );
    }
    for (let i = 0; i < 2; i += 1) {
      clf.train(
        extractStructuralFeatures({
          sender: 'friend@example.test',
          subject: 'Hello',
          hasPdf: false,
          dept: 'personal',
          phi: false,
        }),
        { tags: ['Personal'], action: 'keep' },
      );
    }

    const dmSpy = vi.fn<DecisionRunner['classify']>(async () => ({
      ok: true as const,
      answer: { workspace_tags: ['Finance'], action: 'archive' as const, confidence: 0.92, rationale: 'Matches bank pattern' },
      pinnedModel: 'openai/gpt-4o-mini-2024-07-18',
      latencyMs: 120,
      promptTokens: 100,
      completionTokens: 20,
      costMicros: 300,
      telemetryEvent: {
        event_id: '0190e000-0000-7000-8000-00000000d001',
        attempt_seq: 2 as const,
        engine: 'llm' as const,
        outcome: 'resolved' as const,
        confidence: null,
        model: 'decision/openai/gpt-4o-mini-2024-07-18',
        prompt_tokens: 100,
        completion_tokens: 20,
        cost_micros: 300,
        phi: false as const,
      },
    }));
    const genSpy = vi.fn<GenerativeRunner['ask']>(async () => ({
      ok: true as const,
      suggestion: {
        exchangeId: 'ex-1',
        knownTags: ['Finance'],
        newSuggestions: [],
        action: 'archive' as const,
        summary: 'Bank statement',
      },
    }));

    // Live mode: short-circuits at Tier 2.
    const liveRouter = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: clf,
      decisionModel: { pinnedModel: 'openai/gpt-4o-mini-2024-07-18', classify: dmSpy },
      generativeModel: { ask: genSpy },
      generativeModelId: 'anthropic/claude-3.5-haiku-20241022',
      shadowMode: false,
      mlThreshold: 0.65,
    });
    const liveRes = await liveRouter.route({
      mailId: 'mail-ml-live',
      phi: false,
      budget: 'ordinary',
      sender: 'alerts@bank.example.test',
      subject: 'Statement 99 INR 5000',
      hasPdf: true,
      dept: 'finance',
      workspaceTags: ['Finance', 'Personal'],
      encodeInput: { parties: [], fields: { subject: 'Statement', body: 'Monthly statement' } },
    });
    expect(liveRes.chosenTier).toBe('ml');
    expect(liveRes.shortCircuited).toBe(true);
    expect(dmSpy).not.toHaveBeenCalled();
    expect(genSpy).not.toHaveBeenCalled();

    // Shadow mode: records Tier 2 would_short_circuit AND still calls Tier 3 & Tier 4.
    const shadowRouter = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: clf,
      decisionModel: { pinnedModel: 'openai/gpt-4o-mini-2024-07-18', classify: dmSpy },
      generativeModel: { ask: genSpy },
      generativeModelId: 'anthropic/claude-3.5-haiku-20241022',
      shadowMode: true,
      mlThreshold: 0.65,
    });
    const shadowRes = await shadowRouter.route({
      mailId: 'mail-ml-shadow',
      phi: false,
      budget: 'study',
      sender: 'alerts@bank.example.test',
      subject: 'Statement 99 INR 5000',
      hasPdf: true,
      dept: 'finance',
      workspaceTags: ['Finance', 'Personal'],
      encodeInput: { parties: [], fields: { subject: 'Statement', body: 'Monthly statement' } },
    });
    expect(shadowRes.shortCircuited).toBe(false);
    expect(dmSpy).toHaveBeenCalledTimes(1);
    expect(genSpy).toHaveBeenCalledTimes(1);
    expect(shadowRes.trace.find((t) => t.tier === 'ml')?.would_short_circuit).toBe(true);
    expect(shadowRes.telemetryEvents.filter((e) => e.engine === 'llm').map((e) => e.attempt_seq)).toEqual([2, 3]);
    expect(shadowRes.telemetryEvents.filter((e) => e.engine === 'llm').every((e) => e.confidence === null)).toBe(true);
  });

  it('auto-tightens thresholds upward on drift/consecutive overrides and calibrates empirically', async () => {
    const onDriftTighten = vi.fn();
    const router = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      mlThreshold: DEFAULT_ML_THRESHOLD,
      dmThreshold: DEFAULT_DM_THRESHOLD,
      onDriftTighten,
    });

    const first = await router.recordOutcome('ml', false);
    expect(first.tightened).toBe(false);
    const second = await router.recordOutcome('ml', false);
    expect(second.tightened).toBe(true);
    expect(second.newThreshold).toBeCloseTo(DEFAULT_ML_THRESHOLD + 0.03, 3);
    expect(router.getStatus().drift_alert).toBe(true);
    expect(onDriftTighten).toHaveBeenCalledTimes(1);

    const observations: RouterCalibrationObservation[] = [];
    for (let i = 0; i < 25; i += 1) {
      observations.push({ tier: 'dm', confidence: 0.90, matched: true });
      observations.push({ tier: 'dm', confidence: 0.70, matched: false });
    }
    const calibrated = calibrateThreshold(observations, 'dm', 0.85, { targetPrecision: 0.95, minSamples: 20 });
    expect(calibrated).toBeGreaterThanOrEqual(0.71);
    expect(calibrated).toBeLessThanOrEqual(0.90);
  });

  it('emits ZERO telemetry events for phi=true records', async () => {
    const router = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      shadowMode: true,
    });
    const res = await router.route({
      mailId: 'mail-phi',
      phi: true,
      budget: 'ordinary',
      sender: 'desk@city-clinic.example.test',
      subject: 'Consult',
      workspaceTags: ['Clinic'],
    });
    expect(res.telemetryEvents).toEqual([]);
  });

  it('mounts GB6 HTTP routes cleanly with /study/scorecard unshadowed and 422 context_card_pii_blocked', async () => {
    const router = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      pinnedDecisionModelId: 'openai/gpt-4o-mini-2024-07-18',
    });
    const api = createApiRouter({
      routerV2: {
        router,
        threeWayStudy: {
          async getThreeWayCard(mailId) {
            return {
              mail_id: mailId,
              in_study: true,
              study_mode: 'three_way',
              blind_all: false,
              decided: false,
              options: null,
              outcomes: null,
              option_map: null,
              chosen_option: null,
              protocol_deviations: [],
            };
          },
          async decideThreeWayMail(mailId) {
            return {
              mail_id: mailId,
              in_study: true,
              study_mode: 'three_way',
              blind_all: false,
              decided: true,
              options: null,
              outcomes: { generative_llm_matched: true, decision_model_matched: null, local_ml_rules_matched: false },
              option_map: null,
              chosen_option: 'Option A',
              protocol_deviations: [],
            };
          },
          async getStudyScorecard() {
            return {
              total_enrolled: 4,
              total_decided: 3,
              complete_three_engine_rows: 2,
              incomplete_rows: 1,
              per_engine: {
                generative_llm: { matched: 2, missed: 1, skipped: 0, match_rate: 0.6667, median_latency_ms: 420, total_cost_micros: 1200 },
                decision_model: { matched: 2, missed: 0, skipped: 1, match_rate: 1, median_latency_ms: 140, total_cost_micros: 400 },
                local_ml_rules: { matched: 1, missed: 2, skipped: 0, match_rate: 0.3333, median_latency_ms: 0.4, total_cost_micros: 0 },
              },
              eight_subset_matrix: {
                all_three: 1, gen_and_decision: 1, gen_and_ml: 0, decision_and_ml: 0,
                only_gen: 0, only_decision: 0, only_ml: 0, none: 0,
              },
              complete_denominator: 2,
              total_cost_micros: 1600,
              protocol_deviation_count: 1,
              denominator_note: '2 complete 3-engine rows in 8-subset denominator; 1 incomplete row(s) excluded.',
            };
          },
        },
        contextCards: {
          async listCards() {
            return [];
          },
          async saveCard() {
            throw new ContextCardPiiBlockedError(['aadhaar']);
          },
        },
      },
    });
    const app = new Hono();
    app.route('/api/v1', api);

    const statusRes = await app.request('/api/v1/router/status');
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json() as { zdr_enforced: boolean }).zdr_enforced).toBe(true);

    const scorecardRes = await app.request('/api/v1/study/scorecard');
    expect(scorecardRes.status).toBe(200);
    const scorecard = await scorecardRes.json() as { complete_three_engine_rows: number; incomplete_rows: number };
    expect(scorecard.complete_three_engine_rows).toBe(2);
    expect(scorecard.incomplete_rows).toBe(1);

    const cardRes = await app.request('/api/v1/context-cards', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
      },
      body: JSON.stringify({ workspace_key: 'company', title: 'Bad', summary: '2345 6789 0123', pinned_facts: [] }),
    });
    expect(cardRes.status).toBe(422);
    const errBody = await cardRes.json() as { code: string; hits: string[] };
    expect(errBody.code).toBe('context_card_pii_blocked');
    expect(errBody.hits).toEqual(['aadhaar']);

    const badOptionRes = await app.request('/api/v1/study/m1/three-way/decide', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'idempotency-key': 'k-bad-opt-1',
      },
      body: JSON.stringify({ choice: { tags: ['Company'], action: 'archive' }, chosen_option: 123 }),
    });
    expect(badOptionRes.status).toBe(422);

    // Unpinned pinnedDecisionModelId rejected in SmartRouter constructor.
    expect(
      () => new SmartRouter({
        rules: { evaluateMail: () => emptyRuleEval() },
        classifier: new StructuralClassifier(),
        pinnedDecisionModelId: 'vendor/model:latest',
      }),
    ).toThrow();

    // NaN threshold safely falls back to default.
    const nanRouter = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      mlThreshold: Number.NaN,
    });
    expect(nanRouter.getStatus().ml_threshold).toBe(DEFAULT_ML_THRESHOLD);

    // Rolling counter resets after tighten so 1 subsequent override does not re-tighten.
    await nanRouter.recordOutcome('ml', false);
    const tightened = await nanRouter.recordOutcome('ml', false);
    expect(tightened.tightened).toBe(true);
    const afterReset = await nanRouter.recordOutcome('ml', false);
    expect(afterReset.tightened).toBe(false);
  });

  it('falls through to Tier 4 on empty high-confidence Decision Model answer, records generative usage, and keeps warm fast-path <1ms median', async () => {
    const emptyDmSpy = vi.fn<DecisionRunner['classify']>(async () => ({
      ok: true as const,
      answer: { workspace_tags: [], action: null, confidence: 0.99, rationale: 'Uncertain' },
      pinnedModel: 'openai/gpt-4o-mini-2024-07-18',
      latencyMs: 90,
      promptTokens: 80,
      completionTokens: 12,
      costMicros: 200,
      telemetryEvent: {
        event_id: '0190e000-0000-7000-8000-00000000d099',
        attempt_seq: 2 as const,
        engine: 'llm' as const,
        outcome: 'abstained' as const,
        confidence: null,
        model: 'decision/openai/gpt-4o-mini-2024-07-18',
        prompt_tokens: 80,
        completion_tokens: 12,
        cost_micros: 200,
        phi: false as const,
      },
    }));
    const genWithUsage = vi.fn<GenerativeRunner['ask']>(async () => ({
      ok: true as const,
      suggestion: {
        exchangeId: 'ex-usage',
        knownTags: ['Company'],
        newSuggestions: [],
        action: 'keep' as const,
        summary: 'Needs follow up',
        usage: {
          promptTokens: 320,
          completionTokens: 48,
          costMicros: 1100,
        },
      },
    }));

    const router = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      decisionModel: { pinnedModel: 'openai/gpt-4o-mini-2024-07-18', classify: emptyDmSpy },
      generativeModel: { ask: genWithUsage },
      generativeModelId: 'anthropic/claude-3.5-haiku-20241022',
      shadowMode: false,
      dmThreshold: 0.85,
    });

    // Warm-up call
    const res = await router.route({
      mailId: 'mail-empty-dm',
      phi: false,
      budget: 'ordinary',
      sender: 'desk@vendor.example.test',
      subject: 'Update',
      workspaceTags: ['Company'],
      encodeInput: { parties: [], fields: { subject: 'Update', body: 'Routine message' } },
    });
    expect(res.shortCircuited).toBe(false);
    expect(res.chosenTier).toBe('generative_llm');
    expect(genWithUsage).toHaveBeenCalledTimes(1);
    const genEvent = res.telemetryEvents.find((e) => e.attempt_seq === 3);
    expect(genEvent?.prompt_tokens).toBe(320);
    expect(genEvent?.completion_tokens).toBe(48);
    expect(genEvent?.cost_micros).toBe(1100);

    // Warm fast-path latency check (median < 1ms, max < 10ms)
    const fastSamples: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      const r = await router.route({
        mailId: `mail-fast-${i}`,
        phi: true,
        budget: 'ordinary',
        sender: 'desk@example.test',
        subject: 'Ping',
        workspaceTags: ['Company'],
      });
      fastSamples.push(r.fastPathMs);
    }
    const sorted = [...fastSamples].sort((a, b) => a - b);
    expect(sorted[Math.floor(sorted.length / 2)]!).toBeLessThan(1);
    expect(sorted[sorted.length - 1]!).toBeLessThan(10);
  });

  it('isolates rejected hosted runners and retains post-dispatch malformed_answer cost in trace', async () => {
    const clf = new StructuralClassifier();
    const feats = { sender: 'ops@vendor.example.test', subject: 'Invoice', hasPdf: true, dept: 'company', phi: false };
    for (let i = 0; i < 5; i += 1) {
      clf.train(
        extractStructuralFeatures(feats),
        { tags: ['company'], action: 'archive' },
      );
    }

    const throwingRouter = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: clf,
      decisionModel: {
        pinnedModel: 'openai/gpt-4o-mini-2024-07-18',
        classify: async () => { throw new Error('PresidioUnavailable'); },
      },
      generativeModel: {
        ask: async () => { throw new Error('OpenRouterTimeout'); },
      },
      shadowMode: true,
    });

    const isolated = await throwingRouter.route({
      mailId: 'mail-isolated',
      budget: 'study',
      ...feats,
      workspaceTags: ['company'],
      encodeInput: { parties: [], fields: { subject: 'Invoice', body: 'Routine invoice.' } },
    });
    expect(isolated.chosenTier).toBe('ml');
    expect(isolated.trace.find((t) => t.tier === 'decision_model')?.skipped_reason).toBe('error');
    expect(isolated.trace.find((t) => t.tier === 'generative_llm')?.skipped_reason).toBe('error');

    const malformedCostRouter = new SmartRouter({
      rules: { evaluateMail: () => emptyRuleEval() },
      classifier: new StructuralClassifier(),
      decisionModel: {
        pinnedModel: 'openai/gpt-4o-mini-2024-07-18',
        classify: async () => ({
          ok: false as const,
          reason: 'malformed_answer' as const,
          latencyMs: 42,
          promptTokens: 90,
          completionTokens: 15,
          costMicros: 750,
        }),
      },
      shadowMode: true,
    });
    const malformedRes = await malformedCostRouter.route({
      mailId: 'mail-malformed-cost',
      budget: 'ordinary',
      ...feats,
      workspaceTags: ['company'],
      encodeInput: { parties: [], fields: { subject: 'Invoice', body: 'Routine invoice.' } },
    });
    expect(malformedRes.trace.find((t) => t.tier === 'decision_model')?.cost_micros).toBe(750);
  });
});
