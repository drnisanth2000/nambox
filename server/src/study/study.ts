// C7, the side-by-side study (decisions 220, 228, 229).
// Each enrolled non-patient mail gets a rules proposal and an AI proposal in random recorded
// left/right order with neutral labels ("Suggestion 1", "Suggestion 2"); on a random 1 in 10
// both stay hidden until the owner decides. One of the four outcomes (both_agreed, only_rules,
// only_ai, neither) is recorded with timing in content-free telemetry (phi = false).
// Stops at 1,000 mails or 6 months. Day-30, day-60 and day-90 interim looks never end the study.
// Patient (phi = true) mail is never counted toward the 1,000 and writes no telemetry row.
import { randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { MailChoice, StudyCard, StudyOutcome, StudyProposal } from '../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { assignStudySlot, type Rng } from './random.js';

export const STUDY_MAX_MAILS = 1000;
const STUDY_WINDOW_MONTHS = 6;
export const STUDY_ENTRY_KIND = 'study_entry';
const ENTRY_KIND = STUDY_ENTRY_KIND;
const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALLOWED_ACTIONS = new Set(['keep', 'archive', 'reply', 'trash']);

function defaultRng(): number {
  return randomBytes(4).readUInt32BE(0) / 0x1_0000_0000;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  value?: StudyCard;
  error?: StoredError;
}

export interface EnrollMailInput {
  mailId: string;
  /** True for patient / clinical mail: excluded from study count and writes no telemetry row (220). */
  phi: boolean;
  arrivedAt: Date;
  rulesChoice: MailChoice;
  aiChoice: MailChoice;
  /** Stable structural shape identifier (defaults to a generated UUID when omitted). */
  shapeId?: string;
  /** True when no active SOP/rule matched this mail shape (defaults to false). */
  novelShape?: boolean;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  costMicros?: number;
}

export interface InterimLookReport {
  day: 30 | 60 | 90;
  enrolled: number;
  decided: number;
  outcomes: Record<StudyOutcome, number>;
  /** Interim looks never stop the study early. */
  studyEnded: false;
}

interface EntryFields {
  mail_id: string;
  blind: boolean;
  rules_on_left: boolean;
  rules_choice: MailChoice;
  ai_choice: MailChoice;
  arrived_at: string;
  decided_at: string | null;
  outcome: StudyOutcome | null;
  chosen?: MailChoice;
  rules_event_id: string;
  ai_event_id: string;
}

interface EntryRow {
  record_id: string;
  version_id: string;
  fields: EntryFields;
}

export interface StudyServiceOptions {
  sql: Sql;
  tenantId: string;
  /** When the study started; mails arriving before studyStart or at/after studyStart + 6 months are excluded. */
  studyStart: Date;
  /** Override max enrolled mails (defaults to 1,000). Must be a positive integer. */
  maxMails?: number;
  /** Seeded PRNG (defaults to CSPRNG entropy via node:crypto). */
  rng?: Rng;
  seedVersion?: number;
  now?: () => Date;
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

export class StudyService {
  private readonly maxMails: number;
  private readonly studyStart: Date;
  private readonly studyEnd: Date;
  private readonly rng: Rng;
  private readonly seedVersion: number;
  private readonly now: () => Date;

  constructor(private readonly o: StudyServiceOptions) {
    if (!(o.studyStart instanceof Date) || Number.isNaN(o.studyStart.getTime())) {
      throw new RangeError('studyStart must be a valid Date');
    }
    const maxMails = o.maxMails ?? STUDY_MAX_MAILS;
    if (!Number.isInteger(maxMails) || maxMails < 1) {
      throw new RangeError('maxMails must be a positive integer');
    }
    this.maxMails = maxMails;
    this.studyStart = new Date(o.studyStart.getTime());
    this.studyEnd = addMonthsUtc(this.studyStart, STUDY_WINDOW_MONTHS);
    this.rng = o.rng ?? defaultRng;
    this.seedVersion = o.seedVersion ?? 1;
    this.now = o.now ?? (() => new Date());
  }

  /** Calendar-correct end of the 6-month Study window (matches BudgetService.studyEnd). */
  get endDate(): Date {
    return new Date(this.studyEnd.getTime());
  }

  /** Whether the study window is still open at `at` given `enrolledCount`. */
  isWindowOpen(at: Date, enrolledCount: number): boolean {
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;
    return enrolledCount < this.maxMails
      && at.getTime() >= this.studyStart.getTime()
      && at.getTime() < this.studyEnd.getTime();
  }

  /**
   * Read-only pre-flight check for background AI budget selection:
   * returns 'already_enrolled' if the mail already has a Study entry,
   * 'eligible' if it is within the 1,000-mail / 6-month Study window,
   * or 'outside' otherwise.
   */
  async checkEligibility(mailId: string, arrivedAt: Date): Promise<'already_enrolled' | 'eligible' | 'outside'> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const existing = await this.loadByMailId(tx, mailId);
      if (existing) return 'already_enrolled';
      if (!this.isWindowOpen(arrivedAt, 0)) return 'outside';
      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM records WHERE kind = ${ENTRY_KIND}`;
      return this.isWindowOpen(arrivedAt, countRow?.n ?? 0) ? 'eligible' : 'outside';
    });
  }

  /**
   * Enrolls one mail if it is non-patient (`phi === false`) and within the 1,000-mail / 6-month window.
   * Returns the StudyCard (with `in_study: false` when excluded).
   */
  async enrollMail(input: EnrollMailInput): Promise<StudyCard> {
    if (!(input.arrivedAt instanceof Date) || Number.isNaN(input.arrivedAt.getTime())) {
      throw new ApiError(422, 'invalid_params', 'arrivedAt must be a valid Date');
    }
    if (input.phi) {
      // Decision 220: patient mail is never counted toward the 1,000 and writes no telemetry row.
      return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
    }
    if (!this.isWindowOpen(input.arrivedAt, 0)) {
      return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
    }
    const rulesChoice = validateAndNormalizeChoice(input.rulesChoice);
    const aiChoice = validateAndNormalizeChoice(input.aiChoice);

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:study`}, 0))`;
      const existing = await this.loadByMailId(tx, input.mailId);
      if (existing) return toCard(existing.fields);

      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM records WHERE kind = ${ENTRY_KIND}`;
      if (!this.isWindowOpen(input.arrivedAt, countRow?.n ?? 0)) {
        return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
      }

      const slot = assignStudySlot(this.rng);
      const rulesEventId = uuidv7();
      const aiEventId = uuidv7();
      const shapeId = input.shapeId && UUID.test(input.shapeId) ? input.shapeId : uuidv7();
      const novelShape = input.novelShape ?? false;
      const arm = slot.blind
        ? 'blind_holdout'
        : (slot.rulesOnLeft ? 'side_by_side_rules_left' : 'side_by_side_ai_left');

      // Only link object_id when the mail record actually exists in `records` (FK constraint).
      let objectId: string | null = null;
      if (UUID.test(input.mailId)) {
        const found = await tx`SELECT 1 FROM records WHERE id = ${input.mailId} LIMIT 1`;
        if (found.length > 0) objectId = input.mailId;
      }

      // Write content-free telemetry rows (phi = false, ZERO mail text).
      // Rules uses attempt_seq = 1 and LLM uses attempt_seq = 2 so monthly_touch_rate counts
      // each mail once in objects_arrived.
      await tx`
        INSERT INTO telemetry.engine_events
          (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
           cost_micros, shape_id, novel_shape, arm, seed_version, phi)
        VALUES
          (${rulesEventId}, ${this.o.tenantId}, ${objectId}, 1, ${input.arrivedAt}, 'gmail', 'inbox',
           'rule', 'resolved', 0, ${shapeId}, ${novelShape}, ${arm}, ${this.seedVersion}, false)`;
      await tx`
        INSERT INTO telemetry.engine_events
          (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
           model, prompt_tokens, completion_tokens, cost_micros, shape_id, novel_shape, arm, seed_version, phi)
        VALUES
          (${aiEventId}, ${this.o.tenantId}, ${objectId}, 2, ${input.arrivedAt}, 'gmail', 'inbox',
           'llm', 'resolved', ${input.model ?? 'candidate-model'}, ${input.promptTokens ?? 0},
           ${input.completionTokens ?? 0}, ${input.costMicros ?? 0}, ${shapeId}, ${novelShape},
           ${arm}, ${this.seedVersion}, false)`;

      const fields: EntryFields = {
        mail_id: input.mailId,
        blind: slot.blind,
        rules_on_left: slot.rulesOnLeft,
        rules_choice: rulesChoice,
        ai_choice: aiChoice,
        arrived_at: input.arrivedAt.toISOString(),
        decided_at: null,
        outcome: null,
        rules_event_id: rulesEventId,
        ai_event_id: aiEventId,
      };
      const content: VersionContent = {
        fields: { title: 'Study entry', ...(fields as unknown as { [k: string]: Json }) },
        body: '',
        attachments: [],
        trashed: false,
      };
      await createRecord(tx, this.o.tenantId, {
        kind: ENTRY_KIND,
        content,
        actor: SYSTEM,
        source: 'system',
        action: 'study.enroll',
      });
      return toCard(fields);
    });
  }

  /** Returns the StudyCard for one mail. On a blind mail, proposals stay null until decided. */
  async getStudyCard(mailId: string): Promise<StudyCard> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadByMailId(tx, mailId);
      if (!row) {
        return { mail_id: mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
      }
      return toCard(row.fields);
    });
  }

  /** Records the owner's decision, computes the four-way outcome, and writes timing to telemetry. */
  async decideStudyMail(mailId: string, choice: MailChoice, idempotencyKey: string): Promise<StudyCard> {
    checkIdempotencyKey(idempotencyKey);
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:${idempotencyKey}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: IdempotencyEnvelope }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${idempotencyKey}`;
      if (seen && seen.response.method !== 'decideStudyMail') throw keyReused();
      if (seen) {
        return seen.ok
          ? { ok: true as const, value: seen.response.value! }
          : { ok: false as const, error: seen.response.error! };
      }

      try {
        const normalized = validateAndNormalizeChoice(choice);
        const decidedAt = this.now();
        const row = await this.loadByMailId(tx, mailId, true);
        if (!row) throw new ApiError(404, 'not_found', 'This mail is not in the study');
        if (row.fields.decided_at !== null) {
          throw new ApiError(409, 'proposal_not_pending', 'This study mail was already decided');
        }

        const matchedRules = sameChoice(normalized, row.fields.rules_choice);
        const matchedAi = sameChoice(normalized, row.fields.ai_choice);
        const studyOutcome: StudyOutcome = matchedRules && matchedAi
          ? 'both_agreed'
          : matchedRules ? 'only_rules' : matchedAi ? 'only_ai' : 'neither';

        const nextFields: EntryFields = {
          ...row.fields,
          decided_at: decidedAt.toISOString(),
          outcome: studyOutcome,
          chosen: normalized,
        };
        await changeRecord(tx, this.o.tenantId, {
          recordId: row.record_id,
          baseVersionId: row.version_id,
          content: {
            fields: { title: 'Study entry', ...(nextFields as unknown as { [k: string]: Json }) },
            body: '',
            attachments: [],
            trashed: false,
          },
          actor: { id: this.o.tenantId, kind: 'owner' },
          source: 'owner_edit',
          action: 'study.decide',
        });

        // Content-free telemetry decision rows (timing + matched_proposal, zero mail text).
        await tx`
          INSERT INTO telemetry.owner_decisions (decision_id, tenant_id, event_id, action, matched_proposal, decided_at)
          VALUES
            (${uuidv7()}, ${this.o.tenantId}, ${row.fields.rules_event_id},
             ${matchedRules ? 'approved' : 'edited'}, ${matchedRules}, ${decidedAt}),
            (${uuidv7()}, ${this.o.tenantId}, ${row.fields.ai_event_id},
             ${matchedAi ? 'approved' : 'edited'}, ${matchedAi}, ${decidedAt})`;

        const card = toCard(nextFields);
        const envelope: IdempotencyEnvelope = { method: 'decideStudyMail', value: card };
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
        const envelope: IdempotencyEnvelope = { method: 'decideStudyMail', error: storedErr };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, false, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: false as const, error: storedErr };
      }
    });

    if (outcome.ok) return outcome.value;
    throw new ApiError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  }

  /** Day-30, day-60, and day-90 interim looks: summarize counts/outcomes and NEVER end the study. */
  async interimLook(day: 30 | 60 | 90): Promise<InterimLookReport> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ outcome: StudyOutcome | null }[]>`
        SELECT v.fields->>'outcome' AS outcome
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${ENTRY_KIND}
          AND v.fields->>'study_mode' IS DISTINCT FROM 'three_way'`;
      const outcomes: Record<StudyOutcome, number> = {
        both_agreed: 0,
        only_rules: 0,
        only_ai: 0,
        neither: 0,
      };
      let decided = 0;
      for (const r of rows) {
        if (r.outcome && r.outcome in outcomes) {
          outcomes[r.outcome] += 1;
          decided += 1;
        }
      }
      return { day, enrolled: rows.length, decided, outcomes, studyEnded: false };
    });
  }

  private async loadByMailId(tx: TransactionSql, mailId: string, forUpdate = false): Promise<EntryRow | undefined> {
    if (forUpdate) {
      // Lock the record row first (without joining current_version_id) so a concurrent decide()
      // advancing current_version_id still resolves the record and hits 409 instead of 404.
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${ENTRY_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.id = r.current_version_id
              AND v.fields->>'study_mode' IS DISTINCT FROM 'three_way'
              AND v.fields->>'mail_id' = ${mailId}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return undefined;
      const [row] = await tx<EntryRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}
          AND v.fields->>'study_mode' IS DISTINCT FROM 'three_way'`;
      return row;
    }
    const [row] = await tx<EntryRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${ENTRY_KIND}
        AND v.fields->>'study_mode' IS DISTINCT FROM 'three_way'
        AND v.fields->>'mail_id' = ${mailId}
      LIMIT 1`;
    return row;
  }
}

export function validateAndNormalizeChoice(c: unknown): MailChoice {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) {
    throw new ApiError(422, 'invalid_params', 'Choice must be an object with tags and action');
  }
  const obj = c as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'tags' && key !== 'action') {
      throw new ApiError(422, 'invalid_params', `Unknown choice field: ${key}`);
    }
  }
  if (!Array.isArray(obj.tags) || !obj.tags.every((t): t is string => typeof t === 'string')) {
    throw new ApiError(422, 'invalid_params', 'Choice tags must be an array of strings');
  }
  if (obj.action !== null && (typeof obj.action !== 'string' || !ALLOWED_ACTIONS.has(obj.action))) {
    throw new ApiError(422, 'invalid_params', 'Choice action must be keep, archive, reply, trash, or null');
  }
  return {
    tags: [...new Set(obj.tags)].sort(),
    action: obj.action as MailChoice['action'],
  };
}

export function sameChoice(a: MailChoice, b: MailChoice): boolean {
  if (a.action !== b.action) return false;
  const aTags = [...a.tags].sort();
  const bTags = [...b.tags].sort();
  return aTags.length === bTags.length && aTags.every((t, i) => t === bTags[i]);
}

function toCard(f: EntryFields): StudyCard {
  const decided = f.decided_at !== null;
  if (f.blind && !decided) {
    return { mail_id: f.mail_id, in_study: true, blind: true, decided: false, proposals: null, outcome: null };
  }
  const rulesProposal: StudyProposal = {
    position: f.rules_on_left ? 'left' : 'right',
    label: f.rules_on_left ? 'Suggestion 1' : 'Suggestion 2',
    choice: f.rules_choice,
    source: decided ? 'rules' : null,
  };
  const aiProposal: StudyProposal = {
    position: f.rules_on_left ? 'right' : 'left',
    label: f.rules_on_left ? 'Suggestion 2' : 'Suggestion 1',
    choice: f.ai_choice,
    source: decided ? 'ai' : null,
  };
  const proposals: [StudyProposal, StudyProposal] = f.rules_on_left
    ? [rulesProposal, aiProposal]
    : [aiProposal, rulesProposal];
  return {
    mail_id: f.mail_id,
    in_study: true,
    blind: f.blind,
    decided,
    proposals,
    outcome: f.outcome,
  };
}
