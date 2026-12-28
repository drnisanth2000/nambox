// V2-03, V2-12, V2-15, V2-16: 4-Tier Smart Router.
//   Tier 1: RulesService              (engine: 'rule',    attempt_seq: 1, confidence: null, model: null)
//   Tier 2: StructuralClassifier      (engine: 'learned', attempt_seq: 1, confidence: 0..1, model: null)
//   Tier 3: DecisionModelClient (ZDR) (engine: 'llm',     attempt_seq: 2, confidence: null, model: 'decision/<pinned>')
//   Tier 4: AiAsker Generative LLM    (engine: 'llm',     attempt_seq: 3, confidence: null, model: '<gen_model>')
//
// Invariants:
//   - Fast path (Tiers 1 & 2) runs locally in <1ms with zero network calls.
//   - Outside shadow mode, short-circuits at Tier 1 rule match, Tier 2 confidence >= mlThreshold,
//     or Tier 3 confidence >= dmThreshold.
//   - During the 1,000-mail 3-way Study window (`shadowMode: true`), logs shadow decisions without
//     skipping downstream engines.
//   - Never auto-approves, sends, deletes, pays, or posts; never runs in the approval request path.
//   - Zero PHI telemetry: `telemetryEvents` is always empty when `phi === true`.
import type { BudgetName, MailChoice } from '../../../web/src/api/contract.js';
import type { AskResult, DecodedSuggestion } from '../ai/ask/ask.js';
import { assertPinnedModelVersion, type DecisionClassifyResult } from '../ai/decision/client.js';
import type { EncodeInput } from '../ai/encode/encoder.js';
import type { GenericCaseQuestion } from '../ai/patient/types.js';
import type { WorkspaceContextCard } from '../context/cards.js';
import { uuidv7 } from '../db/canonical.js';
import {
  shouldBreakOutDestructiveAction,
  type CompositeAttachmentLike,
  type CompositeMailCategory,
} from '../guards/compositeFingerprint.js';
import {
  extractStructuralFeatures,
  type StructuralClassifier,
  type StructuralFeatures,
} from '../ml/index.js';
import type { EvaluationResult, MailInput } from '../rules/types.js';

export type RouterTierName = 'rule' | 'ml' | 'decision_model' | 'generative_llm' | 'none';

export const DEFAULT_ML_THRESHOLD = 0.85;
export const DEFAULT_DM_THRESHOLD = 0.85;
export const MIN_THRESHOLD = 0.60;
export const MAX_THRESHOLD = 0.98;
export const DRIFT_STEP_UP = 0.03;
export const DRIFT_OVERRIDE_RATE_TRIGGER = 0.10;
export const DRIFT_CONSECUTIVE_TRIGGER = 2;

export interface RouterCalibrationObservation {
  tier: 'ml' | 'dm';
  confidence: number;
  matched: boolean;
}

export interface RouterStatusSnapshot {
  shadow_mode: boolean;
  ml_threshold: number;
  dm_threshold: number;
  zdr_enforced: true;
  pinned_decision_model: string;
  pinned_generative_model: string;
  ml_override_count: number;
  dm_override_count: number;
  ml_consecutive_overrides: number;
  dm_consecutive_overrides: number;
  drift_alert: boolean;
  last_drift_tighten_at: string | null;
}

export interface RouterTelemetryEvent {
  event_id: string;
  attempt_seq: 1 | 2 | 3;
  engine: 'rule' | 'learned' | 'llm';
  outcome: 'resolved' | 'abstained' | 'no_match';
  /** CHECK (engine = 'learned' OR confidence IS NULL). */
  confidence: number | null;
  /** CHECK (engine = 'llm' OR (model IS NULL AND prompt_tokens IS NULL AND completion_tokens IS NULL)). */
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_micros: number;
  phi: false;
}

export interface TierTraceEntry {
  tier: Exclude<RouterTierName, 'none'>;
  ran: boolean;
  skipped_reason?: 'short_circuited' | 'unconfigured' | 'phi_blocked' | 'budget_refused' | 'leak_blocked' | 'error';
  matched: boolean;
  would_short_circuit: boolean;
  confidence: number | null;
  latency_ms: number;
  choice: MailChoice | null;
  cost_micros: number;
}

