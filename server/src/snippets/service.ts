// V2-28a: Multi-Line Snippets Service backed strictly by canonical `records`/`record_versions`
// (`kind = 'snippet'`) under tenant RLS (§11.5) and hash-chained `audit_events` (§11.4).
// Zero new DB tables or SQL migrations (`V2-25`).
//
// Invariants:
// - Sensitivity is strictly `'ordinary' | 'sensitive'`. Vault/PHI/patient sensitivity or
//   clinical/vault workspace tags are rejected with 422 (`SnippetValidationError`).
// - Canonical `record_versions.sensitivity` is authoritative (`'sensitive'` -> `'sensitive'`,
//   everything else -> `'ordinary'`), and `lines` are always derived from canonical `body`.
// - Protected/encrypted (`phi`/`vault`/`fields_enc`/`body_enc`) rows are excluded from all
//   list and mutation paths.
// - All writes go through canonical `createRecord` / `changeRecord` under `withTenant` with
//   `FOR NO KEY UPDATE OF r` row locking and per-tenant advisory locks on order_index mutations.
// - Deletes are soft-trash (`trashed: true`), preserving version, audit, and idempotency history.
import type { Sql } from 'postgres';
import type { Json } from '../db/canonical.js';
import {
  changeRecord,
  createRecord,
  type Actor,
  type VersionContent,
} from '../db/records.js';
import { withTenant } from '../db/tenant.js';

export const SNIPPET_KIND = 'snippet' as const;

export type SnippetSensitivity = 'ordinary' | 'sensitive';

export const MAX_SNIPPET_TITLE_LEN = 200;
export const MAX_SNIPPET_BODY_LEN = 10_000;
export const MAX_SNIPPET_LINES = 200;
export const MAX_SNIPPET_WORKSPACE_LEN = 100;
export const MAX_SNIPPET_MEDIA_REF_LEN = 500;
export const MAX_SNIPPET_TAGS = 20;
export const MAX_SNIPPET_TAG_LEN = 64;
export const MAX_SNIPPET_REORDER_IDS = 10_000;
export const MAX_SNIPPET_OFFSET = 1_000_000;
export const MAX_IDEMPOTENCY_KEY_LEN = 128;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_PHI_OR_VAULT_RE = /(?:^|[^a-z0-9])(patient|patients|clinical|clinic|medical|vault|phi)(?:$|[^a-z0-9])/;
const STRIP_CTRL_AND_FORMAT_RE = /[\u0000-\u001f\u007f\p{Cf}]+/gu;
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const SAFE_HTTPS_URL_RE = /^https:\/\/[^\s]+$/i;

export class SnippetNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;
  constructor(message = 'Snippet not found') {
    super(message);
    this.name = 'SnippetNotFoundError';
  }
}

export class SnippetConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'conflict' as const;
  constructor(message = 'Snippet conflict') {
    super(message);
    this.name = 'SnippetConflictError';
  }
}

export class SnippetValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'SnippetValidationError';
  }
}

