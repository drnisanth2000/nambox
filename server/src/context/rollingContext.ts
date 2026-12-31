// R3-16 (#11, D8, C7): 4-Layer DPDP/HIPAA-Safe Rolling Context stored in canonical
// records/record_versions (zero new SQL migrations, tenant-RLS, audited).
//
// Layers:
//   A: Workspace Context Cards (`workspace_context_card`, <= 250 tok / 1000 chars)
//   B: Multi-Email Person Context Cards (`person_context_card`, <= 200 tok / 800 chars,
//      non-patient collaborators only, gated on auth_dmarc === 'pass' OR aligned auth_dkim === 'pass')
//   C: Manual Project/Topic Context Cards (`topic_context_card`, <= 150 tok / 600 chars,
//      strict C3 checkLeak on save -> 422, 90-day auto-archive filter)
//   D: Last 5 verified same-thread / same-person `kept_summary` entries (<= 200 tok / 800 chars,
//      SQL-excluding phi/vault/held/patient_classified/fields_enc/body_enc)
//
// Total hard budget: <= 3200 chars (~800 tokens), wrapped in <HISTORICAL_CONTEXT_DATA>...</HISTORICAL_CONTEXT_DATA>,
// passed through LiveCodebook + strict C3 checkLeak(..., { strict: true }) before returning.
// Never attached to Patient / Classified / phi / vault / held mail.
import type { Sql, TransactionSql } from 'postgres';
import type { RecordView } from '../../../web/src/api/contract.js';
import { checkLeak } from '../ai/leak/leak.js';
import { LiveCodebook } from '../ai/live/liveCodebook.js';
import { isPhiOrProtectedRecord } from '../ai/live/liveIntelligence.js';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  CONTEXT_CARD_KIND,
  ContextCardPiiBlockedError,
  ContextCardValidationError,
  formatContextForPrompt,
  type WorkspaceContextCard,
} from './cards.js';

export const PERSON_CONTEXT_CARD_KIND = 'person_context_card' as const;
export const TOPIC_CONTEXT_CARD_KIND = 'topic_context_card' as const;

export const LAYER_A_MAX_TOKENS = 250;
export const LAYER_B_MAX_TOKENS = 200;
export const LAYER_C_MAX_TOKENS = 150;
export const LAYER_D_MAX_TOKENS = 200;
export const ROLLING_CONTEXT_MAX_TOKENS = 800;
export const ROLLING_CONTEXT_MAX_CHARS = 3200;
export const TOPIC_ARCHIVE_DAYS = 90;
export const LAYER_D_MAX_ENTRIES = 5;

const CHARS_PER_TOKEN = 4;
const OPEN_TAG = '<HISTORICAL_CONTEXT_DATA>';
const CLOSE_TAG = '</HISTORICAL_CONTEXT_DATA>';
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATIENT_ROLE_RE = /\b(patient|uhid|mrn|opd|ipd|diagnosis|prescription|clinical\s+case)\b/i;

export type RollingContextLayer = 'A' | 'B' | 'C' | 'D';

export interface PersonContextCard {
  id: string;
  version_id: string;
  display_label: string;
  email_addresses: string[];
  role: string;
  projects: string[];
  reply_tone: string;
  updated_at: string;
}

export interface SavePersonContextInput {
  id?: string;
  display_label: string;
  email_addresses: string[];
  role?: string;
  projects?: string[];
  reply_tone?: string;
  is_patient?: boolean;
  sensitivity?: string;
  actor?: { id: string | null; kind: ActorKind };
}

export interface TopicContextCard {
  id: string;
  version_id: string;
  title: string;
  summary: string;
  keywords: string[];
  updated_at: string;
}

export interface SaveTopicContextInput {
  id?: string;
  title: string;
  summary: string;
  keywords?: string[];
  actor?: { id: string | null; kind: ActorKind };
  knownNames?: readonly string[];
  knownAddresses?: readonly string[];
}

export interface RollingContextResult {
  contextBlock: string;
  layersUsed: RollingContextLayer[];
  charCount: number;
  leakBlocked: boolean;
  skippedReason?: 'phi_or_protected' | 'empty' | 'leak_blocked';
}

interface StoredRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
  created_at?: Date | string;
}

interface HistorySummaryRow {
  record_id: string;
  title: string;
  sender: string;
  kept_summary: string;
  created_at: Date | string;
}

