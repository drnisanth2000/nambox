// Background Presidio + OpenRouter AI suggestion runner for ordinary (non-patient) mail.
// Enforces:
//   - Fail-closed skip on held/patient/PHI/trashed mail (never leaves via ordinary path).
//   - Single-concurrency FIFO Presidio serialization (`SerializedPresidioClient`) to protect the 768 MB container.
//   - Atomic pre-flight `BudgetService.trySpend` before Presidio/OpenRouter (handles cap, pause, Today question, queue).
//   - Zero Data Retention (`zeroDataRetention: true`) + C2 Presidio encode + C3 leak check (via AiAsker).
//   - Sanitized `AuditBlockLog` on leak blocks (hit kinds + strict flag only; zero mail content).
//   - Study blinding: enrolls in StudyService first and suppresses unblinded duplicate Approvals cards for study mails.
//   - Outside Study: deduplicates against RulesService proposals; never auto-approves or sends.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import type { BudgetName, NamBoxApi, RecordView } from '../../../web/src/api/contract.js';
import { appendAuditEvent } from '../db/audit.js';
import { withTenant } from '../db/tenant.js';
import type { EvaluationResult } from '../rules/types.js';
import type { BudgetService } from '../study/budget.js';
import type { StudyService } from '../study/study.js';
import type { AiAsker, AskResult, BudgetGate } from './ask/ask.js';
import type { KnownParty } from './encode/encoder.js';
import type { Finding, PresidioClient } from './encode/presidio.js';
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
 * Serializes all `PresidioClient.analyze()` calls through a single-concurrency FIFO chain
 * so concurrent Inbox Refresh (`syncNow()`) and background sync rounds never execute spaCy
 * simultaneously inside the single 768 MB Presidio container.
 */
export class SerializedPresidioClient implements PresidioClient {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly inner: PresidioClient) {}

  analyze(text: string): Promise<Finding[]> {
    const run = this.tail.then(
      () => this.inner.analyze(text),
      () => this.inner.analyze(text),
    );
    this.tail = run.catch(() => {});
    return run;
  }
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
  api: Pick<NamBoxApi, 'getRecord' | 'getRegistry' | 'createProposal' | 'createActionProposal'>;
  asker: Pick<AiAsker, 'ask'>;
  mail: RecordView;
  rulesResult: EvaluationResult;
  model: string;
  study?: Pick<StudyService, 'enrollMail'> & Partial<Pick<StudyService, 'checkEligibility'>>;
  budgets?: Pick<BudgetService, 'trySpend'>;
  /** Optional pre-flight check that an OpenRouter API key is configured before charging budget. */
  hasApiKey?: () => Promise<boolean>;
  /** Set when BudgetService.drainPausedCalls already atomically claimed and charged this call. */
  skipBudgetReservation?: boolean;
  /** Budget class authorized by BudgetService.drainPausedCalls (must match targetBudget). */
  reservedBudget?: BudgetName;
  /** Optional set of `${mailId}:${versionId}` keys already processed by AI (prevents repeat spend on PDF retry). */
  completedMailVersions?: Set<string>;
  /** Conservative per-call USD estimate charged atomically before OpenRouter (default 0.002). */
  estimatedCostUsd?: number;
}

export interface AiSuggestionRunResult {
  askResult: AskResult | null;
  proposalsCreated: number;
  studyEnrolled: boolean;
  studyDeferred?: boolean;
}