export interface SmartRouterInput {
  mailId: string;
  phi: boolean;
  budget: BudgetName;
  sender: string;
  recipient?: string;
  subject: string;
  bodyText?: string;
  hasPdf?: boolean;
  attachments?: ReadonlyArray<CompositeAttachmentLike | string>;
  attachmentExts?: readonly string[];
  listId?: string | null;
  listUnsubscribe?: boolean;
  mailCategory?: CompositeMailCategory;
  dept?: string | null;
  workspaceTags: readonly string[];
  encodeInput?: EncodeInput;
  genericCaseQuestion?: GenericCaseQuestion;
  phiLeakContext?: { names: readonly string[]; addresses: readonly string[] };
  contextCards?: readonly Pick<WorkspaceContextCard, 'workspace_key' | 'title' | 'summary' | 'pinned_facts'>[];
  /** Override router's default shadowMode for this specific call. */
  shadowMode?: boolean;
}

export interface SmartRouterResult {
  chosenTier: RouterTierName;
  proposal: MailChoice | null;
  confidence: number | null;
  totalLatencyMs: number;
  fastPathMs: number;
  shortCircuited: boolean;
  shadowMode: boolean;
  thresholdState: RouterStatusSnapshot;
  trace: TierTraceEntry[];
  /** Empty whenever phi === true (STATUS.md). */
  telemetryEvents: RouterTelemetryEvent[];
  /** Optional raw Decision Model / Generative LLM details for 3-way study enrollment. */
  shadowDetails: {
    decisionResult: DecisionClassifyResult | null;
    generativeResult: AskResult | null;
  };
}

export interface RulesEvaluator {
  evaluateMail(mail: MailInput): Promise<EvaluationResult> | EvaluationResult;
}

export interface DecisionRunner {
  pinnedModel: string;
  classify(input: {
    mailId: string;
    budget: BudgetName;
    phi: boolean;
    workspaceTags: readonly string[];
    encodeInput?: EncodeInput;
    genericCaseQuestion?: GenericCaseQuestion;
    phiLeakContext?: { names: readonly string[]; addresses: readonly string[] };
    contextCards?: readonly Pick<WorkspaceContextCard, 'workspace_key' | 'title' | 'summary' | 'pinned_facts'>[];
    zeroDataRetention?: boolean;
  }): Promise<DecisionClassifyResult>;
}

export interface GenerativeRunner {
  ask(input: {
    mailId: string;
    model: string;
    budget: BudgetName;
    phi: boolean;
    zeroDataRetention: boolean;
    encodeInput: EncodeInput;
    promptConfig: { workspaceTags: readonly string[]; generalRules: readonly string[] };
  }): Promise<AskResult>;
}

export interface SmartRouterOptions {
  rules: RulesEvaluator;
  classifier: StructuralClassifier;
  decisionModel?: DecisionRunner | undefined;
  generativeModel?: GenerativeRunner | undefined;
  generativeModelId?: string;
  pinnedDecisionModelId?: string;
  shadowMode?: boolean;
  mlThreshold?: number;
  dmThreshold?: number;
  now?: () => Date;
  onDriftTighten?: (event: {
    tier: 'ml' | 'dm';
    oldThreshold: number;
    newThreshold: number;
    reason: 'consecutive_overrides' | 'override_rate';
    at: string;
  }) => void | Promise<void>;
}

function clampThreshold(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_ML_THRESHOLD;
  return Math.round(Math.min(MAX_THRESHOLD, Math.max(MIN_THRESHOLD, n)) * 1000) / 1000;
}

function suggestionToChoice(s: DecodedSuggestion): MailChoice {
  const action = s.action === 'keep' || s.action === 'archive' || s.action === 'reply' || s.action === 'trash'
    ? s.action
    : null;
  return { tags: [...s.knownTags].sort(), action };
}

function elapsedMs(start: number): number {
  return Math.max(0, Math.round((performance.now() - start) * 1000) / 1000);
}

