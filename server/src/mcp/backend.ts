// V2-35: Canonical Postgres & in-memory data backend for Restricted `/mcp` Server.
// Zero duplicate tables (V2-25): reads canonical `records`/`record_versions` and `kill_switches`,
// writes ONLY pending §11 `action_proposals` (never mutates records directly) + `audit_events`.
import type { Sql } from 'postgres';
import { appendAuditEvent, type AuditEventInput } from '../db/audit.js';
import { sha256Canonical, uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import { INTERNAL_RECORD_KINDS_PG, isInternalRecordKind } from '../records/internalKinds.js';
import {
  extractRecordWorkspaces,
  isHardDeniedWorkspace,
  isMcpProtectedRecord,
  isRecordAllowedForClient,
  normalizeWorkspaceName,
  sanitizeRecordForMcp,
  type CustomRedactionTerm,
  type McpRecordCandidate,
  type SanitizedMcpRecord,
} from './sanitize.js';
import { McpAuthError } from './types.js';

const PROPOSAL_TTL_MS = 7 * 24 * 3600 * 1000; // 7 days

export interface McpProposalReceipt {
  proposal_id: string;
  action_type: 'mcp.capture' | 'mcp.task' | 'mcp.reply_draft';
  state: 'pending';
  expires_at: string;
  about_record_id: string | null;
}

export interface McpDataBackend {
  isKillSwitchEngaged(): Promise<boolean>;
  recordAudit(event: Omit<AuditEventInput, 'id'>): Promise<void>;
  listWorkspaces(allowedWorkspaces: readonly string[]): Promise<string[]>;
  searchRecords(opts: {
    allowedWorkspaces: readonly string[];
    query?: string;
    workspace?: string;
    limit?: number;
    customTerms?: readonly CustomRedactionTerm[];
  }): Promise<SanitizedMcpRecord[]>;
  getRecord(opts: {
    recordId: string;
    allowedWorkspaces: readonly string[];
    customTerms?: readonly CustomRedactionTerm[];
  }): Promise<SanitizedMcpRecord | null>;
  createPendingProposal(opts: {
    actionType: 'mcp.capture' | 'mcp.task' | 'mcp.reply_draft';
    params: Record<string, unknown>;
    rationale: string;
    aboutRecordId: string | null;
    clientId: string;
  }): Promise<McpProposalReceipt>;
}

interface PgRecordRow {
  id: string;
  kind: string;
  sensitivity: string;
  trashed: boolean;
  has_fields_enc: boolean;
  has_body_enc: boolean;
  workspaces: string[];
  tags: string[];
  occurred_at: Date | null;
  fields: Record<string, unknown>;
  body: string;
}

function rowToCandidate(row: PgRecordRow): McpRecordCandidate {
  return {
    id: row.id,
    kind: row.kind,
    sensitivity: row.sensitivity,
    trashed: row.trashed,
    has_encrypted_fields: row.has_fields_enc || row.has_body_enc,
    fields_enc: row.has_fields_enc ? true : null,
    body_enc: row.has_body_enc ? true : null,
    workspaces: row.workspaces ?? [],
    tags: row.tags ?? [],
    occurred_at: row.occurred_at ? row.occurred_at.toISOString() : null,
    fields: row.fields ?? {},
    body: row.body ?? '',
  };
}

export function createPgMcpDataBackend(
  sql: Sql,
  tenantId: string,
  opts: { now?: () => Date; loadCustomTerms?: () => Promise<CustomRedactionTerm[]> } = {},
): McpDataBackend {
  const now = opts.now ?? (() => new Date());

  return {
    async isKillSwitchEngaged(): Promise<boolean> {
      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<{ is_on: boolean }[]>`
          SELECT is_on FROM kill_switches WHERE tenant_id = ${tenantId}
        `;
        return row?.is_on === true;
      });
    },

    async recordAudit(event: Omit<AuditEventInput, 'id'>): Promise<void> {
      await withTenant(sql, tenantId, async (tx) => {
        await appendAuditEvent(tx, tenantId, event);
      });
    },

    async listWorkspaces(allowedWorkspaces: readonly string[]): Promise<string[]> {
      const allowedNorms = new Map<string, string>();
      for (const w of allowedWorkspaces) {
        if (!isHardDeniedWorkspace(w)) {
          allowedNorms.set(normalizeWorkspaceName(w), w.trim());
        }
      }
      if (allowedNorms.size === 0) return [];

      return withTenant(sql, tenantId, async (tx) => {
        const [setupRow] = await tx<{ workspaces: Array<{ name?: string }> }[]>`
          SELECT workspaces FROM setups WHERE tenant_id = ${tenantId}
        `;
        const configured = new Map<string, string>();
        if (Array.isArray(setupRow?.workspaces)) {
          for (const item of setupRow.workspaces) {
            if (typeof item?.name === 'string' && item.name.trim()) {
              const norm = normalizeWorkspaceName(item.name);
              if (allowedNorms.has(norm) && !isHardDeniedWorkspace(item.name)) {
                configured.set(norm, item.name.trim());
              }
            }
          }
        }
        // Return intersection of configured workspaces and client allowlist (or allowlist itself if setup is empty)
        return configured.size > 0 ? [...configured.values()] : [...allowedNorms.values()];
      });
    },

    async searchRecords(params): Promise<SanitizedMcpRecord[]> {
      const safeAllowed = params.allowedWorkspaces.filter((w) => !isHardDeniedWorkspace(w));
      if (safeAllowed.length === 0) return [];

      if (params.workspace !== undefined) {
        if (isHardDeniedWorkspace(params.workspace)) {
          throw new McpAuthError(403, 'forbidden_workspace', 'Access to this workspace is denied');
        }
        const targetNorm = normalizeWorkspaceName(params.workspace);
        const permitted = safeAllowed.some((w) => normalizeWorkspaceName(w) === targetNorm);
        if (!permitted) {
          throw new McpAuthError(403, 'forbidden_workspace', 'Requested workspace is not in this MCP client allowlist');
        }
      }

      const limit = Math.max(1, Math.min(25, params.limit ?? 10));
      const customTerms = params.customTerms ?? (opts.loadCustomTerms ? await opts.loadCustomTerms() : []);
      const queryLower = params.query?.trim().toLowerCase() ?? '';
      const likePattern = queryLower
        ? `%${queryLower.replace(/[\\%_]/g, '\\$&')}%`
        : null;
      const targetWsNorm = params.workspace ? normalizeWorkspaceName(params.workspace) : null;
      const sqlAllowedLower = targetWsNorm
        ? [targetWsNorm]
        : [...new Set(safeAllowed.map((w) => normalizeWorkspaceName(w)))];
      const sqlHardDeniedLower = ['clinic', 'patient', 'classified', 'vault'];

      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<PgRecordRow[]>`
          SELECT
            r.id,
            r.kind,
            v.sensitivity,
            v.trashed,
            (v.fields_enc IS NOT NULL) AS has_fields_enc,
            (v.body_enc IS NOT NULL) AS has_body_enc,
            v.workspaces,
            v.tags,
            v.occurred_at,
            v.fields,
            v.body
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.deleted_at IS NULL
            AND r.kind <> ALL(${INTERNAL_RECORD_KINDS_PG}::text[])
            AND v.trashed = false
            AND v.erased_at IS NULL
            AND v.sensitivity NOT IN ('phi', 'vault')
            AND v.fields_enc IS NULL
            AND v.body_enc IS NULL
            AND coalesce(v.fields->>'sensitivity', '') NOT IN ('phi', 'vault')
            AND coalesce(v.fields->>'patient_classified', 'false') <> 'true'
            AND coalesce(v.fields->>'telemetry_excluded', 'false') <> 'true'
            AND v.fields->>'held' IS NULL
            AND EXISTS (
              SELECT 1
              FROM unnest(v.workspaces) AS ws
              WHERE lower(btrim(regexp_replace(ws, '[\u200B-\u200D\u2060\uFEFF]', '', 'g'))) = ANY(${sqlAllowedLower}::text[])
            )
            AND NOT EXISTS (
              SELECT 1
              FROM unnest(v.workspaces) AS ws
              WHERE lower(btrim(regexp_replace(ws, '[\u200B-\u200D\u2060\uFEFF]', '', 'g'))) = ANY(${sqlHardDeniedLower}::text[])
            )
            AND (
              ${likePattern}::text IS NULL
              OR v.body ILIKE ${likePattern} ESCAPE '\\'
              OR coalesce(v.fields->>'title', '') ILIKE ${likePattern} ESCAPE '\\'
              OR coalesce(v.fields->>'subject', '') ILIKE ${likePattern} ESCAPE '\\'
              OR array_to_string(v.tags, ' ') ILIKE ${likePattern} ESCAPE '\\'
            )
          ORDER BY coalesce(v.occurred_at, v.created_at) DESC
          LIMIT 200
        `;

        const results: SanitizedMcpRecord[] = [];
        for (const row of rows) {
          if (isInternalRecordKind(row.kind)) continue;
          const candidate = rowToCandidate(row);
          if (!isRecordAllowedForClient(candidate, safeAllowed)) continue;
          if (targetWsNorm) {
            const recWs = extractRecordWorkspaces(candidate).map(normalizeWorkspaceName);
            if (!recWs.includes(targetWsNorm)) continue;
          }
          const sanitized = sanitizeRecordForMcp(candidate, customTerms, 1_000);
          if (queryLower) {
            const hay = `${sanitized.title}\n${sanitized.body}\n${sanitized.tags.join(' ')}`.toLowerCase();
            if (!hay.includes(queryLower)) continue;
          }
          results.push(sanitized);
          if (results.length >= limit) break;
        }
        return results;
      });
    },

    async getRecord(params): Promise<SanitizedMcpRecord | null> {
      const safeAllowed = params.allowedWorkspaces.filter((w) => !isHardDeniedWorkspace(w));
      if (safeAllowed.length === 0) return null;
      const customTerms = params.customTerms ?? (opts.loadCustomTerms ? await opts.loadCustomTerms() : []);

      return withTenant(sql, tenantId, async (tx) => {
        const [row] = await tx<PgRecordRow[]>`
          SELECT
            r.id,
            r.kind,
            v.sensitivity,
            v.trashed,
            (v.fields_enc IS NOT NULL) AS has_fields_enc,
            (v.body_enc IS NOT NULL) AS has_body_enc,
            v.workspaces,
            v.tags,
            v.occurred_at,
            v.fields,
            v.body
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
          WHERE r.id = ${params.recordId}
            AND r.deleted_at IS NULL
            AND v.erased_at IS NULL
        `;
        if (!row) return null;
        if (isInternalRecordKind(row.kind)) return null;

        const candidate = rowToCandidate(row);
        if (isMcpProtectedRecord(candidate)) {
          throw new McpAuthError(403, 'forbidden_record', 'Protected patient, vault, or held records are hard-denied via MCP');
        }
        if (!isRecordAllowedForClient(candidate, safeAllowed)) {
          throw new McpAuthError(403, 'forbidden_workspace', 'Record workspace is not in this MCP client allowlist');
        }
        return sanitizeRecordForMcp(candidate, customTerms, 4_000);
      });
    },

    async createPendingProposal(params): Promise<McpProposalReceipt> {
      const nowDate = now();
      const expiresAt = new Date(nowDate.getTime() + PROPOSAL_TTL_MS);
      const id = uuidv7();
      const hash = sha256Canonical({
        action_type: params.actionType,
        params: params.params as Record<string, string | number | boolean | null | string[]>,
      });

      return withTenant(sql, tenantId, async (tx) => {
        await tx`
          INSERT INTO action_proposals (
            id, tenant_id, action_type, params, action_hash, state, origin,
            on_behalf_of, rationale, expires_at, about_record_id, created_at
          ) VALUES (
            ${id}, ${tenantId}, ${params.actionType}, ${JSON.stringify(params.params)}::text::jsonb,
            ${hash}, 'pending', 'agent', ${params.clientId}, ${params.rationale},
            ${expiresAt.toISOString()}::timestamptz, ${params.aboutRecordId}, ${nowDate.toISOString()}::timestamptz
          )
        `;
        await appendAuditEvent(tx, tenantId, {
          actorId: params.clientId,
          actorKind: 'agent',
          action: 'mcp.propose',
          outcome: 'committed',
          recordId: params.aboutRecordId,
          detail: {
            client_id: params.clientId,
            action_proposal_id: id,
            action_type: params.actionType,
          },
        });
        return {
          proposal_id: id,
          action_type: params.actionType,
          state: 'pending' as const,
          expires_at: expiresAt.toISOString(),
          about_record_id: params.aboutRecordId,
        };
      });
    },
  };
}

