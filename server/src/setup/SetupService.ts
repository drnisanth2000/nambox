// A4: first-run setup persistence and validation on the server.
// Follows StandInApi (web/src/api/standin/StandInApi.ts) rule for rule under tenant RLS.
import type { Sql, TransactionSql } from 'postgres';
import type { Clock } from '../../../web/src/api/clock.js';
import type { Registry, SetupInput, SetupState } from '../../../web/src/api/contract.js';
import { isForbiddenFolder } from '../../../web/src/api/core/actions.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../web/src/api/errors.js';
import { appendAuditEvent } from '../db/audit.js';
import { withTenant } from '../db/tenant.js';

export interface SetupServiceOptions {
  sql: Sql;
  tenantId: string;
  clock: Clock;
}

interface SetupRow {
  done: boolean;
  workspaces: SetupState['workspaces'];
  pdf_folders: SetupState['pdf_folders'];
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

const EMPTY_SETUP: SetupState = { done: false, workspaces: [], pdf_folders: [] };

function validateSetupInput(raw: unknown): { input: SetupInput; names: string[] } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Setup requires workspaces and PDF folders');
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.workspaces) || !Array.isArray(obj.pdf_folders)) {
    throw new ApiError(422, 'invalid_params', 'Setup requires workspaces and PDF folders');
  }
  const workspaces: SetupState['workspaces'] = [];
  for (const w of obj.workspaces) {
    if (w === null || typeof w !== 'object' || Array.isArray(w)) {
      throw new ApiError(422, 'invalid_params', 'Each workspace needs its own name');
    }
    const item = w as Record<string, unknown>;
    if (typeof item.name !== 'string') {
      throw new ApiError(422, 'invalid_params', 'Each workspace needs its own name');
    }
    if (!Array.isArray(item.addresses) || !item.addresses.every((a) => typeof a === 'string' && a.includes('@'))) {
      throw new ApiError(422, 'invalid_params', 'An address must be an email address');
    }
    workspaces.push({ name: item.name, addresses: [...item.addresses] });
  }
  const names = workspaces.map((w) => w.name.trim());
  if (names.some((n) => n === '') || new Set(names.map((n) => n.toLowerCase())).size !== names.length) {
    throw new ApiError(422, 'invalid_params', 'Each workspace needs its own name');
  }
  const pdf_folders: SetupState['pdf_folders'] = [];
  for (const f of obj.pdf_folders) {
    if (f === null || typeof f !== 'object' || Array.isArray(f)) {
      throw new ApiError(422, 'invalid_params', 'Pick a folder other than Downloads or the Desktop');
    }
    const folder = f as Record<string, unknown>;
    if (typeof folder.path !== 'string' || folder.path.trim() === '' || isForbiddenFolder(folder.path)) {
      throw new ApiError(422, 'invalid_params', 'Pick a folder other than Downloads or the Desktop');
    }
    if (folder.keep_years !== 1 && folder.keep_years !== 2) {
      throw new ApiError(422, 'invalid_params', 'A folder keeps one or two financial years');
    }
    pdf_folders.push({ path: folder.path, keep_years: folder.keep_years });
  }
  return { input: { workspaces, pdf_folders }, names };
}

