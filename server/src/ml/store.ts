// V2-12, V2-25: Persist Local ML structural weights in canonical records/record_versions
// (kind = 'ml_model_weights'). Zero new database tables, tenant-scoped, audited.
import type { Sql, TransactionSql } from 'postgres';
import type { Json } from '../db/canonical.js';
import { changeRecord, createRecord, type VersionContent } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import {
  auditModelWeightsSnapshot,
  StructuralClassifier,
  type ModelWeightsSnapshot,
  type StructuralClassifierOptions,
} from './classifier.js';

export const ML_WEIGHTS_KIND = 'ml_model_weights' as const;
const SYSTEM_ACTOR = { id: null, kind: 'system' } as const;

interface StoredWeightsRow {
  record_id: string;
  version_id: string;
  fields: Record<string, unknown>;
}

export class ModelWeightsStore {
  constructor(
    private readonly o: {
      sql: Sql;
      tenantId: string;
      modelKey?: string;
    },
  ) {}

  private get modelKey(): string {
    return this.o.modelKey ?? 'default_structural_nb';
  }

  /** Loads the tenant's latest structural classifier weights (or an empty classifier if none). */
  async load(opts: StructuralClassifierOptions = {}): Promise<{
    classifier: StructuralClassifier;
    recordId: string | null;
    versionId: string | null;
  }> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.loadRow(tx, false);
      if (!row || !isSnapshot(row.fields.snapshot)) {
        return {
          classifier: new StructuralClassifier(opts),
          recordId: null,
          versionId: null,
        };
      }
      return {
        classifier: StructuralClassifier.fromSnapshot(row.fields.snapshot, opts),
        recordId: row.record_id,
        versionId: row.version_id,
      };
    });
  }

  /** Saves a validated structural-only snapshot as a new canonical record version with audit trail. */
  async save(classifier: StructuralClassifier): Promise<{ recordId: string; versionId: string }> {
    const snapshot = classifier.toSnapshot();
    const audit = auditModelWeightsSnapshot(snapshot);
    if (!audit.ok) {
      throw new Error(`Refusing to persist non-structural ML tokens: ${audit.invalidTokens.join(', ')}`);
    }

    const content: VersionContent = {
      fields: {
        title: `Local ML structural weights (${this.modelKey})`,
        model_key: this.modelKey,
        structural_only: true,
        vocab_size: Object.keys(snapshot.vocab).length,
        total_examples: snapshot.total_examples,
        snapshot: snapshot as unknown as Json,
      },
      body: '',
      attachments: [],
      trashed: false,
    };

    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:ml_weights:${this.modelKey}`}, 0))`;
      const existing = await this.loadRow(tx, true);
      if (!existing) {
        const created = await createRecord(tx, this.o.tenantId, {
          kind: ML_WEIGHTS_KIND,
          content,
          actor: SYSTEM_ACTOR,
          source: 'system',
          action: 'ml.weights_created',
          audit: {
            detail: {
              model_key: this.modelKey,
              vocab_size: Object.keys(snapshot.vocab).length,
              total_examples: snapshot.total_examples,
            },
          },
        });
        return { recordId: created.recordId, versionId: created.versionId };
      }
      const changed = await changeRecord(tx, this.o.tenantId, {
        recordId: existing.record_id,
        baseVersionId: existing.version_id,
        content,
        actor: SYSTEM_ACTOR,
        source: 'system',
        action: 'ml.weights_updated',
        audit: {
          detail: {
            model_key: this.modelKey,
            vocab_size: Object.keys(snapshot.vocab).length,
            total_examples: snapshot.total_examples,
          },
        },
      });
      return { recordId: existing.record_id, versionId: changed.versionId };
    });
  }

  private async loadRow(tx: TransactionSql, forUpdate: boolean): Promise<StoredWeightsRow | null> {
    if (forUpdate) {
      const [locked] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT r.id, r.current_version_id
        FROM records r
        WHERE r.kind = ${ML_WEIGHTS_KIND}
          AND EXISTS (
            SELECT 1 FROM record_versions v
            WHERE v.record_id = r.id
              AND v.id = r.current_version_id
              AND v.fields->>'model_key' = ${this.modelKey}
          )
        LIMIT 1
        FOR NO KEY UPDATE OF r`;
      if (!locked) return null;
      const [row] = await tx<StoredWeightsRow[]>`
        SELECT ${locked.id}::uuid AS record_id, v.id AS version_id, v.fields
        FROM record_versions v
        WHERE v.id = ${locked.current_version_id}`;
      return row ?? null;
    }
    const [row] = await tx<StoredWeightsRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r
      JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = ${ML_WEIGHTS_KIND} AND v.fields->>'model_key' = ${this.modelKey}
      LIMIT 1`;
    return row ?? null;
  }
}

function isSnapshot(value: unknown): value is ModelWeightsSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.schema_version === 1
    && typeof obj.max_vocab_size === 'number'
    && typeof obj.max_classes === 'number'
    && typeof obj.total_examples === 'number'
    && typeof obj.step_seq === 'number'
    && obj.class_counts !== null && typeof obj.class_counts === 'object'
    && obj.class_token_totals !== null && typeof obj.class_token_totals === 'object'
    && obj.vocab !== null && typeof obj.vocab === 'object'
    && typeof obj.updated_at === 'string'
  );
}