function knownPartiesOf(mail: RecordView): KnownParty[] {
  const parties: KnownParty[] = [];
  const sender = asString(mail.current.fields.sender).trim().toLowerCase();
  const senderName = asString(mail.current.fields.sender_name).trim();
  if (sender || senderName) {
    parties.push({
      kind: 'person',
      names: senderName ? [senderName] : [],
      ...(sender ? { addresses: [sender] } : {}),
      role: 'correspondent',
    });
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
  const parsed = new Date(mail.current.created_at);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

export async function suggestForImportedMail(o: SuggestForMailOptions): Promise<AiSuggestionRunResult> {
  if (o.mail.kind !== 'mail' || o.mail.current.trashed || isHeldOrPhi(o.mail)) {
    return { askResult: null, proposalsCreated: 0, studyEnrolled: false };
  }

  const versionKey = `${o.mail.id}:${o.mail.current.id}`;
  const arrivedAt = arrivedAtOf(o.mail);

  // Determine Study eligibility BEFORE spending so Study mail uses the 'study' budget,
  // already-enrolled mail is never charged again on triage retries, and blinding stays intact.
  let targetBudget: BudgetName = 'ordinary';
  if (o.study?.checkEligibility) {
    const eligibility = await o.study.checkEligibility(o.mail.id, arrivedAt);
    if (eligibility === 'already_enrolled') {
      return { askResult: null, proposalsCreated: 0, studyEnrolled: true };
    }
    if (eligibility === 'eligible') {
      targetBudget = 'study';
    }
  }

  // On deferred replay, never use a reservation from one budget class (e.g. 'study')
  // to dispatch under a different budget class (e.g. 'ordinary' if Study cap filled).
  if (o.reservedBudget && o.reservedBudget !== targetBudget) {
    return { askResult: null, proposalsCreated: 0, studyEnrolled: false };
  }

  if (o.completedMailVersions?.has(versionKey)) {
    return { askResult: null, proposalsCreated: 0, studyEnrolled: false };
  }

  if (o.hasApiKey && !(await o.hasApiKey())) {
    // Keep Study-eligible mail blind if API key is temporarily missing during a retryable triage.
    return {
      askResult: null,
      proposalsCreated: 0,
      studyEnrolled: false,
      ...(targetBudget === 'study' ? { studyDeferred: true } : {}),
    };
  }

  // Load workspace tags BEFORE charging budget so a registry error never depletes monthly caps.
  const registry = await o.api.getRegistry();
  const workspaceTags = (registry.facets.find((f) => f.key === 'workspace_tags')?.options ?? [])
    .map((opt) => opt.key);

  const estimatedCostUsd = o.estimatedCostUsd ?? 0.002;

  // Reserve/charge atomically BEFORE calling Presidio/OpenRouter so cap boundaries,
  // budget pauses, Today questions, and queued_calls logging happen under the budget lock.
  if (o.budgets && !o.skipBudgetReservation) {
    const spend = await o.budgets.trySpend({
      budget: targetBudget,
      costUsd: estimatedCostUsd,
      mailId: o.mail.id,
      model: o.model,
    });
    if (!spend.allowed) {
      return {
        askResult: {
          ok: false,
          reason: 'budget_refused',
          detail: spend.paused ? `${targetBudget} AI budget is paused` : `${targetBudget} AI budget limit reached`,
        },
        proposalsCreated: 0,
        studyEnrolled: false,
        ...(targetBudget === 'study' && spend.queuedCallId ? { studyDeferred: true } : {}),
      };
    }
  }

  const subject = asString(o.mail.current.fields.title).slice(0, 500);
  const body = (o.mail.current.body ?? '').slice(0, MAX_SNIPPET_CHARS);

  const askResult = await o.asker.ask({
    mailId: o.mail.id,
    model: o.model,
    budget: targetBudget,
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

  const { suggestion } = askResult;
  const rationale = suggestion.summary.trim()
    ? `AI suggestion: ${suggestion.summary.trim()}`
    : 'AI suggestion';

  // 1. Enroll ordinary mail into the blind side-by-side Study (Rules vs AI) first.
  // When enrolled, keep the Study blind by suppressing separate unblinded Approvals cards.
  let studyEnrolled = false;
  if (o.study) {
    const aiAction = suggestion.action === 'keep'
      || suggestion.action === 'archive'
      || suggestion.action === 'reply'
      || suggestion.action === 'trash'
      ? suggestion.action
      : null;
    const card = await o.study.enrollMail({
      mailId: o.mail.id,
      phi: false,
      arrivedAt,
      rulesChoice: o.rulesResult.choice,
      aiChoice: {
        tags: [...suggestion.knownTags],
        action: aiAction,
      },
      model: o.model,
      costMicros: Math.round(estimatedCostUsd * 1_000_000),
    });
    studyEnrolled = card.in_study;
  }

  const markCompleted = () => {
    if (!o.completedMailVersions) return;
    if (o.completedMailVersions.size >= 500) {
      const oldest = o.completedMailVersions.values().next().value;
      if (oldest) o.completedMailVersions.delete(oldest);
    }
    o.completedMailVersions.add(versionKey);
  };

  if (studyEnrolled) {
    markCompleted();
    return { askResult, proposalsCreated: 0, studyEnrolled: true };
  }

  // 2. Outside Study: propose known workspace tags & body-less actions not already proposed by Rules.
  // When running from BudgetService.drainPausedCalls (skipBudgetReservation=true), OpenRouter has
  // already responded and been billed; retry once against the latest record version on 409 record_moved,
  // and never throw post-OpenRouter write errors back to drainPausedCalls where they would refund/re-call.
  let proposalsCreated = 0;
  try {
    const proposeTagsFor = async (targetMail: RecordView): Promise<boolean> => {
      const currentTags = new Set(asStringArray(targetMail.current.fields.workspace_tags));
      const ruleNewTags = o.rulesResult.choice.tags.filter((t) => !currentTags.has(t)).sort();
      const aiNewTags = suggestion.knownTags.filter((t) => !currentTags.has(t)).sort();
      if (aiNewTags.length === 0 || sameSortedStrings(aiNewTags, ruleNewTags)) return false;
      const mergedTags = [...new Set([...currentTags, ...aiNewTags])].sort();
      const tagHash = createHash('sha256').update(aiNewTags.join(',')).digest('hex').slice(0, 16);
      const key = `ai-tags:${targetMail.id}:${targetMail.current.id}:${tagHash}`;
      await o.api.createProposal(
        {
          origin: 'agent',
          rationale,
          items: [{
            record_id: targetMail.id,
            base_version_id: targetMail.current.id,
            set: { workspace_tags: mergedTags },
          }],
        },
        key,
      );
      return true;
    };

    try {
      if (await proposeTagsFor(o.mail)) proposalsCreated += 1;
    } catch (tagErr) {
      if (o.skipBudgetReservation && (tagErr as { code?: string })?.code === 'record_moved') {
        const fresh = await o.api.getRecord(o.mail.id);
        if (fresh.kind === 'mail' && !fresh.current.trashed && !isHeldOrPhi(fresh)) {
          if (await proposeTagsFor(fresh)) proposalsCreated += 1;
        }
      } else {
        throw tagErr;
      }
    }

    if (
      (suggestion.action === 'archive' || suggestion.action === 'trash')
      && suggestion.action !== o.rulesResult.choice.action
    ) {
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
  } catch (err) {
    if (!o.skipBudgetReservation) throw err;
    return { askResult, proposalsCreated, studyEnrolled: false };
  }

  markCompleted();
  return { askResult, proposalsCreated, studyEnrolled: false };
}
