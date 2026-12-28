// C6: rules, patterns, correction learning, and overridden suggestion suppression under tenant RLS.
import type { Sql, TransactionSql } from 'postgres';
import type { Clock } from '../../../web/src/api/clock.js';
import type {
  Registry, Rule, RuleInput, RulePatch, SetupState,
} from '../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { appendAuditEvent } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import { isDestructiveRuleAction, isSenderOnlyRuleWhen } from '../guards/compositeFingerprint.js';
import {
  caseKeysForMail, evaluateSuggestions, normalizeAddress, workspacePatternSuggestions,
} from './matcher.js';
import type {
  CorrectionInput, CorrectionResult, EvaluationResult, ExternalSuggestion, MailAction,
  MailInput, OverrideInput, PatternKind, RuleAuthority, RuleOffer, RuleThen, StoredRule,
  SuggestionOverride, TargetKind,
} from './types.js';

export interface RulesServiceOptions {
  sql: Sql;
  tenantId: string;
  clock: Clock;
}

interface RuleRow {
  id: string;
  name: string;
  source: 'owner' | 'learned';
  enabled: boolean;
  when_clause: Rule['when'];
  then_clause: RuleThen;
  created_at: Date;
}

interface CorrectionRow {
  id: string;
  pattern_kind: PatternKind;
  pattern_value: string;
  target_kind: TargetKind;
  target_value: string;
  correction_count: number;
  offer_state: 'none' | 'offered' | 'accepted' | 'dismissed';
  rule_id: string | null;
}

interface OverrideRow {
  id: string;
  case_key: string;
  suggestion_kind: TargetKind;
  suggestion_value: string;
  source: RuleAuthority | 'pattern' | 'ai';
  created_at: Date;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WHEN_KEYS = new Set([
  'sender', 'recipient', 'recipient_profile', 'subject_has', 'subject_pattern', 'list_id', 'mail_category', 'has_attachment',
]);
const PATCH_KEYS = new Set(['name', 'when', 'then', 'enabled']);
const VALID_ACTIONS = new Set(['keep', 'archive', 'reply', 'trash']);

function isUuid(id: unknown): id is string {
  return typeof id === 'string' && UUID.test(id);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toContractRule(row: RuleRow): Rule {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    enabled: row.enabled,
    when: row.when_clause,
    then: {
      add_tags: [...row.then_clause.add_tags],
      ...(row.then_clause.action ? { action: row.then_clause.action } : {}),
    },
    created_at: row.created_at.toISOString(),
  };
}

function toStoredRule(row: RuleRow): StoredRule {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    enabled: row.enabled,
    when: row.when_clause,
    then: row.then_clause,
    created_at: row.created_at.toISOString(),
  };
}

function toOverride(row: OverrideRow): SuggestionOverride {
  return {
    id: row.id,
    case_key: row.case_key,
    kind: row.suggestion_kind,
    value: row.suggestion_value,
    source: row.source,
    created_at: row.created_at.toISOString(),
  };
}

function sanitizeWhen(raw: unknown): Rule['when'] {
  if (!isPlainObject(raw)) {
    throw new ApiError(422, 'invalid_params', 'A rule needs at least one condition');
  }
  const when: Rule['when'] = {};
  for (const key of Object.keys(raw)) {
    if (!WHEN_KEYS.has(key)) {
      throw new ApiError(422, 'invalid_params', 'Unknown rule condition');
    }
    const val = raw[key];
    if (val === undefined) continue;
    if (key === 'has_attachment') {
      if (typeof val !== 'boolean') {
        throw new ApiError(422, 'invalid_params', 'has_attachment must be true or false');
      }
      when.has_attachment = val;
      continue;
    }
    if (typeof val !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Rule conditions must be text');
    }
    if (val.trim() !== '') {
      (when as Record<string, unknown>)[key] = val;
    }
  }
  if (Object.keys(when).length === 0) {
    throw new ApiError(422, 'invalid_params', 'A rule needs at least one condition');
  }
  return when;
}

function formatOfferPrompt(row: Pick<CorrectionRow, 'pattern_kind' | 'pattern_value' | 'target_kind' | 'target_value'>): string {
  const matcher = row.pattern_kind === 'sender'
    ? `from ${row.pattern_value}`
    : row.pattern_kind === 'recipient'
      ? `to ${row.pattern_value}`
      : `with "${row.pattern_value}" in subject`;
  if (row.target_kind === 'tag') {
    return `Always tag mail ${matcher} as ${row.target_value}?`;
  }
  return `Always ${row.target_value} mail ${matcher}?`;
}

