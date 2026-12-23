// V2-04, V2-15, STATUS.md (round 128 amendment): 3-Way Blind Shadow Study engine.
// Stores entries on canonical `study_entry` records (zero DB schema migration).
// - CSPRNG crypto.randomInt permutation assigns neutral labels: Option A, Option B, Option C.
// - Random 1-in-10 `blind_all: true` hides ALL 3 proposals until owner decides.
// - `phi = true` records are strictly excluded from enrollment & telemetry.
// - Three-state nullable per-engine outcomes (`boolean | null`); paused/declined/unsent/errored/
//   leak-blocked hosted calls ALWAYS record `null` (never coerced to `false`) + protocol deviations.
// - telemetry.owner_decisions written ONLY for non-null completed engine events.
// - getStudyScorecard() strictly excludes rows with any `null` from the complete 8-subset denominator.
import { randomInt as cryptoRandomInt } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { MailChoice } from '../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  STUDY_ENTRY_KIND,
  STUDY_MAX_MAILS,
  validateAndNormalizeChoice,
} from './study.js';

function sameChoiceIgnoreCase(a: MailChoice, b: MailChoice): boolean {
  if (a.action !== b.action) return false;
  const aTags = [...new Set(a.tags.map((t) => t.trim().toLowerCase()))].sort();
  const bTags = [...new Set(b.tags.map((t) => t.trim().toLowerCase()))].sort();
  return aTags.length === bTags.length && aTags.every((t, i) => t === bTags[i]);
}

export type ThreeWayEngineKey = 'generative_llm' | 'decision_model' | 'local_ml_rules';
export type OptionLabel = 'Option A' | 'Option B' | 'Option C';
export type ThreeWayEngineStatus =
  | 'completed'
  | 'paused'
  | 'declined'
  | 'unsent'
  | 'error'
  | 'leak_blocked';
export type ThreeWayDeviationReason =
  | 'budget_declined'
  | 'budget_paused'
  | 'study_window_ended'
  | 'leak_blocked'
  | 'engine_error';

export const THREE_WAY_ENGINES: readonly ThreeWayEngineKey[] = [
  'generative_llm',
  'decision_model',
  'local_ml_rules',
] as const;

export const OPTION_LABELS: readonly OptionLabel[] = [
  'Option A',
  'Option B',
  'Option C',
] as const;

export const MAX_HOSTED_STUDY_CALLS_PER_MAIL = 2;
export const DEFAULT_MONTHLY_STUDY_CAP_USD = 50;

const STUDY_WINDOW_MONTHS = 6;
const SYSTEM = { id: null, kind: 'system' } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** CSPRNG integer in [0, max). */
export type RandomIntFn = (max: number) => number;

function defaultRandomInt(max: number): number {
  return cryptoRandomInt(0, max);
}

/** Fisher-Yates permutation using CSPRNG `crypto.randomInt`. */
export function permuteOptionLabels(rngInt: RandomIntFn = defaultRandomInt): Record<OptionLabel, ThreeWayEngineKey> {
  const arr: ThreeWayEngineKey[] = [...THREE_WAY_ENGINES];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = rngInt(i + 1);
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return {
    'Option A': arr[0]!,
    'Option B': arr[1]!,
    'Option C': arr[2]!,
  };
}

export interface ThreeWayEngineInput {
  status: ThreeWayEngineStatus;
  choice: MailChoice | null;
  latencyMs: number;
  costMicros: number;
  model?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  /** Only valid for local_ml_rules when emitted as engine='learned'. */
  confidence?: number | null;
  deviationReason?: ThreeWayDeviationReason | null;
}

export interface EnrollThreeWayInput {
  mailId: string;
  phi: boolean;
  arrivedAt: Date;
  shapeId?: string;
  novelShape?: boolean;
  /** Explicit count of hosted calls attempted for this mail (capped at 2). */
  hostedCallCount?: number;
  engines: Record<ThreeWayEngineKey, ThreeWayEngineInput>;
}

export interface ThreeWayDeviationRecord {
  engine: ThreeWayEngineKey;
  status: Exclude<ThreeWayEngineStatus, 'completed'>;
  reason: ThreeWayDeviationReason;
  recorded_at: string;
}