export interface MemoryMcpBackendState {
  killSwitchEngaged: boolean;
  workspaces: string[];
  records: McpRecordCandidate[];
  proposals: Array<{
    id: string;
    action_type: 'mcp.capture' | 'mcp.task' | 'mcp.reply_draft';
    params: Record<string, unknown>;
    rationale: string;
    about_record_id: string | null;
    client_id: string;
    state: 'pending';
    expires_at: string;
  }>;
  audits: Array<Omit<AuditEventInput, 'id'>>;
}

export function createMemoryMcpDataBackend(
  initial: Partial<MemoryMcpBackendState> = {},
  now: () => Date = () => new Date(),
): { backend: McpDataBackend; state: MemoryMcpBackendState } {
  const state: MemoryMcpBackendState = {
    killSwitchEngaged: initial.killSwitchEngaged ?? false,
    workspaces: initial.workspaces ? [...initial.workspaces] : ['Personal', 'Business', 'Clinic', 'Vault'],
    records: initial.records ? [...initial.records] : [],
    proposals: initial.proposals ? [...initial.proposals] : [],
    audits: initial.audits ? [...initial.audits] : [],
  };

  const backend: McpDataBackend = {
    async isKillSwitchEngaged() {
      return state.killSwitchEngaged;
    },
    async recordAudit(event) {
      state.audits.push(event);
    },
    async listWorkspaces(allowedWorkspaces) {
      const allowedSet = new Set(
        allowedWorkspaces.filter((w) => !isHardDeniedWorkspace(w)).map(normalizeWorkspaceName),
      );
      return state.workspaces.filter(
        (w) => !isHardDeniedWorkspace(w) && allowedSet.has(normalizeWorkspaceName(w)),
      );
    },
    async searchRecords(params) {
      const safeAllowed = params.allowedWorkspaces.filter((w) => !isHardDeniedWorkspace(w));
      if (params.workspace !== undefined) {
        if (isHardDeniedWorkspace(params.workspace)) {
          throw new McpAuthError(403, 'forbidden_workspace', 'Access to this workspace is denied');
        }
        const target = normalizeWorkspaceName(params.workspace);
        if (!safeAllowed.some((w) => normalizeWorkspaceName(w) === target)) {
          throw new McpAuthError(403, 'forbidden_workspace', 'Requested workspace is not in allowlist');
        }
      }
      const limit = Math.max(1, Math.min(25, params.limit ?? 10));
      const q = params.query?.trim().toLowerCase() ?? '';
      const targetWs = params.workspace ? normalizeWorkspaceName(params.workspace) : null;

      const out: SanitizedMcpRecord[] = [];
      for (const rec of state.records) {
        if (isInternalRecordKind(rec.kind)) continue;
        if (!isRecordAllowedForClient(rec, safeAllowed)) continue;
        if (targetWs) {
          const recWs = extractRecordWorkspaces(rec).map(normalizeWorkspaceName);
          if (!recWs.includes(targetWs)) continue;
        }
        const sanitized = sanitizeRecordForMcp(rec, params.customTerms ?? [], 1_000);
        if (q) {
          const hay = `${sanitized.title}\n${sanitized.body}\n${sanitized.tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        out.push(sanitized);
        if (out.length >= limit) break;
      }
      return out;
    },
    async getRecord(params) {
      const safeAllowed = params.allowedWorkspaces.filter((w) => !isHardDeniedWorkspace(w));
      const rec = state.records.find((r) => r.id === params.recordId);
      if (!rec || isInternalRecordKind(rec.kind)) return null;
      if (isMcpProtectedRecord(rec)) {
        throw new McpAuthError(403, 'forbidden_record', 'Protected patient, vault, or held records are hard-denied via MCP');
      }
      if (!isRecordAllowedForClient(rec, safeAllowed)) {
        throw new McpAuthError(403, 'forbidden_workspace', 'Record workspace is not in this MCP client allowlist');
      }
      return sanitizeRecordForMcp(rec, params.customTerms ?? [], 4_000);
    },
    async createPendingProposal(params) {
      const id = uuidv7();
      const expiresAt = new Date(now().getTime() + PROPOSAL_TTL_MS).toISOString();
      state.proposals.push({
        id,
        action_type: params.actionType,
        params: structuredClone(params.params),
        rationale: params.rationale,
        about_record_id: params.aboutRecordId,
        client_id: params.clientId,
        state: 'pending',
        expires_at: expiresAt,
      });
      state.audits.push({
        actorId: params.clientId,
        actorKind: 'agent',
        action: 'mcp.propose',
        outcome: 'committed',
        proposalId: id,
        recordId: params.aboutRecordId,
        detail: { client_id: params.clientId, action_type: params.actionType },
      });
      return {
        proposal_id: id,
        action_type: params.actionType,
        state: 'pending',
        expires_at: expiresAt,
        about_record_id: params.aboutRecordId,
      };
    },
  };

  return { backend, state };
}