function learnedRuleName(row: Pick<CorrectionRow, 'pattern_kind' | 'pattern_value' | 'target_kind' | 'target_value'>): string {
  const matcher = row.pattern_kind === 'sender'
    ? `from ${row.pattern_value}`
    : row.pattern_kind === 'recipient'
      ? `to ${row.pattern_value}`
      : `about "${row.pattern_value}"`;
  return row.target_kind === 'tag'
    ? `Tag mail ${matcher} as ${row.target_value}`
    : `${row.target_value} mail ${matcher}`;
}

function toRuleOffer(row: CorrectionRow): RuleOffer {
  const when: Rule['when'] = { [row.pattern_kind]: row.pattern_value };
  const then: RuleThen = row.target_kind === 'tag'
    ? { add_tags: [row.target_value] }
    : { add_tags: [], action: row.target_value as Exclude<MailAction, null> };
  return {
    id: row.id,
    prompt: formatOfferPrompt(row),
    pattern_kind: row.pattern_kind,
    pattern_value: row.pattern_value,
    target_kind: row.target_kind,
    target_value: row.target_value,
    correction_count: row.correction_count,
    when,
    then,
  };
}

function normalizePatternValue(kind: PatternKind, raw: string): string {
  const trimmed = raw.trim();
  if (kind === 'sender' || kind === 'recipient') return normalizeAddress(trimmed);
  return trimmed;
}