/** First-run setup for one tenant. Every call runs in a tenant-scoped transaction (§11.5). */
export class SetupService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly clock: Clock;

  constructor(opts: SetupServiceOptions) {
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

  private async _audit(tx: TransactionSql, action: string): Promise<void> {
    await appendAuditEvent(tx, this.tenantId, {
      actorId: null,
      actorKind: 'system',
      action,
      outcome: 'committed',
      detail: { contract: true, actor: 'owner', record_ids: [], action_proposal_id: null },
    });
  }

  private async _syncWorkspaceTags(tx: TransactionSql, names: string[]): Promise<void> {
    // Share the per-tenant registry advisory lock with ServerApi.createProposal and editRecord,
    // and serialize with concurrent tagMail / proposal writes that hold audit_heads.
    await tx`SELECT pg_advisory_xact_lock(72491, hashtext(${this.tenantId}))`;
    await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${this.tenantId} FOR UPDATE`;
    const [row] = await tx<{ registry: Registry }[]>`SELECT registry FROM registries FOR UPDATE`;
    if (!row) return;
    const registry = structuredClone(row.registry);
    const def = registry.facets.find((f) => f.key === 'workspace_tags');
    if (!def) return;

    const usedInRecords = await tx<{ tag: string }[]>`
      SELECT DISTINCT tag
        FROM records r
        JOIN record_versions v ON v.id = r.current_version_id
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(v.fields -> 'workspace_tags') = 'array'
               THEN v.fields -> 'workspace_tags'
               ELSE '[]'::jsonb END
        ) AS tag`;
    const usedInPending = await tx<{ tag: string }[]>`
      SELECT DISTINCT tag
        FROM proposals p
        JOIN proposal_items pi ON pi.proposal_id = p.id
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(pi.fields -> 'workspace_tags') = 'array'
               THEN pi.fields -> 'workspace_tags'
               ELSE '[]'::jsonb END
        ) AS tag
       WHERE p.state = 'pending'`;

    const inUse = new Set<string>();
    for (const r of usedInRecords) inUse.add(r.tag);
    for (const r of usedInPending) inUse.add(r.tag);

    const seenLower = new Set(names.map((n) => n.toLowerCase()));
    const retained: string[] = [];
    for (const t of inUse) {
      const lower = t.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        retained.push(t);
      }
    }
    const keys = [...names, ...retained];
    def.options = keys.map((k, position) => ({ key: k, label: k, position }));

    await tx`
      UPDATE registries
         SET registry = ${JSON.stringify(registry)}::text::jsonb
       WHERE tenant_id = ${this.tenantId}`;
  }

  async getSetup(): Promise<SetupState> {
    return this.tx(async (tx) => {
      const [row] = await tx<SetupRow[]>`SELECT done, workspaces, pdf_folders FROM setups`;
      if (!row) return structuredClone(EMPTY_SETUP);
      return { done: row.done, workspaces: row.workspaces, pdf_folders: row.pdf_folders };
    });
  }

  async submitSetup(rawInput: SetupInput, idempotencyKey: string): Promise<SetupState> {
    return this._idempotent(idempotencyKey, 'submitSetup', async (tx) => {
      const { input, names } = validateSetupInput(rawInput);
      const now = this.clock.now();
      const [row] = await tx<SetupRow[]>`
        INSERT INTO setups (tenant_id, done, workspaces, pdf_folders, updated_at)
        VALUES (${this.tenantId}, false, ${JSON.stringify(input.workspaces)}::text::jsonb,
                ${JSON.stringify(input.pdf_folders)}::text::jsonb, ${now})
        ON CONFLICT (tenant_id) DO UPDATE
           SET workspaces = EXCLUDED.workspaces,
               pdf_folders = EXCLUDED.pdf_folders,
               updated_at = EXCLUDED.updated_at
        RETURNING done, workspaces, pdf_folders`;
      await this._syncWorkspaceTags(tx, names);
      await this._audit(tx, 'setup.save');
      return { done: row!.done, workspaces: row!.workspaces, pdf_folders: row!.pdf_folders };
    });
  }

  async finishSetup(idempotencyKey: string): Promise<SetupState> {
    return this._idempotent(idempotencyKey, 'finishSetup', async (tx) => {
      const [existing] = await tx<SetupRow[]>`SELECT done, workspaces, pdf_folders FROM setups FOR UPDATE`;
      if (!existing || existing.workspaces.length === 0) {
        throw new ApiError(422, 'setup_incomplete', 'Add at least one workspace first');
      }
      const [row] = await tx<SetupRow[]>`
        UPDATE setups
           SET done = true, updated_at = ${this.clock.now()}
         WHERE tenant_id = ${this.tenantId}
         RETURNING done, workspaces, pdf_folders`;
      await this._audit(tx, 'setup.finish');
      return { done: row!.done, workspaces: row!.workspaces, pdf_folders: row!.pdf_folders };
    });
  }
}