export interface SnippetRecord {
  id: string;
  version_id: string;
  title: string;
  body: string;
  lines: string[];
  workspace: string | null;
  order_index: number;
  sensitivity: SnippetSensitivity;
  media_ref: string | null;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface ListSnippetsOptions {
  workspace?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export interface ListSnippetsPage {
  snippets: SnippetRecord[];
  total_count: number;
  has_more: boolean;
  next_offset: number | null;
}

export interface CreateSnippetInput {
  title: string;
  body?: string;
  lines?: string[];
  workspace?: string | null;
  order_index?: number;
  sensitivity?: string;
  media_ref?: string | null;
  tags?: string[];
  idempotency_key?: string | null;
}

export interface UpdateSnippetInput {
  title?: string;
  body?: string;
  lines?: string[];
  workspace?: string | null;
  order_index?: number;
  sensitivity?: string;
  media_ref?: string | null;
  tags?: string[];
}

export interface SnippetServiceOptions {
  sql: Sql;
  tenantId: string;
  actor?: Actor;
}

interface StoredSnippetRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
  body: string;
  sensitivity: string;
  trashed: boolean;
  created_at: Date | string;
  record_created_at: Date | string;
  total_count?: string | number;
}

function assertUuid(id: string, label = 'id'): void {
  if (typeof id !== 'string' || !UUID_RE.test(id.trim())) {
    throw new SnippetValidationError(`${label} must be a valid UUID`);
  }
}

function normalizeToken(raw: string): string {
  return raw.normalize('NFKC').replace(STRIP_CTRL_AND_FORMAT_RE, '').trim().toLowerCase();
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function validateSnippetSensitivity(raw: unknown): SnippetSensitivity {
  if (raw === undefined || raw === null || raw === '') {
    return 'ordinary';
  }
  if (typeof raw !== 'string') {
    throw new SnippetValidationError("sensitivity must be 'ordinary' or 'sensitive'");
  }
  const norm = normalizeToken(raw);
  if (norm === 'ordinary') return 'ordinary';
  if (norm === 'sensitive') return 'sensitive';
  if (norm === 'vault' || norm === 'phi' || norm === 'patient' || norm === 'patient_classified') {
    throw new SnippetValidationError(
      "Snippets cannot use 'vault' or PHI/patient sensitivity; choose 'ordinary' or 'sensitive'.",
    );
  }
  throw new SnippetValidationError("sensitivity must be 'ordinary' or 'sensitive'");
}

function validateTitle(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SnippetValidationError('title is required');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SNIPPET_TITLE_LEN) {
    throw new SnippetValidationError(`title must be between 1 and ${MAX_SNIPPET_TITLE_LEN} characters`);
  }
  return trimmed;
}

function validateLinesAndBody(input: { body?: unknown; lines?: unknown }): { body: string; lines: string[] } {
  let lines: string[];
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines) || !input.lines.every((l) => typeof l === 'string')) {
      throw new SnippetValidationError('lines must be an array of strings');
    }
    lines = input.lines.flatMap((l) => l.replace(/\r\n/g, '\n').split('\n'));
  } else if (input.body !== undefined) {
    if (typeof input.body !== 'string') {
      throw new SnippetValidationError('body must be a string');
    }
    lines = input.body.replace(/\r\n/g, '\n').split('\n');
  } else {
    throw new SnippetValidationError('body or lines is required');
  }

  if (lines.length === 0 || lines.every((l) => l.trim() === '')) {
    throw new SnippetValidationError('Snippet content must contain at least one non-empty line');
  }
  if (lines.length > MAX_SNIPPET_LINES) {
    throw new SnippetValidationError(`Snippet cannot exceed ${MAX_SNIPPET_LINES} lines`);
  }
  const body = lines.join('\n');
  if (body.length > MAX_SNIPPET_BODY_LEN) {
    throw new SnippetValidationError(`Snippet content cannot exceed ${MAX_SNIPPET_BODY_LEN} characters`);
  }
  return { body, lines };
}

function validateWorkspace(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new SnippetValidationError('workspace must be a string or null');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SNIPPET_WORKSPACE_LEN) {
    throw new SnippetValidationError(`workspace cannot exceed ${MAX_SNIPPET_WORKSPACE_LEN} characters`);
  }
  if (FORBIDDEN_PHI_OR_VAULT_RE.test(normalizeToken(trimmed))) {
    throw new SnippetValidationError('Snippets cannot belong to a patient, clinical, PHI, or vault workspace');
  }
  return trimmed;
}

function validateMediaRef(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new SnippetValidationError('media_ref must be a string or null');
  }
  const cleaned = raw.replace(STRIP_CTRL_AND_FORMAT_RE, '').trim();
  if (!cleaned) return null;
  if (cleaned.length > MAX_SNIPPET_MEDIA_REF_LEN) {
    throw new SnippetValidationError(`media_ref cannot exceed ${MAX_SNIPPET_MEDIA_REF_LEN} characters`);
  }
  if (URI_SCHEME_RE.test(cleaned)) {
    if (!SAFE_HTTPS_URL_RE.test(cleaned)) {
      throw new SnippetValidationError('media_ref uses an unsupported URI scheme');
    }
  }
  return cleaned;
}

function validateTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((t) => typeof t === 'string')) {
    throw new SnippetValidationError('tags must be an array of strings');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_SNIPPET_TAG_LEN) {
      throw new SnippetValidationError(`Each tag cannot exceed ${MAX_SNIPPET_TAG_LEN} characters`);
    }
    const normalized = normalizeToken(trimmed);
    if (FORBIDDEN_PHI_OR_VAULT_RE.test(normalized)) {
      throw new SnippetValidationError('Snippets cannot use patient, clinical, PHI, or vault tags');
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(trimmed);
    }
  }
  if (out.length > MAX_SNIPPET_TAGS) {
    throw new SnippetValidationError(`Snippets cannot have more than ${MAX_SNIPPET_TAGS} tags`);
  }
  return out;
}

function validateOrderIndex(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1_000_000) {
    throw new SnippetValidationError('order_index must be a non-negative integer');
  }
  return raw;
}

function validateIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new SnippetValidationError('Idempotency-Key must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LEN) {
    throw new SnippetValidationError(`Idempotency-Key must not exceed ${MAX_IDEMPOTENCY_KEY_LEN} characters`);
  }
  return trimmed;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function rowToSnippet(row: StoredSnippetRow): SnippetRecord {
  const f = row.fields ?? {};
  const title = typeof f.title === 'string' && f.title.trim() ? f.title.trim() : 'Untitled snippet';
  const body = typeof row.body === 'string' ? row.body : '';
  // Always derive lines from canonical body so whole-card and per-line views never diverge.
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const workspace = typeof f.workspace === 'string' && f.workspace.trim()
    ? f.workspace.trim()
    : (Array.isArray(f.workspaces) && typeof f.workspaces[0] === 'string' && f.workspaces[0].trim()
      ? f.workspaces[0].trim()
      : null);
  const rawOrder = f.order_index;
  const orderIndex = typeof rawOrder === 'number' && Number.isFinite(rawOrder)
    ? Math.max(0, Math.trunc(rawOrder))
    : 0;
  // Canonical `record_versions.sensitivity` column is authoritative.
  const sensitivity: SnippetSensitivity = row.sensitivity === 'sensitive' ? 'sensitive' : 'ordinary';
  const mediaRef = typeof f.media_ref === 'string' && f.media_ref.trim() ? f.media_ref.trim() : null;
  const tags = Array.isArray(f.tags)
    ? f.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    : [];

  return {
    id: row.record_id,
    version_id: row.version_id,
    title,
    body,
    lines,
    workspace,
    order_index: orderIndex,
    sensitivity,
    media_ref: mediaRef,
    tags,
    created_at: toIsoString(row.record_created_at ?? row.created_at),
    updated_at: toIsoString(row.created_at),
  };
}

function buildSnippetContent(params: {
  title: string;
  body: string;
  lines: string[];
  workspace: string | null;
  orderIndex: number;
  sensitivity: SnippetSensitivity;
  mediaRef: string | null;
  tags: string[];
  idempotencyKey?: string | null;
  trashed?: boolean;
}): VersionContent {
  const fields: { [key: string]: Json } = {
    title: params.title,
    lines: params.lines,
    workspace: params.workspace,
    workspaces: params.workspace ? [params.workspace] : [],
    order_index: params.orderIndex,
    // Map domain sensitivity ('ordinary' | 'sensitive') to canonical DB column ('normal' | 'sensitive')
    sensitivity: params.sensitivity === 'sensitive' ? 'sensitive' : 'normal',
    snippet_sensitivity: params.sensitivity,
    media_ref: params.mediaRef,
    tags: params.tags,
    ...(params.idempotencyKey ? { idempotency_key: params.idempotencyKey } : {}),
  };

  return {
    fields,
    body: params.body,
    attachments: [],
    trashed: params.trashed ?? false,
  };
}

