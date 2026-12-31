// V2-38, V2-25: Lazy Department Context Overlays (`department_context_card`) and
// proposal-gated "Update Context?" diffs (`action_type = 'context.update_diff'`).
// Zero new DB tables, zero silent auto-writes, zero AI calls in the approval/apply path.
// Enforces hard fail-closed C3 strict leak check + PHI/Vault/Held source blocking.
import type { Sql, TransactionSql } from 'postgres';
import type { ActionParamsByType, ActionProposal, ProposalState } from '../../../web/src/api/contract.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { actionHash } from '../../../web/src/api/hash.js';
import { checkLeak, type HitKind } from '../ai/leak/leak.js';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import { uuidv7, type Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  CONTEXT_CARD_KIND,
  ContextCardPiiBlockedError,
  ContextCardValidationError,
  DEFAULT_CONTEXT_MAX_TOKENS,
  MAX_CONTEXT_SUMMARY_WORDS,
  MAX_FACT_CHARS,
  MAX_PINNED_FACTS,
  countWords,
  type WorkspaceContextCard,
} from './cards.js';

export const DEPARTMENT_CONTEXT_CARD_KIND = 'department_context_card' as const;
export const MAX_DEPARTMENT_SUMMARY_WORDS = 400;
export const MAX_SUMMARY_CHARS = 8_000;
export const MAX_DIFF_LINES = 500;
const CHARS_PER_TOKEN = 4;
const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;
const SLUG_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Workspace or department keys that are strictly prohibited from Department Context Overlays
 * and context diff proposals (DPDP / HIPAA Safe Harbor / Vault boundary).
 */
const BLOCKED_PHI_KEY_RE = /(?:^|[_-])(clinic|patient|patients|vault|phi|classified|clinical|medical)(?:$|[_-])/i;

/**
 * Additional PHI / Clinical / Vault term detector layered on top of strict C3 `checkLeak`.
 * Catches domain markers (Clinic, Patient, Vault, UHID, MRN, HIPAA, clinical diagnosis/prescription)
 * so clinical/vault terminology can never enter Department overlays or context diffs.
 */
const BLOCKED_PHI_TERMS_RE = /\b(?:patient(?:\s+(?:name|id|record|chart|history|care|visit))?|clinic(?:\s+(?:visit|consult|patient|record|chart))?|vault(?:\s+(?:key|secret|record|file))?|classified\s+patient|uhid|mrn|hipaa|prescription|diagnosis|pathology)\b/i;

export interface DepartmentContextOverlay {
  id: string;
  version_id: string;
  workspace_key: string;
  department_key: string;
  title: string;
  summary: string;
  pinned_facts: string[];
  word_count: number;
  updated_by_owner: boolean;
  updated_at: string;
}

export interface SaveDepartmentOverlayInput {
  workspace_key: string;
  department_key: string;
  title: string;
  summary: string;
  pinned_facts: string[];
  source_record_ids?: readonly string[];
  actor?: { id: string | null; kind: ActorKind };
  knownNames?: readonly string[];
  knownAddresses?: readonly string[];
}

export interface EffectiveContextResult {
  workspace_key: string;
  department_key: string | null;
  workspace_card: WorkspaceContextCard | null;
  department_overlay: DepartmentContextOverlay | null;
  sources: Array<'workspace' | 'department'>;
  prompt_block: string;
}

export interface ContextDiffPreview {
  target_kind: 'workspace' | 'department';
  workspace_key: string;
  department_key: string | null;
  base_record_id: string | null;
  base_version_id: string | null;
  title: string;
  before_text: string;
  after_text: string;
  added_lines: string[];
  removed_lines: string[];
  rationale: string;
  source_record_ids?: string[];
}

export interface ContextDiffProposal {
  proposal: ActionProposal;
  diff: ContextDiffPreview;
}

export interface ProposeContextDiffInput {
  target_kind: 'workspace' | 'department';
  workspace_key: string;
  department_key?: string;
  title?: string;
  after_text: string;
  pinned_facts?: string[];
  rationale: string;
  source_record_ids?: readonly string[];
  origin?: 'rule' | 'agent' | 'owner';
  actor?: { id: string | null; kind: ActorKind };
  knownNames?: readonly string[];
  knownAddresses?: readonly string[];
}

export interface ApplyContextDiffInput {
  proposal_id: string;
  shown_action_hash?: string;
  actor?: { id: string | null; kind: ActorKind };
  knownNames?: readonly string[];
  knownAddresses?: readonly string[];
}

export interface ApplyContextDiffResult {
  proposal_id: string;
  record_id: string;
  version_id: string;
  target_kind: 'workspace' | 'department';
  workspace_key: string;
  department_key: string | null;
  applied_at: string;
}

export class DepartmentContextPhiBlockedError extends Error {
  readonly status = 422 as const;
  readonly code: 'department_context_phi_blocked' | 'context_source_phi_blocked';

  constructor(code: 'department_context_phi_blocked' | 'context_source_phi_blocked', message: string) {
    super(message);
    this.name = 'DepartmentContextPhiBlockedError';
    this.code = code;
  }
}

export class ContextDiffStateError extends Error {
  readonly status: 404 | 409 | 422 | 423;
  readonly code:
    | 'not_found'
    | 'proposal_not_approved'
    | 'already_applied'
    | 'stale_proposal'
    | 'hash_mismatch'
    | 'kill_switch';

  constructor(
    status: 404 | 409 | 422 | 423,
    code:
      | 'not_found'
      | 'proposal_not_approved'
      | 'already_applied'
      | 'stale_proposal'
      | 'hash_mismatch'
      | 'kill_switch',
    message: string,
  ) {
    super(message);
    this.name = 'ContextDiffStateError';
    this.status = status;
    this.code = code;
  }
}

interface StoredRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
}

interface ActionProposalRow {
  id: string;
  action_type: string;
  params: Record<string, unknown>;
  action_hash: string;
  state: string;
  origin: string;
  on_behalf_of: string | null;
  rationale: string;
  expires_at: Date;
  about_record_id: string | null;
  created_at: Date;
  decided_at: Date | null;
  outcome: string | null;
  receipt: Record<string, unknown> | null;
  owner_note: string | null;
}

function normalizeSlug(raw: string, fieldName: string): string {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!SLUG_KEY_RE.test(key)) {
    throw new ContextCardValidationError(
      'invalid_params',
      `${fieldName} must be a lowercase slug (letters, digits, hyphen, underscore)`,
    );
  }
  return key;
}

