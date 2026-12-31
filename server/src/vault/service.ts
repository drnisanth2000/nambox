// V2-28b: Zero-Knowledge Encrypted Vault Service backed strictly by canonical `records`/`record_versions`
// (`kind = 'vault_item'`, `sensitivity = 'vault'`, `fields = {}`, `body = ''`, `fields_enc`, `body_enc`)
// under tenant RLS (§11.5) and hash-chained `audit_events` (§11.4).
// Zero new DB tables or SQL migrations (`V2-25`).
//
// Invariants:
// - ZERO plaintext titles, bodies, secrets, or passphrases ever touch `records.fields`, `records.body`,
//   `audit_events`, search indexes, AI prompts, CA exports, or logs.
// - All writes go through canonical `createRecord` / `changeRecord` under `withTenant`.
// - Deletes wipe ciphertext (`body_enc = NULL`, `fields_enc = { v: 1, deleted: true, ... }`) and soft-trash.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { appendAuditEvent } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { eraseRecordHistory } from '../db/erasure.js';
import { changeRecord, createRecord, type Actor, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  MAX_VAULT_ITEMS_PER_BUNDLE,
  NbVaultValidationError,
  sealNbVaultBundle,
  unsealNbVaultBundle,
  validateVaultEnvelope,
  type NbVaultBundle,
  type SealNbVaultOptions,
  type ValidatedVaultEnvelope,
  type VaultCategory,
  type VaultEnvelopeInput,
} from './nbvault.js';

export const VAULT_ITEM_KIND = 'vault_item' as const;
export const MAX_VAULT_LIST_LIMIT = 500;
export const MAX_VAULT_OFFSET = 1_000_000;
export const MAX_IDEMPOTENCY_KEY_LEN = 128;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class VaultNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'not_found' as const;
  constructor(message = 'Vault item not found') {
    super(message);
    this.name = 'VaultNotFoundError';
  }
}

export class VaultConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'conflict' as const;
  constructor(message = 'Vault item conflict') {
    super(message);
    this.name = 'VaultConflictError';
  }
}

export class VaultValidationError extends Error {
  readonly status = 422 as const;
  readonly code = 'invalid_params' as const;
  constructor(message: string) {
    super(message);
    this.name = 'VaultValidationError';
  }
}

interface StoredVaultFieldsEnc {
  v: 1;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt_b64: string;
  iv_b64: string;
  category: VaultCategory;
  ciphertext_sha256: string;
  idempotency_key_hash?: string;
}

export interface VaultItemRecord {
  id: string;
  version_id: string;
  envelope: {
    v: 1;
    alg: 'AES-256-GCM';
    kdf: 'PBKDF2-SHA256';
    iterations: number;
    salt_b64: string;
    iv_b64: string;
    ciphertext_b64: string;
    category: VaultCategory;
    ciphertext_sha256: string;
  };
  created_at: string;
  updated_at: string;
}

export interface ListVaultItemsPage {
  items: VaultItemRecord[];
  total_count: number;
  has_more: boolean;
  next_offset: number | null;
}

export interface VaultServiceOptions {
  sql: Sql;
  tenantId: string;
  actor?: Actor;
}

interface StoredVaultRow {
  record_id: string;
  version_id: string;
  fields_enc: unknown;
  body_enc: Buffer | Uint8Array | null;
  sensitivity: string;
  trashed: boolean;
  created_at: Date | string;
  record_created_at: Date | string;
  total_count?: string | number;
}

const EMPTY_VAULT_CONTENT: VersionContent = {
  fields: {},
  body: '',
  attachments: [],
  trashed: false,
};

function assertUuid(id: string, label = 'id'): void {
  if (typeof id !== 'string' || !UUID_RE.test(id.trim())) {
    throw new VaultValidationError(`${label} must be a valid UUID`);
  }
}

function hashIdempotencyKey(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LEN) {
    throw new VaultValidationError(`Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LEN} characters`);
  }
  return createHash('sha256').update(trimmed, 'utf8').digest('hex');
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function buildFieldsEnc(env: ValidatedVaultEnvelope, idempotencyKeyHash: string | null): StoredVaultFieldsEnc {
  return {
    v: env.v,
    alg: env.alg,
    kdf: env.kdf,
    iterations: env.iterations,
    salt_b64: env.salt_b64,
    iv_b64: env.iv_b64,
    category: env.category,
    ciphertext_sha256: env.ciphertext_sha256,
    ...(idempotencyKeyHash ? { idempotency_key_hash: idempotencyKeyHash } : {}),
  };
}