export class SnippetService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly actor: Actor;

  constructor(opts: SnippetServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.actor = opts.actor ?? { id: opts.tenantId, kind: 'owner' };
  }

  async listPage(opts: ListSnippetsOptions = {}): Promise<ListSnippetsPage> {
    const workspaceFilter = typeof opts.workspace === 'string' && opts.workspace.trim()
      ? opts.workspace.trim().toLowerCase()
      : null;
    const queryFilter = typeof opts.q === 'string' && opts.q.trim()
      ? opts.q.trim()
      : null;
    const ilikePattern = queryFilter ? `%${escapeIlikePattern(queryFilter)}%` : null;

    const requestedLimit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? Math.trunc(opts.limit)
      : 200;
    const boundedLimit = Math.max(1, Math.min(requestedLimit, 500));

    const requestedOffset = typeof opts.offset === 'number' && Number.isFinite(opts.offset)
      ? Math.trunc(opts.offset)
      : 0;
    const boundedOffset = requestedOffset <= 0 ? 0 : Math.min(requestedOffset, MAX_SNIPPET_OFFSET);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at,
               COUNT(*) OVER() AS total_count
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${SNIPPET_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
           AND (
             ${workspaceFilter}::text IS NULL
             OR LOWER(COALESCE(
               NULLIF(BTRIM(v.fields->>'workspace'), ''),
               NULLIF(BTRIM(v.fields->'workspaces'->>0), ''),
               ''
             )) = ${workspaceFilter}
           )
           AND (
             ${ilikePattern}::text IS NULL
             OR COALESCE(v.fields->>'title', '') ILIKE ${ilikePattern} ESCAPE '\\'
             OR COALESCE(v.body, '') ILIKE ${ilikePattern} ESCAPE '\\'
             OR COALESCE(
               NULLIF(BTRIM(v.fields->>'workspace'), ''),
               NULLIF(BTRIM(v.fields->'workspaces'->>0), ''),
               ''
             ) ILIKE ${ilikePattern} ESCAPE '\\'
             OR COALESCE(v.fields->>'media_ref', '') ILIKE ${ilikePattern} ESCAPE '\\'
             OR COALESCE(v.fields->>'tags', '') ILIKE ${ilikePattern} ESCAPE '\\'
           )
         ORDER BY CASE
                    WHEN (v.fields->>'order_index') ~ '^-?[0-9]{1,9}$'
                    THEN (v.fields->>'order_index')::int
                    ELSE 0
                  END ASC,
                  r.created_at ASC,
                  r.id ASC
         LIMIT ${boundedLimit}
        OFFSET ${boundedOffset}
      `;

      const snippets = rows.map(rowToSnippet);
      let totalCount: number;
      if (rows.length > 0) {
        totalCount = Number(rows[0]!.total_count ?? rows.length);
      } else if (boundedOffset > 0) {
        const [countRow] = await tx<{ total_count: number }[]>`
          SELECT COUNT(*)::int AS total_count
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.kind = ${SNIPPET_KIND}
             AND v.trashed = false
             AND v.sensitivity NOT IN ('phi', 'vault')
             AND v.fields_enc IS NULL
             AND v.body_enc IS NULL
             AND (
               ${workspaceFilter}::text IS NULL
               OR LOWER(COALESCE(
                 NULLIF(BTRIM(v.fields->>'workspace'), ''),
                 NULLIF(BTRIM(v.fields->'workspaces'->>0), ''),
                 ''
               )) = ${workspaceFilter}
             )
             AND (
               ${ilikePattern}::text IS NULL
               OR COALESCE(v.fields->>'title', '') ILIKE ${ilikePattern} ESCAPE '\\'
               OR COALESCE(v.body, '') ILIKE ${ilikePattern} ESCAPE '\\'
               OR COALESCE(
                 NULLIF(BTRIM(v.fields->>'workspace'), ''),
                 NULLIF(BTRIM(v.fields->'workspaces'->>0), ''),
                 ''
               ) ILIKE ${ilikePattern} ESCAPE '\\'
               OR COALESCE(v.fields->>'media_ref', '') ILIKE ${ilikePattern} ESCAPE '\\'
               OR COALESCE(v.fields->>'tags', '') ILIKE ${ilikePattern} ESCAPE '\\'
             )
        `;
        totalCount = Number(countRow?.total_count ?? 0);
      } else {
        totalCount = 0;
      }

      const hasMore = snippets.length > 0 && boundedOffset + snippets.length < totalCount;
      return {
        snippets,
        total_count: totalCount,
        has_more: hasMore,
        next_offset: hasMore ? boundedOffset + snippets.length : null,
      };
    });
  }

  async list(opts: ListSnippetsOptions = {}): Promise<SnippetRecord[]> {
    const page = await this.listPage(opts);
    return page.snippets;
  }

  async create(input: CreateSnippetInput): Promise<{ snippet: SnippetRecord; created: boolean }> {
    const title = validateTitle(input.title);
    const { body, lines } = validateLinesAndBody({ body: input.body, lines: input.lines });
    const workspace = validateWorkspace(input.workspace);
    const sensitivity = validateSnippetSensitivity(input.sensitivity);
    const mediaRef = validateMediaRef(input.media_ref);
    const tags = validateTags(input.tags);
    const explicitOrder = input.order_index !== undefined ? validateOrderIndex(input.order_index) : null;
    const idempotencyKey = validateIdempotencyKey(input.idempotency_key);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      if (idempotencyKey) {
        await tx`SELECT pg_advisory_xact_lock(72529, hashtext(${`${this.tenantId}:${idempotencyKey}`}))`;
        const [existing] = await tx<StoredSnippetRow[]>`
          SELECT r.id AS record_id,
                 v.id AS version_id,
                 v.fields,
                 v.body,
                 v.sensitivity,
                 v.trashed,
                 v.created_at,
                 r.created_at AS record_created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.kind = ${SNIPPET_KIND}
             AND v.sensitivity NOT IN ('phi', 'vault')
             AND v.fields_enc IS NULL
             AND v.body_enc IS NULL
             AND v.fields->>'idempotency_key' = ${idempotencyKey}
           LIMIT 1
        `;
        if (existing) {
          if (existing.trashed) {
            throw new SnippetConflictError('A snippet created with this Idempotency-Key was already deleted');
          }
          return { snippet: rowToSnippet(existing), created: false };
        }
      }

      // Serialize order_index assignment against concurrent creates and reorders (lock 72531).
      await tx`SELECT pg_advisory_xact_lock(72531, hashtext(${this.tenantId}))`;

      let orderIndex: number;
      if (explicitOrder !== null) {
        orderIndex = explicitOrder;
      } else {
        const [maxRow] = await tx<{ max_order: number | null }[]>`
          SELECT MAX(
                   CASE
                     WHEN (v.fields->>'order_index') ~ '^-?[0-9]{1,9}$'
                     THEN (v.fields->>'order_index')::int
                     ELSE 0
                   END
                 ) AS max_order
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.kind = ${SNIPPET_KIND}
             AND v.trashed = false
             AND v.sensitivity NOT IN ('phi', 'vault')
             AND v.fields_enc IS NULL
             AND v.body_enc IS NULL
        `;
        orderIndex = maxRow?.max_order !== null && maxRow?.max_order !== undefined
          ? maxRow.max_order + 1
          : 0;
      }

      const content = buildSnippetContent({
        title,
        body,
        lines,
        workspace,
        orderIndex,
        sensitivity,
        mediaRef,
        tags,
        idempotencyKey,
      });

      const created = await createRecord(tx, this.tenantId, {
        kind: SNIPPET_KIND,
        content,
        actor: this.actor,
        source: 'owner_edit',
        action: 'snippet.create',
        audit: {
          detail: {
            title,
            sensitivity,
            workspace,
            line_count: lines.length,
          },
        },
      });

      const [row] = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${created.recordId}
      `;
      if (!row) {
        throw new SnippetNotFoundError();
      }
      return { snippet: rowToSnippet(row), created: true };
    });
  }

  async update(id: string, patch: UpdateSnippetInput): Promise<SnippetRecord> {
    assertUuid(id, 'id');

    const hasTitle = patch.title !== undefined;
    const hasContent = patch.body !== undefined || patch.lines !== undefined;
    const hasWorkspace = patch.workspace !== undefined;
    const hasOrderIndex = patch.order_index !== undefined;
    const hasSensitivity = patch.sensitivity !== undefined;
    const hasMediaRef = patch.media_ref !== undefined;
    const hasTags = patch.tags !== undefined;

    if (!hasTitle && !hasContent && !hasWorkspace && !hasOrderIndex && !hasSensitivity && !hasMediaRef && !hasTags) {
      throw new SnippetValidationError('At least one field must be provided to update a snippet');
    }

    const nextTitle = hasTitle ? validateTitle(patch.title) : undefined;
    const nextContent = hasContent ? validateLinesAndBody({ body: patch.body, lines: patch.lines }) : undefined;
    const nextWorkspace = hasWorkspace ? validateWorkspace(patch.workspace) : undefined;
    const nextOrder = hasOrderIndex ? validateOrderIndex(patch.order_index) : undefined;
    const nextSensitivity = hasSensitivity ? validateSnippetSensitivity(patch.sensitivity) : undefined;
    const nextMediaRef = hasMediaRef ? validateMediaRef(patch.media_ref) : undefined;
    const nextTags = hasTags ? validateTags(patch.tags) : undefined;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [existingRow] = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
           AND r.kind = ${SNIPPET_KIND}
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
           FOR NO KEY UPDATE OF r
      `;
      if (!existingRow || existingRow.trashed) {
        throw new SnippetNotFoundError();
      }

      const current = rowToSnippet(existingRow);
      const preservedIdempotencyKey = typeof existingRow.fields?.idempotency_key === 'string'
        ? existingRow.fields.idempotency_key
        : null;

      const content = buildSnippetContent({
        title: nextTitle ?? current.title,
        body: nextContent ? nextContent.body : current.body,
        lines: nextContent ? nextContent.lines : current.lines,
        workspace: hasWorkspace ? (nextWorkspace ?? null) : current.workspace,
        orderIndex: nextOrder ?? current.order_index,
        sensitivity: nextSensitivity ?? current.sensitivity,
        mediaRef: hasMediaRef ? (nextMediaRef ?? null) : current.media_ref,
        tags: nextTags ?? current.tags,
        idempotencyKey: preservedIdempotencyKey,
      });

      await changeRecord(tx, this.tenantId, {
        recordId: id,
        baseVersionId: existingRow.version_id,
        content,
        actor: this.actor,
        source: 'owner_edit',
        action: 'snippet.update',
        audit: {
          detail: {
            title: nextTitle ?? current.title,
            sensitivity: nextSensitivity ?? current.sensitivity,
            workspace: hasWorkspace ? (nextWorkspace ?? null) : current.workspace,
          },
        },
      });

      const [updated] = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
      `;
      if (!updated) {
        throw new SnippetNotFoundError();
      }
      return rowToSnippet(updated);
    });
  }

  async delete(id: string): Promise<{ id: string; trashed: true }> {
    assertUuid(id, 'id');

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [existingRow] = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
           AND r.kind = ${SNIPPET_KIND}
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
           FOR NO KEY UPDATE OF r
      `;
      if (!existingRow || existingRow.trashed) {
        throw new SnippetNotFoundError();
      }

      const current = rowToSnippet(existingRow);
      const preservedIdempotencyKey = typeof existingRow.fields?.idempotency_key === 'string'
        ? existingRow.fields.idempotency_key
        : null;

      const content = buildSnippetContent({
        title: current.title,
        body: current.body,
        lines: current.lines,
        workspace: current.workspace,
        orderIndex: current.order_index,
        sensitivity: current.sensitivity,
        mediaRef: current.media_ref,
        tags: current.tags,
        idempotencyKey: preservedIdempotencyKey,
        trashed: true,
      });

      await changeRecord(tx, this.tenantId, {
        recordId: id,
        baseVersionId: existingRow.version_id,
        content,
        actor: this.actor,
        source: 'owner_edit',
        action: 'snippet.delete',
        audit: {
          detail: {
            title: current.title,
            trashed: true,
          },
        },
      });

      return { id, trashed: true };
    });
  }

  async reorder(orderedIds: string[]): Promise<SnippetRecord[]> {
    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      throw new SnippetValidationError('ids must be a non-empty array of snippet UUIDs');
    }
    if (orderedIds.length > MAX_SNIPPET_REORDER_IDS) {
      throw new SnippetValidationError(`ids cannot exceed ${MAX_SNIPPET_REORDER_IDS} items`);
    }

    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of orderedIds) {
      assertUuid(rawId, 'ids[]');
      const normalized = rawId.trim().toLowerCase();
      if (seen.has(normalized)) {
        throw new SnippetValidationError('ids must not contain duplicate snippet IDs');
      }
      seen.add(normalized);
      uniqueIds.push(normalized);
    }

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(72531, hashtext(${this.tenantId}))`;
      const rows = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${SNIPPET_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
         ORDER BY CASE
                    WHEN (v.fields->>'order_index') ~ '^-?[0-9]{1,9}$'
                    THEN (v.fields->>'order_index')::int
                    ELSE 0
                  END ASC,
                  r.created_at ASC,
                  r.id ASC
           FOR NO KEY UPDATE OF r
      `;

      const byId = new Map<string, StoredSnippetRow>();
      for (const row of rows) {
        byId.set(row.record_id.toLowerCase(), row);
      }

      for (const id of uniqueIds) {
        if (!byId.has(id)) {
          throw new SnippetNotFoundError(`Snippet ${id} not found`);
        }
      }

      const finalOrder: StoredSnippetRow[] = [];
      for (const id of uniqueIds) {
        const row = byId.get(id);
        if (row) finalOrder.push(row);
      }
      for (const row of rows) {
        if (!seen.has(row.record_id.toLowerCase())) {
          finalOrder.push(row);
        }
      }

      for (let idx = 0; idx < finalOrder.length; idx += 1) {
        const row = finalOrder[idx]!;
        const current = rowToSnippet(row);
        if (current.order_index === idx) continue;

        const preservedIdempotencyKey = typeof row.fields?.idempotency_key === 'string'
          ? row.fields.idempotency_key
          : null;

        const content = buildSnippetContent({
          title: current.title,
          body: current.body,
          lines: current.lines,
          workspace: current.workspace,
          orderIndex: idx,
          sensitivity: current.sensitivity,
          mediaRef: current.media_ref,
          tags: current.tags,
          idempotencyKey: preservedIdempotencyKey,
        });

        await changeRecord(tx, this.tenantId, {
          recordId: row.record_id,
          baseVersionId: row.version_id,
          content,
          actor: this.actor,
          source: 'owner_edit',
          action: 'snippet.reorder',
          audit: {
            detail: {
              title: current.title,
              from_order_index: current.order_index,
              to_order_index: idx,
            },
          },
        });
      }

      const refreshed = await tx<StoredSnippetRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields,
               v.body,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${SNIPPET_KIND}
           AND v.trashed = false
           AND v.sensitivity NOT IN ('phi', 'vault')
           AND v.fields_enc IS NULL
           AND v.body_enc IS NULL
         ORDER BY CASE
                    WHEN (v.fields->>'order_index') ~ '^-?[0-9]{1,9}$'
                    THEN (v.fields->>'order_index')::int
                    ELSE 0
                  END ASC,
                  r.created_at ASC,
                  r.id ASC
      `;
      return refreshed.map(rowToSnippet);
    });
  }
}