function normalizePinnedFacts(facts: unknown): string[] {
  if (!Array.isArray(facts) || !facts.every((f): f is string => typeof f === 'string')) {
    throw new ContextCardValidationError('invalid_params', 'pinned_facts must be an array of strings');
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of facts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_FACT_CHARS) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Each pinned fact must be at most ${MAX_FACT_CHARS} characters`,
      );
    }
    const dedupKey = trimmed.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    cleaned.push(trimmed);
  }
  if (cleaned.length > MAX_PINNED_FACTS) {
    throw new ContextCardValidationError('invalid_params', `At most ${MAX_PINNED_FACTS} pinned facts are allowed`);
  }
  return cleaned;
}

function normalizeSourceRecordIds(ids?: readonly string[]): string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) {
    throw new ContextCardValidationError('invalid_params', 'source_record_ids must be an array of UUIDs');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== 'string' || !UUID_RE.test(raw.trim())) {
      throw new ContextCardValidationError('invalid_params', 'Every source_record_id must be a valid UUID');
    }
    const norm = raw.trim().toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out.sort();
}

function isBlockedPhiKey(key: string): boolean {
  return BLOCKED_PHI_KEY_RE.test(key);
}

function hasBlockedPhiTerms(texts: readonly string[]): boolean {
  return texts.some((t) => BLOCKED_PHI_TERMS_RE.test(t));
}

function sanitizePromptText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function rowToWorkspaceCard(row: StoredRow): WorkspaceContextCard {
  const f = row.fields;
  const summary = typeof f.summary === 'string' ? f.summary : '';
  const pinnedFacts = Array.isArray(f.pinned_facts)
    ? f.pinned_facts.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: row.record_id,
    version_id: row.version_id,
    workspace_key: typeof f.workspace_key === 'string' ? f.workspace_key : 'unknown',
    title: typeof f.title === 'string' ? f.title : '',
    summary,
    pinned_facts: pinnedFacts,
    word_count: countWords(summary),
    updated_by_owner: f.updated_by_owner === true,
    updated_at: typeof f.updated_at === 'string' ? f.updated_at : new Date(0).toISOString(),
  };
}

function rowToDepartmentOverlay(row: StoredRow): DepartmentContextOverlay {
  const f = row.fields;
  const summary = typeof f.summary === 'string' ? f.summary : '';
  const pinnedFacts = Array.isArray(f.pinned_facts)
    ? f.pinned_facts.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id: row.record_id,
    version_id: row.version_id,
    workspace_key: typeof f.workspace_key === 'string' ? f.workspace_key : 'unknown',
    department_key: typeof f.department_key === 'string' ? f.department_key : 'unknown',
    title: typeof f.title === 'string' ? f.title : '',
    summary,
    pinned_facts: pinnedFacts,
    word_count: countWords(summary),
    updated_by_owner: f.updated_by_owner === true,
    updated_at: typeof f.updated_at === 'string' ? f.updated_at : new Date(0).toISOString(),
  };
}

function toActionProposal(r: ActionProposalRow): ActionProposal {
  return {
    id: r.id,
    action_type: r.action_type as ActionProposal['action_type'],
    params: r.params,
    action_hash: r.action_hash,
    state: r.state as ProposalState,
    origin: r.origin as ActionProposal['origin'],
    on_behalf_of: r.on_behalf_of,
    rationale: r.rationale,
    expires_at: r.expires_at.toISOString(),
    about_record_id: r.about_record_id,
    created_at: r.created_at.toISOString(),
    decided_at: r.decided_at ? r.decided_at.toISOString() : null,
    outcome: r.outcome as ActionProposal['outcome'],
    receipt: r.receipt,
    owner_note: r.owner_note,
  };
}

function paramsToDiffPreview(params: Record<string, unknown>): ContextDiffPreview {
  return {
    target_kind: params.target_kind === 'department' ? 'department' : 'workspace',
    workspace_key: typeof params.workspace_key === 'string' ? params.workspace_key : 'unknown',
    department_key: typeof params.department_key === 'string' ? params.department_key : null,
    base_record_id: typeof params.base_record_id === 'string' ? params.base_record_id : null,
    base_version_id: typeof params.base_version_id === 'string' ? params.base_version_id : null,
    title: typeof params.title === 'string' ? params.title : '',
    before_text: typeof params.before_text === 'string' ? params.before_text : '',
    after_text: typeof params.after_text === 'string' ? params.after_text : '',
    added_lines: Array.isArray(params.added_lines)
      ? params.added_lines.filter((x): x is string => typeof x === 'string')
      : [],
    removed_lines: Array.isArray(params.removed_lines)
      ? params.removed_lines.filter((x): x is string => typeof x === 'string')
      : [],
    rationale: typeof params.rationale === 'string' ? params.rationale : '',
    ...(Array.isArray(params.source_record_ids)
      ? { source_record_ids: params.source_record_ids.filter((x): x is string => typeof x === 'string') }
      : {}),
  };
}

/**
 * Pure TypeScript deterministic line-by-line diff.
 * Uses LCS when both sides are <= MAX_DIFF_LINES; falls back to an O(m + n) multiset
 * diff above MAX_DIFF_LINES to prevent quadratic CPU/memory spikes.
 */
export function computeLineDiff(beforeText: string, afterText: string): {
  added_lines: string[];
  removed_lines: string[];
} {
  const MAX_DIFF_INPUT_CHARS = 128_000;
  const boundedBefore = beforeText.length > MAX_DIFF_INPUT_CHARS
    ? beforeText.slice(0, MAX_DIFF_INPUT_CHARS)
    : beforeText;
  const boundedAfter = afterText.length > MAX_DIFF_INPUT_CHARS
    ? afterText.slice(0, MAX_DIFF_INPUT_CHARS)
    : afterText;

  const splitLines = (raw: string): string[] =>
    raw
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  const a = splitLines(boundedBefore);
  const b = splitLines(boundedAfter);
  const m = a.length;
  const n = b.length;

  if (m > MAX_DIFF_LINES || n > MAX_DIFF_LINES) {
    const bCounts = new Map<string, number>();
    for (const line of b) {
      bCounts.set(line, (bCounts.get(line) ?? 0) + 1);
    }
    const removed_lines: string[] = [];
    for (const line of a) {
      const count = bCounts.get(line) ?? 0;
      if (count > 0) {
        bCounts.set(line, count - 1);
      } else {
        removed_lines.push(line);
      }
    }

    const aCounts = new Map<string, number>();
    for (const line of a) {
      aCounts.set(line, (aCounts.get(line) ?? 0) + 1);
    }
    const added_lines: string[] = [];
    for (const line of b) {
      const count = aCounts.get(line) ?? 0;
      if (count > 0) {
        aCounts.set(line, count - 1);
      } else {
        added_lines.push(line);
      }
    }
    return { added_lines, removed_lines };
  }

  // Build LCS length table
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const removed_lines: string[] = [];
  const added_lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      removed_lines.push(a[i]!);
      i += 1;
    } else {
      added_lines.push(b[j]!);
      j += 1;
    }
  }
  while (i < m) {
    removed_lines.push(a[i]!);
    i += 1;
  }
  while (j < n) {
    added_lines.push(b[j]!);
    j += 1;
  }

  return { added_lines, removed_lines };
}

/**
 * Formats a composed Workspace + optional Department Overlay into a concise, sanitized
 * prompt block capped at `maxTokens` (default 500 tokens / 2000 chars).
 * When both workspace and department sections are present, reserves at least 40% of the
 * body budget for the department overlay so a long workspace summary cannot truncate it out.
 */
export function formatEffectiveContextForPrompt(
  workspaceCard: WorkspaceContextCard | null,
  departmentOverlay: DepartmentContextOverlay | null,
  maxTokens = DEFAULT_CONTEXT_MAX_TOKENS,
): string {
  if (!workspaceCard && !departmentOverlay) return '';
  const safeMaxTokens = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : DEFAULT_CONTEXT_MAX_TOKENS;
  if (safeMaxTokens <= 0) return '';
  const maxChars = Math.min(safeMaxTokens, DEFAULT_CONTEXT_MAX_TOKENS) * CHARS_PER_TOKEN;

  const header = 'Effective context (non-identifying operational summary):';
  if (header.length >= maxChars) return header.slice(0, maxChars);

  const buildSection = (label: string, title: string, pinnedFacts: readonly string[], summary: string): string => {
    const cleanTitle = sanitizePromptText(title);
    const lines: string[] = [`[${sanitizePromptText(label)}]${cleanTitle ? ` ${cleanTitle}` : ''}`];
    if (pinnedFacts.length > 0) {
      const cleaned = pinnedFacts.map(sanitizePromptText).filter(Boolean);
      if (cleaned.length > 0) {
        lines.push(`Pinned facts: ${cleaned.join('; ')}`);
      }
    }
    const cleanSummary = sanitizePromptText(summary);
    if (cleanSummary) {
      lines.push(`Summary: ${cleanSummary}`);
    }
    return lines.join('\n');
  };

  const clamp = (text: string, limit: number): string => {
    if (limit <= 0) return '';
    if (text.length <= limit) return text;
    if (limit === 1) return '…';
    return `${text.slice(0, limit - 1).trimEnd()}…`;
  };

  const bodyBudget = maxChars - header.length - 1;
  const wsRaw = workspaceCard
    ? buildSection(
        `workspace:${workspaceCard.workspace_key}`,
        workspaceCard.title,
        workspaceCard.pinned_facts,
        workspaceCard.summary,
      )
    : '';
  const deptRaw = departmentOverlay
    ? buildSection(
        `department:${departmentOverlay.workspace_key}/${departmentOverlay.department_key}`,
        departmentOverlay.title,
        departmentOverlay.pinned_facts,
        departmentOverlay.summary,
      )
    : '';

  if (wsRaw && deptRaw) {
    const usable = Math.max(0, bodyBudget - 1); // 1 char for newline between sections
    const minDeptBudget = Math.floor(usable * 0.4);
    const maxWsBudget = usable - minDeptBudget;
    const wsBudget = Math.min(wsRaw.length, Math.max(maxWsBudget, usable - deptRaw.length));
    const wsFinal = clamp(wsRaw, wsBudget);
    const deptBudget = Math.max(0, usable - wsFinal.length);
    const deptFinal = clamp(deptRaw, deptBudget);
    return `${header}\n${wsFinal}\n${deptFinal}`;
  }

  const single = wsRaw || deptRaw;
  return `${header}\n${clamp(single, bodyBudget)}`;
}

export class DepartmentContextService {
  private readonly now: () => Date;

  constructor(
    private readonly o: {
      sql: Sql;
      tenantId: string;
      now?: () => Date;
    },
  ) {
    this.now = o.now ?? (() => new Date());
  }

  /** Lists non-trashed Department Context Overlays, optionally filtered by workspace_key. */
  async listDepartmentOverlays(workspaceKey?: string): Promise<DepartmentContextOverlay[]> {
    const normalizedWs = workspaceKey !== undefined && workspaceKey.trim() !== ''
      ? normalizeSlug(workspaceKey, 'workspace_key')
      : null;

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = normalizedWs
        ? await tx<StoredRow[]>`
            SELECT r.id AS record_id, v.id AS version_id, v.fields
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
            WHERE r.kind = ${DEPARTMENT_CONTEXT_CARD_KIND}
              AND v.trashed = false
              AND v.fields->>'workspace_key' = ${normalizedWs}
            ORDER BY v.fields->>'department_key' ASC`
        : await tx<StoredRow[]>`
            SELECT r.id AS record_id, v.id AS version_id, v.fields
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
            WHERE r.kind = ${DEPARTMENT_CONTEXT_CARD_KIND}
              AND v.trashed = false
            ORDER BY v.fields->>'workspace_key' ASC, v.fields->>'department_key' ASC`;
      return rows.map(rowToDepartmentOverlay);
    });
  }

  /** Fetches one non-trashed Department Context Overlay by workspace + department key. */
  async getDepartmentOverlay(workspaceKey: string, departmentKey: string): Promise<DepartmentContextOverlay | null> {
    const ws = normalizeSlug(workspaceKey, 'workspace_key');
    const dept = normalizeSlug(departmentKey, 'department_key');
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadDepartmentRow(tx, ws, dept, false);
      return row ? rowToDepartmentOverlay(row) : null;
    });
  }

  /**
   * Validates, checks PHI/Vault/Held restrictions + strict C3 leak check, and saves a
   * Department Context Overlay in canonical `records`/`record_versions`.
   */
  async saveDepartmentOverlay(input: SaveDepartmentOverlayInput): Promise<DepartmentContextOverlay> {
    const workspaceKey = normalizeSlug(input.workspace_key, 'workspace_key');
    const departmentKey = normalizeSlug(input.department_key, 'department_key');
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (!title || title.length > 120) {
      throw new ContextCardValidationError('invalid_params', 'title must be between 1 and 120 characters');
    }
    if (summary.length > MAX_SUMMARY_CHARS) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Department overlay summary must be at most ${MAX_SUMMARY_CHARS} characters`,
      );
    }
    const words = countWords(summary);
    if (words > MAX_DEPARTMENT_SUMMARY_WORDS) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Department overlay summary must be at most ${MAX_DEPARTMENT_SUMMARY_WORDS} words`,
      );
    }
    const pinnedFacts = normalizePinnedFacts(input.pinned_facts);
    const sourceIds = normalizeSourceRecordIds(input.source_record_ids);
    const actor = input.actor ?? { id: null, kind: 'system' as const };
    const isOwner = actor.kind === 'owner';

    // 1. Hard-block PHI / Clinic / Patient / Vault workspace or department keys.
    if (isBlockedPhiKey(workspaceKey) || isBlockedPhiKey(departmentKey)) {
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: 'context_overlay.phi_blocked',
          outcome: 'refused',
          reason: 'phi_key_blocked',
          detail: {
            blocked_scope: isBlockedPhiKey(workspaceKey) ? 'workspace' : 'department',
          },
        });
      });
      throw new DepartmentContextPhiBlockedError(
        'department_context_phi_blocked',
        'Clinic, Patient, Classified, PHI, and Vault scopes cannot use Department Context Overlays',
      );
    }

    // 2. Hard-block protected source records (Patient/Classified/phi/vault/held/encrypted).
    if (sourceIds.length > 0) {
      await this.assertSourceRecordsSafe(sourceIds, actor, 'context_overlay.phi_blocked');
    }

    // 3. Hard fail-closed C3 strict leak check + PHI/Vault term block.
    await this.assertLeakAndPhiFree({
      payload: {
        workspace_key: workspaceKey,
        department_key: departmentKey,
        title,
        summary,
        pinned_facts: pinnedFacts,
      },
      textsForPhiScan: [title, summary, ...pinnedFacts],
      knownNames: input.knownNames,
      knownAddresses: input.knownAddresses,
      actor,
      auditAction: 'context_overlay.leak_blocked',
      safeScope: { workspace_key: workspaceKey, department_key: departmentKey },
    });

    const updatedAt = this.now().toISOString();

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:dept_context:${workspaceKey}:${departmentKey}`}, 0))`;
      const existing = await this.loadDepartmentRow(tx, workspaceKey, departmentKey, true);

      // Owner-locked pinned_facts guard.
      if (!isOwner) {
        const existingFacts = existing && Array.isArray(existing.fields.pinned_facts)
          ? existing.fields.pinned_facts.filter((x): x is string => typeof x === 'string')
          : [];
        const prevNorm = existingFacts.map((f) => f.trim().toLowerCase()).sort();
        const nextNorm = pinnedFacts.map((f) => f.trim().toLowerCase()).sort();
        const sameFacts = prevNorm.length === nextNorm.length && prevNorm.every((f, i) => f === nextNorm[i]);
        if (!sameFacts) {
          throw new ContextCardValidationError(
            'pinned_facts_locked',
            'Pinned facts are locked by the owner and cannot be modified by an AI or system actor',
          );
        }
      }

      const content: VersionContent = {
        fields: {
          title,
          workspace_key: workspaceKey,
          department_key: departmentKey,
          summary,
          pinned_facts: pinnedFacts as unknown as Json,
          word_count: words,
          updated_by_owner: isOwner,
          updated_at: updatedAt,
        },
        body: summary,
        attachments: [],
        trashed: false,
      };

      if (!existing) {
        const created = await createRecord(tx, this.o.tenantId, {
          kind: DEPARTMENT_CONTEXT_CARD_KIND,
          content,
          actor,
          source: isOwner ? 'owner_edit' : 'system',
          action: 'context_overlay.created',
          audit: {
            detail: {
              workspace_key: workspaceKey,
              department_key: departmentKey,
              word_count: words,
              pinned_facts_count: pinnedFacts.length,
            },
          },
        });
        return {
          id: created.recordId,
          version_id: created.versionId,
          workspace_key: workspaceKey,
          department_key: departmentKey,
          title,
          summary,
          pinned_facts: pinnedFacts,
          word_count: words,
          updated_by_owner: isOwner,
          updated_at: updatedAt,
        };
      }

      const changed = await changeRecord(tx, this.o.tenantId, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content,
        actor,
        source: isOwner ? 'owner_edit' : 'system',
        action: 'context_overlay.updated',
        audit: {
          detail: {
            workspace_key: workspaceKey,
            department_key: departmentKey,
            word_count: words,
            pinned_facts_count: pinnedFacts.length,
          },
        },
      });
      return {
        id: existing.record_id,
        version_id: changed.versionId,
        workspace_key: workspaceKey,
        department_key: departmentKey,
        title,
        summary,
        pinned_facts: pinnedFacts,
        word_count: words,
        updated_by_owner: isOwner,
        updated_at: updatedAt,
      };
    });
  }

  /** Soft-deletes (trashes) a Department Context Overlay via an immutable record_version. */
  async deleteDepartmentOverlay(
    workspaceKey: string,
    departmentKey: string,
    actor: { id: string | null; kind: ActorKind } = { id: this.o.tenantId, kind: 'owner' },
  ): Promise<boolean> {
    const ws = normalizeSlug(workspaceKey, 'workspace_key');
    const dept = normalizeSlug(departmentKey, 'department_key');
    const updatedAt = this.now().toISOString();

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:dept_context:${ws}:${dept}`}, 0))`;
      const existing = await this.loadDepartmentRow(tx, ws, dept, true);
      if (!existing) return false;

      await changeRecord(tx, this.o.tenantId, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content: {
          fields: {
            ...existing.fields,
            updated_at: updatedAt,
          } as { [key: string]: Json },
          body: '',
          attachments: [],
          trashed: true,
        },
        actor,
        source: actor.kind === 'owner' ? 'owner_edit' : 'system',
        action: 'context_overlay.deleted',
        audit: {
          detail: {
            workspace_key: ws,
            department_key: dept,
          },
        },
      });
      return true;
    });
  }

  /**
   * Composes the effective context for a workspace + optional department.
   * Lazy: only queries `department_context_card` when `departmentKey` is supplied and non-PHI.
   */
  async resolveEffectiveContext(
    workspaceKey: string,
    departmentKey?: string | null,
  ): Promise<EffectiveContextResult> {
    const ws = normalizeSlug(workspaceKey, 'workspace_key');
    const hasDept = typeof departmentKey === 'string' && departmentKey.trim().length > 0;
    const dept = hasDept ? normalizeSlug(departmentKey!, 'department_key') : null;

    // Never load department overlays for blocked PHI/clinical/vault scopes.
    const shouldLoadDept = dept !== null && !isBlockedPhiKey(ws) && !isBlockedPhiKey(dept);

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const wsRow = await this.loadWorkspaceRow(tx, ws, false);
      const workspaceCard = wsRow ? rowToWorkspaceCard(wsRow) : null;

      let departmentOverlay: DepartmentContextOverlay | null = null;
      if (shouldLoadDept && dept) {
        const deptRow = await this.loadDepartmentRow(tx, ws, dept, false);
        departmentOverlay = deptRow ? rowToDepartmentOverlay(deptRow) : null;
      }

      const sources: Array<'workspace' | 'department'> = [];
      if (workspaceCard) sources.push('workspace');
      if (departmentOverlay) sources.push('department');

      return {
        workspace_key: ws,
        department_key: dept,
        workspace_card: workspaceCard,
        department_overlay: departmentOverlay,
        sources,
        prompt_block: formatEffectiveContextForPrompt(workspaceCard, departmentOverlay),
      };
    });
  }

  /**
   * Creates a pending §11 `action_proposals` entry (`action_type = 'context.update_diff'`)
   * with a structured line-by-line diff. Never writes to `records`/`record_versions`.
   */
  async proposeContextDiff(input: ProposeContextDiffInput): Promise<ContextDiffProposal> {
    const targetKind = input.target_kind;
    if (targetKind !== 'workspace' && targetKind !== 'department') {
      throw new ContextCardValidationError('invalid_params', 'target_kind must be "workspace" or "department"');
    }
    const workspaceKey = normalizeSlug(input.workspace_key, 'workspace_key');
    const departmentKey = targetKind === 'department'
      ? normalizeSlug(input.department_key ?? '', 'department_key')
      : undefined;
    if (targetKind === 'workspace' && input.department_key !== undefined && input.department_key.trim() !== '') {
      throw new ContextCardValidationError('invalid_params', 'department_key must not be set for workspace diffs');
    }

    const afterText = typeof input.after_text === 'string' ? input.after_text.trim() : '';
    if (!afterText) {
      throw new ContextCardValidationError('invalid_params', 'after_text must be non-empty');
    }
    if (afterText.length > MAX_SUMMARY_CHARS) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Proposed context text must be at most ${MAX_SUMMARY_CHARS} characters`,
      );
    }
    const maxWords = targetKind === 'department' ? MAX_DEPARTMENT_SUMMARY_WORDS : MAX_CONTEXT_SUMMARY_WORDS;
    if (countWords(afterText) > maxWords) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Proposed context text must be at most ${maxWords} words`,
      );
    }

    const rationale = typeof input.rationale === 'string' ? input.rationale.trim() : '';
    if (!rationale || rationale.length > 300) {
      throw new ContextCardValidationError('invalid_params', 'rationale must be between 1 and 300 characters');
    }

    // Owner-locked pinned_facts guard (Major #2): proposed diffs may never mutate pinned_facts.
    if (input.pinned_facts !== undefined) {
      throw new ContextCardValidationError(
        'pinned_facts_locked',
        'Pinned facts are locked by the owner and cannot be modified by context diff proposals',
      );
    }
    const sourceIds = normalizeSourceRecordIds(input.source_record_ids);
    const actor = input.actor ?? { id: this.o.tenantId, kind: 'agent' as const };

    // 1. Block PHI / Clinic / Patient / Vault scopes.
    if (isBlockedPhiKey(workspaceKey) || (departmentKey !== undefined && isBlockedPhiKey(departmentKey))) {
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: 'context_diff.phi_blocked',
          outcome: 'refused',
          reason: 'phi_key_blocked',
          detail: { target_kind: targetKind },
        });
      });
      throw new DepartmentContextPhiBlockedError(
        'department_context_phi_blocked',
        'Clinic, Patient, Classified, PHI, and Vault scopes cannot receive context diff proposals',
      );
    }

    // 2. Hard-block Patient/Classified/phi/vault/held/encrypted source records.
    if (sourceIds.length > 0) {
      await this.assertSourceRecordsSafe(sourceIds, actor, 'context_diff.phi_blocked');
    }

    // 3. Load current canonical card/overlay to compute accurate `before_text` and default `title`.
    const existing = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      if (targetKind === 'department' && departmentKey) {
        return this.loadDepartmentRow(tx, workspaceKey, departmentKey, false);
      }
      return this.loadWorkspaceRow(tx, workspaceKey, false);
    });

    const beforeText = existing && typeof existing.fields.summary === 'string'
      ? existing.fields.summary
      : '';
    const existingTitle = existing && typeof existing.fields.title === 'string'
      ? existing.fields.title
      : '';
    const title = (typeof input.title === 'string' && input.title.trim())
      ? input.title.trim()
      : (existingTitle || (departmentKey ? `${workspaceKey} / ${departmentKey}` : workspaceKey));

    if (!title || title.length > 120) {
      throw new ContextCardValidationError('invalid_params', 'title must be between 1 and 120 characters');
    }
    if (beforeText.trim() === afterText.trim()) {
      throw new ContextCardValidationError('invalid_params', 'Proposed after_text has no changes compared to current context');
    }

    // 4. Hard fail-closed C3 strict leak check + PHI/Vault term block BEFORE creating proposal.
    await this.assertLeakAndPhiFree({
      payload: {
        workspace_key: workspaceKey,
        ...(departmentKey ? { department_key: departmentKey } : {}),
        title,
        after_text: afterText,
        rationale,
      },
      textsForPhiScan: [title, afterText, rationale],
      knownNames: input.knownNames,
      knownAddresses: input.knownAddresses,
      actor,
      auditAction: 'context_diff.leak_blocked',
      safeScope: {
        target_kind: targetKind,
        workspace_key: workspaceKey,
        ...(departmentKey ? { department_key: departmentKey } : {}),
      },
    });

    const { added_lines, removed_lines } = computeLineDiff(beforeText, afterText);
    const rawParams: ActionParamsByType['context.update_diff'] = {
      target_kind: targetKind,
      workspace_key: workspaceKey,
      ...(departmentKey ? { department_key: departmentKey } : {}),
      base_record_id: existing ? existing.record_id : null,
      base_version_id: existing ? existing.version_id : null,
      title,
      before_text: beforeText,
      after_text: afterText,
      added_lines,
      removed_lines,
      rationale,
      ...(sourceIds.length > 0 ? { source_record_ids: sourceIds } : {}),
    };

    const checkedParams = checkActionParams('context.update_diff', rawParams as unknown as Record<string, unknown>);
    const hash = await actionHash('context.update_diff', checkedParams);
    const now = this.now();
    const proposalId = uuidv7();
    const expiresAt = new Date(now.getTime() + PROPOSAL_TTL_MS);
    const origin = input.origin ?? 'agent';
    const aboutRecordId = existing ? existing.record_id : null;

    const proposal = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`
        INSERT INTO action_proposals (
          id, tenant_id, action_type, params, action_hash, state, origin, on_behalf_of,
          rationale, expires_at, about_record_id, created_at
        )
        VALUES (
          ${proposalId}, ${this.o.tenantId}, 'context.update_diff',
          ${JSON.stringify(checkedParams)}::text::jsonb, ${hash}, 'pending', ${origin}, null,
          ${rationale}, ${expiresAt}, ${aboutRecordId}, ${now}
        )`;

      await appendAuditEvent(tx, this.o.tenantId, {
        actorId: actor.id,
        actorKind: actor.kind,
        action: 'context_diff.proposed',
        outcome: 'committed',
        recordId: aboutRecordId,
        contentHash: hash,
        detail: {
          action_proposal_id: proposalId,
          target_kind: targetKind,
          workspace_key: workspaceKey,
          ...(departmentKey ? { department_key: departmentKey } : {}),
          added_lines_count: added_lines.length,
          removed_lines_count: removed_lines.length,
        },
      });

      const [row] = await tx<ActionProposalRow[]>`
        SELECT * FROM action_proposals WHERE id = ${proposalId}`;
      return toActionProposal(row!);
    });

    return {
      proposal,
      diff: paramsToDiffPreview(checkedParams),
    };
  }

  /** Lists `context.update_diff` proposals (`waiting` = pending unexpired OR approved-unapplied, or `all`). */
  async listContextDiffProposals(include: 'waiting' | 'all' = 'waiting'): Promise<ContextDiffProposal[]> {
    const now = this.now();
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = include === 'all'
        ? await tx<ActionProposalRow[]>`
            SELECT * FROM action_proposals
            WHERE action_type = 'context.update_diff'
            ORDER BY created_at DESC`
        : await tx<ActionProposalRow[]>`
            SELECT * FROM action_proposals
            WHERE action_type = 'context.update_diff'
              AND (
                (state = 'pending' AND expires_at > ${now})
                OR (state = 'approved' AND outcome IS NULL)
              )
            ORDER BY created_at DESC`;
      return rows.map((r) => {
        const proposal = toActionProposal(r);
        return { proposal, diff: paramsToDiffPreview(proposal.params) };
      });
    });
  }

  /**
   * Applies an APPROVED, hash-bound §11 `context.update_diff` proposal.
   * Checks Kill Switch, verifies hash binding & params, re-runs strict C3 leak check + PHI checks,
   * writes a new immutable `record_version`, settles the proposal, and appends `context.diff_apply`.
   * Makes ZERO AI calls.
   */
  async applyApprovedContextDiff(input: ApplyContextDiffInput): Promise<ApplyContextDiffResult> {
    if (!UUID_RE.test(input.proposal_id)) {
      throw new ContextDiffStateError(404, 'not_found', 'Context diff proposal not found');
    }
    const actor = input.actor ?? { id: this.o.tenantId, kind: 'owner' as const };
    const now = this.now();
    const appliedAt = now.toISOString();

    type RefusalAuditSpec = {
      action: string;
      reason: string;
      detail: Json;
      settleStaleProposalId?: string;
      error: Error;
    };

    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx): Promise<
      { ok: true; result: ApplyContextDiffResult } | { ok: false; refusal: RefusalAuditSpec }
    > => {
      // Consistent lock order (Minor #4):
      // 1) Read proposal row without FOR UPDATE to identify its target scope.
      const [peek] = await tx<ActionProposalRow[]>`
        SELECT * FROM action_proposals
        WHERE id = ${input.proposal_id}`;
      if (!peek || peek.action_type !== 'context.update_diff') {
        throw new ContextDiffStateError(404, 'not_found', 'Context diff proposal not found');
      }
      const peekDiff = paramsToDiffPreview(peek.params);
      const lockKey = peekDiff.target_kind === 'department' && peekDiff.department_key
        ? `${this.o.tenantId}:dept_context:${peekDiff.workspace_key}:${peekDiff.department_key}`
        : `${this.o.tenantId}:context_card:${peekDiff.workspace_key}`;

      // 2) Take the target's advisory lock.
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

      // 3) Lock the tenant audit head (matching ServerApi._lockAuditHead order).
      await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.o.tenantId} FOR UPDATE`;

      // 4) Re-read the proposal row FOR UPDATE and verify target scope did not change.
      const [row] = await tx<ActionProposalRow[]>`
        SELECT * FROM action_proposals
        WHERE id = ${input.proposal_id}
        FOR UPDATE`;
      if (!row || row.action_type !== 'context.update_diff') {
        throw new ContextDiffStateError(404, 'not_found', 'Context diff proposal not found');
      }
      const lockedPeek = paramsToDiffPreview(row.params);
      if (
        lockedPeek.target_kind !== peekDiff.target_kind
        || lockedPeek.workspace_key !== peekDiff.workspace_key
        || lockedPeek.department_key !== peekDiff.department_key
      ) {
        throw new ContextDiffStateError(
          422,
          'hash_mismatch',
          'Proposal target changed concurrently before apply',
        );
      }

      // 5) Kill Switch check (423) — record refusal audit outside rolled-back tx (Minor #5).
      const [ks] = await tx<{ is_on: boolean }[]>`SELECT is_on FROM kill_switches`;
      if (ks?.is_on) {
        return {
          ok: false,
          refusal: {
            action: 'context.diff_apply',
            reason: 'kill_switch',
            detail: { action_proposal_id: row.id },
            error: new ContextDiffStateError(423, 'kill_switch', 'The kill switch is on; context diff cannot be applied'),
          },
        };
      }

      // 6) State check: MUST be explicitly approved and not yet applied.
      if (row.state !== 'approved') {
        throw new ContextDiffStateError(
          409,
          'proposal_not_approved',
          'Context diff must be approved before it can be applied',
        );
      }
      if (row.outcome !== null) {
        throw new ContextDiffStateError(
          409,
          'already_applied',
          'This context diff proposal has already been applied',
        );
      }

      // 7) Hash-binding check (detects both client mismatch and post-approval DB tampering).
      if (input.shown_action_hash !== undefined && input.shown_action_hash !== row.action_hash) {
        throw new ContextDiffStateError(
          422,
          'hash_mismatch',
          'Shown action hash does not match the approved context diff proposal',
        );
      }
      const checkedParams = checkActionParams('context.update_diff', row.params);
      const recomputedHash = await actionHash('context.update_diff', checkedParams);
      if (recomputedHash !== row.action_hash) {
        throw new ContextDiffStateError(
          422,
          'hash_mismatch',
          'Approved context diff payload does not match its cryptographic action_hash',
        );
      }

      const diff = paramsToDiffPreview(checkedParams);
      const targetKind = diff.target_kind;
      const workspaceKey = diff.workspace_key;
      const departmentKey = diff.department_key;

      // 8) Fail-closed PHI key, source record, and C3 strict leak re-check before writing.
      if (isBlockedPhiKey(workspaceKey) || (departmentKey !== null && isBlockedPhiKey(departmentKey))) {
        return {
          ok: false,
          refusal: {
            action: 'context.diff_apply',
            reason: 'phi_key_blocked',
            detail: { action_proposal_id: row.id, target_kind: targetKind },
            error: new DepartmentContextPhiBlockedError(
              'department_context_phi_blocked',
              'Clinic, Patient, Classified, PHI, and Vault scopes cannot be updated by context diffs',
            ),
          },
        };
      }

      if (diff.source_record_ids && diff.source_record_ids.length > 0) {
        const hasProtected = await this.hasProtectedSourceRecordsInTx(tx, diff.source_record_ids);
        if (hasProtected) {
          return {
            ok: false,
            refusal: {
              action: 'context.diff_apply',
              reason: 'source_record_protected',
              detail: {
                action_proposal_id: row.id,
                source_count: diff.source_record_ids.length,
              },
              error: new DepartmentContextPhiBlockedError(
                'context_source_phi_blocked',
                'Patient / Classified, PHI, Vault, or Held records cannot feed or update context overlays',
              ),
            },
          };
        }
      }

      const leakCtx = {
        names: input.knownNames ?? [],
        addresses: input.knownAddresses ?? [],
        strict: true,
      };
      const leakPayload = {
        workspace_key: workspaceKey,
        ...(departmentKey ? { department_key: departmentKey } : {}),
        title: diff.title,
        after_text: diff.after_text,
      };
      const leakRes = checkLeak(leakPayload, leakCtx);
      const phiTermHit = hasBlockedPhiTerms([diff.title, diff.after_text]);
      if (!leakRes.ok || phiTermHit) {
        const hits: HitKind[] = leakRes.ok ? ['health_id'] : [...leakRes.hits];
        return {
          ok: false,
          refusal: {
            action: 'context.diff_apply',
            reason: 'leak_check_hit',
            detail: {
              action_proposal_id: row.id,
              target_kind: targetKind,
              strict: true,
              hits,
            },
            error: new ContextCardPiiBlockedError(hits),
          },
        };
      }

      // 8b) Defense-in-depth word & character limit enforcement before writing (Critical #1, Major #6).
      const maxWords = targetKind === 'department' ? MAX_DEPARTMENT_SUMMARY_WORDS : MAX_CONTEXT_SUMMARY_WORDS;
      if (diff.after_text.length > MAX_SUMMARY_CHARS) {
        throw new ContextCardValidationError(
          'invalid_params',
          `Context summary must be at most ${MAX_SUMMARY_CHARS} characters`,
        );
      }
      if (countWords(diff.after_text) > maxWords) {
        throw new ContextCardValidationError(
          'invalid_params',
          `Context summary must be at most ${maxWords} words`,
        );
      }

      // 9) Load target under advisory lock and verify base_record_id/base_version_id identity (Major #1).
      const existing = targetKind === 'department' && departmentKey
        ? await this.loadDepartmentRow(tx, workspaceKey, departmentKey, true)
        : await this.loadWorkspaceRow(tx, workspaceKey, true);

      const expectedRecId = diff.base_record_id ? diff.base_record_id.toLowerCase() : null;
      const expectedVerId = diff.base_version_id ? diff.base_version_id.toLowerCase() : null;
      if (expectedRecId === null) {
        if (existing !== null) {
          return {
            ok: false,
            refusal: {
              action: 'context.diff_apply',
              reason: 'stale_proposal',
              detail: {
                action_proposal_id: row.id,
                target_kind: targetKind,
                workspace_key: workspaceKey,
                ...(departmentKey ? { department_key: departmentKey } : {}),
              },
              settleStaleProposalId: row.id,
              error: new ContextDiffStateError(
                409,
                'stale_proposal',
                'Target context overlay was created after this diff was proposed; please re-propose against the current version',
              ),
            },
          };
        }
      } else if (
        existing === null
        || existing.record_id.toLowerCase() !== expectedRecId
        || existing.version_id.toLowerCase() !== (expectedVerId ?? '')
      ) {
        return {
          ok: false,
          refusal: {
            action: 'context.diff_apply',
            reason: 'stale_proposal',
            detail: {
              action_proposal_id: row.id,
              target_kind: targetKind,
              workspace_key: workspaceKey,
              ...(departmentKey ? { department_key: departmentKey } : {}),
            },
            settleStaleProposalId: row.id,
            error: new ContextDiffStateError(
              409,
              'stale_proposal',
              'Target context overlay was modified or deleted after this diff was proposed; please re-propose against the current version',
            ),
          },
        };
      }

      // 10) Write new immutable record_version on target canonical record.
      let recordId: string;
      let versionId: string;

      if (targetKind === 'department' && departmentKey) {
        const existingFacts = existing && Array.isArray(existing.fields.pinned_facts)
          ? existing.fields.pinned_facts.filter((x): x is string => typeof x === 'string')
          : [];
        // Owner-locked pinned_facts are ALWAYS preserved verbatim (Major #2).
        const finalFacts = existingFacts;
        const words = countWords(diff.after_text);
        const content: VersionContent = {
          fields: {
            title: diff.title,
            workspace_key: workspaceKey,
            department_key: departmentKey,
            summary: diff.after_text,
            pinned_facts: finalFacts as unknown as Json,
            word_count: words,
            updated_by_owner: true,
            updated_at: appliedAt,
          },
          body: diff.after_text,
          attachments: [],
          trashed: false,
        };

        if (!existing) {
          const created = await createRecord(tx, this.o.tenantId, {
            kind: DEPARTMENT_CONTEXT_CARD_KIND,
            content,
            actor,
            source: 'approval',
            action: 'context.diff_apply',
            audit: {
              detail: {
                action_proposal_id: row.id,
                action_hash: row.action_hash,
                target_kind: targetKind,
                workspace_key: workspaceKey,
                department_key: departmentKey,
                added_lines_count: diff.added_lines.length,
                removed_lines_count: diff.removed_lines.length,
              },
            },
          });
          recordId = created.recordId;
          versionId = created.versionId;
        } else {
          const changed = await changeRecord(tx, this.o.tenantId, {
            recordId: existing.record_id,
            baseVersionId: existing.version_id,
            content,
            actor,
            source: 'approval',
            action: 'context.diff_apply',
            audit: {
              detail: {
                action_proposal_id: row.id,
                action_hash: row.action_hash,
                target_kind: targetKind,
                workspace_key: workspaceKey,
                department_key: departmentKey,
                added_lines_count: diff.added_lines.length,
                removed_lines_count: diff.removed_lines.length,
              },
            },
          });
          recordId = existing.record_id;
          versionId = changed.versionId;
        }
      } else {
        const existingFacts = existing && Array.isArray(existing.fields.pinned_facts)
          ? existing.fields.pinned_facts.filter((x): x is string => typeof x === 'string')
          : [];
        // Owner-locked pinned_facts are ALWAYS preserved verbatim (Major #2).
        const finalFacts = existingFacts;
        const words = countWords(diff.after_text);
        const content: VersionContent = {
          fields: {
            title: diff.title,
            workspace_key: workspaceKey,
            summary: diff.after_text,
            pinned_facts: finalFacts as unknown as Json,
            word_count: words,
            updated_by_owner: true,
            updated_at: appliedAt,
          },
          body: diff.after_text,
          attachments: [],
          trashed: false,
        };

        if (!existing) {
          const created = await createRecord(tx, this.o.tenantId, {
            kind: CONTEXT_CARD_KIND,
            content,
            actor,
            source: 'approval',
            action: 'context.diff_apply',
            audit: {
              detail: {
                action_proposal_id: row.id,
                action_hash: row.action_hash,
                target_kind: targetKind,
                workspace_key: workspaceKey,
                added_lines_count: diff.added_lines.length,
                removed_lines_count: diff.removed_lines.length,
              },
            },
          });
          recordId = created.recordId;
          versionId = created.versionId;
        } else {
          const changed = await changeRecord(tx, this.o.tenantId, {
            recordId: existing.record_id,
            baseVersionId: existing.version_id,
            content,
            actor,
            source: 'approval',
            action: 'context.diff_apply',
            audit: {
              detail: {
                action_proposal_id: row.id,
                action_hash: row.action_hash,
                target_kind: targetKind,
                workspace_key: workspaceKey,
                added_lines_count: diff.added_lines.length,
                removed_lines_count: diff.removed_lines.length,
              },
            },
          });
          recordId = existing.record_id;
          versionId = changed.versionId;
        }
      }

      // 11) Settle action_proposals row with receipt.
      const receipt = {
        record_id: recordId,
        version_id: versionId,
        target_kind: targetKind,
        workspace_key: workspaceKey,
        department_key: departmentKey,
        applied_at: appliedAt,
      };
      await tx`
        UPDATE action_proposals
           SET outcome = 'committed',
               receipt = ${JSON.stringify(receipt)}::text::jsonb
         WHERE id = ${row.id}`;

      return {
        ok: true,
        result: {
          proposal_id: row.id,
          record_id: recordId,
          version_id: versionId,
          target_kind: targetKind,
          workspace_key: workspaceKey,
          department_key: departmentKey,
          applied_at: appliedAt,
        },
      };
    });

    if (!outcome.ok) {
      // Persist refusal/conflict audit event (and settle stale proposals) in its own committed transaction BEFORE throwing.
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        if (outcome.refusal.settleStaleProposalId) {
          const staleReceipt = {
            provider: 'nambox',
            at: appliedAt,
            response: 'stale_proposal',
          };
          await tx`
            UPDATE action_proposals
               SET outcome = 'failed',
                   receipt = ${JSON.stringify(staleReceipt)}::text::jsonb
             WHERE id = ${outcome.refusal.settleStaleProposalId}
               AND state = 'approved'
               AND outcome IS NULL`;
        }
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: outcome.refusal.action,
          outcome: outcome.refusal.settleStaleProposalId ? 'conflicted' : 'refused',
          reason: outcome.refusal.reason,
          detail: outcome.refusal.detail,
        });
      });
      throw outcome.refusal.error;
    }

    return outcome.result;
  }

  private async assertSourceRecordsSafe(
    sourceIds: readonly string[],
    actor: { id: string | null; kind: ActorKind },
    auditAction: string,
  ): Promise<void> {
    const hasProtected = await withTenant(this.o.sql, this.o.tenantId, async (tx) =>
      this.hasProtectedSourceRecordsInTx(tx, sourceIds),
    );
    if (hasProtected) {
      // Persist refusal audit event in a separate committed transaction BEFORE throwing (Minor #5).
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: auditAction,
          outcome: 'refused',
          reason: 'source_record_protected',
          detail: {
            source_count: sourceIds.length,
          },
        });
      });
      throw new DepartmentContextPhiBlockedError(
        'context_source_phi_blocked',
        'Patient / Classified, PHI, Vault, or Held records cannot feed or update context overlays',
      );
    }
  }

  private async hasProtectedSourceRecordsInTx(
    tx: TransactionSql,
    sourceIds: readonly string[],
  ): Promise<boolean> {
    const protectedRows = await tx<{ id: string }[]>`
      SELECT r.id
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ANY(${[...sourceIds]}::uuid[])
        AND (
          lower(trim(coalesce(v.sensitivity, ''))) IN ('phi', 'vault')
          OR lower(trim(coalesce(v.fields->>'sensitivity', ''))) IN ('phi', 'vault')
          OR (v.fields->>'held' IS NOT NULL AND lower(trim(v.fields->>'held')) <> 'false')
          OR lower(trim(coalesce(v.fields->>'patient_classified', 'false'))) = 'true'
          OR lower(trim(coalesce(v.fields->>'telemetry_excluded', 'false'))) = 'true'
          OR v.fields_enc IS NOT NULL
          OR v.body_enc IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(v.fields->'workspaces') = 'array' THEN v.fields->'workspaces' ELSE '[]'::jsonb END
            ) ws
            WHERE lower(ws) ~ '(clinic|patient|classified|vault|phi)'
          )
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(v.fields->'workspace_tags') = 'array' THEN v.fields->'workspace_tags' ELSE '[]'::jsonb END
            ) wt
            WHERE lower(wt) ~ '(clinic|patient|classified|vault|phi)'
          )
        )
      LIMIT 1`;
    return protectedRows.length > 0;
  }

  private async assertLeakAndPhiFree(opts: {
    payload: Record<string, unknown>;
    textsForPhiScan: readonly string[];
    knownNames?: readonly string[] | undefined;
    knownAddresses?: readonly string[] | undefined;
    actor: { id: string | null; kind: ActorKind };
    auditAction: string;
    safeScope: Record<string, string>;
  }): Promise<void> {
    const leakCtx = {
      names: opts.knownNames ?? [],
      addresses: opts.knownAddresses ?? [],
      strict: true,
    };
    const leakResult = checkLeak(opts.payload, leakCtx);
    const phiTermHit = hasBlockedPhiTerms(opts.textsForPhiScan);
    if (!leakResult.ok || phiTermHit) {
      const hits: HitKind[] = leakResult.ok ? ['health_id'] : [...leakResult.hits];
      // CWE-532: scrub every scope value before writing to append-only audit_events.
      const redactedScope: Record<string, string> = {};
      for (const [k, val] of Object.entries(opts.safeScope)) {
        const valLeak = checkLeak({ [k]: val }, leakCtx);
        redactedScope[k] = valLeak.ok && !hasBlockedPhiTerms([val]) ? val : 'redacted';
      }
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: opts.actor.id,
          actorKind: opts.actor.kind,
          action: opts.auditAction,
          outcome: 'refused',
          reason: 'leak_check_hit',
          detail: {
            ...redactedScope,
            strict: true,
            hits,
          },
        });
      });
      throw new ContextCardPiiBlockedError(hits);
    }
  }

  private async loadWorkspaceRow(
    tx: TransactionSql,
    workspaceKey: string,
    forUpdate: boolean,
  ): Promise<StoredRow | null> {
    if (forUpdate) {
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${CONTEXT_CARD_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.id = r.current_version_id
              AND v.trashed = false
              AND v.fields->>'workspace_key' = ${workspaceKey}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return null;
      const [row] = await tx<StoredRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}`;
      return row ?? null;
    }
    const [row] = await tx<StoredRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${CONTEXT_CARD_KIND}
        AND v.trashed = false
        AND v.fields->>'workspace_key' = ${workspaceKey}
      LIMIT 1`;
    return row ?? null;
  }

  private async loadDepartmentRow(
    tx: TransactionSql,
    workspaceKey: string,
    departmentKey: string,
    forUpdate: boolean,
  ): Promise<StoredRow | null> {
    if (forUpdate) {
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${DEPARTMENT_CONTEXT_CARD_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.id = r.current_version_id
              AND v.trashed = false
              AND v.fields->>'workspace_key' = ${workspaceKey}
              AND v.fields->>'department_key' = ${departmentKey}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return null;
      const [row] = await tx<StoredRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}`;
      return row ?? null;
    }
    const [row] = await tx<StoredRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${DEPARTMENT_CONTEXT_CARD_KIND}
        AND v.trashed = false
        AND v.fields->>'workspace_key' = ${workspaceKey}
        AND v.fields->>'department_key' = ${departmentKey}
      LIMIT 1`;
    return row ?? null;
  }
}
