// V2-16, V2-25, V2-38: Workspace Context Cards stored in canonical records/record_versions
// (kind = 'workspace_context_card'). Zero new DB tables, tenant-scoped, audited.
// Enforces hard fail-closed C3 strict leak check on every save.
import type { Sql, TransactionSql } from 'postgres';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { checkLeak, type HitKind } from '../ai/leak/leak.js';

export const CONTEXT_CARD_KIND = 'workspace_context_card' as const;
export const DEFAULT_CONTEXT_MAX_TOKENS = 500;
export const MAX_CONTEXT_SUMMARY_WORDS = 500;
export const MAX_PINNED_FACTS = 24;
export const MAX_FACT_CHARS = 240;
const CHARS_PER_TOKEN = 4;
const WORKSPACE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface WorkspaceContextCard {
  id: string;
  version_id: string;
  workspace_key: string;
  title: string;
  summary: string;
  pinned_facts: string[];
  word_count: number;
  updated_by_owner: boolean;
  updated_at: string;
}

export interface SaveContextCardInput {
  workspace_key: string;
  title: string;
  summary: string;
  pinned_facts: string[];
  actor?: { id: string | null; kind: ActorKind };
  /** Optional known names/addresses for stricter C3 matching. */
  knownNames?: readonly string[];
  knownAddresses?: readonly string[];
}

export class ContextCardPiiBlockedError extends Error {
  readonly status = 422 as const;
  readonly code = 'context_card_pii_blocked' as const;
  readonly hits: HitKind[];

  constructor(hits: HitKind[]) {
    super(`Context card blocked: sensitive identifier categories detected (${hits.join(', ')})`);
    this.name = 'ContextCardPiiBlockedError';
    this.hits = [...hits];
  }
}

export class ContextCardValidationError extends Error {
  readonly status = 422 as const;
  readonly code: 'invalid_params' | 'pinned_facts_locked';

  constructor(code: 'invalid_params' | 'pinned_facts_locked', message: string) {
    super(message);
    this.name = 'ContextCardValidationError';
    this.code = code;
  }
}

interface StoredCardRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
}

