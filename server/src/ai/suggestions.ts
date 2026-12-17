// Background Presidio + OpenRouter AI suggestion runner for ordinary (non-patient) mail.
// Enforces:
//   - Fail-closed skip on held/patient/PHI/trashed mail (never leaves via ordinary path).
//   - Zero Data Retention (zeroDataRetention: true) + C2 Presidio encode + C3 leak check (via AiAsker).
//   - BudgetService monthly caps (ordinary budget) + sanitized AuditBlockLog on leak blocks.
//   - Approval-gated proposals only (origin: 'agent'); never auto-approves or sends.
//   - Side-by-side Study enrollment (StudyService.enrollMail) when StudyService is wired.
import type { Sql } from 'postgres';
import type { BudgetName, NamBoxApi, RecordView } from '../../../web/src/api/contract.js';
import { appendAuditEvent } from '../db/audit.js';
import { withTenant } from '../db/tenant.js';
import type { EvaluationResult } from '../rules/types.js';
import type { BudgetService } from '../study/budget.js';
import type { StudyService } from '../study/study.js';
import type { AiAsker, AskResult, BudgetGate } from './ask/ask.js';
import type { KnownParty } from './encode/encoder.js';
import type { BlockLog, LeakBlock } from './leak/leak.js';

const MAX_SNIPPET_CHARS = 2_000;

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function isHeldOrPhi(mail: RecordView): boolean {
  return typeof mail.current.fields.held === 'string' || mail.current.fields.sensitivity === 'phi';
}

/**
 * Adapts C8's BudgetService into C5's AiAsker BudgetGate.
 * Refuses before Presidio/OpenRouter when the target budget is paused or at/over its monthly cap.
 */
export function createBudgetGate(budgets: Pick<BudgetService, 'getBudgets'>): BudgetGate {
  return {
    async check(budget: BudgetName): Promise<{ ok: true } | { ok: false; reason: string }> {
      const state = await budgets.getBudgets();
      const target = state[budget];
      if (target.paused) {
        return { ok: false, reason: `${budget} AI budget is paused` };
      }
      if (target.spent_usd >= target.limit_usd) {
        return { ok: false, reason: `${budget} AI budget limit reached` };
      }
      return { ok: true };
    },
  };
}

/**
 * Persists sanitized C3 leak-block events to the tenant-scoped hash-chained audit log.
 * Never records mail content, sender, or matched text — only hit categories and strict flag.
 */
export class AuditBlockLog implements BlockLog {
  constructor(private readonly o: { sql: Sql; tenantId: string }) {}

  async record(block: LeakBlock): Promise<void> {
    await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: null,
        actorKind: 'system',
        action: 'ai.leak_blocked',
        outcome: 'refused',
        reason: 'leak_check_hit',
        detail: {
          strict: block.strict,
          hits: [...block.hits],
        },
      });
    });
  }
}

export interface SuggestForMailOptions {
  api: Pick<NamBoxApi, 'getRegistry' | 'createProposal' | 'createActionProposal'>;
  asker: Pick<AiAsker, 'ask'>;
  mail: RecordView;
  rulesResult: EvaluationResult;
  model: string;
  study?: Pick<StudyService, 'enrollMail'>;
  budgets?: Pick<BudgetService, 'trySpend'>;
  /** Conservative per-call USD estimate when OpenRouter omits exact cost (default 0.002). */
  estimatedCostUsd?: number;
}

export interface AiSuggestionRunResult {
  askResult: AskResult | null;
  proposalsCreated: number;
  studyEnrolled: boolean;
}

function knownPartiesOf(mail: RecordView): KnownParty[] {
  const parties: KnownParty[] = [];
  const sender = asString(mail.current.fields.sender).trim().toLowerCase();
  if (sender) {
    parties.push({ kind: 'person', names: [], addresses: [sender], role: 'sender' });
  }
  const recipients = asStringArray(mail.current.fields.to)
    .map((r) => r.trim().toLowerCase())
    .filter(Boolean);
  if (recipients.length > 0) {
    parties.push({ kind: 'person', names: [], addresses: recipients, role: 'recipient' });
  }
  return parties;
}