/**
 * Pure empirical threshold calibration helper: returns the lowest threshold in [min, max]
 * (step 0.01) achieving at least `targetPrecision` over `minSamples` completed observations.
 */
export function calibrateThreshold(
  observations: readonly RouterCalibrationObservation[],
  tier: 'ml' | 'dm',
  currentThreshold: number,
  opts: { targetPrecision?: number; minSamples?: number } = {},
): number {
  const targetPrecision = opts.targetPrecision ?? 0.95;
  const minSamples = opts.minSamples ?? 20;
  const relevant = observations.filter(
    (o) => o.tier === tier && Number.isFinite(o.confidence) && o.confidence >= 0 && o.confidence <= 1,
  );
  if (relevant.length < minSamples) return clampThreshold(currentThreshold);

  for (let step = Math.round(MIN_THRESHOLD * 100); step <= Math.round(MAX_THRESHOLD * 100); step += 1) {
    const candidate = step / 100;
    const accepted = relevant.filter((o) => o.confidence >= candidate);
    if (accepted.length < Math.min(minSamples, Math.max(5, Math.floor(relevant.length * 0.2)))) continue;
    const hits = accepted.filter((o) => o.matched).length;
    if (hits / accepted.length >= targetPrecision) {
      return clampThreshold(candidate);
    }
  }
  return MAX_THRESHOLD;
}

export class SmartRouter {
  private shadowMode: boolean;
  private mlThreshold: number;
  private dmThreshold: number;
  private readonly now: () => Date;
  private readonly generativeModelId: string;
  private readonly fallbackDecisionModelId: string;

  private mlTotal = 0;
  private mlOverrides = 0;
  private mlConsecutiveOverrides = 0;
  private dmTotal = 0;
  private dmOverrides = 0;
  private dmConsecutiveOverrides = 0;
  private lastDriftTightenAt: string | null = null;
  private driftAlert = false;

  constructor(private readonly o: SmartRouterOptions) {
    this.shadowMode = o.shadowMode ?? true;
    this.mlThreshold = clampThreshold(o.mlThreshold ?? DEFAULT_ML_THRESHOLD);
    this.dmThreshold = clampThreshold(o.dmThreshold ?? DEFAULT_DM_THRESHOLD);
    this.now = o.now ?? (() => new Date());
    this.generativeModelId = o.generativeModelId ?? 'openrouter/unconfigured';
    const rawDecisionId = o.pinnedDecisionModelId?.trim();
    if (rawDecisionId && rawDecisionId !== 'decision/unconfigured') {
      this.fallbackDecisionModelId = assertPinnedModelVersion(rawDecisionId);
    } else {
      this.fallbackDecisionModelId = o.decisionModel?.pinnedModel ?? 'decision/unconfigured';
    }
  }

  getStatus(): RouterStatusSnapshot {
    return {
      shadow_mode: this.shadowMode,
      ml_threshold: this.mlThreshold,
      dm_threshold: this.dmThreshold,
      zdr_enforced: true,
      pinned_decision_model: this.o.decisionModel?.pinnedModel ?? this.fallbackDecisionModelId,
      pinned_generative_model: this.generativeModelId,
      ml_override_count: this.mlOverrides,
      dm_override_count: this.dmOverrides,
      ml_consecutive_overrides: this.mlConsecutiveOverrides,
      dm_consecutive_overrides: this.dmConsecutiveOverrides,
      drift_alert: this.driftAlert,
      last_drift_tighten_at: this.lastDriftTightenAt,
    };
  }

  setShadowMode(enabled: boolean): void {
    this.shadowMode = enabled;
  }

  /** Updates thresholds empirically from completed non-null study observations. */
  calibrateFromObservations(
    observations: readonly RouterCalibrationObservation[],
    opts?: { targetPrecision?: number; minSamples?: number },
  ): RouterStatusSnapshot {
    this.mlThreshold = calibrateThreshold(observations, 'ml', this.mlThreshold, opts);
    this.dmThreshold = calibrateThreshold(observations, 'dm', this.dmThreshold, opts);
    return this.getStatus();
  }