function sanitizePromptLine(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractBareEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const angled = /<([^<>]+)>\s*$/.exec(trimmed);
  const candidate = (angled ? angled[1]! : trimmed).trim().toLowerCase();
  return EMAIL_RE.test(candidate) ? candidate : '';
}

/**
 * Checks whether an incoming mail has a verified sender:
 * `auth_dmarc === 'pass'` OR explicitly aligned `auth_dkim === 'pass'` (`auth_dkim_aligned === true`).
 */
export function hasVerifiedSenderAuth(fields: Record<string, unknown>): boolean {
  const dmarc = typeof fields.auth_dmarc === 'string' ? fields.auth_dmarc.trim().toLowerCase() : '';
  if (dmarc === 'pass') return true;
  const dkim = typeof fields.auth_dkim === 'string' ? fields.auth_dkim.trim().toLowerCase() : '';
  if (dkim === 'pass' && fields.auth_dkim_aligned === true) return true;
  return false;
}

function rowToPersonCard(row: StoredRow): PersonContextCard {
  const f = row.fields;
  const emails = Array.isArray(f.email_addresses)
    ? f.email_addresses.filter((x): x is string => typeof x === 'string')
    : [];
  const projects = Array.isArray(f.projects)
    ? f.projects.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: row.record_id,
    version_id: row.version_id,
    display_label: typeof f.display_label === 'string' ? f.display_label : '',
    email_addresses: emails,
    role: typeof f.role === 'string' ? f.role : '',
    projects,
    reply_tone: typeof f.reply_tone === 'string' ? f.reply_tone : '',
    updated_at: typeof f.updated_at === 'string' ? f.updated_at : new Date(0).toISOString(),
  };
}

function rowToTopicCard(row: StoredRow): TopicContextCard {
  const f = row.fields;
  const keywords = Array.isArray(f.keywords)
    ? f.keywords.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: row.record_id,
    version_id: row.version_id,
    title: typeof f.title === 'string' ? f.title : '',
    summary: typeof f.summary === 'string' ? f.summary : '',
    keywords,
    updated_at: typeof f.updated_at === 'string' ? f.updated_at : new Date(0).toISOString(),
  };
}

function truncateToChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeStringList(raw: unknown, maxItems: number, maxLen: number, fieldName: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((x): x is string => typeof x === 'string')) {
    throw new ContextCardValidationError('invalid_params', `${fieldName} must be an array of strings`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > maxLen) {
      throw new ContextCardValidationError('invalid_params', `Each item in ${fieldName} must be at most ${maxLen} characters`);
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed);
  }
  if (out.length > maxItems) {
    throw new ContextCardValidationError('invalid_params', `At most ${maxItems} items are allowed in ${fieldName}`);
  }
  return out;
}

export class RollingContextService {
  private readonly now: () => Date;

  constructor(
    private readonly o: {
      sql: Sql;
      tenantId: string;
      now?: () => Date;
      /** Optional V2-38 lazy Department Context Overlay resolver (non-PHI workspaces only). */
      resolveDepartmentOverlay?: (
        workspaceKey: string,
        departmentKey?: string | null,
      ) => Promise<{
        workspace_key: string;
        department_key: string;
        title: string;
        summary: string;
        pinned_facts: string[];
      } | null>;
    },
  ) {
    this.now = o.now ?? (() => new Date());
  }

  // --- Layer B: Multi-Email Person Context Cards ---