export interface ThreeWayOptionCard {
  label: OptionLabel;
  /** Hidden (null) before owner decision so blinding holds. */
  engine: ThreeWayEngineKey | null;
  status: ThreeWayEngineStatus | 'unavailable';
  choice: MailChoice | null;
  /** Nullable three-state match outcome; revealed after decision only. */
  matched: boolean | null;
  /** Revealed after decision only. */
  latency_ms: number | null;
  /** Revealed after decision only. */
  cost_micros: number | null;
}

export interface ThreeWayOutcomes {
  generative_llm_matched: boolean | null;
  decision_model_matched: boolean | null;
  local_ml_rules_matched: boolean | null;
}

export interface ThreeWayStudyCard {
  mail_id: string;
  in_study: boolean;
  study_mode: 'three_way';
  blind_all: boolean;
  decided: boolean;
  /** Null when not in study OR when blind_all && !decided. */
  options: [ThreeWayOptionCard, ThreeWayOptionCard, ThreeWayOptionCard] | null;
  /** Null until decided. */
  outcomes: ThreeWayOutcomes | null;
  /** Revealed after decision (null before decision). */
  option_map: Record<OptionLabel, ThreeWayEngineKey> | null;
  chosen_option: OptionLabel | 'edited' | 'custom' | null;
  protocol_deviations: ThreeWayDeviationRecord[];
}

export interface EngineScorecardSummary {
  matched: number;
  missed: number;
  skipped: number;
  /** matched / (matched + missed), excluding null/skipped. Null when denominator is 0. */
  match_rate: number | null;
  median_latency_ms: number | null;
  total_cost_micros: number;
}

export interface EightSubsetMatrix {
  all_three: number;       // T T T
  gen_and_decision: number;// T T F
  gen_and_ml: number;      // T F T
  decision_and_ml: number; // F T T
  only_gen: number;        // T F F
  only_decision: number;   // F T F
  only_ml: number;         // F F T
  none: number;            // F F F
}

export interface ThreeWayScorecard {
  total_enrolled: number;
  total_decided: number;
  complete_three_engine_rows: number;
  incomplete_rows: number;
  per_engine: Record<ThreeWayEngineKey, EngineScorecardSummary>;
  eight_subset_matrix: EightSubsetMatrix;
  complete_denominator: number;
  total_cost_micros: number;
  protocol_deviation_count: number;
  denominator_note: string;
}

interface StoredEngineData {
  status: ThreeWayEngineStatus;
  choice: MailChoice | null;
  latency_ms: number;
  cost_micros: number;
  model: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  confidence: number | null;
  event_id: string | null;
}

interface ThreeWayEntryFields {
  study_mode: 'three_way';
  schema_version: 2;
  mail_id: string;
  blind_all: boolean;
  option_map: Record<OptionLabel, ThreeWayEngineKey>;
  engines: Record<ThreeWayEngineKey, StoredEngineData>;
  hosted_calls_count?: number;
  arrived_at: string;
  decided_at: string | null;
  chosen_option: OptionLabel | 'edited' | 'custom' | null;
  chosen_choice?: MailChoice;
  generative_llm_matched: boolean | null;
  decision_model_matched: boolean | null;
  local_ml_rules_matched: boolean | null;
  protocol_deviations: ThreeWayDeviationRecord[];
}

interface EntryRow {
  record_id: string;
  version_id: string;
  fields: ThreeWayEntryFields;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  value?: ThreeWayStudyCard;
  error?: StoredError;
}

export interface ThreeWayStudyServiceOptions {
  sql: Sql;
  tenantId: string;
  studyStart: Date;
  maxMails?: number;
  /** Separate monthly study budget cap in USD (defaults to $50/month, V2-04). */
  monthlyStudyCapUsd?: number;
  randomInt?: RandomIntFn;
  seedVersion?: number;
  now?: () => Date;
  onProtocolDeviation?: (deviation: ThreeWayDeviationRecord & { mail_id: string }) => void | Promise<void>;
}