  /**
   * Records an owner decision outcome for Tier 2 (ML) or Tier 3 (Decision Model).
   * Automatically tightens the tier's confidence threshold upward when drift/overrides spike,
   * and resets that tier's rolling window after tightening to avoid a permanent monotonic ratchet.
   */
  async recordOutcome(tier: 'ml' | 'dm', matched: boolean): Promise<{ tightened: boolean; newThreshold: number }> {
    const isMl = tier === 'ml';
    if (isMl) this.mlTotal += 1;
    else this.dmTotal += 1;

    if (matched) {
      if (isMl) this.mlConsecutiveOverrides = 0;
      else this.dmConsecutiveOverrides = 0;
      return {
        tightened: false,
        newThreshold: isMl ? this.mlThreshold : this.dmThreshold,
      };
    }

    if (isMl) {
      this.mlOverrides += 1;
      this.mlConsecutiveOverrides += 1;
    } else {
      this.dmOverrides += 1;
      this.dmConsecutiveOverrides += 1;
    }

    const total = isMl ? this.mlTotal : this.dmTotal;
    const overrides = isMl ? this.mlOverrides : this.dmOverrides;
    const consecutive = isMl ? this.mlConsecutiveOverrides : this.dmConsecutiveOverrides;
    const overrideRate = total > 0 ? overrides / total : 0;

    let reason: 'consecutive_overrides' | 'override_rate' | null = null;
    if (consecutive >= DRIFT_CONSECUTIVE_TRIGGER) reason = 'consecutive_overrides';
    else if (total >= 10 && overrideRate > DRIFT_OVERRIDE_RATE_TRIGGER) reason = 'override_rate';

    if (reason === null) {
      return {
        tightened: false,
        newThreshold: isMl ? this.mlThreshold : this.dmThreshold,
      };
    }

    const oldThreshold = isMl ? this.mlThreshold : this.dmThreshold;
    const newThreshold = clampThreshold(oldThreshold + DRIFT_STEP_UP);
    // Reset the rolling window counters after tightening so a single burst does not ratchet forever.
    if (isMl) {
      this.mlThreshold = newThreshold;
      this.mlConsecutiveOverrides = 0;
      this.mlTotal = 0;
      this.mlOverrides = 0;
    } else {
      this.dmThreshold = newThreshold;
      this.dmConsecutiveOverrides = 0;
      this.dmTotal = 0;
      this.dmOverrides = 0;
    }

    const tightened = newThreshold > oldThreshold;
    const at = this.now().toISOString();
    if (tightened) {
      this.driftAlert = true;
      this.lastDriftTightenAt = at;
      await this.o.onDriftTighten?.({ tier, oldThreshold, newThreshold, reason, at });
    }
    return { tightened, newThreshold };
  }