  async listPeople(): Promise<PersonContextCard[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${PERSON_CONTEXT_CARD_KIND}
          AND v.trashed = false
        ORDER BY lower(COALESCE(v.fields->>'display_label', '')) ASC, r.id ASC`;
      return rows.map(rowToPersonCard);
    });
  }

  async savePerson(input: SavePersonContextInput): Promise<PersonContextCard> {
    if (input.is_patient === true || input.sensitivity === 'phi') {
      throw new ContextCardValidationError(
        'invalid_params',
        'Person Context Cards are never created for patients or PHI contacts',
      );
    }
    const displayLabel = typeof input.display_label === 'string' ? input.display_label.trim() : '';
    if (!displayLabel || displayLabel.length > 120) {
      throw new ContextCardValidationError('invalid_params', 'display_label must be between 1 and 120 characters');
    }
    const role = typeof input.role === 'string' ? input.role.trim() : '';
    if (role.length > 160) {
      throw new ContextCardValidationError('invalid_params', 'role must be at most 160 characters');
    }
    const replyTone = typeof input.reply_tone === 'string' ? input.reply_tone.trim() : '';
    if (replyTone.length > 160) {
      throw new ContextCardValidationError('invalid_params', 'reply_tone must be at most 160 characters');
    }
    const projects = normalizeStringList(input.projects, 12, 80, 'projects');

    if (
      PATIENT_ROLE_RE.test(displayLabel)
      || PATIENT_ROLE_RE.test(role)
      || projects.some((p) => PATIENT_ROLE_RE.test(p))
    ) {
      throw new ContextCardValidationError(
        'invalid_params',
        'Person Context Cards are never created for patients or clinical PHI',
      );
    }

    if (!Array.isArray(input.email_addresses) || input.email_addresses.length === 0) {
      throw new ContextCardValidationError('invalid_params', 'email_addresses must contain at least one email address');
    }
    const emails: string[] = [];
    const seenEmails = new Set<string>();
    for (const rawEmail of input.email_addresses) {
      const bare = extractBareEmail(rawEmail);
      if (!bare) {
        throw new ContextCardValidationError('invalid_params', 'Every entry in email_addresses must be a valid email address');
      }
      if (!seenEmails.has(bare)) {
        seenEmails.add(bare);
        emails.push(bare);
      }
    }
    if (emails.length > 10) {
      throw new ContextCardValidationError('invalid_params', 'At most 10 email_addresses are allowed per person card');
    }

    const actor = input.actor ?? { id: null, kind: 'system' as const };
    // Strict C3 check on descriptive fields (role, projects, reply_tone). Real name & emails live
    // in dedicated structured fields and are Codebook-coded before any LLM egress.
    const leakResult = checkLeak({ role, projects, reply_tone: replyTone }, { names: [], addresses: [], strict: true });
    if (!leakResult.ok) {
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: 'person_context.leak_blocked',
          outcome: 'refused',
          reason: 'leak_check_hit',
          detail: { strict: true, hits: [...leakResult.hits] },
        });
      });
      throw new ContextCardPiiBlockedError(leakResult.hits);
    }

    const updatedAt = this.now().toISOString();
    const content: VersionContent = {
      fields: {
        title: displayLabel,
        display_label: displayLabel,
        email_addresses: emails as unknown as Json,
        role,
        projects: projects as unknown as Json,
        reply_tone: replyTone,
        updated_at: updatedAt,
      },
      body: '',
      attachments: [],
      trashed: false,
    };

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      if (input.id) {
        if (!UUID_RE.test(input.id)) {
          throw new ContextCardValidationError('invalid_params', 'id must be a valid UUID');
        }
        const existing = await this.loadById(tx, PERSON_CONTEXT_CARD_KIND, input.id);
        if (!existing) {
          throw new ContextCardValidationError('invalid_params', 'Person context card not found');
        }
        const changed = await changeRecord(tx, this.o.tenantId, {
          recordId: existing.record_id,
          baseVersionId: existing.version_id,
          content,
          actor,
          source: actor.kind === 'owner' ? 'owner_edit' : 'system',
          action: 'person_context.updated',
          audit: { detail: { email_count: emails.length, project_count: projects.length } },
        });
        return {
          id: existing.record_id,
          version_id: changed.versionId,
          display_label: displayLabel,
          email_addresses: emails,
          role,
          projects,
          reply_tone: replyTone,
          updated_at: updatedAt,
        };
      }

      const created = await createRecord(tx, this.o.tenantId, {
        kind: PERSON_CONTEXT_CARD_KIND,
        content,
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action: 'person_context.created',
        audit: { detail: { email_count: emails.length, project_count: projects.length } },
      });
      return {
        id: created.recordId,
        version_id: created.versionId,
        display_label: displayLabel,
        email_addresses: emails,
        role,
        projects,
        reply_tone: replyTone,
        updated_at: updatedAt,
      };
    });
  }

  async deletePerson(id: string, actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'system' }): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const existing = await this.loadById(tx, PERSON_CONTEXT_CARD_KIND, id);
      if (!existing) return false;
      await changeRecord(tx, this.o.tenantId, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content: {
          fields: { ...existing.fields, updated_at: this.now().toISOString() } as Record<string, Json>,
          body: '',
          attachments: [],
          trashed: true,
        },
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action: 'person_context.deleted',
      });
      return true;
    });
  }

  // --- Layer C: Manual Project / Topic Context Cards ---

  async listTopics(opts?: { includeArchived?: boolean }): Promise<TopicContextCard[]> {
    const includeArchived = opts?.includeArchived === true;
    const cutoff = new Date(this.now().getTime() - TOPIC_ARCHIVE_DAYS * 86_400_000).toISOString();
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = includeArchived
        ? await tx<StoredRow[]>`
            SELECT r.id AS record_id, v.id AS version_id, v.fields, v.created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
            WHERE r.kind = ${TOPIC_CONTEXT_CARD_KIND}
              AND v.trashed = false
            ORDER BY COALESCE((v.fields->>'updated_at')::timestamptz, v.created_at) DESC, r.id ASC`
        : await tx<StoredRow[]>`
            SELECT r.id AS record_id, v.id AS version_id, v.fields, v.created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
            WHERE r.kind = ${TOPIC_CONTEXT_CARD_KIND}
              AND v.trashed = false
              AND COALESCE((v.fields->>'updated_at')::timestamptz, v.created_at) > ${cutoff}::timestamptz
            ORDER BY COALESCE((v.fields->>'updated_at')::timestamptz, v.created_at) DESC, r.id ASC`;
      return rows.map(rowToTopicCard);
    });
  }

  async saveTopic(input: SaveTopicContextInput): Promise<TopicContextCard> {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (!title || title.length > 120) {
      throw new ContextCardValidationError('invalid_params', 'title must be between 1 and 120 characters');
    }
    if (!summary || summary.length > LAYER_C_MAX_TOKENS * CHARS_PER_TOKEN) {
      throw new ContextCardValidationError(
        'invalid_params',
        `summary must be between 1 and ${LAYER_C_MAX_TOKENS * CHARS_PER_TOKEN} characters`,
      );
    }
    const keywords = normalizeStringList(input.keywords, 12, 60, 'keywords');
    const actor = input.actor ?? { id: null, kind: 'system' as const };

    // Hard fail-closed C3 strict leak check BEFORE any save (422).
    const leakResult = checkLeak(
      { title, summary, keywords },
      {
        names: input.knownNames ?? [],
        addresses: input.knownAddresses ?? [],
        strict: true,
      },
    );
    if (!leakResult.ok) {
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: 'topic_context.leak_blocked',
          outcome: 'refused',
          reason: 'leak_check_hit',
          detail: { strict: true, hits: [...leakResult.hits] },
        });
      });
      throw new ContextCardPiiBlockedError(leakResult.hits);
    }

    const updatedAt = this.now().toISOString();
    const content: VersionContent = {
      fields: {
        title,
        summary,
        keywords: keywords as unknown as Json,
        updated_at: updatedAt,
      },
      body: summary,
      attachments: [],
      trashed: false,
    };

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      if (input.id) {
        if (!UUID_RE.test(input.id)) {
          throw new ContextCardValidationError('invalid_params', 'id must be a valid UUID');
        }
        const existing = await this.loadById(tx, TOPIC_CONTEXT_CARD_KIND, input.id);
        if (!existing) {
          throw new ContextCardValidationError('invalid_params', 'Topic context card not found');
        }
        const changed = await changeRecord(tx, this.o.tenantId, {
          recordId: existing.record_id,
          baseVersionId: existing.version_id,
          content,
          actor,
          source: actor.kind === 'owner' ? 'owner_edit' : 'system',
          action: 'topic_context.updated',
          audit: { detail: { keyword_count: keywords.length } },
        });
        return {
          id: existing.record_id,
          version_id: changed.versionId,
          title,
          summary,
          keywords,
          updated_at: updatedAt,
        };
      }

      const created = await createRecord(tx, this.o.tenantId, {
        kind: TOPIC_CONTEXT_CARD_KIND,
        content,
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action: 'topic_context.created',
        audit: { detail: { keyword_count: keywords.length } },
      });
      return {
        id: created.recordId,
        version_id: created.versionId,
        title,
        summary,
        keywords,
        updated_at: updatedAt,
      };
    });
  }

  async deleteTopic(id: string, actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'system' }): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const existing = await this.loadById(tx, TOPIC_CONTEXT_CARD_KIND, id);
      if (!existing) return false;
      await changeRecord(tx, this.o.tenantId, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content: {
          fields: { ...existing.fields, updated_at: this.now().toISOString() } as Record<string, Json>,
          body: '',
          attachments: [],
          trashed: true,
        },
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action: 'topic_context.deleted',
      });
      return true;
    });
  }

  // --- 4-Layer Rolling Context Assembly ---

  async buildForMail(opts: {
    mailRecord: RecordView;
    codebook?: LiveCodebook;
  }): Promise<RollingContextResult> {
    const rec = opts.mailRecord;
    // Hard fail-closed gate: NEVER attach Rolling Context to Patient / Classified / phi / vault / held mail.
    if (isPhiOrProtectedRecord(rec)) {
      return {
        contextBlock: '',
        layersUsed: [],
        charCount: 0,
        leakBlocked: false,
        skippedReason: 'phi_or_protected',
      };
    }

    const fields = rec.current.fields;
    const senderEmail = extractBareEmail(fields.sender);
    const verifiedSender = hasVerifiedSenderAuth(fields);
    const threadId = typeof fields.thread_id === 'string' && fields.thread_id.trim()
      ? fields.thread_id.trim()
      : null;
    const rawWorkspaceList = [
      ...(Array.isArray(fields.workspaces) ? fields.workspaces : []),
      ...(Array.isArray(fields.workspace_tags) ? fields.workspace_tags : []),
    ];
    const mailWorkspaces = [...new Set(
      rawWorkspaceList
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((w) => w.trim().toLowerCase()),
    )];
    const isBlockedDeptScope = (val: string) =>
      /(?:^|[\s/_-])(clinic|patient|patients|vault|phi|classified|clinical|medical)(?:$|[\s/_-])/i.test(val);
    const toDeptSlug = (raw: unknown): string | null => {
      if (typeof raw !== 'string') return null;
      const slug = raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^[_-]+|[_-]+$/g, '');
      if (!slug || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(slug)) return null;
      return slug;
    };
    const candidateDepartments: string[] = [];
    const seenDepts = new Set<string>();
    const addCandidateDept = (raw: unknown) => {
      if (typeof raw === 'string' && isBlockedDeptScope(raw)) return;
      const slug = toDeptSlug(raw);
      if (!slug || isBlockedDeptScope(slug) || seenDepts.has(slug)) return;
      seenDepts.add(slug);
      candidateDepartments.push(slug);
    };
    addCandidateDept(fields.department);
    if (candidateDepartments.length === 0) {
      for (const listField of [fields.nb_labels, fields.tags, fields.labels]) {
        if (Array.isArray(listField)) {
          for (const item of listField) addCandidateDept(item);
        }
      }
      addCandidateDept(fields.category);
    }
    const hasBlockedWorkspace = mailWorkspaces.some(isBlockedDeptScope);
    const mailSearchText = `${typeof fields.title === 'string' ? fields.title : ''} ${rec.current.body ?? ''}`.toLowerCase();
    const cutoff = new Date(this.now().getTime() - TOPIC_ARCHIVE_DAYS * 86_400_000).toISOString();

    const fetched = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      // Layer A: Workspace Context Cards
      const wsRows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${CONTEXT_CARD_KIND}
          AND v.trashed = false
        ORDER BY v.fields->>'workspace_key' ASC`;

      // Layer B: Person Context Cards (only when incoming sender is DMARC/DKIM verified)
      let matchedPerson: PersonContextCard | null = null;
      if (verifiedSender && senderEmail) {
        const personRows = await tx<StoredRow[]>`
          SELECT r.id AS record_id, v.id AS version_id, v.fields
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = ${PERSON_CONTEXT_CARD_KIND}
            AND v.trashed = false`;
        for (const row of personRows) {
          const card = rowToPersonCard(row);
          if (card.email_addresses.some((e) => e.toLowerCase() === senderEmail)) {
            matchedPerson = card;
            break;
          }
        }
      }

      // Layer C: Active Manual Topic Context Cards (< 90 days)
      const topicRows = await tx<StoredRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields, v.created_at
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${TOPIC_CONTEXT_CARD_KIND}
          AND v.trashed = false
          AND COALESCE((v.fields->>'updated_at')::timestamptz, v.created_at) > ${cutoff}::timestamptz
        ORDER BY COALESCE((v.fields->>'updated_at')::timestamptz, v.created_at) DESC
        LIMIT 12`;

      // Layer D: Last 5 verified same-thread / same-person kept_summary entries
      // Explicitly SQL-excludes phi, vault, held, patient_classified, telemetry_excluded, fields_enc, body_enc.
      // Requires verifiedSender (auth_dmarc === 'pass' OR aligned auth_dkim === 'pass') for BOTH thread & person matches.
      const personEmails = verifiedSender
        ? (matchedPerson ? matchedPerson.email_addresses.map((e) => e.toLowerCase()) : (senderEmail ? [senderEmail] : []))
        : [];

      let historyRows: HistorySummaryRow[] = [];
      if (verifiedSender && (threadId || personEmails.length > 0)) {
        const candidateRows = await tx<HistorySummaryRow[]>`
          SELECT r.id AS record_id,
                 COALESCE(v.fields->>'title', '') AS title,
                 COALESCE(v.fields->>'sender', '') AS sender,
                 COALESCE(v.fields->>'kept_summary', '') AS kept_summary,
                 v.created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.kind = 'mail'
            AND r.id <> ${rec.id}::uuid
            AND v.trashed = false
            AND v.fields_enc IS NULL
            AND v.body_enc IS NULL
            AND COALESCE(v.sensitivity, 'normal') NOT IN ('phi', 'vault')
            AND lower(COALESCE(v.fields->>'sensitivity', 'normal')) NOT IN ('phi', 'vault')
            AND COALESCE(v.fields->>'held', '') = ''
            AND COALESCE(v.fields->>'vault', '') = ''
            AND lower(COALESCE(v.fields->>'patient_classified', '')) <> 'true'
            AND lower(COALESCE(v.fields->>'telemetry_excluded', '')) <> 'true'
            AND COALESCE(v.fields->>'kept_summary', '') <> ''
            AND (
              lower(COALESCE(v.fields->>'auth_dmarc', '')) = 'pass'
              OR (
                lower(COALESCE(v.fields->>'auth_dkim', '')) = 'pass'
                AND lower(COALESCE(v.fields->>'auth_dkim_aligned', '')) = 'true'
              )
            )
            AND (
              (${threadId !== null} AND v.fields->>'thread_id' = ${threadId ?? ''})
              OR (
                ${personEmails.length > 0}
                AND EXISTS (
                  SELECT 1 FROM unnest(${personEmails}::text[]) AS pe
                  WHERE position(pe IN lower(COALESCE(v.fields->>'sender', ''))) > 0
                )
              )
            )
          ORDER BY v.created_at DESC
          LIMIT 25`;

        const emailSet = new Set(personEmails);
        for (const row of candidateRows) {
          if (historyRows.length >= LAYER_D_MAX_ENTRIES) break;
          const rowSenderBare = extractBareEmail(row.sender);
          // Re-verify exact thread or linked-person match in JS (handles "Display Name <email>" headers).
          const matchesPerson = emailSet.size > 0 && rowSenderBare !== '' && emailSet.has(rowSenderBare);
          if (matchesPerson) {
            historyRows.push(row);
            continue;
          }
          if (threadId) {
            const [tMatch] = await tx<{ matched: boolean }[]>`
              SELECT (v.fields->>'thread_id' = ${threadId}) AS matched
              FROM records r JOIN record_versions v ON v.id = r.current_version_id
              WHERE r.id = ${row.record_id}::uuid`;
            if (tMatch?.matched) historyRows.push(row);
          }
        }
      }

      return { wsRows, matchedPerson, topicRows, historyRows };
    });

    const layersUsed: RollingContextLayer[] = [];
    const sections: string[] = [];

    // Layer A: Workspace Context Cards (<= 250 tokens / 1000 chars)
    const allWsCards: WorkspaceContextCard[] = fetched.wsRows.map((row) => ({
      id: row.record_id,
      version_id: row.version_id,
      workspace_key: typeof row.fields.workspace_key === 'string' ? row.fields.workspace_key : 'unknown',
      title: typeof row.fields.title === 'string' ? row.fields.title : '',
      summary: typeof row.fields.summary === 'string' ? row.fields.summary : '',
      pinned_facts: Array.isArray(row.fields.pinned_facts)
        ? row.fields.pinned_facts.filter((x): x is string => typeof x === 'string')
        : [],
      word_count: 0,
      updated_by_owner: row.fields.updated_by_owner === true,
      updated_at: typeof row.fields.updated_at === 'string' ? row.fields.updated_at : '',
    }));
    const relevantWs = mailWorkspaces.length > 0
      ? allWsCards.filter((c) => mailWorkspaces.includes(c.workspace_key.toLowerCase()))
      : allWsCards;
    const chosenWs = relevantWs.length > 0 ? relevantWs : allWsCards;

    let deptOverlayBlock = '';
    if (
      this.o.resolveDepartmentOverlay
      && candidateDepartments.length > 0
      && !hasBlockedWorkspace
    ) {
      const candidateWsKeys = mailWorkspaces.length > 0
        ? mailWorkspaces
        : chosenWs.map((c) => c.workspace_key.toLowerCase());
      outer: for (const wsKey of candidateWsKeys) {
        if (isBlockedDeptScope(wsKey)) continue;
        for (const deptKey of candidateDepartments) {
          if (isBlockedDeptScope(deptKey)) continue;
          const overlay = await this.o.resolveDepartmentOverlay(wsKey, deptKey).catch(() => null);
          if (overlay) {
            const dLines: string[] = [
              `[department:${sanitizePromptLine(overlay.workspace_key)}/${sanitizePromptLine(overlay.department_key)}] ${sanitizePromptLine(overlay.title)}`.trim(),
            ];
            if (overlay.pinned_facts.length > 0) {
              const cleanedFacts = overlay.pinned_facts.map(sanitizePromptLine).filter(Boolean);
              if (cleanedFacts.length > 0) {
                dLines.push(`Pinned facts: ${cleanedFacts.join('; ')}`);
              }
            }
            const cleanSummary = sanitizePromptLine(overlay.summary);
            if (cleanSummary) {
              dLines.push(`Summary: ${cleanSummary}`);
            }
            deptOverlayBlock = dLines.join('\n');
            break outer;
          }
        }
      }
    }

    const layerABudgetChars = LAYER_A_MAX_TOKENS * CHARS_PER_TOKEN;
    if (chosenWs.length > 0 || deptOverlayBlock) {
      const wsBudgetChars = deptOverlayBlock ? Math.floor(layerABudgetChars * 0.6) : layerABudgetChars;
      const wsText = chosenWs.length > 0
        ? truncateToChars(formatContextForPrompt(chosenWs, LAYER_A_MAX_TOKENS), wsBudgetChars)
        : '';
      const deptBudgetChars = deptOverlayBlock
        ? Math.max(Math.floor(layerABudgetChars * 0.4), layerABudgetChars - wsText.length - (wsText ? 1 : 0))
        : 0;
      const deptText = deptOverlayBlock ? truncateToChars(deptOverlayBlock, deptBudgetChars) : '';
      const combinedLayerA = [wsText, deptText].filter(Boolean).join('\n');
      if (combinedLayerA) {
        sections.push(`[Layer A - Workspace]\n${truncateToChars(combinedLayerA, layerABudgetChars)}`);
        layersUsed.push('A');
      }
    }

    // Layer B: Multi-Email Person Context Card (<= 200 tokens / 800 chars)
    const person = fetched.matchedPerson;
    if (person) {
      const parts: string[] = [`Contact: ${sanitizePromptLine(person.display_label)}`];
      if (person.role) parts.push(`Role: ${sanitizePromptLine(person.role)}`);
      if (person.projects.length > 0) {
        parts.push(`Projects: ${person.projects.map(sanitizePromptLine).filter(Boolean).join(', ')}`);
      }
      if (person.reply_tone) parts.push(`Preferred tone: ${sanitizePromptLine(person.reply_tone)}`);
      if (person.email_addresses.length > 0) {
        parts.push(`Known addresses: ${person.email_addresses.join(', ')}`);
      }
      const layerBText = truncateToChars(parts.join(' | '), LAYER_B_MAX_TOKENS * CHARS_PER_TOKEN);
      if (layerBText) {
        sections.push(`[Layer B - Contact Profile]\n${layerBText}`);
        layersUsed.push('B');
      }
    }

    // Layer C: Active Manual Topic Context Cards (<= 150 tokens / 600 chars)
    const topics = fetched.topicRows.map(rowToTopicCard);
    if (topics.length > 0) {
      const scored = topics
        .map((t) => {
          let score = 0;
          if (mailSearchText.includes(t.title.toLowerCase())) score += 2;
          for (const kw of t.keywords) {
            if (mailSearchText.includes(kw.toLowerCase())) score += 1;
          }
          return { card: t, score };
        })
        .sort((a, b) => b.score - a.score);
      const topicLines: string[] = [];
      let topicBudget = LAYER_C_MAX_TOKENS * CHARS_PER_TOKEN;
      for (const { card } of scored) {
        const line = `- ${sanitizePromptLine(card.title)}: ${sanitizePromptLine(card.summary)}`;
        if (line.length <= topicBudget) {
          topicLines.push(line);
          topicBudget -= line.length + 1;
        } else if (topicLines.length === 0 && topicBudget > 24) {
          topicLines.push(truncateToChars(line, topicBudget));
          break;
        }
      }
      if (topicLines.length > 0) {
        sections.push(`[Layer C - Topics]\n${topicLines.join('\n')}`);
        layersUsed.push('C');
      }
    }

    // Layer D: Last 5 verified same-thread / same-person kept_summary entries (<= 200 tokens / 800 chars)
    if (fetched.historyRows.length > 0) {
      const histLines: string[] = [];
      let histBudget = LAYER_D_MAX_TOKENS * CHARS_PER_TOKEN;
      for (const h of fetched.historyRows.slice(0, LAYER_D_MAX_ENTRIES)) {
        const summary = sanitizePromptLine(h.kept_summary);
        if (!summary) continue;
        const line = `- ${summary}`;
        if (line.length <= histBudget) {
          histLines.push(line);
          histBudget -= line.length + 1;
        } else if (histLines.length === 0 && histBudget > 24) {
          histLines.push(truncateToChars(line, histBudget));
          break;
        }
      }
      if (histLines.length > 0) {
        sections.push(`[Layer D - Recent History]\n${histLines.join('\n')}`);
        layersUsed.push('D');
      }
    }

    if (sections.length === 0) {
      return {
        contextBlock: '',
        layersUsed: [],
        charCount: 0,
        leakBlocked: false,
        skippedReason: 'empty',
      };
    }

    // Codebook-encode the assembled context (coding person display_label & emails + standard PII).
    const activeCodebook = opts.codebook ?? new LiveCodebook();
    const shouldWipeTempCodebook = !opts.codebook;
    try {
      let rawInner = activeCodebook.escapeBracketLookalikes(sections.join('\n\n'));
      // If a matched person card has a real display_label (including short 1-2 char names), code it
      // via activeCodebook so the real name NEVER egresses in plaintext AND decode-back restores it cleanly.
      const sanitizedLabel = person ? sanitizePromptLine(person.display_label) : '';
      if (sanitizedLabel.length > 0) {
        const codedLabel = activeCodebook.encodeTerm(sanitizedLabel);
        const personLabelRe = new RegExp(`(?<![\\p{L}\\p{N}_\\[])(?:${escapeRegExp(sanitizedLabel)})(?![\\p{L}\\p{N}_\\]])`, 'giu');
        rawInner = rawInner.replace(personLabelRe, codedLabel);
      }

      const encodedInner = activeCodebook.encode(rawInner, { preserveExistingTokens: true });
      const overhead = OPEN_TAG.length + CLOSE_TAG.length + 2; // two newlines
      const maxInnerChars = ROLLING_CONTEXT_MAX_CHARS - overhead;
      const boundedInner = truncateToChars(encodedInner, maxInnerChars);

      // Recompute layersUsed AFTER final total-budget truncation so truncated layers are never reported.
      const finalLayersUsed = layersUsed.filter((layer) => boundedInner.includes(`[Layer ${layer} -`));

      // Hard fail-closed strict C3 leak check BEFORE returning!
      const tracked = activeCodebook.getTrackedLeakSeed();
      const leakNames = [
        ...tracked.names,
        ...(sanitizedLabel.length >= 3 ? [sanitizedLabel] : []),
      ];
      const leakAddresses = [
        ...tracked.addresses,
        ...(person ? person.email_addresses : []),
        ...(senderEmail ? [senderEmail] : []),
      ];
      const leakCheck = checkLeak(
        { rolling_context: boundedInner },
        { names: leakNames, addresses: leakAddresses, strict: true },
      );
      if (!leakCheck.ok) {
        return {
          contextBlock: '',
          layersUsed: [],
          charCount: 0,
          leakBlocked: true,
          skippedReason: 'leak_blocked',
        };
      }

      const contextBlock = `${OPEN_TAG}\n${boundedInner}\n${CLOSE_TAG}`;
      return {
        contextBlock,
        layersUsed: finalLayersUsed,
        charCount: contextBlock.length,
        leakBlocked: false,
      };
    } finally {
      if (shouldWipeTempCodebook) {
        activeCodebook.wipe();
      }
    }
  }

  private async loadById(tx: TransactionSql, kind: string, id: string): Promise<StoredRow | null> {
    const [row] = await tx<StoredRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${id}::uuid
        AND r.kind = ${kind}
        AND v.trashed = false
      LIMIT 1`;
    return row ?? null;
  }
}
