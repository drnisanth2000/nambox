// C8, AI budgets (decisions 222, 223):
// - Separate $50 ordinary and $50 study monthly budgets, warning at 80%.
// - Only the budget at its limit pauses; its calls wait, logged; the owner is asked on Today.
// - Declining pauses until next month; skipped study calls are recorded as protocol deviations.
// - At month start, paused calls run in arrival order.
// - A second model try counts toward the budget.
// - A study call still unsent when the study window ends is a protocol deviation, like a declined one.
import type { Sql, TransactionSql } from 'postgres';
import type { Budget, BudgetAnswer, BudgetName, BudgetQuestion, Budgets } from '../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import type { BudgetGate } from '../ai/ask/ask.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

export const DEFAULT_BUDGET_LIMIT_USD = 50;
export const MAX_BUDGET_LIMIT_USD = 1_000_000;
export const BUDGET_WARN_AT = 0.8;

const STATE_KIND = 'ai_budget_state';
const SYSTEM = { id: null, kind: 'system' } as const;

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  value?: Budgets;
  error?: StoredError;
}

export type QueuedAiEngine = 'generative' | 'decision_model';

export interface QueuedAiCall {
  id: string;
  budget: BudgetName;
  mail_id: string;
  model: string;
  attempt: number;
  cost_usd: number;
  queued_at: string;
  /** Engine owner for safe worker draining (defaults to 'generative' for legacy rows). */
  engine?: QueuedAiEngine;
}

export interface ProtocolDeviation {
  id: string;
  mail_id: string;
  reason: 'budget_declined' | 'study_window_ended';
  recorded_at: string;
}

interface StoredBudget extends Budget {
  declined_until_month: string | null;
  base_limit_usd?: number;
}

interface BudgetStateFields {
  month: string;
  ordinary: StoredBudget;
  study: StoredBudget;
  questions: BudgetQuestion[];
  queued_calls: QueuedAiCall[];
  protocol_deviations: ProtocolDeviation[];
}

interface StateRow {
  record_id: string;
  version_id: string;
  fields: BudgetStateFields;
}

export interface BudgetServiceOptions {
  sql: Sql;
  tenantId: string;
  now?: () => Date;
  /** Optional study end date: study calls still unsent at or after this time become protocol deviations. */
  studyEnd?: Date;
}

export interface SpendResult {
  allowed: boolean;
  warning: boolean;
  paused: boolean;
  queuedCallId?: string;
  reason?: 'budget_paused' | 'budget_declined' | 'study_window_ended';
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function defaultState(month: string): BudgetStateFields {
  return {
    month,
    ordinary: { limit_usd: DEFAULT_BUDGET_LIMIT_USD, base_limit_usd: DEFAULT_BUDGET_LIMIT_USD, spent_usd: 0, warn_at: BUDGET_WARN_AT, paused: false, declined_until_month: null },
    study: { limit_usd: DEFAULT_BUDGET_LIMIT_USD, base_limit_usd: DEFAULT_BUDGET_LIMIT_USD, spent_usd: 0, warn_at: BUDGET_WARN_AT, paused: false, declined_until_month: null },
    questions: [],
    queued_calls: [],
    protocol_deviations: [],
  };
}

export class BudgetService {
  private readonly now: () => Date;

  constructor(private readonly o: BudgetServiceOptions) {
    this.now = o.now ?? (() => new Date());
  }