/** Rules, pattern matching, correction learning, and overridden suggestion suppression for one tenant. */
export class RulesService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly clock: Clock;

  constructor(opts: RulesServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.clock = opts.clock;
  }

  private tx<T>(work: (tx: TransactionSql) => Promise<T>): Promise<T> {
    return withTenant(this.sql, this.tenantId, work);
  }

  private async _idempotent<T>(key: string, method: string, run: (tx: TransactionSql) => Promise<T>): Promise<T> {
    checkIdempotencyKey(key);
    const outcome = await this.tx(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.tenantId}:${key}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: { method: string; value?: unknown; error?: StoredError } }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${key}`;
      if (seen && seen.response.method !== method) throw keyReused();
      if (seen) return seen;
      let stored: { ok: boolean; response: { method: string; value?: unknown; error?: StoredError } };
      try {
        const value = await run(tx);
        stored = { ok: true, response: { method, value: value === undefined ? null : value } };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) {
          if (error[k] !== undefined) extra[k] = error[k];
        }
        stored = { ok: false, response: { method, error: { status: error.status, code: error.code, message: error.message, extra } } };
      }
      await tx`
        INSERT INTO idempotency_keys (tenant_id, key, ok, response)
        VALUES (${this.tenantId}, ${key}, ${stored.ok}, ${JSON.stringify(stored.response)}::text::jsonb)`;
      return stored;
    });
    if (outcome.ok) return outcome.response.value as T;
    const e = outcome.response.error!;
    throw new ApiError(e.status, e.code, e.message, e.extra);
  }

  private async _audit(tx: TransactionSql, action: string, reason?: string | null): Promise<void> {
    await appendAuditEvent(tx, this.tenantId, {
      actorId: null,
      actorKind: 'system',
      action,
      outcome: 'committed',
      reason: reason ?? null,
      detail: { contract: true, actor: 'owner', record_ids: [], action_proposal_id: null },
    });
  }

  private async _workspaceTags(tx: TransactionSql): Promise<string[]> {
    const [row] = await tx<{ registry: Registry }[]>`SELECT registry FROM registries`;
    const def = row?.registry.facets.find((f) => f.key === 'workspace_tags');
    return (def?.options ?? []).map((o) => o.key);
  }

  private async _validateRuleFields(
    tx: TransactionSql,
    candidate: { name: unknown; when: unknown; then: unknown },
    allowActionOnly = false,
  ): Promise<{ name: string; when: Rule['when']; then: RuleThen }> {
    if (typeof candidate.name !== 'string' || candidate.name.trim() === '') {
      throw new ApiError(422, 'invalid_params', 'A rule needs a name');
    }
    const when = sanitizeWhen(candidate.when);
    if (!isPlainObject(candidate.then)) {
      throw new ApiError(422, 'invalid_params', 'A rule adds one or more of your workspace tags');
    }
    const rawTags = candidate.then.add_tags;
    const rawAction = candidate.then.action;
    if (!Array.isArray(rawTags) || rawTags.some((t) => typeof t !== 'string')) {
      throw new ApiError(422, 'invalid_params', 'A rule adds one or more of your workspace tags');
    }
    const hasAction = allowActionOnly && typeof rawAction === 'string' && VALID_ACTIONS.has(rawAction);
    if (rawTags.length === 0 && !hasAction) {
      throw new ApiError(422, 'invalid_params', 'A rule adds one or more of your workspace tags');
    }
    const validTags = await this._workspaceTags(tx);
    if (rawTags.some((t) => !validTags.includes(t))) {
      throw new ApiError(422, 'invalid_params', 'A rule adds one or more of your workspace tags');
    }
    const then: RuleThen = {
      add_tags: [...new Set(rawTags)],
      ...(hasAction ? { action: rawAction as Exclude<MailAction, null> } : {}),
    };
    if (isDestructiveRuleAction(then.action) && isSenderOnlyRuleWhen(when)) {
      throw new ApiError(
        422,
        'invalid_params',
        'Destructive rules cannot match by sender alone; include a composite signal (subject, category, list_id, or attachment state)',
      );
    }
    return { name: candidate.name, when, then };
  }

  async listRules(): Promise<Rule[]> {
    return this.tx(async (tx) => {
      const rows = await tx<RuleRow[]>`
        SELECT id, name, source, enabled, when_clause, then_clause, created_at
          FROM rules
         ORDER BY created_at ASC, id ASC`;
      return rows.map(toContractRule);
    });
  }

  async createRule(input: RuleInput, idempotencyKey: string): Promise<Rule> {
    return this._idempotent(idempotencyKey, 'createRule', async (tx) => {
      if (!isPlainObject(input)) {
        throw new ApiError(422, 'invalid_params', 'A rule needs a name, condition, and tags');
      }
      const checked = await this._validateRuleFields(tx, input);
      const now = this.clock.now();
      const id = uuidv7(now.getTime());
      const [row] = await tx<RuleRow[]>`
        INSERT INTO rules (id, tenant_id, name, source, enabled, when_clause, then_clause, created_at, updated_at)
        VALUES (${id}, ${this.tenantId}, ${checked.name}, 'owner', true,
                ${JSON.stringify(checked.when)}::text::jsonb,
                ${JSON.stringify(checked.then)}::text::jsonb, ${now}, ${now})
        RETURNING id, name, source, enabled, when_clause, then_clause, created_at`;
      await this._audit(tx, 'rule.create');
      return toContractRule(row!);
    });
  }

  async editRule(id: string, patch: RulePatch, idempotencyKey: string): Promise<Rule> {
    return this._idempotent(idempotencyKey, 'editRule', async (tx) => {
      if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such rule');
      const [existing] = await tx<RuleRow[]>`
        SELECT id, name, source, enabled, when_clause, then_clause, created_at
          FROM rules WHERE id = ${id} FOR UPDATE`;
      if (!existing) throw new ApiError(404, 'not_found', 'No such rule');
      if (!isPlainObject(patch)) {
        throw new ApiError(422, 'invalid_params', 'Rule changes must be an object');
      }
      for (const key of Object.keys(patch)) {
        if (!PATCH_KEYS.has(key)) {
          throw new ApiError(422, 'invalid_params', 'Unknown rule field');
        }
      }
      if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
        throw new ApiError(422, 'invalid_params', 'Enabled must be true or false');
      }
      const onlyTogglingOff =
        patch.enabled === false &&
        patch.name === undefined &&
        patch.when === undefined &&
        patch.then === undefined;
      const mergedThen = patch.then !== undefined
        ? (existing.then_clause.action !== undefined &&
            isPlainObject(patch.then) &&
            !('action' in patch.then)
          ? { ...patch.then, action: existing.then_clause.action }
          : patch.then)
        : existing.then_clause;
      const checked = onlyTogglingOff
        ? { name: existing.name, when: existing.when_clause, then: existing.then_clause }
        : await this._validateRuleFields(
            tx,
            {
              name: patch.name !== undefined ? patch.name : existing.name,
              when: patch.when !== undefined ? patch.when : existing.when_clause,
              then: mergedThen,
            },
            existing.then_clause.action !== undefined &&
              (!isPlainObject(mergedThen) || (mergedThen as { action?: unknown }).action !== undefined),
          );
      const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
      const now = this.clock.now();
      const [row] = await tx<RuleRow[]>`
        UPDATE rules
           SET name = ${checked.name},
               enabled = ${nextEnabled},
               when_clause = ${JSON.stringify(checked.when)}::text::jsonb,
               then_clause = ${JSON.stringify(checked.then)}::text::jsonb,
               updated_at = ${now}
         WHERE id = ${id}
         RETURNING id, name, source, enabled, when_clause, then_clause, created_at`;
      await this._audit(tx, 'rule.update');
      return toContractRule(row!);
    });
  }

  async removeRule(id: string, idempotencyKey: string): Promise<void> {
    return this._idempotent(idempotencyKey, 'removeRule', async (tx) => {
      if (!isUuid(id)) throw new ApiError(404, 'not_found', 'No such rule');
      const [existing] = await tx<{ id: string }[]>`SELECT id FROM rules WHERE id = ${id} FOR UPDATE`;
      if (!existing) throw new ApiError(404, 'not_found', 'No such rule');
      await tx`
        UPDATE rule_corrections
           SET rule_id = NULL,
               offer_state = CASE WHEN offer_state = 'accepted' THEN 'dismissed' ELSE offer_state END,
               updated_at = ${this.clock.now()}
         WHERE rule_id = ${id}`;
      await tx`DELETE FROM rules WHERE id = ${id}`;
      await this._audit(tx, 'rule.delete');
    });
  }

  /**
   * Evaluates a mail against enabled rules (owner > learned), workspace setup patterns,
   * external pattern/AI suggestions, and recorded overrides for that case.
   */
  async evaluateMail(mail: MailInput, externalSuggestions: ExternalSuggestion[] = []): Promise<EvaluationResult> {
    return this.tx(async (tx) => {
      const ruleRows = await tx<RuleRow[]>`
        SELECT id, name, source, enabled, when_clause, then_clause, created_at
          FROM rules
         ORDER BY created_at ASC, id ASC`;
      const [setupRow] = await tx<{ workspaces: SetupState['workspaces'] }[]>`SELECT workspaces FROM setups`;
      const keys = caseKeysForMail(mail);
      const overrideRows = keys.length === 0
        ? []
        : await tx<OverrideRow[]>`
            SELECT id, case_key, suggestion_kind, suggestion_value, source, created_at
              FROM suggestion_overrides
             WHERE case_key = ANY(${keys}::text[])`;

      return evaluateSuggestions({
        rules: ruleRows.map(toStoredRule),
        mail,
        workspaceSuggestions: workspacePatternSuggestions(setupRow?.workspaces ?? [], mail),
        externalSuggestions,
        overrides: overrideRows.map(toOverride),
      });
    });
  }

  /**
   * Records a correction made by the owner. One correction never offers a rule;
   * two identical corrections (same pattern + target) trigger an "Always …?" offer.
   */
  async recordCorrection(input: CorrectionInput, idempotencyKey: string): Promise<CorrectionResult> {
    return this._idempotent(idempotencyKey, 'recordCorrection', async (tx) => {
      if (input.pattern_kind !== 'sender' && input.pattern_kind !== 'recipient' && input.pattern_kind !== 'subject_has') {
        throw new ApiError(422, 'invalid_params', 'Unsupported correction pattern');
      }
      if (typeof input.pattern_value !== 'string' || input.pattern_value.trim() === '') {
        throw new ApiError(422, 'invalid_params', 'Correction needs a pattern value');
      }
      if (input.target_kind !== 'tag' && input.target_kind !== 'action') {
        throw new ApiError(422, 'invalid_params', 'Correction target must be tag or action');
      }
      if (typeof input.target_value !== 'string' || input.target_value.trim() === '') {
        throw new ApiError(422, 'invalid_params', 'Correction needs a target value');
      }
      const targetValue = input.target_value.trim();
      if (input.target_kind === 'tag') {
        const validTags = await this._workspaceTags(tx);
        if (!validTags.includes(targetValue)) {
          throw new ApiError(422, 'invalid_params', 'Target tag is not in your workspace tags');
        }
      } else if (!VALID_ACTIONS.has(targetValue)) {
        throw new ApiError(422, 'invalid_params', 'Unsupported target action');
      }

      const patternValue = normalizePatternValue(input.pattern_kind, input.pattern_value);
      if (patternValue === '') {
        throw new ApiError(422, 'invalid_params', 'Correction needs a pattern value');
      }

      // Skip offering if an enabled rule already automates this exact pattern + target.
      const existingRules = await tx<RuleRow[]>`
        SELECT id, name, source, enabled, when_clause, then_clause, created_at
          FROM rules WHERE enabled = true`;
      const alreadyCovered = existingRules.some((r) => {
        const w = r.when_clause;
        const onlySameKey = Object.keys(w).length === 1
          && typeof w[input.pattern_kind] === 'string'
          && normalizePatternValue(input.pattern_kind, w[input.pattern_kind]!) === patternValue;
        if (!onlySameKey) return false;
        return input.target_kind === 'tag'
          ? r.then_clause.add_tags.includes(targetValue)
          : r.then_clause.action === targetValue;
      });
      if (alreadyCovered) {
        return { correction_count: 0, offer: null };
      }

      const now = this.clock.now();
      const [upserted] = await tx<CorrectionRow[]>`
        INSERT INTO rule_corrections
          (id, tenant_id, pattern_kind, pattern_value, target_kind, target_value,
           correction_count, offer_state, rule_id, created_at, updated_at)
        VALUES
          (${uuidv7(now.getTime())}, ${this.tenantId}, ${input.pattern_kind}, ${patternValue},
           ${input.target_kind}, ${targetValue}, 1, 'none', null, ${now}, ${now})
        ON CONFLICT (tenant_id, pattern_kind, pattern_value, target_kind, target_value)
        DO UPDATE SET
          correction_count = rule_corrections.correction_count + 1,
          offer_state = CASE
            WHEN rule_corrections.offer_state = 'none' AND rule_corrections.correction_count + 1 >= 2
              THEN 'offered'
            ELSE rule_corrections.offer_state
          END,
          updated_at = ${now}
        RETURNING id, pattern_kind, pattern_value, target_kind, target_value,
                  correction_count, offer_state, rule_id`;
      const row = upserted!;
      await this._audit(tx, 'rule.correction');

      return {
        correction_count: row.correction_count,
        offer: row.offer_state === 'offered' ? toRuleOffer(row) : null,
      };
    });
  }

  async listRuleOffers(): Promise<RuleOffer[]> {
    return this.tx(async (tx) => {
      const rows = await tx<CorrectionRow[]>`
        SELECT id, pattern_kind, pattern_value, target_kind, target_value,
               correction_count, offer_state, rule_id
          FROM rule_corrections
         WHERE offer_state = 'offered'
         ORDER BY updated_at ASC, id ASC`;
      return rows.map(toRuleOffer);
    });
  }

  /** Accepts an offered "Always …?" prompt, creating a visible `learned` rule. */
  async acceptRuleOffer(offerId: string, idempotencyKey: string): Promise<Rule> {
    return this._idempotent(idempotencyKey, 'acceptRuleOffer', async (tx) => {
      if (!isUuid(offerId)) throw new ApiError(404, 'not_found', 'No such rule offer');
      const [offer] = await tx<CorrectionRow[]>`
        SELECT id, pattern_kind, pattern_value, target_kind, target_value,
               correction_count, offer_state, rule_id
          FROM rule_corrections
         WHERE id = ${offerId}
         FOR UPDATE`;
      if (!offer) throw new ApiError(404, 'not_found', 'No such rule offer');
      if (offer.offer_state !== 'offered') {
        throw new ApiError(409, 'proposal_not_pending', 'This rule offer was already decided');
      }
      if (offer.target_kind === 'tag') {
        const validTags = await this._workspaceTags(tx);
        if (!validTags.includes(offer.target_value)) {
          throw new ApiError(422, 'invalid_params', 'Target tag is not in your workspace tags');
        }
      }

      const now = this.clock.now();
      const ruleId = uuidv7(now.getTime());
      const when: Rule['when'] = { [offer.pattern_kind]: offer.pattern_value };
      const then: RuleThen = offer.target_kind === 'tag'
        ? { add_tags: [offer.target_value] }
        : { add_tags: [], action: offer.target_value as Exclude<MailAction, null> };
      const name = learnedRuleName(offer);

      const [ruleRow] = await tx<RuleRow[]>`
        INSERT INTO rules (id, tenant_id, name, source, enabled, when_clause, then_clause, created_at, updated_at)
        VALUES (${ruleId}, ${this.tenantId}, ${name}, 'learned', true,
                ${JSON.stringify(when)}::text::jsonb,
                ${JSON.stringify(then)}::text::jsonb, ${now}, ${now})
        RETURNING id, name, source, enabled, when_clause, then_clause, created_at`;

      await tx`
        UPDATE rule_corrections
           SET offer_state = 'accepted',
               rule_id = ${ruleId},
               updated_at = ${now}
         WHERE id = ${offer.id}`;
      await this._audit(tx, 'rule.create', 'learned');
      return toContractRule(ruleRow!);
    });
  }

  async dismissRuleOffer(offerId: string, idempotencyKey: string): Promise<void> {
    return this._idempotent(idempotencyKey, 'dismissRuleOffer', async (tx) => {
      if (!isUuid(offerId)) throw new ApiError(404, 'not_found', 'No such rule offer');
      const [offer] = await tx<CorrectionRow[]>`
        SELECT id, offer_state FROM rule_corrections WHERE id = ${offerId} FOR UPDATE`;
      if (!offer) throw new ApiError(404, 'not_found', 'No such rule offer');
      if (offer.offer_state !== 'offered') {
        throw new ApiError(409, 'proposal_not_pending', 'This rule offer was already decided');
      }
      await tx`
        UPDATE rule_corrections
           SET offer_state = 'dismissed', updated_at = ${this.clock.now()}
         WHERE id = ${offer.id}`;
      await this._audit(tx, 'rule.offer_dismiss');
    });
  }

  /** Records an overridden suggestion so the same suggestion is not offered again for that case. */
  async recordOverride(input: OverrideInput, idempotencyKey: string): Promise<SuggestionOverride> {
    return this._idempotent(idempotencyKey, 'recordOverride', async (tx) => {
      if (typeof input.case_key !== 'string' || input.case_key.trim() === '') {
        throw new ApiError(422, 'invalid_params', 'An override needs a case key');
      }
      if (input.kind !== 'tag' && input.kind !== 'action') {
        throw new ApiError(422, 'invalid_params', 'Override kind must be tag or action');
      }
      if (typeof input.value !== 'string' || input.value.trim() === '') {
        throw new ApiError(422, 'invalid_params', 'An override needs a suggested value');
      }
      const source = input.source ?? 'suggestion';
      if (!['owner', 'learned', 'pattern', 'ai', 'suggestion'].includes(source)) {
        throw new ApiError(422, 'invalid_params', 'Unsupported suggestion source');
      }

      const caseKey = input.case_key.trim();
      const value = input.value.trim();
      const now = this.clock.now();
      const [row] = await tx<OverrideRow[]>`
        INSERT INTO suggestion_overrides
          (id, tenant_id, case_key, suggestion_kind, suggestion_value, source, created_at)
        VALUES
          (${uuidv7(now.getTime())}, ${this.tenantId}, ${caseKey}, ${input.kind}, ${value}, ${source}, ${now})
        ON CONFLICT (tenant_id, case_key, suggestion_kind, suggestion_value) DO UPDATE
           SET source = EXCLUDED.source
        RETURNING id, case_key, suggestion_kind, suggestion_value, source, created_at`;
      await this._audit(tx, 'rule.override');
      return toOverride(row!);
    });
  }

  async listOverrides(caseKey?: string): Promise<SuggestionOverride[]> {
    return this.tx(async (tx) => {
      const rows = caseKey !== undefined
        ? await tx<OverrideRow[]>`
            SELECT id, case_key, suggestion_kind, suggestion_value, source, created_at
              FROM suggestion_overrides
             WHERE case_key = ${caseKey.trim()}
             ORDER BY created_at ASC, id ASC`
        : await tx<OverrideRow[]>`
            SELECT id, case_key, suggestion_kind, suggestion_value, source, created_at
              FROM suggestion_overrides
             ORDER BY created_at ASC, id ASC`;
      return rows.map(toOverride);
    });
  }
}