  /**
   * Routes a mail through Tiers 1 -> 2 -> 3 -> 4.
   * NEVER auto-approves or executes side effects — returns a proposal + structured routing trace.
   */
  async route(input: SmartRouterInput): Promise<SmartRouterResult> {
    const startTotal = performance.now();
    const isPhi = input.phi === true;
    const shadowMode = input.shadowMode ?? this.shadowMode;
    const trace: TierTraceEntry[] = [];
    const telemetryEvents: RouterTelemetryEvent[] = [];

    let chosenTier: RouterTierName = 'none';
    let proposal: MailChoice | null = null;
    let chosenConfidence: number | null = null;
    let shortCircuited = false;
    let decisionResult: DecisionClassifyResult | null = null;
    let generativeResult: AskResult | null = null;

    // --- Tier 1: Deterministic Rules (<1ms) ---
    const t1Start = performance.now();
    const compositeAttachmentExts = [
      ...(input.attachmentExts ?? []),
      ...(input.hasPdf ? ['pdf'] : []),
    ];
    const mailInput: MailInput = {
      mail_id: input.mailId,
      sender: input.sender,
      subject: input.subject,
      ...(input.recipient !== undefined ? { recipient: input.recipient } : {}),
      ...(input.bodyText !== undefined ? { body_text: input.bodyText } : {}),
      ...(input.listId !== undefined ? { list_id: input.listId } : {}),
      ...(input.listUnsubscribe !== undefined ? { list_unsubscribe: input.listUnsubscribe } : {}),
      ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      ...(compositeAttachmentExts.length > 0 ? { attachment_exts: compositeAttachmentExts, has_attachment: true } : {}),
      ...(input.mailCategory !== undefined ? { mail_category: input.mailCategory } : {}),
    };
    const ruleEval = await this.o.rules.evaluateMail(mailInput);
    const t1Latency = elapsedMs(t1Start);
    const t1Breakout = shouldBreakOutDestructiveAction(mailInput, ruleEval.choice.action);
    const safeRuleChoice: MailChoice = t1Breakout.breakout
      ? { tags: ruleEval.choice.tags, action: null }
      : ruleEval.choice;
    const t1Matched = (ruleEval.tags_authority === 'owner' || ruleEval.action_authority === 'owner')
      && (safeRuleChoice.tags.length > 0 || safeRuleChoice.action !== null);

    trace.push({
      tier: 'rule',
      ran: true,
      matched: t1Matched,
      would_short_circuit: t1Matched,
      confidence: null,
      latency_ms: t1Latency,
      choice: t1Matched ? safeRuleChoice : null,
      cost_micros: 0,
    });
    if (!isPhi) {
      telemetryEvents.push({
        event_id: uuidv7(),
        attempt_seq: 1,
        engine: 'rule',
        outcome: t1Matched ? 'resolved' : 'no_match',
        confidence: null,
        model: null,
        prompt_tokens: null,
        completion_tokens: null,
        cost_micros: 0,
        phi: false,
      });
    }

    if (t1Matched && chosenTier === 'none') {
      chosenTier = 'rule';
      proposal = safeRuleChoice;
      chosenConfidence = 1;
    }

    const t1CanShortCircuit = t1Matched && !shadowMode;
    if (t1CanShortCircuit) {
      shortCircuited = true;
    }

    // --- Tier 2: Structural-Only Local ML (<1ms) ---
    const t2Start = performance.now();
    let t2Latency = 0;
    if (!t1CanShortCircuit) {
      const features: StructuralFeatures = extractStructuralFeatures({
        sender: input.sender,
        subject: input.subject,
        hasPdf: input.hasPdf ?? false,
        dept: input.dept ?? null,
        phi: isPhi,
      });
      const pred = this.o.classifier.predict(features);
      t2Latency = elapsedMs(t2Start);
      const canonicalTagMap = new Map(input.workspaceTags.map((t) => [t.trim().toLowerCase(), t]));
      const rawPredChoice: MailChoice | null = pred
        ? {
            tags: pred.choice.tags.map((t) => canonicalTagMap.get(t.trim().toLowerCase()) ?? t).sort(),
            action: pred.choice.action,
          }
        : null;
      const t2Breakout = rawPredChoice
        ? shouldBreakOutDestructiveAction(mailInput, rawPredChoice.action)
        : { breakout: false };
      const predChoice: MailChoice | null = rawPredChoice
        ? (t2Breakout.breakout ? { tags: rawPredChoice.tags, action: null } : rawPredChoice)
        : null;
      const t2MeetsThreshold = pred !== null && !t2Breakout.breakout && pred.confidence >= this.mlThreshold;

      trace.push({
        tier: 'ml',
        ran: true,
        matched: pred !== null,
        would_short_circuit: t2MeetsThreshold,
        confidence: pred?.confidence ?? null,
        latency_ms: t2Latency,
        choice: predChoice,
        cost_micros: 0,
      });
      if (!isPhi) {
        telemetryEvents.push({
          event_id: uuidv7(),
          attempt_seq: 1,
          engine: 'learned',
          outcome: pred ? 'resolved' : 'no_match',
          confidence: pred?.confidence ?? null,
          model: null,
          prompt_tokens: null,
          completion_tokens: null,
          cost_micros: 0,
          phi: false,
        });
      }

      if (t2MeetsThreshold && chosenTier === 'none') {
        chosenTier = 'ml';
        proposal = predChoice;
        chosenConfidence = pred.confidence;
      }
      if (t2MeetsThreshold && !shadowMode) {
        shortCircuited = true;
      }
    } else {
      trace.push({
        tier: 'ml',
        ran: false,
        skipped_reason: 'short_circuited',
        matched: false,
        would_short_circuit: false,
        confidence: null,
        latency_ms: 0,
        choice: null,
        cost_micros: 0,
      });
    }

    const fastPathMs = Math.round((t1Latency + t2Latency) * 1000) / 1000;

    // --- Tier 3: ZDR Hosted Decision Model (attempt_seq: 2) ---
    if (!shortCircuited && this.o.decisionModel) {
      const t3Start = performance.now();
      let dmRes: DecisionClassifyResult;
      try {
        dmRes = await this.o.decisionModel.classify({
          mailId: input.mailId,
          budget: input.budget,
          phi: isPhi,
          workspaceTags: input.workspaceTags,
          ...(input.encodeInput ? { encodeInput: input.encodeInput } : {}),
          ...(input.genericCaseQuestion ? { genericCaseQuestion: input.genericCaseQuestion } : {}),
          ...(input.phiLeakContext ? { phiLeakContext: input.phiLeakContext } : {}),
          ...(input.contextCards ? { contextCards: input.contextCards } : {}),
          zeroDataRetention: true,
        });
      } catch (err) {
        dmRes = {
          ok: false,
          reason: 'transport_error',
          detail: err instanceof Error ? err.name : 'DecisionRunnerError',
          latencyMs: elapsedMs(t3Start),
        };
      }
      decisionResult = dmRes;

      if (dmRes.ok) {
        const dmChoice: MailChoice = {
          tags: [...dmRes.answer.workspace_tags].sort(),
          action: dmRes.answer.action,
        };
        const dmHasChoice = dmChoice.tags.length > 0 || dmChoice.action !== null;
        const dmMeets = dmHasChoice && dmRes.answer.confidence >= this.dmThreshold;
        trace.push({
          tier: 'decision_model',
          ran: true,
          matched: dmHasChoice,
          would_short_circuit: dmMeets,
          confidence: dmRes.answer.confidence,
          latency_ms: dmRes.latencyMs,
          choice: dmChoice,
          cost_micros: dmRes.costMicros,
        });
        if (!isPhi && dmRes.telemetryEvent) {
          telemetryEvents.push({
            event_id: dmRes.telemetryEvent.event_id,
            attempt_seq: 2,
            engine: 'llm',
            outcome: dmRes.telemetryEvent.outcome,
            confidence: null,
            model: dmRes.telemetryEvent.model,
            prompt_tokens: dmRes.telemetryEvent.prompt_tokens,
            completion_tokens: dmRes.telemetryEvent.completion_tokens,
            cost_micros: dmRes.telemetryEvent.cost_micros,
            phi: false,
          });
        }
        if (dmMeets && chosenTier === 'none') {
          chosenTier = 'decision_model';
          proposal = dmChoice;
          chosenConfidence = dmRes.answer.confidence;
        }
        if (dmMeets && !shadowMode) {
          shortCircuited = true;
        }
      } else {
        const skippedReason =
          dmRes.reason === 'phi_blocked' ? 'phi_blocked'
            : dmRes.reason === 'budget_refused' ? 'budget_refused'
              : dmRes.reason === 'leak_blocked' ? 'leak_blocked'
                : 'error';
        const dmFailCostMicros =
          (dmRes.reason === 'malformed_answer' || dmRes.reason === 'transport_error')
          && typeof dmRes.costMicros === 'number'
          && Number.isFinite(dmRes.costMicros)
          && dmRes.costMicros >= 0
            ? Math.floor(dmRes.costMicros)
            : 0;
        trace.push({
          tier: 'decision_model',
          ran: true,
          skipped_reason: skippedReason,
          matched: false,
          would_short_circuit: false,
          confidence: null,
          latency_ms: dmRes.latencyMs,
          choice: null,
          cost_micros: dmFailCostMicros,
        });
      }
    } else {
      trace.push({
        tier: 'decision_model',
        ran: false,
        skipped_reason: shortCircuited ? 'short_circuited' : 'unconfigured',
        matched: false,
        would_short_circuit: false,
        confidence: null,
        latency_ms: 0,
        choice: null,
        cost_micros: 0,
      });
    }

    // --- Tier 4: Generative LLM via AiAsker (attempt_seq: 3) ---
    if (!shortCircuited && this.o.generativeModel && !isPhi && input.encodeInput) {
      const t4Start = performance.now();
      let askRes: AskResult | null = null;
      let askThrown = false;
      try {
        askRes = await this.o.generativeModel.ask({
          mailId: input.mailId,
          model: this.generativeModelId,
          budget: input.budget,
          phi: false,
          zeroDataRetention: true,
          encodeInput: input.encodeInput,
          promptConfig: {
            workspaceTags: input.workspaceTags,
            generalRules: [],
          },
        });
      } catch {
        askThrown = true;
      }
      const t4Latency = elapsedMs(t4Start);
      generativeResult = askRes;

      if (askThrown || !askRes) {
        trace.push({
          tier: 'generative_llm',
          ran: true,
          skipped_reason: 'error',
          matched: false,
          would_short_circuit: false,
          confidence: null,
          latency_ms: t4Latency,
          choice: null,
          cost_micros: 0,
        });
      } else if (askRes.ok) {
        const genChoice = suggestionToChoice(askRes.suggestion);
        const usage = askRes.suggestion.usage;
        const promptTokens = typeof usage?.promptTokens === 'number' && Number.isFinite(usage.promptTokens) && usage.promptTokens >= 0
          ? Math.floor(usage.promptTokens)
          : 0;
        const completionTokens = typeof usage?.completionTokens === 'number' && Number.isFinite(usage.completionTokens) && usage.completionTokens >= 0
          ? Math.floor(usage.completionTokens)
          : 0;
        const costMicros = typeof usage?.costMicros === 'number' && Number.isFinite(usage.costMicros) && usage.costMicros >= 0
          ? Math.floor(usage.costMicros)
          : 0;

        trace.push({
          tier: 'generative_llm',
          ran: true,
          matched: genChoice.tags.length > 0 || genChoice.action !== null,
          would_short_circuit: false,
          confidence: null,
          latency_ms: t4Latency,
          choice: genChoice,
          cost_micros: costMicros,
        });
        telemetryEvents.push({
          event_id: uuidv7(),
          attempt_seq: 3,
          engine: 'llm',
          outcome: genChoice.tags.length > 0 || genChoice.action !== null ? 'resolved' : 'abstained',
          confidence: null,
          model: this.generativeModelId,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          cost_micros: costMicros,
          phi: false,
        });
        if (chosenTier === 'none') {
          chosenTier = 'generative_llm';
          proposal = genChoice;
          chosenConfidence = null;
        }
      } else {
        const skippedReason =
          askRes.reason === 'budget_refused' ? 'budget_refused'
            : askRes.reason === 'leak_blocked' ? 'leak_blocked'
              : 'error';
        trace.push({
          tier: 'generative_llm',
          ran: true,
          skipped_reason: skippedReason,
          matched: false,
          would_short_circuit: false,
          confidence: null,
          latency_ms: t4Latency,
          choice: null,
          cost_micros: 0,
        });
      }
    } else {
      trace.push({
        tier: 'generative_llm',
        ran: false,
        skipped_reason: shortCircuited ? 'short_circuited' : (isPhi ? 'phi_blocked' : 'unconfigured'),
        matched: false,
        would_short_circuit: false,
        confidence: null,
        latency_ms: 0,
        choice: null,
        cost_micros: 0,
      });
    }

    return {
      chosenTier,
      proposal,
      confidence: chosenConfidence,
      totalLatencyMs: elapsedMs(startTotal),
      fastPathMs,
      shortCircuited,
      shadowMode,
      thresholdState: this.getStatus(),
      trace,
      telemetryEvents,
      shadowDetails: {
        decisionResult,
        generativeResult,
      },
    };
  }
}
