// C8, AI budgets (decisions 222, 223):
// - Separate $50 ordinary and $50 study monthly budgets, warning at 80%.
// - Only the budget at its limit pauses; its calls wait, logged; the owner is asked on Today.
// - Declining pauses until next month; skipped study calls are recorded as protocol deviations.
// - At month start, paused calls run in arrival order.
// - A second model try counts toward the budget.
// - A study call still unsent when the study window ends is a protocol deviation, like a declined one.
import type { Sql, TransactionSql } from 'postgres';
import type { Budget, BudgetAnswer, BudgetName, BudgetQuestion, Budgets } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import type { BudgetGate } from '../ai/ask/ask.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

export const DEFAULT_BUDGET_LIMIT_USD = 50;
export const BUDGET_WARN_AT = 0.8;

const STATE_KIND = 'ai_budget_state';
const SYSTEM = { id: null, kind: 'system' } as const;

export interface QueuedAiCall {
  id: string;
  budget: BudgetName;
  mail_id: string;
  model: string;
  attempt: number;
  queued_at: string;
}

export interface ProtocolDeviation {
  id: string;
  mail_id: string;
  reason: 'budget_declined' | 'study_window_ended';
  recorded_at: string;
}

interface StoredBudget extends Budget {
  declined_until_month: string | null;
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
    ordinary: { limit_usd: DEFAULT_BUDGET_LIMIT_USD, spent_usd: 0, warn_at: BUDGET_WARN_AT, paused: false, declined_until_month: null },
    study: { limit_usd: DEFAULT_BUDGET_LIMIT_USD, spent_usd: 0, warn_at: BUDGET_WARN_AT, paused: false, declined_until_month: null },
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
      if (row && rolled.changed) await this.save(tx, row, rolled.fields, 'budget.rollover', SYSTEM);
      return toContract(rolled.fields);
    });
  }

  /** Returns whether a budget has reached its 80% warning threshold. */
  isWarning(b: Budget): boolean {
    return b.spent_usd >= b.limit_usd * b.warn_at;
  }

  /** Changes a budget's monthly limit (must be > 0). */
  async changeBudgetLimit(budget: BudgetName, limitUsd: number, _idempotencyKey: string): Promise<Budgets> {
    assertBudgetName(budget);
    if (typeof limitUsd !== 'number' || !Number.isFinite(limitUsd) || limitUsd <= 0) {
      throw new ApiError(422, 'invalid_params', 'Budget limit must be greater than zero');
    }
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, true);
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now()))).fields;
      const target = fields[budget];
      target.limit_usd = roundUsd(limitUsd);
      if (target.spent_usd < target.limit_usd && target.declined_until_month !== fields.month) {
        target.paused = false;
        fields.questions = fields.questions.filter((q) => q.budget !== budget);
      }
      await this.save(tx, row, fields, 'budget.limit', { id: this.o.tenantId, kind: 'owner' });
      return toContract(fields);
    });
  }

  /** Answers an open Today budget question (spend_more_usd or pause_until_next_month). */
  async answerBudgetQuestion(budget: BudgetName, answer: BudgetAnswer, _idempotencyKey: string): Promise<Budgets> {
    assertBudgetName(budget);
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, true);
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now()))).fields;
      const hasQuestion = fields.questions.some((q) => q.budget === budget);
      if (!hasQuestion) {
        throw new ApiError(409, 'proposal_not_pending', 'There is no open budget question for this budget');
      }

      const target = fields[budget];
      const nowIso = this.now().toISOString();
      if ('spend_more_usd' in answer) {
        if (typeof answer.spend_more_usd !== 'number' || !Number.isFinite(answer.spend_more_usd) || answer.spend_more_usd <= 0) {
          throw new ApiError(422, 'invalid_params', 'Additional budget amount must be greater than zero');
        }
        target.limit_usd = roundUsd(target.limit_usd + answer.spend_more_usd);
        target.paused = false;
        target.declined_until_month = null;
      } else if ('pause_until_next_month' in answer && answer.pause_until_next_month === true) {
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
      } else {
        throw new ApiError(422, 'invalid_params', 'Invalid budget answer');
      }

      fields.questions = fields.questions.filter((q) => q.budget !== budget);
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
  }): Promise<SpendResult> {
    assertBudgetName(input.budget);
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, true);
      const fields = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now()))).fields;
      const target = fields[input.budget];
      const nowIso = this.now().toISOString();

      const wouldExceed = roundUsd(target.spent_usd + input.costUsd) > target.limit_usd;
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
          }
          await this.save(tx, row, fields, 'budget.pause', SYSTEM);
          return { allowed: false, warning: this.isWarning(target), paused: true };
        }

        if (!fields.questions.some((q) => q.budget === input.budget)) {
          fields.questions.push({ budget: input.budget, asked_at: nowIso });
        }
        const queuedId = uuidv7();
        fields.queued_calls.push({
          id: queuedId,
          budget: input.budget,
          mail_id: input.mailId,
          model: input.model,
          attempt: input.attempt ?? 1,
          queued_at: nowIso,
        });
        await this.save(tx, row, fields, 'budget.pause', SYSTEM);
        return { allowed: false, warning: this.isWarning(target), paused: true, queuedCallId: queuedId };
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
   * Drains queued paused calls in arrival order when their budget is unpaused (e.g. at month start
   * or after the owner adds budget). Any study call still unsent at or after `studyEnd` is recorded
   * as a protocol deviation instead of running.
   */
  async drainPausedCalls(runCall: (call: QueuedAiCall) => Promise<void>): Promise<{
    ran: QueuedAiCall[];
    deviations: ProtocolDeviation[];
  }> {
    const { toRun, newDeviations } = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, true);
      const rolled = this.applyMonthRollover(row?.fields ?? defaultState(monthKey(this.now())));
      const fields = rolled.fields;
      const now = this.now();
      const nowIso = now.toISOString();
      const studyEnded = this.o.studyEnd !== undefined && now.getTime() >= this.o.studyEnd.getTime();

      const runnable: QueuedAiCall[] = [];
      const keepQueued: QueuedAiCall[] = [];
      const deviations: ProtocolDeviation[] = [];

      // Arrival order is preserved by queued_calls array order.
      for (const call of fields.queued_calls) {
        if (call.budget === 'study' && studyEnded) {
          const dev: ProtocolDeviation = {
            id: uuidv7(),
            mail_id: call.mail_id,
            reason: 'study_window_ended',
            recorded_at: nowIso,
          };
          fields.protocol_deviations.push(dev);
          deviations.push(dev);
          continue;
        }
        if (!fields[call.budget].paused) {
          runnable.push(call);
        } else {
          keepQueued.push(call);
        }
      }

      if (runnable.length > 0 || deviations.length > 0 || (row && rolled.changed)) {
        fields.queued_calls = keepQueued;
        await this.save(tx, row, fields, 'budget.drain', SYSTEM);
      }
      return { toRun: runnable, newDeviations: deviations };
    });

    // Execute outside any DB transaction, in strict arrival order.
    for (const call of toRun) {
      await runCall(call);
    }
    return { ran: toRun, deviations: newDeviations };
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
        if (current[budget].paused) {
          return { ok: false, reason: `${budget} AI budget is paused` };
        }
        return { ok: true };
      },
    };
  }

  private applyMonthRollover(raw: BudgetStateFields): { fields: BudgetStateFields; changed: boolean } {
    const fields: BudgetStateFields = structuredClone(raw);
    const currentMonth = monthKey(this.now());
    if (fields.month === currentMonth) return { fields, changed: false };
    fields.month = currentMonth;
    for (const name of ['ordinary', 'study'] as const) {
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
          FOR UPDATE OF r`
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