  /** Returns current ordinary & study budgets plus open Today questions. */
  async getBudgets(): Promise<Budgets> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx);
      const raw = row?.fields ?? defaultState(monthKey(this.now()));
      const rolled = this.applyMonthRollover(raw);
      if (row && rolled.changed) {
        const locked = await this.load(tx, true);
        if (locked) {
          const lockedRolled = this.applyMonthRollover(locked.fields);
          if (lockedRolled.changed) {
            await this.save(tx, locked, lockedRolled.fields, 'budget.rollover', SYSTEM);
          }
          return toContract(lockedRolled.fields);
        }
      }
      return toContract(rolled.fields);
    });
  }

  /** Returns whether a budget has reached its 80% warning threshold. */
  isWarning(b: Budget): boolean {
    return b.spent_usd >= roundUsd(b.limit_usd * b.warn_at);
  }

  /** Changes a budget's monthly limit (must be > 0 after micro-USD rounding). */
  async changeBudgetLimit(budget: BudgetName, limitUsd: number, idempotencyKey: string): Promise<Budgets> {
    return this._idempotent(idempotencyKey, 'changeBudgetLimit', async (tx) => {
      assertBudgetName(budget);
      if (typeof limitUsd !== 'number' || !Number.isFinite(limitUsd) || roundUsd(limitUsd) <= 0 || roundUsd(limitUsd) > MAX_BUDGET_LIMIT_USD) {
        throw new ApiError(422, 'invalid_params', `Budget limit must be greater than zero and at most ${MAX_BUDGET_LIMIT_USD}`);
      }
      const row = await this.load(tx, true);
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now()))).fields;
      const target = fields[budget];
      const nextLimit = roundUsd(limitUsd);
      target.limit_usd = nextLimit;
      target.base_limit_usd = nextLimit;
      if (target.spent_usd >= target.limit_usd) {
        target.paused = true;
        if (target.declined_until_month !== fields.month && !fields.questions.some((q) => q.budget === budget)) {
          fields.questions.push({ budget, asked_at: this.now().toISOString() });
        }
      } else if (target.declined_until_month !== fields.month) {
        target.paused = false;
        fields.questions = fields.questions.filter((q) => q.budget !== budget);
      }
      await this.save(tx, row, fields, 'budget.limit', { id: this.o.tenantId, kind: 'owner' });
      return toContract(fields);
    });
  }

  /** Answers an open Today budget question (spend_more_usd or pause_until_next_month). */
  async answerBudgetQuestion(budget: BudgetName, answer: BudgetAnswer, idempotencyKey: string): Promise<Budgets> {
    return this._idempotent(idempotencyKey, 'answerBudgetQuestion', async (tx) => {
      assertBudgetName(budget);
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
        throw new ApiError(422, 'invalid_params', 'Invalid budget answer');
      }
      const keys = Object.keys(answer as unknown as Record<string, unknown>);
      if (keys.length !== 1) {
        throw new ApiError(422, 'invalid_params', 'Provide exactly one budget answer option');
      }

      const row = await this.load(tx, true);
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now()))).fields;
      const hasQuestion = fields.questions.some((q) => q.budget === budget);
      if (!hasQuestion) {
        throw new ApiError(409, 'proposal_not_pending', 'There is no open budget question for this budget');
      }

      const target = fields[budget];
      const nowIso = this.now().toISOString();
      if (keys[0] === 'spend_more_usd' && 'spend_more_usd' in answer) {
        if (
          typeof answer.spend_more_usd !== 'number'
          || !Number.isFinite(answer.spend_more_usd)
          || roundUsd(answer.spend_more_usd) <= 0
          || roundUsd(target.limit_usd + roundUsd(answer.spend_more_usd)) > MAX_BUDGET_LIMIT_USD
        ) {
          throw new ApiError(422, 'invalid_params', `Additional budget amount must be greater than zero and keep limit at most ${MAX_BUDGET_LIMIT_USD}`);
        }
        target.limit_usd = roundUsd(target.limit_usd + roundUsd(answer.spend_more_usd));
        target.declined_until_month = null;
        if (target.spent_usd < target.limit_usd) {
          target.paused = false;
          fields.questions = fields.questions.filter((q) => q.budget !== budget);
        } else {
          target.paused = true;
        }
      } else if (keys[0] === 'pause_until_next_month' && 'pause_until_next_month' in answer && answer.pause_until_next_month === true) {
        target.paused = true;
        target.declined_until_month = fields.month;
        // Skipped study calls become protocol deviations when the study budget is declined.
        if (budget === 'study') {
          const remaining: QueuedAiCall[] = [];
          for (const call of fields.queued_calls) {
            if (call.budget === 'study') {
              fields.protocol_deviations.push({
                id: uuidv7(),
                mail_id: call.mail_id,
                reason: 'budget_declined',
                recorded_at: nowIso,
              });
            } else {
              remaining.push(call);
            }
          }
          fields.queued_calls = remaining;
        }
        fields.questions = fields.questions.filter((q) => q.budget !== budget);
      } else {
        throw new ApiError(422, 'invalid_params', 'Invalid budget answer');
      }

      await this.save(tx, row, fields, 'budget.answer', { id: this.o.tenantId, kind: 'owner' });
      return toContract(fields);
    });
  }

  /**
   * Charges an AI call (including retries / second model tries) against `budget`.
   * If `budget` is paused or at/over its limit, ONLY that budget pauses, the call is queued and
   * logged (or recorded as a protocol deviation if study budget was declined for this month), and
   * a Today question is opened if not already open.
   */
  async trySpend(input: {
    budget: BudgetName;
    costUsd: number;
    mailId: string;
    model: string;
    attempt?: number;
    engine?: QueuedAiEngine;
    queueOnPause?: boolean;
  }): Promise<SpendResult> {
    assertBudgetName(input.budget);
    const engine: QueuedAiEngine = input.engine ?? 'generative';
    const queueOnPause = input.queueOnPause !== false;
    const roundedCost = typeof input.costUsd === 'number' ? roundUsd(input.costUsd) : Number.NaN;
    if (typeof input.costUsd !== 'number' || !Number.isFinite(input.costUsd) || !Number.isFinite(roundedCost) || roundedCost < 0) {
      throw new ApiError(422, 'invalid_params', 'Cost must be a non-negative finite number');
    }
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, true);
      const now = this.now();
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(now))).fields;
      const target = fields[input.budget];
      const nowIso = now.toISOString();

      if (input.budget === 'study' && this.o.studyEnd !== undefined && now.getTime() >= this.o.studyEnd.getTime()) {
        fields.protocol_deviations.push({
          id: uuidv7(),
          mail_id: input.mailId,
          reason: 'study_window_ended',
          recorded_at: nowIso,
        });
        await this.save(tx, row, fields, 'budget.pause', SYSTEM);
        return { allowed: false, warning: this.isWarning(target), paused: target.paused, reason: 'study_window_ended' };
      }

      const wouldExceed = roundUsd(target.spent_usd + roundedCost) > target.limit_usd;
      if (target.paused || target.spent_usd >= target.limit_usd || wouldExceed) {
        target.paused = true;
        if (target.declined_until_month === fields.month) {
          if (input.budget === 'study') {
            fields.protocol_deviations.push({
              id: uuidv7(),
              mail_id: input.mailId,
              reason: 'budget_declined',
              recorded_at: nowIso,
            });
            await this.save(tx, row, fields, 'budget.pause', SYSTEM);
            return { allowed: false, warning: this.isWarning(target), paused: true, reason: 'budget_declined' };
          }
          if (!queueOnPause) {
            await this.save(tx, row, fields, 'budget.pause', SYSTEM);
            return { allowed: false, warning: this.isWarning(target), paused: true, reason: 'budget_paused' };
          }
          // Ordinary calls arriving during a paused month stay queued for next month's rollover.
          const queuedId = uuidv7();
          fields.queued_calls.push({
            id: queuedId,
            budget: input.budget,
            mail_id: input.mailId,
            model: input.model,
            attempt: input.attempt ?? 1,
            cost_usd: roundUsd(input.costUsd),
            queued_at: nowIso,
            engine,
          });
          await this.save(tx, row, fields, 'budget.pause', SYSTEM);
          return { allowed: false, warning: this.isWarning(target), paused: true, queuedCallId: queuedId, reason: 'budget_paused' };
        }

        if (!fields.questions.some((q) => q.budget === input.budget)) {
          fields.questions.push({ budget: input.budget, asked_at: nowIso });
        }
        if (!queueOnPause) {
          await this.save(tx, row, fields, 'budget.pause', SYSTEM);
          return { allowed: false, warning: this.isWarning(target), paused: true, reason: 'budget_paused' };
        }
        const queuedId = uuidv7();
        fields.queued_calls.push({
          id: queuedId,
          budget: input.budget,
          mail_id: input.mailId,
          model: input.model,
          attempt: input.attempt ?? 1,
          cost_usd: roundUsd(input.costUsd),
          queued_at: nowIso,
          engine,
        });
        await this.save(tx, row, fields, 'budget.pause', SYSTEM);
        return { allowed: false, warning: this.isWarning(target), paused: true, queuedCallId: queuedId, reason: 'budget_paused' };
      }

      target.spent_usd = roundUsd(target.spent_usd + input.costUsd);
      const reachedLimit = target.spent_usd >= target.limit_usd;
      if (reachedLimit) {
        target.paused = true;
        if (!fields.questions.some((q) => q.budget === input.budget)) {
          fields.questions.push({ budget: input.budget, asked_at: nowIso });
        }
      }
      await this.save(tx, row, fields, 'budget.spend', SYSTEM);
      return { allowed: true, warning: this.isWarning(target), paused: target.paused };
    });
  }

  /**
   * Drains queued paused calls one-by-one in arrival order when their budget is unpaused (e.g. at
   * month start or after the owner adds budget). Atomically claims and charges each call before
   * running `runCall(call)` so concurrent drains cannot double-run or overspend, and re-queues/refunds
   * if `runCall` throws. Any study call still unsent at or after `studyEnd` is recorded as a protocol
   * deviation instead of running.
   */
  async drainPausedCalls(
    runCall: (call: QueuedAiCall) => Promise<void>,
    opts?: { supportedEngines?: ReadonlySet<QueuedAiEngine> },
  ): Promise<{
    ran: QueuedAiCall[];
    deviations: ProtocolDeviation[];
  }> {
    const supportedEngines = opts?.supportedEngines;
    const allDeviations: ProtocolDeviation[] = [];
    const ran: QueuedAiCall[] = [];

    for (;;) {
      const step = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        const row = await this.load(tx, true);
        if (!row) return { nextCall: null as QueuedAiCall | null, deviations: [] as ProtocolDeviation[] };
        const rolled = this.applyMonthRollover(row.fields);
        const fields = rolled.fields;
        const now = this.now();
        const nowIso = now.toISOString();
        const studyEnded = this.o.studyEnd !== undefined && now.getTime() >= this.o.studyEnd.getTime();

        const deviations: ProtocolDeviation[] = [];
        if (studyEnded) {
          const keepQueued: QueuedAiCall[] = [];
          for (const call of fields.queued_calls) {
            if (call.budget === 'study') {
              const dev: ProtocolDeviation = {
                id: uuidv7(),
                mail_id: call.mail_id,
                reason: 'study_window_ended',
                recorded_at: nowIso,
              };
              fields.protocol_deviations.push(dev);
              deviations.push(dev);
            } else {
              keepQueued.push(call);
            }
          }
          fields.queued_calls = keepQueued;
        }

        let claimed: QueuedAiCall | null = null;
        let mutated = false;
        for (let i = 0; i < fields.queued_calls.length; i += 1) {
          const call = fields.queued_calls[i]!;
          const callEngine: QueuedAiEngine = call.engine ?? 'generative';
          if (supportedEngines && !supportedEngines.has(callEngine)) continue;
          const b = fields[call.budget];
          const cost = typeof call.cost_usd === 'number' && Number.isFinite(call.cost_usd) ? call.cost_usd : 0;
          if (b.paused || b.spent_usd >= b.limit_usd) continue;
          if (roundUsd(b.spent_usd + cost) > b.limit_usd) {
            if (!b.paused) {
              b.paused = true;
              mutated = true;
            }
            if (b.declined_until_month !== fields.month && !fields.questions.some((q) => q.budget === call.budget)) {
              fields.questions.push({ budget: call.budget, asked_at: nowIso });
              mutated = true;
            }
            continue;
          }
          // Atomically claim the call and charge its cost before releasing the lock.
          fields.queued_calls.splice(i, 1);
          b.spent_usd = roundUsd(b.spent_usd + cost);
          if (b.spent_usd >= b.limit_usd) {
            b.paused = true;
            if (b.declined_until_month !== fields.month && !fields.questions.some((q) => q.budget === call.budget)) {
              fields.questions.push({ budget: call.budget, asked_at: nowIso });
            }
          }
          claimed = call;
          break;
        }

        if (claimed || mutated || deviations.length > 0 || rolled.changed) {
          await this.save(tx, row, fields, 'budget.drain', SYSTEM);
        }
        return { nextCall: claimed, claimedMonth: fields.month, deviations };
      });

      allDeviations.push(...step.deviations);
      if (!step.nextCall) break;

      try {
        await runCall(step.nextCall);
        ran.push(step.nextCall);
      } catch (err) {
        // Restore the claimed call and refund its cost (only if still in the same accounting month)
        // so a transient failure is not lost.
        const failed = step.nextCall;
        const claimedMonth = step.claimedMonth;
        await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
          const row = await this.load(tx, true);
          if (!row) return;
          const fields = structuredClone(row.fields);
          const b = fields[failed.budget];
          const cost = typeof failed.cost_usd === 'number' && Number.isFinite(failed.cost_usd) ? failed.cost_usd : 0;
          if (fields.month === claimedMonth) {
            b.spent_usd = Math.max(0, roundUsd(b.spent_usd - cost));
          }
          if (failed.budget === 'study' && b.declined_until_month === fields.month) {
            // Owner declined the study budget while this call was in flight; record deviation instead of requeueing.
            fields.protocol_deviations.push({
              id: uuidv7(),
              mail_id: failed.mail_id,
              reason: 'budget_declined',
              recorded_at: this.now().toISOString(),
            });
          } else {
            if (b.spent_usd < b.limit_usd && b.declined_until_month !== fields.month) {
              b.paused = false;
              fields.questions = fields.questions.filter((q) => q.budget !== failed.budget);
            }
            fields.queued_calls.unshift(failed);
          }
          await this.save(tx, row, fields, 'budget.drain_rollback', SYSTEM);
        });
        throw err;
      }
    }

    return { ran, deviations: allDeviations };
  }

  /** Lists recorded protocol deviations (skipped or expired study calls). */
  async listProtocolDeviations(): Promise<ProtocolDeviation[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx);
      return [...(row?.fields.protocol_deviations ?? [])];
    });
  }

  /** Lists queued paused calls in arrival order. */
  async listQueuedCalls(): Promise<QueuedAiCall[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx);
      return [...(row?.fields.queued_calls ?? [])];
    });
  }

  /** Adapter for C5's `AiAsker` BudgetGate interface. */
  asBudgetGate(): BudgetGate {
    return {
      check: async (budget: BudgetName) => {
        const current = await this.getBudgets();
        if (current[budget].paused || current[budget].spent_usd >= current[budget].limit_usd) {
          return { ok: false, reason: `${budget} AI budget is paused` };
        }
        return { ok: true };
      },
    };
  }

  private async _idempotent(
    key: string,
    method: string,
    run: (tx: TransactionSql) => Promise<Budgets>,
  ): Promise<Budgets> {
    checkIdempotencyKey(key);
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:${key}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: IdempotencyEnvelope }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${key}`;
      if (seen && seen.response.method !== method) throw keyReused();
      if (seen) {
        return seen.ok
          ? { ok: true as const, value: seen.response.value! }
          : { ok: false as const, error: seen.response.error! };
      }

      try {
        const value = await run(tx);
        const envelope: IdempotencyEnvelope = { method, value };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${key}, true, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: true as const, value };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) {
          if (error[k] !== undefined) extra[k] = error[k];
        }
        const storedErr: StoredError = { status: error.status, code: error.code, message: error.message, extra };
        const envelope: IdempotencyEnvelope = { method, error: storedErr };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${key}, false, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: false as const, error: storedErr };
      }
    });
    if (outcome.ok) return outcome.value;
    throw new ApiError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  }

  private applyMonthRollover(raw: BudgetStateFields): { fields: BudgetStateFields; changed: boolean } {
    const fields: BudgetStateFields = structuredClone(raw);
    const currentMonth = monthKey(this.now());
    if (currentMonth <= fields.month) return { fields, changed: false };
    fields.month = currentMonth;
    for (const name of ['ordinary', 'study'] as const) {
      fields[name].limit_usd = fields[name].base_limit_usd ?? DEFAULT_BUDGET_LIMIT_USD;
      fields[name].spent_usd = 0;
      fields[name].paused = false;
      fields[name].declined_until_month = null;
    }
    fields.questions = [];
    return { fields, changed: true };
  }

  private async load(tx: TransactionSql, forUpdate = false): Promise<StateRow | null> {
    if (forUpdate) {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:budget`}, 0))`;
    }
    const [existing] = forUpdate
      ? await tx<StateRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, v.fields
          FROM records r JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = ${STATE_KIND}
          FOR NO KEY UPDATE OF r`
      : await tx<StateRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, v.fields
          FROM records r JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = ${STATE_KIND}
          LIMIT 1`;
    return existing ?? null;
  }

  private async save(
    tx: TransactionSql,
    row: StateRow | null,
    fields: BudgetStateFields,
    action: string,
    actor: { id: string | null; kind: 'system' | 'owner' },
  ): Promise<void> {
    if (!row) {
      await createRecord(tx, this.o.tenantId, {
        kind: STATE_KIND,
        content: toContent(fields),
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action,
      });
      return;
    }
    await changeRecord(tx, this.o.tenantId, {
      recordId: row.record_id,
      baseVersionId: row.version_id,
      content: toContent(fields),
      actor,
      source: actor.kind === 'owner' ? 'owner_edit' : 'system',
      action,
    });
  }
}

function assertBudgetName(name: string): asserts name is BudgetName {
  if (name !== 'ordinary' && name !== 'study') {
    throw new ApiError(422, 'invalid_params', 'Budget must be ordinary or study');
  }
}

function toContent(fields: BudgetStateFields): VersionContent {
  return {
    fields: { title: 'AI budgets', ...(fields as unknown as { [k: string]: Json }) },
    body: '',
    attachments: [],
    trashed: false,
  };
}

function toContract(fields: BudgetStateFields): Budgets {
  return {
    ordinary: {
      limit_usd: fields.ordinary.limit_usd,
      spent_usd: fields.ordinary.spent_usd,
      warn_at: fields.ordinary.warn_at,
      paused: fields.ordinary.paused,
    },
    study: {
      limit_usd: fields.study.limit_usd,
      spent_usd: fields.study.spent_usd,
      warn_at: fields.study.warn_at,
      paused: fields.study.paused,
    },
    questions: [...fields.questions],
  };
}