function rowToVaultItem(row: StoredVaultRow): VaultItemRecord {
  const enc = (row.fields_enc && typeof row.fields_enc === 'object' && !Array.isArray(row.fields_enc))
    ? (row.fields_enc as Partial<StoredVaultFieldsEnc>)
    : null;
  if (!enc || !row.body_enc) {
    throw new VaultNotFoundError('Vault item payload is missing');
  }
  const bodyBuf = Buffer.isBuffer(row.body_enc) ? row.body_enc : Buffer.from(row.body_enc);
  return {
    id: row.record_id,
    version_id: row.version_id,
    envelope: {
      v: 1,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iterations: typeof enc.iterations === 'number' ? enc.iterations : 210_000,
      salt_b64: String(enc.salt_b64 ?? ''),
      iv_b64: String(enc.iv_b64 ?? ''),
      ciphertext_b64: bodyBuf.toString('base64'),
      category: (enc.category === 'credential' || enc.category === 'recovery' || enc.category === 'document')
        ? enc.category
        : 'note',
      ciphertext_sha256: String(enc.ciphertext_sha256 ?? ''),
    },
    created_at: toIso(row.record_created_at),
    updated_at: toIso(row.created_at),
  };
}

export class VaultService {
  private readonly sql: Sql;
  private readonly tenantId: string;
  private readonly actor: Actor;

  constructor(opts: VaultServiceOptions) {
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.actor = opts.actor ?? { id: opts.tenantId, kind: 'owner' };
  }

