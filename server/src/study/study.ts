// C7, the side-by-side study (decisions 220, 228, 229).
// Each enrolled non-patient mail gets a rules proposal and an AI proposal in random recorded
// left/right order with neutral labels ("Suggestion 1", "Suggestion 2"); on a random 1 in 10
// both stay hidden until the owner decides. One of the four outcomes (both_agreed, only_rules,
// only_ai, neither) is recorded with timing in content-free telemetry (phi = false).
// Stops at 1,000 mails or 6 months. Day-30, day-60 and day-90 interim looks never end the study.
// Patient (phi = true) mail is never counted toward the 1,000 and writes no telemetry row.
import type { Sql, TransactionSql } from 'postgres';
import type { MailChoice, StudyCard, StudyOutcome, StudyProposal } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { assignStudySlot, createRng, type Rng } from './random.js';

export const STUDY_MAX_MAILS = 1000;
const STUDY_WINDOW_MONTHS = 6;
const ENTRY_KIND = 'study_entry';
const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EnrollMailInput {
  mailId: string;
  /** True for patient / clinical mail: excluded from study count and writes no telemetry row (220). */
  phi: boolean;
  arrivedAt: Date;
  rulesChoice: MailChoice;
  aiChoice: MailChoice;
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
  /** When the study started; mails arriving after studyStart + 6 months are excluded. */
  studyStart: Date;
  /** Override max enrolled mails (defaults to 1,000). */
  maxMails?: number;
  /** Seeded PRNG (defaults to a fixed-seed Mulberry32 if seed provided, or Math.random). */
  rng?: Rng;
  seedVersion?: number;
  now?: () => Date;
}

function addMonthsUtc(base: Date, months: number): Date {
  const d = new Date(base.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export class StudyService {
  private readonly maxMails: number;
  private readonly studyEnd: Date;
  private readonly rng: Rng;
  private readonly seedVersion: number;
  private readonly now: () => Date;

  constructor(private readonly o: StudyServiceOptions) {
    this.maxMails = o.maxMails ?? STUDY_MAX_MAILS;
    this.studyEnd = addMonthsUtc(o.studyStart, STUDY_WINDOW_MONTHS);
    this.rng = o.rng ?? createRng(0x57ad1001);
    this.seedVersion = o.seedVersion ?? 1;
    this.now = o.now ?? (() => new Date());
  }

  /** Whether the study window is still open at `at` given `enrolledCount`. */
  isWindowOpen(at: Date, enrolledCount: number): boolean {
    return enrolledCount < this.maxMails && at.getTime() < this.studyEnd.getTime();
  }

  /**
   * Enrolls one mail if it is non-patient (`phi === false`) and within the 1,000-mail / 6-month window.
   * Returns the StudyCard (with `in_study: false` when excluded).
   */
  async enrollMail(input: EnrollMailInput): Promise<StudyCard> {
    if (input.phi) {
      // Decision 220: patient mail is never counted toward the 1,000 and writes no telemetry row.
      return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
    }
    if (input.arrivedAt.getTime() >= this.studyEnd.getTime()) {
      return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
    }

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:study`}, 0))`;
      const existing = await this.loadByMailId(tx, input.mailId);
      if (existing) return toCard(existing.fields);

      const [countRow] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM records WHERE kind = ${ENTRY_KIND}`;
      if ((countRow?.n ?? 0) >= this.maxMails) {
        return { mail_id: input.mailId, in_study: false, blind: false, decided: false, proposals: null, outcome: null };
      }

      const slot = assignStudySlot(this.rng);
      const rulesEventId = uuidv7();
      const aiEventId = uuidv7();
      const shapeId = uuidv7();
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
      await tx`
        INSERT INTO telemetry.engine_events
          (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
           cost_micros, shape_id, novel_shape, arm, seed_version, phi)
        VALUES
          (${rulesEventId}, ${this.o.tenantId}, ${objectId}, 1, ${input.arrivedAt}, 'gmail', 'inbox',
           'rule', 'resolved', 0, ${shapeId}, false, ${arm}, ${this.seedVersion}, false)`;
      await tx`
        INSERT INTO telemetry.engine_events
          (event_id, tenant_id, object_id, attempt_seq, arrived_at, channel, box, engine, outcome,
           model, prompt_tokens, completion_tokens, cost_micros, shape_id, novel_shape, arm, seed_version, phi)
        VALUES
          (${aiEventId}, ${this.o.tenantId}, ${objectId}, 1, ${input.arrivedAt}, 'gmail', 'inbox',
           'llm', 'resolved', ${input.model ?? 'candidate-model'}, ${input.promptTokens ?? 0},
           ${input.completionTokens ?? 0}, ${input.costMicros ?? 0}, ${shapeId}, false,
           ${arm}, ${this.seedVersion}, false)`;

      const fields: EntryFields = {
        mail_id: input.mailId,
        blind: slot.blind,
        rules_on_left: slot.rulesOnLeft,
        rules_choice: normalizeChoice(input.rulesChoice),
        ai_choice: normalizeChoice(input.aiChoice),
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
  async decideStudyMail(mailId: string, choice: MailChoice, _idempotencyKey: string): Promise<StudyCard> {
    const decidedAt = this.now();
    const normalized = normalizeChoice(choice);
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadByMailId(tx, mailId, true);
      if (!row) throw new ApiError(404, 'not_found', 'This mail is not in the study');
      if (row.fields.decided_at !== null) {
        throw new ApiError(409, 'proposal_not_pending', 'This study mail was already decided');
      }

      const matchedRules = sameChoice(normalized, row.fields.rules_choice);
      const matchedAi = sameChoice(normalized, row.fields.ai_choice);
      const outcome: StudyOutcome = matchedRules && matchedAi
        ? 'both_agreed'
        : matchedRules ? 'only_rules' : matchedAi ? 'only_ai' : 'neither';

      const nextFields: EntryFields = {
        ...row.fields,
        decided_at: decidedAt.toISOString(),
        outcome,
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

      return toCard(nextFields);
    });
  }

  /** Day-30, day-60, and day-90 interim looks: summarize counts/outcomes and NEVER end the study. */
  async interimLook(day: 30 | 60 | 90): Promise<InterimLookReport> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<{ outcome: StudyOutcome | null }[]>`
        SELECT v.fields->>'outcome' AS outcome
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${ENTRY_KIND}`;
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
    const [row] = forUpdate
      ? await tx<EntryRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, v.fields
          FROM records r JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = ${ENTRY_KIND} AND v.fields->>'mail_id' = ${mailId}
          FOR UPDATE OF r`
      : await tx<EntryRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, v.fields
          FROM records r JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = ${ENTRY_KIND} AND v.fields->>'mail_id' = ${mailId}
          LIMIT 1`;
    return row;
  }
}

function normalizeChoice(c: MailChoice): MailChoice {
  return {
    tags: [...new Set(c.tags)].sort(),
    action: c.action,
  };
}

function sameChoice(a: MailChoice, b: MailChoice): boolean {
  return a.action === b.action && [...a.tags].sort().join('\u0000') === [...b.tags].sort().join('\u0000');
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