function arrivedAtOf(mail: RecordView): Date {
  const raw = asString(mail.current.fields.sent_at) || mail.current.created_at;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

export async function suggestForImportedMail(o: SuggestForMailOptions): Promise<AiSuggestionRunResult> {
  if (o.mail.kind !== 'mail' || o.mail.current.trashed || isHeldOrPhi(o.mail)) {
    return { askResult: null, proposalsCreated: 0, studyEnrolled: false };
  }

  const registry = await o.api.getRegistry();
  const workspaceTags = (registry.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])
    .map((opt) => opt.key);

  const subject = asString(o.mail.current.fields.title).slice(0, 500);
  const body = (o.mail.current.body ?? '').slice(0, MAX_SNIPPET_CHARS);

  const askResult = await o.asker.ask({
    mailId: o.mail.id,
    model: o.model,
    budget: 'ordinary',
    phi: false,
    zeroDataRetention: true,
    encodeInput: {
      parties: knownPartiesOf(o.mail),
      fields: {
        subject,
        body,
      },
    },
    promptConfig: {
      workspaceTags,
      generalRules: [],
    },
  });

  if (!askResult.ok) {
    return { askResult, proposalsCreated: 0, studyEnrolled: false };
  }

  // Record spend against the ordinary monthly budget (never blocks already-completed suggestion).
  if (o.budgets) {
    await o.budgets.trySpend({
      budget: 'ordinary',
      costUsd: o.estimatedCostUsd ?? 0.002,
      mailId: o.mail.id,
      model: o.model,
    }).catch(() => {});
  }

  let proposalsCreated = 0;
  const { suggestion } = askResult;
  const rationale = suggestion.summary.trim() || 'AI suggestion';

  // 1. Propose known workspace tags not already present on the mail (never auto-applied).
  const currentTags = new Set(asStringArray(o.mail.current.fields.workspace_tags));
  const newTags = suggestion.knownTags.filter((t) => !currentTags.has(t)).sort();
  if (newTags.length > 0) {
    const mergedTags = [...new Set([...currentTags, ...newTags])].sort();
    const key = `ai-tags:${o.mail.id}:${o.mail.current.id}:${newTags.join(',')}`;
    await o.api.createProposal(
      {
        origin: 'agent',
        rationale,
        items: [{
          record_id: o.mail.id,
          base_version_id: o.mail.current.id,
          set: { workspace_tags: mergedTags },
        }],
      },
      key,
    );
    proposalsCreated += 1;
  }

  // 2. Propose body-less actions (archive / trash) for owner approval (never auto-approved).
  if (suggestion.action === 'archive' || suggestion.action === 'trash') {
    const actionType = suggestion.action === 'archive' ? 'mail.archive' : 'mail.trash';
    const key = `ai-action:${o.mail.id}:${actionType}`;
    await o.api.createActionProposal(
      actionType,
      { mail_id: o.mail.id },
      rationale,
      o.mail.id,
      key,
    );
    proposalsCreated += 1;
  }

  // 3. Enroll ordinary mail into the blind side-by-side Study (Rules vs AI) when active.
  let studyEnrolled = false;
  if (o.study) {
    const aiAction = suggestion.action === 'keep'
      || suggestion.action === 'archive'
      || suggestion.action === 'reply'
      || suggestion.action === 'trash'
      ? suggestion.action
      : null;
    await o.study.enrollMail({
      mailId: o.mail.id,
      phi: false,
      arrivedAt: arrivedAtOf(o.mail),
      rulesChoice: o.rulesResult.choice,
      aiChoice: {
        tags: [...suggestion.knownTags],
        action: aiAction,
      },
      model: o.model,
    });
    studyEnrolled = true;
  }

  return { askResult, proposalsCreated, studyEnrolled };
}