  async list(opts: { limit?: number; offset?: number } = {}): Promise<ListVaultItemsPage> {
    const limit = opts.limit !== undefined
      ? Math.max(1, Math.min(MAX_VAULT_LIST_LIMIT, Math.trunc(opts.limit)))
      : 200;
    const offset = opts.offset !== undefined
      ? Math.max(0, Math.min(MAX_VAULT_OFFSET, Math.trunc(opts.offset)))
      : 0;

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at,
               count(*) OVER() AS total_count
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${VAULT_ITEM_KIND}
           AND v.sensitivity = 'vault'
           AND v.trashed = false
           AND v.fields_enc IS NOT NULL
           AND v.body_enc IS NOT NULL
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${limit}
        OFFSET ${offset}
      `;
      const totalCount = rows.length > 0 ? Number(rows[0]!.total_count ?? rows.length) : 0;
      const items = rows.map(rowToVaultItem);
      const hasMore = offset + items.length < totalCount;
      return {
        items,
        total_count: totalCount,
        has_more: hasMore,
        next_offset: hasMore ? offset + items.length : null,
      };
    });
  }

  async create(input: {
    envelope: unknown;
    idempotency_key?: string | null;
  }): Promise<{ item: VaultItemRecord; created: boolean }> {
    const env = validateVaultEnvelope(input.envelope);
    const idempotencyKeyHash = hashIdempotencyKey(input.idempotency_key);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      if (idempotencyKeyHash) {
        await tx`SELECT pg_advisory_xact_lock(72541, hashtext(${`${this.tenantId}:${idempotencyKeyHash}`}))`;
        const [existing] = await tx<StoredVaultRow[]>`
          SELECT r.id AS record_id,
                 v.id AS version_id,
                 v.fields_enc,
                 v.body_enc,
                 v.sensitivity,
                 v.trashed,
                 v.created_at,
                 r.created_at AS record_created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.kind = ${VAULT_ITEM_KIND}
             AND v.sensitivity = 'vault'
             AND v.fields_enc->>'idempotency_key_hash' = ${idempotencyKeyHash}
           LIMIT 1
        `;
        if (existing) {
          if (existing.trashed) {
            throw new VaultConflictError('A vault item created with this Idempotency-Key was already deleted');
          }
          return { item: rowToVaultItem(existing), created: false };
        }
      }

      const fieldsEnc = buildFieldsEnc(env, idempotencyKeyHash);
      const created = await createRecord(tx, this.tenantId, {
        kind: VAULT_ITEM_KIND,
        content: EMPTY_VAULT_CONTENT,
        encrypted: {
          fieldsEnc,
          bodyEnc: env.ciphertext_bytes,
          sensitivity: 'vault',
        },
        actor: this.actor,
        source: 'owner_edit',
        action: 'vault.create',
        audit: {
          detail: {
            category: env.category,
            ciphertext_sha256: env.ciphertext_sha256,
          },
        },
      });

      const [row] = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${created.recordId}
         LIMIT 1
      `;
      if (!row) throw new VaultNotFoundError();
      return { item: rowToVaultItem(row), created: true };
    });
  }

  async update(id: string, input: { envelope: unknown }): Promise<VaultItemRecord> {
    assertUuid(id, 'id');
    const env = validateVaultEnvelope(input.envelope);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [existing] = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
           AND r.kind = ${VAULT_ITEM_KIND}
           AND v.sensitivity = 'vault'
           FOR NO KEY UPDATE OF r
      `;
      if (!existing || existing.trashed) {
        throw new VaultNotFoundError();
      }
      const existingEnc = (existing.fields_enc && typeof existing.fields_enc === 'object' && !Array.isArray(existing.fields_enc))
        ? (existing.fields_enc as Partial<StoredVaultFieldsEnc>)
        : null;
      const preservedKeyHash = typeof existingEnc?.idempotency_key_hash === 'string'
        ? existingEnc.idempotency_key_hash
        : null;

      const fieldsEnc = buildFieldsEnc(env, preservedKeyHash);
      await changeRecord(tx, this.tenantId, {
        recordId: id,
        baseVersionId: existing.version_id,
        content: EMPTY_VAULT_CONTENT,
        encrypted: {
          fieldsEnc,
          bodyEnc: env.ciphertext_bytes,
          sensitivity: 'vault',
        },
        actor: this.actor,
        source: 'owner_edit',
        action: 'vault.update',
        audit: {
          detail: {
            category: env.category,
            ciphertext_sha256: env.ciphertext_sha256,
          },
        },
      });

      const [updated] = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
         LIMIT 1
      `;
      if (!updated) throw new VaultNotFoundError();
      return rowToVaultItem(updated);
    });
  }

  async delete(id: string): Promise<{ id: string; deleted: true }> {
    assertUuid(id, 'id');

    return withTenant(this.sql, this.tenantId, async (tx) => {
      const [existing] = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${id}
           AND r.kind = ${VAULT_ITEM_KIND}
           AND v.sensitivity = 'vault'
           FOR NO KEY UPDATE OF r
      `;
      if (!existing || existing.trashed) {
        throw new VaultNotFoundError();
      }
      const existingEnc = (existing.fields_enc && typeof existing.fields_enc === 'object' && !Array.isArray(existing.fields_enc))
        ? (existing.fields_enc as Partial<StoredVaultFieldsEnc>)
        : null;
      const preservedKeyHash = typeof existingEnc?.idempotency_key_hash === 'string'
        ? existingEnc.idempotency_key_hash
        : null;

      await changeRecord(tx, this.tenantId, {
        recordId: id,
        baseVersionId: existing.version_id,
        content: {
          fields: {},
          body: '',
          attachments: [],
          trashed: true,
        },
        encrypted: {
          fieldsEnc: {
            v: 1,
            deleted: true,
            ...(preservedKeyHash ? { idempotency_key_hash: preservedKeyHash } : {}),
          },
          bodyEnc: null,
          sensitivity: 'vault',
        },
        actor: this.actor,
        source: 'owner_edit',
        action: 'vault.delete',
        audit: {
          detail: { wiped: true },
        },
      });

      await eraseRecordHistory(tx, this.tenantId, {
        recordId: id,
        actor: this.actor,
        keepCurrent: true,
        reason: 'vault_delete',
      });

      return { id, deleted: true };
    });
  }

  async exportBundle(
    passphrase: string,
    opts?: SealNbVaultOptions,
  ): Promise<{ bundle: NbVaultBundle; item_count: number }> {
    const envelopes = await withTenant(this.sql, this.tenantId, async (tx) => {
      const rows = await tx<StoredVaultRow[]>`
        SELECT r.id AS record_id,
               v.id AS version_id,
               v.fields_enc,
               v.body_enc,
               v.sensitivity,
               v.trashed,
               v.created_at,
               r.created_at AS record_created_at
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${VAULT_ITEM_KIND}
           AND v.sensitivity = 'vault'
           AND v.trashed = false
           AND v.fields_enc IS NOT NULL
           AND v.body_enc IS NOT NULL
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${MAX_VAULT_ITEMS_PER_BUNDLE + 1}
      `;
      if (rows.length > MAX_VAULT_ITEMS_PER_BUNDLE) {
        throw new NbVaultValidationError(
          `Vault has more than ${MAX_VAULT_ITEMS_PER_BUNDLE} items; export cap exceeded`,
        );
      }
      return rows.map((row): VaultEnvelopeInput => {
        const item = rowToVaultItem(row);
        return {
          v: item.envelope.v,
          alg: item.envelope.alg,
          kdf: item.envelope.kdf,
          iterations: item.envelope.iterations,
          salt_b64: item.envelope.salt_b64,
          iv_b64: item.envelope.iv_b64,
          ciphertext_b64: item.envelope.ciphertext_b64,
          category: item.envelope.category,
        };
      });
    });

    // Run CPU/memory-intensive async scrypt KDF strictly outside any Postgres transaction.
    const bundle = await sealNbVaultBundle(envelopes, passphrase, opts);

    await withTenant(this.sql, this.tenantId, async (tx) => {
      await appendAuditEvent(tx, this.tenantId, {
        id: uuidv7(),
        actorId: this.actor.id,
        actorKind: this.actor.kind,
        action: 'vault.export',
        outcome: 'committed',
        detail: { item_count: envelopes.length, version: bundle.version },
      });
    });

    return { bundle, item_count: envelopes.length };
  }

  async importBundle(
    rawBundle: unknown,
    passphrase: string,
  ): Promise<{ imported_count: number; skipped_count: number; items: VaultItemRecord[] }> {
    const unsealed = await unsealNbVaultBundle(rawBundle, passphrase);

    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(72543, hashtext(${this.tenantId}))`;
      const existingRows = await tx<{ sha: string | null }[]>`
        SELECT v.fields_enc->>'ciphertext_sha256' AS sha
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = ${VAULT_ITEM_KIND}
           AND v.sensitivity = 'vault'
           AND v.trashed = false
           AND v.fields_enc IS NOT NULL
      `;
      const existingHashes = new Set<string>();
      for (const row of existingRows) {
        if (typeof row.sha === 'string' && row.sha) existingHashes.add(row.sha);
      }

      const importedItems: VaultItemRecord[] = [];
      let skippedCount = 0;

      for (const env of unsealed.items) {
        if (existingHashes.has(env.ciphertext_sha256)) {
          skippedCount += 1;
          continue;
        }
        existingHashes.add(env.ciphertext_sha256);

        const fieldsEnc = buildFieldsEnc(env, null);
        const created = await createRecord(tx, this.tenantId, {
          kind: VAULT_ITEM_KIND,
          content: EMPTY_VAULT_CONTENT,
          encrypted: {
            fieldsEnc,
            bodyEnc: env.ciphertext_bytes,
            sensitivity: 'vault',
          },
          actor: this.actor,
          source: 'import',
          action: 'vault.import',
          audit: {
            detail: {
              category: env.category,
              ciphertext_sha256: env.ciphertext_sha256,
            },
          },
        });

        const [row] = await tx<StoredVaultRow[]>`
          SELECT r.id AS record_id,
                 v.id AS version_id,
                 v.fields_enc,
                 v.body_enc,
                 v.sensitivity,
                 v.trashed,
                 v.created_at,
                 r.created_at AS record_created_at
            FROM records r
            JOIN record_versions v ON v.id = r.current_version_id
           WHERE r.id = ${created.recordId}
           LIMIT 1
        `;
        if (row) importedItems.push(rowToVaultItem(row));
      }

      await appendAuditEvent(tx, this.tenantId, {
        id: uuidv7(),
        actorId: this.actor.id,
        actorKind: this.actor.kind,
        action: 'vault.import',
        outcome: 'committed',
        detail: {
          imported_count: importedItems.length,
          skipped_count: skippedCount,
        },
      });

      return {
        imported_count: importedItems.length,
        skipped_count: skippedCount,
        items: importedItems,
      };
    });
  }
}