function addMonthsUtc(base: Date, months: number): Date {
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth() + months;
  const targetYear = year + Math.floor(month / 12);
  const targetMonth = ((month % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(base.getUTCDate(), lastDay);
  return new Date(Date.UTC(
    targetYear,
    targetMonth,
    day,
    base.getUTCHours(),
    base.getUTCMinutes(),
    base.getUTCSeconds(),
    base.getUTCMilliseconds(),
  ));
}

function defaultDeviationReason(status: Exclude<ThreeWayEngineStatus, 'completed'>): ThreeWayDeviationReason {
  switch (status) {
    case 'paused': return 'budget_paused';
    case 'declined': return 'budget_declined';
    case 'unsent': return 'study_window_ended';
    case 'leak_blocked': return 'leak_blocked';
    case 'error': return 'engine_error';
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round(((sorted[mid - 1]! + sorted[mid]!) / 2) * 100) / 100;
}

function toThreeWayCard(f: ThreeWayEntryFields): ThreeWayStudyCard {
  const decided = f.decided_at !== null;
  if (f.blind_all && !decided) {
    return {
      mail_id: f.mail_id,
      in_study: true,
      study_mode: 'three_way',
      blind_all: true,
      decided: false,
      options: null,
      outcomes: null,
      option_map: null,
      chosen_option: null,
      protocol_deviations: [],
    };
  }

  const matchedByEngine: Record<ThreeWayEngineKey, boolean | null> = {
    generative_llm: f.generative_llm_matched,
    decision_model: f.decision_model_matched,
    local_ml_rules: f.local_ml_rules_matched,
  };

  const options = OPTION_LABELS.map((label): ThreeWayOptionCard => {
    const engineKey = f.option_map[label];
    const engineData = f.engines[engineKey];
    const isComplete = engineData.status === 'completed' && engineData.choice !== null;
    return {
      label,
      engine: decided ? engineKey : null,
      status: !decided && !isComplete ? 'unavailable' : engineData.status,
      choice: engineData.choice,
      matched: decided ? matchedByEngine[engineKey] : null,
      latency_ms: decided ? engineData.latency_ms : null,
      cost_micros: decided ? engineData.cost_micros : null,
    };
  }) as [ThreeWayOptionCard, ThreeWayOptionCard, ThreeWayOptionCard];

  return {
    mail_id: f.mail_id,
    in_study: true,
    study_mode: 'three_way',
    blind_all: f.blind_all,
    decided,
    options,
    outcomes: decided
      ? {
          generative_llm_matched: f.generative_llm_matched,
          decision_model_matched: f.decision_model_matched,
          local_ml_rules_matched: f.local_ml_rules_matched,
        }
      : null,
    option_map: decided ? { ...f.option_map } : null,
    chosen_option: f.chosen_option,
    protocol_deviations: decided ? f.protocol_deviations : [],
  };
}

function excludedCard(mailId: string): ThreeWayStudyCard {
  return {
    mail_id: mailId,
    in_study: false,
    study_mode: 'three_way',
    blind_all: false,
    decided: false,
    options: null,
    outcomes: null,
    option_map: null,
    chosen_option: null,
    protocol_deviations: [],
  };
}

export class ThreeWayStudyService {
  private readonly maxMails: number;
  private readonly monthlyStudyCapMicros: number;
  private readonly studyStart: Date;
  private readonly studyEnd: Date;
  private readonly randomInt: RandomIntFn;
  private readonly seedVersion: number;
  private readonly now: () => Date;

  constructor(private readonly o: ThreeWayStudyServiceOptions) {
    if (!(o.studyStart instanceof Date) || Number.isNaN(o.studyStart.getTime())) {
      throw new RangeError('studyStart must be a valid Date');
    }
    const maxMails = o.maxMails ?? STUDY_MAX_MAILS;
    if (!Number.isInteger(maxMails) || maxMails < 1) {
      throw new RangeError('maxMails must be a positive integer');
    }
    const monthlyStudyCapUsd = o.monthlyStudyCapUsd ?? DEFAULT_MONTHLY_STUDY_CAP_USD;
    if (typeof monthlyStudyCapUsd !== 'number' || !Number.isFinite(monthlyStudyCapUsd) || monthlyStudyCapUsd <= 0) {
      throw new RangeError('monthlyStudyCapUsd must be a positive finite number');
    }
    this.maxMails = maxMails;
    this.monthlyStudyCapMicros = Math.round(monthlyStudyCapUsd * 1_000_000);
    this.studyStart = new Date(o.studyStart.getTime());
    this.studyEnd = addMonthsUtc(this.studyStart, STUDY_WINDOW_MONTHS);
    this.randomInt = o.randomInt ?? defaultRandomInt;
    this.seedVersion = o.seedVersion ?? 2;
    this.now = o.now ?? (() => new Date());
  }

  isWindowOpen(at: Date, enrolledCount: number): boolean {
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;
    return enrolledCount < this.maxMails
      && at.getTime() >= this.studyStart.getTime()
      && at.getTime() < this.studyEnd.getTime();
  }

  /**
   * Pre-dispatch study budget admission check (V2-04): verifies the study window,
   * the owner's monthly study decline flag, the per-mail 2-hosted-call cap, and the
   * separate $50/mo study spend ledger BEFORE any hosted call is sent.
   */
  async checkHostedCallAdmission(input: {
    arrivedAt: Date;
    estimatedCostMicros: number;
    hostedCallsAlreadyUsed?: number;
  }): Promise<{ allowed: true; remainingMicros: number } | { allowed: false; status: 'paused' | 'declined'; reason: ThreeWayDeviationReason }> {
    if (!(input.arrivedAt instanceof Date) || Number.isNaN(input.arrivedAt.getTime())) {
      throw new ApiError(422, 'invalid_params', 'arrivedAt must be a valid Date');
    }
    const alreadyUsed = input.hostedCallsAlreadyUsed ?? 0;
    if (alreadyUsed >= MAX_HOSTED_STUDY_CALLS_PER_MAIL) {
      return { allowed: false, status: 'paused', reason: 'budget_paused' };
    }
    const estCost = Math.max(0, Math.floor(input.estimatedCostMicros));
    const arrivedMonth = `${input.arrivedAt.getUTCFullYear()}-${String(input.arrivedAt.getUTCMonth() + 1).padStart(2, '0')}`;

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:study`}, 0))`;
      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM records WHERE kind = ${STUDY_ENTRY_KIND}`;
      if (!this.isWindowOpen(input.arrivedAt, countRow?.n ?? 0)) {
        return { allowed: false as const, status: 'paused' as const, reason: 'study_window_ended' as const };
      }
      const [budgetRow] = await tx<{ declined: string | null }[]>`
        SELECT v.fields->'study'->>'declined_until_month' AS declined
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'ai_budget_state'
        LIMIT 1`;
      if (budgetRow?.declined === arrivedMonth) {
        return { allowed: false as const, status: 'declined' as const, reason: 'budget_declined' as const };
      }
      const monthRows = await tx<{ fields: ThreeWayEntryFields }[]>`
        SELECT v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${STUDY_ENTRY_KIND}
          AND v.fields->>'study_mode' = 'three_way'
          AND left(v.fields->>'arrived_at', 7) = ${arrivedMonth}`;
      let monthSpentMicros = 0;
      for (const mr of monthRows) {
        for (const k of ['decision_model', 'generative_llm'] as const) {
          const c = mr.fields.engines?.[k]?.cost_micros;
          if (typeof c === 'number' && Number.isFinite(c) && c > 0) monthSpentMicros += Math.floor(c);
        }
      }
      if (monthSpentMicros + estCost > this.monthlyStudyCapMicros) {
        return { allowed: false as const, status: 'paused' as const, reason: 'budget_paused' as const };
      }
      return { allowed: true as const, remainingMicros: this.monthlyStudyCapMicros - monthSpentMicros };
    });
  }

  /**
   * Enrolls a non-PHI mail into the 3-way blinded study with CSPRNG Option A/B/C permutation
   * and 1-in-10 `blind_all` holdout. Excludes `phi === true` with zero records and zero telemetry.
   */
  async enrollThreeWayMail(input: EnrollThreeWayInput): Promise<ThreeWayStudyCard> {
    if (!(input.arrivedAt instanceof Date) || Number.isNaN(input.arrivedAt.getTime())) {
      throw new ApiError(422, 'invalid_params', 'arrivedAt must be a valid Date');
    }
    if (input.hostedCallCount !== undefined) {
      if (!Number.isInteger(input.hostedCallCount) || input.hostedCallCount < 0 || input.hostedCallCount > MAX_HOSTED_STUDY_CALLS_PER_MAIL) {
        throw new ApiError(
          422,
          'invalid_params',
          `Study hosted calls per mail cannot exceed ${MAX_HOSTED_STUDY_CALLS_PER_MAIL}`,
        );
      }
    }
    if (input.phi) {
      // STATUS.md & Decision 220: patient/PHI mails are strictly excluded from study & telemetry.
      return excludedCard(input.mailId);
    }
    if (!this.isWindowOpen(input.arrivedAt, 0)) {
      return excludedCard(input.mailId);
    }

    const nowIso = this.now().toISOString();

    const result = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:study`}, 0))`;
      const existing = await this.loadByMailId(tx, input.mailId, false);
      if (existing) {
        return { card: toThreeWayCard(existing.fields), created: false as const, deviations: [] as ThreeWayDeviationRecord[] };
      }

      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM records WHERE kind = ${STUDY_ENTRY_KIND}`;
      if (!this.isWindowOpen(input.arrivedAt, countRow?.n ?? 0)) {
        return { card: excludedCard(input.mailId), created: false as const, deviations: [] as ThreeWayDeviationRecord[] };
      }

      const normalizedEngines: Record<ThreeWayEngineKey, StoredEngineData> = {} as Record<ThreeWayEngineKey, StoredEngineData>;
      const deviations: ThreeWayDeviationRecord[] = [];
      let hostedCallsCount = 0;

      for (const key of THREE_WAY_ENGINES) {
        const eng = input.engines[key];
        const isHosted = key === 'decision_model' || key === 'generative_llm';
        const rawCostMicros = Math.max(0, Math.floor(eng.costMicros));
        if (isHosted && (eng.status === 'completed' || rawCostMicros > 0)) {
          hostedCallsCount += 1;
        }

        const completedWithChoice = eng.status === 'completed' && eng.choice !== null;
        const choice = completedWithChoice ? validateAndNormalizeChoice(eng.choice) : null;
        if (eng.status !== 'completed') {
          deviations.push({
            engine: key,
            status: eng.status,
            reason: eng.deviationReason ?? defaultDeviationReason(eng.status),
            recorded_at: nowIso,
          });
        }
        normalizedEngines[key] = {
          status: eng.status,
          choice,
          latency_ms: Math.max(0, Math.round(eng.latencyMs * 100) / 100),
          // Preserve supplied cost regardless of answer availability so charged errored calls remain accounted.
          cost_micros: rawCostMicros,
          model: key === 'local_ml_rules'
            ? null
            : (eng.model ?? (key === 'decision_model' ? 'decision/pinned-v1' : 'generative/pinned-v1')),
          prompt_tokens: key === 'local_ml_rules' ? 0 : Math.max(0, Math.floor(eng.promptTokens ?? 0)),
          completion_tokens: key === 'local_ml_rules' ? 0 : Math.max(0, Math.floor(eng.completionTokens ?? 0)),
          confidence: key === 'local_ml_rules' && typeof eng.confidence === 'number' && Number.isFinite(eng.confidence)
            ? Math.min(1, Math.max(0, eng.confidence))
            : null,
          event_id: completedWithChoice ? uuidv7() : null,
        };
      }

      const finalHostedCallsCount = input.hostedCallCount !== undefined
        ? Math.max(hostedCallsCount, input.hostedCallCount)
        : hostedCallsCount;

      const blindAll = this.randomInt(10) === 0;
      const optionMap = permuteOptionLabels(this.randomInt);
      const shapeId = input.shapeId && UUID_RE.test(input.shapeId) ? input.shapeId : uuidv7();
      const novelShape = input.novelShape ?? false;
      const arm = blindAll ? 'three_way_blind_all' : 'three_way_shadow';

      let objectId: string | null = null;
      if (UUID_RE.test(input.mailId)) {
        const found = await tx`SELECT 1 FROM records WHERE id = ${input.mailId} LIMIT 1`;
        if (found.length > 0) objectId = input.mailId;
      }

      // Insert DB-CHECK-compliant telemetry.engine_events ONLY for completed non-PHI engines.
      const local = normalizedEngines.local_ml_rules;
      if (local.event_id) {
        const localEngine = local.confidence !== null ? 'learned' : 'rule';
        await tx`
          INSERT INTO telemetry.engine_events
            (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
             confidence, model, prompt_tokens, completion_tokens, cost_micros,
             shape_id, novel_shape, arm, seed_version, phi)
          VALUES
            (${local.event_id}, ${this.o.tenantId}, ${objectId}, 1, ${input.arrivedAt}, 'gmail', 'inbox',
             ${localEngine}, 'resolved', ${local.confidence}, NULL, NULL, NULL, 0,
             ${shapeId}, ${novelShape}, ${arm}, ${this.seedVersion}, false)`;
      }

      const dm = normalizedEngines.decision_model;
      if (dm.event_id) {
        const dmModel = dm.model && dm.model.startsWith('decision/') ? dm.model : `decision/${dm.model ?? 'pinned'}`;
        await tx`
          INSERT INTO telemetry.engine_events
            (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
             confidence, model, prompt_tokens, completion_tokens, cost_micros,
             shape_id, novel_shape, arm, seed_version, phi)
          VALUES
            (${dm.event_id}, ${this.o.tenantId}, ${objectId}, 2, ${input.arrivedAt}, 'gmail', 'inbox',
             'llm', 'resolved', NULL, ${dmModel}, ${dm.prompt_tokens}, ${dm.completion_tokens}, ${dm.cost_micros},
             ${shapeId}, ${novelShape}, ${arm}, ${this.seedVersion}, false)`;
      }

      const gen = normalizedEngines.generative_llm;
      if (gen.event_id) {
        await tx`
          INSERT INTO telemetry.engine_events
            (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
             confidence, model, prompt_tokens, completion_tokens, cost_micros,
             shape_id, novel_shape, arm, seed_version, phi)
          VALUES
            (${gen.event_id}, ${this.o.tenantId}, ${objectId}, 3, ${input.arrivedAt}, 'gmail', 'inbox',
             'llm', 'resolved', NULL, ${gen.model ?? 'generative/pinned'}, ${gen.prompt_tokens},
             ${gen.completion_tokens}, ${gen.cost_micros},
             ${shapeId}, ${novelShape}, ${arm}, ${this.seedVersion}, false)`;
      }

      const fields: ThreeWayEntryFields = {
        study_mode: 'three_way',
        schema_version: 2,
        mail_id: input.mailId,
        blind_all: blindAll,
        option_map: optionMap,
        engines: normalizedEngines,
        hosted_calls_count: finalHostedCallsCount,
        arrived_at: input.arrivedAt.toISOString(),
        decided_at: null,
        chosen_option: null,
        generative_llm_matched: null,
        decision_model_matched: null,
        local_ml_rules_matched: null,
        protocol_deviations: deviations,
      };
      const content: VersionContent = {
        fields: { title: 'Three-way study entry', ...(fields as unknown as { [k: string]: Json }) },
        body: '',
        attachments: [],
        trashed: false,
      };
      await createRecord(tx, this.o.tenantId, {
        kind: STUDY_ENTRY_KIND,
        content,
        actor: SYSTEM,
        source: 'system',
        action: 'study.three_way_enroll',
        audit: {
          detail: {
            blind_all: blindAll,
            deviations_count: deviations.length,
            hosted_calls_count: finalHostedCallsCount,
          },
        },
      });
      return { card: toThreeWayCard(fields), created: true as const, deviations };
    });

    if (result.created && this.o.onProtocolDeviation && result.deviations.length > 0 && result.card.in_study) {
      for (const d of result.deviations) {
        try {
          await this.o.onProtocolDeviation({ ...d, mail_id: input.mailId });
        } catch (err) {
          const kind = err instanceof Error ? err.name : 'Error';
          console.error(`NamBox study protocol deviation callback failed (${kind})`);
        }
      }
    }
    return result.card;
  }

  /** Returns the 3-way blinded StudyCard for a mail. */
  async getThreeWayCard(mailId: string): Promise<ThreeWayStudyCard> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadByMailId(tx, mailId, false);
      if (!row) return excludedCard(mailId);
      return toThreeWayCard(row.fields);
    });
  }

  /** Records the owner's decision, computes nullable per-engine matches, and writes telemetry only for non-null outcomes. */
  async decideThreeWayMail(
    mailId: string,
    choice: MailChoice,
    idempotencyKey: string,
    chosenOption?: OptionLabel | 'edited' | 'custom',
  ): Promise<ThreeWayStudyCard> {
    checkIdempotencyKey(idempotencyKey);
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:${idempotencyKey}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: IdempotencyEnvelope }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${idempotencyKey}`;
      if (seen && seen.response.method !== 'decideThreeWayMail') throw keyReused();
      if (seen) {
        return seen.ok
          ? { ok: true as const, value: seen.response.value! }
          : { ok: false as const, error: seen.response.error! };
      }

      try {
        const normalized = validateAndNormalizeChoice(choice);
        const decidedAt = this.now();
        const row = await this.loadByMailId(tx, mailId, true);
        if (!row) throw new ApiError(404, 'not_found', 'This mail is not in the 3-way study');
        if (row.fields.decided_at !== null) {
          throw new ApiError(409, 'proposal_not_pending', 'This study mail was already decided');
        }

        const matchFor = (key: ThreeWayEngineKey): boolean | null => {
          const eng = row.fields.engines[key];
          if (eng.status !== 'completed' || eng.choice === null) return null;
          return sameChoiceIgnoreCase(normalized, eng.choice);
        };

        const genMatched = matchFor('generative_llm');
        const dmMatched = matchFor('decision_model');
        const mlMatched = matchFor('local_ml_rules');

        let resolvedChosenOption: OptionLabel | 'edited' | 'custom';
        if (chosenOption === 'Option A' || chosenOption === 'Option B' || chosenOption === 'Option C') {
          const eng = row.fields.engines[row.fields.option_map[chosenOption]];
          resolvedChosenOption = eng.status === 'completed' && eng.choice !== null && sameChoiceIgnoreCase(normalized, eng.choice)
            ? chosenOption
            : 'edited';
        } else if (chosenOption === 'edited' || chosenOption === 'custom') {
          resolvedChosenOption = chosenOption;
        } else {
          resolvedChosenOption = OPTION_LABELS.find((lbl) => {
            const eng = row.fields.engines[row.fields.option_map[lbl]];
            return eng.status === 'completed' && eng.choice !== null && sameChoiceIgnoreCase(normalized, eng.choice);
          }) ?? 'custom';
        }

        const nextFields: ThreeWayEntryFields = {
          ...row.fields,
          decided_at: decidedAt.toISOString(),
          chosen_option: resolvedChosenOption,
          chosen_choice: normalized,
          generative_llm_matched: genMatched,
          decision_model_matched: dmMatched,
          local_ml_rules_matched: mlMatched,
        };

        await changeRecord(tx, this.o.tenantId, {
          recordId: row.record_id,
          baseVersionId: row.version_id,
          content: {
            fields: { title: 'Three-way study entry', ...(nextFields as unknown as { [k: string]: Json }) },
            body: '',
            attachments: [],
            trashed: false,
          },
          actor: { id: this.o.tenantId, kind: 'owner' },
          source: 'owner_edit',
          action: 'study.three_way_decide',
        });

        // Write telemetry.owner_decisions ONLY for non-null completed engine events.
        const matchedMap: Record<ThreeWayEngineKey, boolean | null> = {
          generative_llm: genMatched,
          decision_model: dmMatched,
          local_ml_rules: mlMatched,
        };
        for (const key of THREE_WAY_ENGINES) {
          const matched = matchedMap[key];
          const eventId = row.fields.engines[key].event_id;
          if (matched === null || eventId === null) continue;
          await tx`
            INSERT INTO telemetry.owner_decisions (decision_id, tenant_id, event_id, action, matched_proposal, decided_at)
            VALUES (
              ${uuidv7()},
              ${this.o.tenantId},
              ${eventId},
              ${matched ? 'approved' : 'edited'},
              ${matched},
              ${decidedAt}
            )`;
        }

        const card = toThreeWayCard(nextFields);
        const envelope: IdempotencyEnvelope = { method: 'decideThreeWayMail', value: card };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, true, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: true as const, value: card };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) {
          if (error[k] !== undefined) extra[k] = error[k];
        }
        const storedErr: StoredError = { status: error.status, code: error.code, message: error.message, extra };
        const envelope: IdempotencyEnvelope = { method: 'decideThreeWayMail', error: storedErr };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, false, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: false as const, error: storedErr };
      }
    });

    if (outcome.ok) return outcome.value;
    throw new ApiError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  }

  /** Computes the complete 3-way Study scorecard excluding any row with `null` from the 8-subset denominator. */
  async getStudyScorecard(): Promise<ThreeWayScorecard> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ fields: ThreeWayEntryFields }[]>`
        SELECT v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${STUDY_ENTRY_KIND}
          AND v.fields->>'study_mode' = 'three_way'`;

      const matrix: EightSubsetMatrix = {
        all_three: 0,
        gen_and_decision: 0,
        gen_and_ml: 0,
        decision_and_ml: 0,
        only_gen: 0,
        only_decision: 0,
        only_ml: 0,
        none: 0,
      };

      const perEngineAcc: Record<ThreeWayEngineKey, {
        matched: number;
        missed: number;
        skipped: number;
        latencies: number[];
        costMicros: number;
      }> = {
        generative_llm: { matched: 0, missed: 0, skipped: 0, latencies: [], costMicros: 0 },
        decision_model: { matched: 0, missed: 0, skipped: 0, latencies: [], costMicros: 0 },
        local_ml_rules: { matched: 0, missed: 0, skipped: 0, latencies: [], costMicros: 0 },
      };

      let totalDecided = 0;
      let completeRows = 0;
      let incompleteRows = 0;
      let totalCostMicros = 0;
      let protocolDeviationCount = 0;

      for (const row of rows) {
        const f = row.fields;
        protocolDeviationCount += Array.isArray(f.protocol_deviations) ? f.protocol_deviations.length : 0;

        for (const key of THREE_WAY_ENGINES) {
          const eng = f.engines[key];
          if (eng) {
            perEngineAcc[key].costMicros += eng.cost_micros ?? 0;
            totalCostMicros += eng.cost_micros ?? 0;
            if (eng.status === 'completed' && eng.choice !== null) {
              perEngineAcc[key].latencies.push(eng.latency_ms ?? 0);
            }
          }
        }

        if (f.decided_at === null) continue;
        totalDecided += 1;

        const g = f.generative_llm_matched;
        const d = f.decision_model_matched;
        const m = f.local_ml_rules_matched;

        const recordOne = (key: ThreeWayEngineKey, val: boolean | null) => {
          if (val === true) perEngineAcc[key].matched += 1;
          else if (val === false) perEngineAcc[key].missed += 1;
          else perEngineAcc[key].skipped += 1;
        };
        recordOne('generative_llm', g);
        recordOne('decision_model', d);
        recordOne('local_ml_rules', m);

        if (g === null || d === null || m === null) {
          incompleteRows += 1;
          continue;
        }
        completeRows += 1;
        if (g && d && m) matrix.all_three += 1;
        else if (g && d && !m) matrix.gen_and_decision += 1;
        else if (g && !d && m) matrix.gen_and_ml += 1;
        else if (!g && d && m) matrix.decision_and_ml += 1;
        else if (g && !d && !m) matrix.only_gen += 1;
        else if (!g && d && !m) matrix.only_decision += 1;
        else if (!g && !d && m) matrix.only_ml += 1;
        else matrix.none += 1;
      }

      const finalizeEngine = (key: ThreeWayEngineKey): EngineScorecardSummary => {
        const a = perEngineAcc[key];
        const denom = a.matched + a.missed;
        return {
          matched: a.matched,
          missed: a.missed,
          skipped: a.skipped,
          match_rate: denom > 0 ? Math.round((a.matched / denom) * 10000) / 10000 : null,
          median_latency_ms: median(a.latencies),
          total_cost_micros: a.costMicros,
        };
      };

      return {
        total_enrolled: rows.length,
        total_decided: totalDecided,
        complete_three_engine_rows: completeRows,
        incomplete_rows: incompleteRows,
        per_engine: {
          generative_llm: finalizeEngine('generative_llm'),
          decision_model: finalizeEngine('decision_model'),
          local_ml_rules: finalizeEngine('local_ml_rules'),
        },
        eight_subset_matrix: matrix,
        complete_denominator: completeRows,
        total_cost_micros: totalCostMicros,
        protocol_deviation_count: protocolDeviationCount,
        denominator_note: incompleteRows > 0
          ? `${completeRows} complete 3-engine rows in 8-subset denominator; ${incompleteRows} incomplete row(s) with skipped/null engine outcomes excluded.`
          : `${completeRows} complete 3-engine rows in 8-subset denominator.`,
      };
    });
  }

  private async loadByMailId(
    tx: TransactionSql,
    mailId: string,
    forUpdate: boolean,
  ): Promise<EntryRow | undefined> {
    if (forUpdate) {
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${STUDY_ENTRY_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.fields->>'study_mode' = 'three_way'
              AND v.fields->>'mail_id' = ${mailId}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return undefined;
      const [row] = await tx<EntryRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}`;
      return row;
    }
    const [row] = await tx<EntryRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${STUDY_ENTRY_KIND}
        AND v.fields->>'study_mode' = 'three_way'
        AND v.fields->>'mail_id' = ${mailId}
      LIMIT 1`;
    return row;
  }
}