/** Counts words cleanly without retaining content. */
export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function normalizeWorkspaceKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (!WORKSPACE_KEY_RE.test(key)) {
    throw new ContextCardValidationError(
      'invalid_params',
      'workspace_key must be a lowercase slug (letters, digits, hyphen, underscore)',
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

function rowToCard(row: StoredCardRow): WorkspaceContextCard {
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

function sanitizePromptText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Formats Workspace Context Cards into a concise prompt block capped at `maxTokens`
 * (default 500 tokens, ~2000 chars). Owner-locked Pinned Facts are prioritized before summary prose.
 * Control chars, newlines, and angle-bracket delimiters are stripped to prevent prompt breakout.
 */
export function formatContextForPrompt(
  cards: readonly Pick<WorkspaceContextCard, 'workspace_key' | 'title' | 'summary' | 'pinned_facts'>[],
  maxTokens = DEFAULT_CONTEXT_MAX_TOKENS,
): string {
  if (!Array.isArray(cards) || cards.length === 0) return '';
  const safeMaxTokens = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : DEFAULT_CONTEXT_MAX_TOKENS;
  if (safeMaxTokens <= 0) return '';
  const maxChars = Math.min(safeMaxTokens, DEFAULT_CONTEXT_MAX_TOKENS) * CHARS_PER_TOKEN;

  const sorted = [...cards].sort((a, b) => a.workspace_key.localeCompare(b.workspace_key));
  const header = 'Workspace context (non-identifying operational summary):';
  if (header.length >= maxChars) return header.slice(0, maxChars);

  let used = header.length;
  const sections: string[] = [header];
  const perCardSummaryBudget = Math.max(120, Math.floor((maxChars - used) / Math.max(1, sorted.length)) - 60);

  for (const card of sorted) {
    const remaining = maxChars - used - 1;
    if (remaining < 40) break;

    const key = sanitizePromptText(card.workspace_key);
    const title = sanitizePromptText(card.title);
    const lines: string[] = [`[${key}]${title ? ` ${title}` : ''}`];
    if (card.pinned_facts.length > 0) {
      const cleanedFacts = card.pinned_facts.map(sanitizePromptText).filter(Boolean);
      if (cleanedFacts.length > 0) {
        lines.push(`Pinned facts: ${cleanedFacts.join('; ')}`);
      }
    }

    const baseBlock = lines.join('\n');
    const summaryText = sanitizePromptText(card.summary);
    let block = baseBlock;

    if (summaryText) {
      const availForSummary = Math.min(perCardSummaryBudget, remaining - baseBlock.length - 10);
      if (availForSummary >= 20) {
        const snippet = summaryText.length > availForSummary
          ? `${summaryText.slice(0, Math.max(0, availForSummary - 1)).trimEnd()}…`
          : summaryText;
        block = `${baseBlock}\nSummary: ${snippet}`;
      }
    }

    if (block.length > remaining) {
      if (remaining < 20) break;
      block = `${block.slice(0, remaining - 1).trimEnd()}…`;
    }
    sections.push(block);
    used += block.length + 1;
  }

  return sections.join('\n');
}

export class ContextCardsService {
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

  /** Lists all canonical Workspace Context Cards for the tenant. */
  async listCards(): Promise<WorkspaceContextCard[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<StoredCardRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${CONTEXT_CARD_KIND}
          AND v.trashed = false
        ORDER BY v.fields->>'workspace_key' ASC`;
      return rows.map(rowToCard);
    });
  }

  /** Fetches one Workspace Context Card by workspace key. */
  async getCard(workspaceKey: string): Promise<WorkspaceContextCard | null> {
    const key = normalizeWorkspaceKey(workspaceKey);
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadByWorkspaceKey(tx, key, false);
      return row ? rowToCard(row) : null;
    });
  }

  /**
   * Validates, strictly leak-checks (C3 strict mode), and saves a Workspace Context Card
   * as a canonical versioned record. Blocks sensitive identifiers with HTTP 422
   * `context_card_pii_blocked` and writes a sanitized audit event (hit kinds only, zero text).
   */
  async saveCard(input: SaveContextCardInput): Promise<WorkspaceContextCard> {
    const workspaceKey = normalizeWorkspaceKey(input.workspace_key);
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
    if (!title || title.length > 120) {
      throw new ContextCardValidationError('invalid_params', 'title must be between 1 and 120 characters');
    }
    const words = countWords(summary);
    if (words > MAX_CONTEXT_SUMMARY_WORDS) {
      throw new ContextCardValidationError(
        'invalid_params',
        `Context card summary must be at most ${MAX_CONTEXT_SUMMARY_WORDS} words`,
      );
    }
    const pinnedFacts = normalizePinnedFacts(input.pinned_facts);
    const actor = input.actor ?? { id: null, kind: 'system' as const };
    const isOwner = actor.kind === 'owner';

    const leakCtx = {
      names: input.knownNames ?? [],
      addresses: input.knownAddresses ?? [],
      strict: true,
    };
    // Hard fail-closed C3 strict leak check BEFORE any save.
    const leakPayload = {
      workspace_key: workspaceKey,
      title,
      summary,
      pinned_facts: pinnedFacts,
    };
    const leakResult = checkLeak(leakPayload, leakCtx);

    if (!leakResult.ok) {
      // Never write raw PII-bearing workspace_key into append-only audit_events (CWE-532).
      const keyLeak = checkLeak({ workspace_key: workspaceKey }, leakCtx);
      const safeWorkspaceKey = keyLeak.ok ? workspaceKey : 'redacted';
      await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.o.tenantId, {
          actorId: actor.id,
          actorKind: actor.kind,
          action: 'context_card.leak_blocked',
          outcome: 'refused',
          reason: 'leak_check_hit',
          detail: {
            workspace_key: safeWorkspaceKey,
            strict: true,
            hits: [...leakResult.hits],
          },
        });
      });
      throw new ContextCardPiiBlockedError(leakResult.hits);
    }

    const updatedAt = this.now().toISOString();

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:context_card:${workspaceKey}`}, 0))`;
      const existing = await this.loadByWorkspaceKey(tx, workspaceKey, true);

      // Owner-locked pinned_facts guard: non-owner / AI proposals cannot add, remove, or alter them.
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
          kind: CONTEXT_CARD_KIND,
          content,
          actor,
          source: isOwner ? 'owner_edit' : 'system',
          action: 'context_card.created',
          audit: {
            detail: {
              workspace_key: workspaceKey,
              word_count: words,
              pinned_facts_count: pinnedFacts.length,
            },
          },
        });
        return {
          id: created.recordId,
          version_id: created.versionId,
          workspace_key: workspaceKey,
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
        action: 'context_card.updated',
        audit: {
          detail: {
            workspace_key: workspaceKey,
            word_count: words,
            pinned_facts_count: pinnedFacts.length,
          },
        },
      });
      return {
        id: existing.record_id,
        version_id: changed.versionId,
        workspace_key: workspaceKey,
        title,
        summary,
        pinned_facts: pinnedFacts,
        word_count: words,
        updated_by_owner: isOwner,
        updated_at: updatedAt,
      };
    });
  }

  private async loadByWorkspaceKey(
    tx: TransactionSql,
    workspaceKey: string,
    forUpdate: boolean,
  ): Promise<StoredCardRow | null> {
    if (forUpdate) {
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${CONTEXT_CARD_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.id = r.current_version_id
              AND v.fields->>'workspace_key' = ${workspaceKey}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return null;
      const [row] = await tx<StoredCardRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}`;
      return row ?? null;
    }
    const [row] = await tx<StoredCardRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${CONTEXT_CARD_KIND}
        AND v.fields->>'workspace_key' = ${workspaceKey}
      LIMIT 1`;
    return row ?? null;
  }
}
