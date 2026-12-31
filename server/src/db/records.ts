import type { TransactionSql } from 'postgres';
import { appendAuditEvent, type ActorKind } from './audit.js';
import { canonicalUuid, type Json, sha256Canonical, uuidv7 } from './canonical.js';

export interface Attachment {
  attachment_id: string;
  blob_sha256: string;
}

export interface VersionContent {
  fields: { [key: string]: Json };
  body: string;
  attachments: Attachment[];
  trashed: boolean;
  /** Plaintext of the encrypted facets: hashed, never stored in this form. */
  phi?: { [key: string]: Json };
}

export interface Actor {
  id: string | null;
  kind: ActorKind;
}

/** Decision 239: the client contract's names (create, approval, owner_edit) plus those later tickets write. */
export type VersionSource = 'create' | 'approval' | 'owner_edit' | 'import' | 'revert' | 'system';

/** §11.1: SHA-256 over {record_id, kind, fields, phi, body, attachments, trashed}. */
export function contentHash(recordId: string, kind: string, content: VersionContent): string {
  recordId = canonicalUuid(recordId);
  return sha256Canonical({
    record_id: recordId,
    kind,
    fields: content.fields,
    phi: content.phi ?? {},
    body: content.body,
    attachments: content.attachments.map((a) => ({
      attachment_id: a.attachment_id,
      blob_sha256: a.blob_sha256,
    })),
    trashed: content.trashed,
  });
}

/**
 * PROVISIONAL until A6: encrypted facets have no storage path yet, so a write
 * that carries any is refused rather than hashed and then dropped (§11.1).
 */
function refusePhi(content: VersionContent): void {
  if (content.phi && Object.keys(content.phi).length > 0) {
    throw new Error('encrypted facets cannot be stored yet (A6)');
  }
}

/** Someone else moved the record first (§11.1). Re-read; never retry blind. */
export class RecordConflict extends Error {
  constructor(readonly currentVersionId: string | null) {
    super('the record changed since it was read');
    this.name = 'RecordConflict';
  }
}

/**
 * Creates a record at its first version, with the audit event that wrote it.
 * The version names the record and the event before both exist; the deferred
 * foreign keys check them at commit (§11.1, §11.4).
 */
export async function createRecord(
  tx: TransactionSql,
  tenantId: string,
  input: {
    recordId?: string;
    kind: string; content: VersionContent; actor: Actor; source: VersionSource; action: string;
    /** More for the version's audit event: an approved send's receipt and contract detail (B4). */
    audit?: { detail?: Json; receipt?: Json; reason?: string | null };
    /** Stores encrypted ciphertext columns (`fields_enc`, `body_enc`) and sensitivity on classified records. */
    encrypted?: { fieldsEnc: unknown; bodyEnc: Buffer | null; sensitivity?: RecordSensitivity };
  },
): Promise<{ recordId: string; versionId: string; eventId: string }> {
  refusePhi(input.content);
  const recordId = input.recordId ?? uuidv7();
  const versionId = uuidv7();
  const eventId = uuidv7();
  const hash = contentHash(recordId, input.kind, input.content);
  await insertVersion(tx, tenantId, {
    versionId, recordId, seq: 1, parentVersionId: null, hash, eventId,
    content: input.content, actor: input.actor, source: input.source,
    ...(input.encrypted ? { encrypted: input.encrypted } : {}),
  });
  await tx`
    INSERT INTO records (id, tenant_id, kind, current_version_id, deleted_at)
    VALUES (${recordId}, ${tenantId}, ${input.kind}, ${versionId},
            ${input.content.trashed ? tx`now()` : null})`;
  await appendAuditEvent(tx, tenantId, {
    id: eventId, actorId: input.actor.id, actorKind: input.actor.kind,
    action: input.action, outcome: 'committed',
    recordId, versionId, contentHash: hash,
    ...(input.audit?.detail !== undefined ? { detail: input.audit.detail } : {}),
    ...(input.audit?.receipt !== undefined ? { receipt: input.audit.receipt } : {}),
    ...(input.audit?.reason !== undefined ? { reason: input.audit.reason } : {}),
  });
  return { recordId, versionId, eventId };
}

/**
 * Appends a version and swaps the pointer, guarded on the version the writer
 * read (§11.1). Both conflict paths become one RecordConflict.
 */
export async function changeRecord(
  tx: TransactionSql,
  tenantId: string,
  input: {
    recordId: string;
    baseVersionId: string;
    content: VersionContent;
    actor: Actor;
    source: VersionSource;
    action: string;
    /** More for the version's audit event: an approved action's receipt and contract detail (B3). */
    audit?: { detail?: Json; receipt?: Json; reason?: string | null };
    /** Preserves existing encrypted ciphertext columns (`fields_enc`, `body_enc`) and sensitivity on classified records. */
    encrypted?: { fieldsEnc: unknown; bodyEnc: Buffer | null; sensitivity?: RecordSensitivity };
  },
): Promise<{ versionId: string; eventId: string }> {
  refusePhi(input.content);
  const [base] = await tx<{ seq: number; kind: string; record_id: string }[]>`
    SELECT v.seq, r.kind, r.id AS record_id
      FROM record_versions v JOIN records r ON r.id = v.record_id
     WHERE v.id = ${input.baseVersionId} AND v.record_id = ${input.recordId}
       AND r.current_version_id = v.id`;
  if (!base) throw new RecordConflict(await currentVersion(tx, input.recordId));

  const versionId = uuidv7();
  const eventId = uuidv7();
  // the stored id, so the request's spelling of the UUID cannot change the hash
  const hash = contentHash(base.record_id, base.kind, input.content);
  // The new version and the pointer swap stand or fall together: a conflict
  // rolls both back, so a caller that catches it leaves no orphan version.
  let moved = true;
  try {
    await tx.savepoint(async (sp) => {
      await insertVersion(sp, tenantId, {
        versionId, recordId: input.recordId, seq: base.seq + 1,
        parentVersionId: input.baseVersionId, hash, eventId,
        content: input.content, actor: input.actor, source: input.source,
        ...(input.encrypted ? { encrypted: input.encrypted } : {}),
      });
      const swap = await sp`
        UPDATE records
           SET current_version_id = ${versionId},
               deleted_at = ${input.content.trashed ? sp`coalesce(deleted_at, now())` : null}
         WHERE id = ${input.recordId}
           AND current_version_id = ${input.baseVersionId}`;
      if (swap.count === 0) {
        moved = false;
        throw new RecordConflict(null);
      }
    });
  } catch (error) {
    if (!moved || isUniqueViolation(error)) {
      throw new RecordConflict(await currentVersion(tx, input.recordId));
    }
    throw error;
  }

  await appendAuditEvent(tx, tenantId, {
    id: eventId, actorId: input.actor.id, actorKind: input.actor.kind,
    action: input.action, outcome: 'committed',
    recordId: input.recordId, versionId, contentHash: hash,
    ...(input.audit?.detail !== undefined ? { detail: input.audit.detail } : {}),
    ...(input.audit?.receipt !== undefined ? { receipt: input.audit.receipt } : {}),
    ...(input.audit?.reason !== undefined ? { reason: input.audit.reason } : {}),
  });
  return { versionId, eventId };
}

async function insertVersion(
  tx: TransactionSql,
  tenantId: string,
  v: {
    versionId: string; recordId: string; seq: number; parentVersionId: string | null;
    hash: string; eventId: string; content: VersionContent; actor: Actor; source: VersionSource;
    encrypted?: { fieldsEnc: unknown; bodyEnc: Buffer | null; sensitivity?: RecordSensitivity };
  },
): Promise<void> {
  const meta = extractCanonicalMetadata(v.content);
  const sensitivity = v.encrypted?.sensitivity ?? meta.sensitivity;
  const isClassified = sensitivity === 'phi' || sensitivity === 'vault' || (v.encrypted?.fieldsEnc !== undefined && v.encrypted.fieldsEnc !== null);
  const fieldsEncJson = v.encrypted && v.encrypted.fieldsEnc !== undefined && v.encrypted.fieldsEnc !== null
    ? JSON.stringify(v.encrypted.fieldsEnc)
    : null;
  const bodyEnc = v.encrypted?.bodyEnc ?? null;
  await tx`
    INSERT INTO record_versions
      (id, record_id, tenant_id, seq, parent_version_id, trashed, trashed_at, fields, fields_enc,
       body, body_enc, attachments, content_hash, created_by, source, audit_event_id,
       occurred_at, source_date, record_kind, source_channel, retention_mode,
       media_types, workspaces, department, people, tags, participants,
       waiting_on, due_at, completed_at, sensitivity)
    VALUES
      (${v.versionId}, ${v.recordId}, ${tenantId}, ${v.seq}, ${v.parentVersionId},
       ${v.content.trashed}, ${v.content.trashed ? tx`now()` : null},
       ${JSON.stringify(v.content.fields)}::text::jsonb,
       ${fieldsEncJson ? tx`${fieldsEncJson}::text::jsonb` : null},
       ${v.content.body}, ${bodyEnc},
       ${JSON.stringify(storedAttachments(v.content.attachments))}::text::jsonb, ${v.hash}, ${v.actor.id},
       ${v.source}, ${v.eventId},
       ${isClassified ? null : meta.occurredAt}, ${isClassified ? null : meta.sourceDate},
       ${isClassified ? null : meta.recordKind}, ${isClassified ? null : meta.sourceChannel},
       ${meta.retentionMode},
       ${isClassified ? [] : meta.mediaTypes}::text[], ${isClassified ? [] : meta.workspaces}::text[],
       ${isClassified ? null : meta.department}, ${isClassified ? [] : meta.people}::text[],
       ${isClassified ? [] : meta.tags}::text[], ${JSON.stringify(isClassified ? [] : meta.participants)}::text::jsonb,
       ${isClassified ? null : meta.waitingOn}, ${isClassified ? null : meta.dueAt},
       ${isClassified ? null : meta.completedAt}, ${sensitivity})`;
}

export type RecordSensitivity = 'normal' | 'sensitive' | 'phi' | 'vault';
export type RetentionMode = 'normal' | 'ephemeral' | 'archived';
export type RelationType =
  | 'references' | 'replies_to' | 'depends_on' | 'blocks'
  | 'supersedes' | 'related_to' | 'part_of' | 'derived_from';

export interface CanonicalMetadata {
  occurredAt: Date | null;
  sourceDate: string | null;
  recordKind: string | null;
  sourceChannel: string | null;
  retentionMode: RetentionMode;
  mediaTypes: string[];
  workspaces: string[];
  department: string | null;
  people: string[];
  tags: string[];
  participants: Json[];
  waitingOn: string | null;
  dueAt: Date | null;
  completedAt: Date | null;
  sensitivity: RecordSensitivity;
}

const VALID_SENSITIVITY = new Set<RecordSensitivity>(['normal', 'sensitive', 'phi', 'vault']);
const VALID_RETENTION = new Set<RetentionMode>(['normal', 'ephemeral', 'archived']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function asString(v: Json | undefined): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function asStringArray(v: Json | undefined): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const item of v) {
    if (typeof item === 'string' && item.trim()) out.add(item.trim());
  }
  return [...out];
}

function asIsoDate(v: Json | undefined): string | null {
  const s = asString(v);
  if (!s || !ISO_DATE.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

function asTimestamp(v: Json | undefined): Date | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  const datePart = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)?.[1];
  if (datePart && asIsoDate(datePart) === null) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/**
 * Extracts V2-34 indexed columns from version fields.
 * Decision 155 invariant: when sensitivity is 'phi' or 'vault' (or encrypted phi facets exist),
 * zero filter/sort/group metadata is indexed in plain columns.
 */
export function extractCanonicalMetadata(content: VersionContent): CanonicalMetadata {
  const f = content.fields;
  const rawSensitivity = typeof f.sensitivity === 'string'
    ? f.sensitivity.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().toLowerCase()
    : null;
  const hasPhi = Boolean(content.phi && Object.keys(content.phi).length > 0);
  const isHeld = typeof f.held === 'string' && f.held.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().length > 0;
  const sensitivity: RecordSensitivity = hasPhi || isHeld
    ? 'phi'
    : !rawSensitivity
      ? 'normal'
      : VALID_SENSITIVITY.has(rawSensitivity as RecordSensitivity)
        ? rawSensitivity as RecordSensitivity
        : 'phi';
  const rawRetention = asString(f.retention_mode)?.toLowerCase() ?? null;
  const retentionMode: RetentionMode = rawRetention && VALID_RETENTION.has(rawRetention as RetentionMode)
    ? rawRetention as RetentionMode
    : 'normal';

  if (sensitivity === 'phi' || sensitivity === 'vault') {
    return {
      occurredAt: null,
      sourceDate: null,
      recordKind: null,
      sourceChannel: null,
      retentionMode: 'normal',
      mediaTypes: [],
      workspaces: [],
      department: null,
      people: [],
      tags: [],
      participants: [],
      waitingOn: null,
      dueAt: null,
      completedAt: null,
      sensitivity,
    };
  }

  const wsPrimary = asStringArray(f.workspaces);
  const wsFallback = asStringArray(f.workspace_tags);
  const wsSingle = asString(f.workspace);
  const workspaces = wsPrimary.length > 0
    ? wsPrimary
    : wsFallback.length > 0
      ? wsFallback
      : wsSingle
        ? [wsSingle]
        : [];

  return {
    occurredAt: asTimestamp(f.occurred_at) ?? asTimestamp(f.received_at),
    sourceDate: asIsoDate(f.source_date),
    recordKind: asString(f.record_kind),
    sourceChannel: asString(f.source_channel) ?? asString(f.channel),
    retentionMode,
    mediaTypes: asStringArray(f.media_types),
    workspaces,
    department: asString(f.department),
    people: asStringArray(f.people),
    tags: asStringArray(f.tags),
    participants: Array.isArray(f.participants) ? f.participants : [],
    waitingOn: asString(f.waiting_on),
    dueAt: asTimestamp(f.due_at),
    completedAt: asTimestamp(f.completed_at),
    sensitivity,
  };
}

export interface RecordRelationRow {
  id: string;
  tenant_id: string;
  from_record_id: string;
  to_record_id: string;
  relation_type: RelationType;
  created_at: Date;
  created_by: string | null;
  audit_event_id: string;
}

/** Creates an audited append-only knowledge graph edge between two records in the same tenant. */
export async function createRecordRelation(
  tx: TransactionSql,
  tenantId: string,
  input: {
    fromRecordId: string;
    toRecordId: string;
    relationType: RelationType;
    actor: Actor;
  },
): Promise<RecordRelationRow> {
  const id = uuidv7();
  const eventId = uuidv7();
  // Insert first (audit_event_id FK is DEFERRABLE INITIALLY DEFERRED) so audit_heads lock is held last.
  const [row] = await tx<RecordRelationRow[]>`
    INSERT INTO record_relations
      (id, tenant_id, from_record_id, to_record_id, relation_type, created_by, audit_event_id)
    VALUES
      (${id}, ${tenantId}, ${input.fromRecordId}, ${input.toRecordId}, ${input.relationType},
       ${input.actor.id}, ${eventId})
    RETURNING *`;
  await appendAuditEvent(tx, tenantId, {
    id: eventId,
    actorId: input.actor.id,
    actorKind: input.actor.kind,
    action: 'record.relation_add',
    outcome: 'committed',
    recordId: input.fromRecordId,
    detail: {
      contract: true,
      relation_id: id,
      from_record_id: input.fromRecordId,
      to_record_id: input.toRecordId,
      relation_type: input.relationType,
    },
  });
  return row!;
}

/** Lists incoming and outgoing knowledge graph edges for a record within the current tenant. */
export async function listRecordRelations(
  tx: TransactionSql,
  recordId: string,
): Promise<RecordRelationRow[]> {
  return tx<RecordRelationRow[]>`
    SELECT id, tenant_id, from_record_id, to_record_id, relation_type, created_at, created_by, audit_event_id
      FROM record_relations
     WHERE from_record_id = ${recordId} OR to_record_id = ${recordId}
     ORDER BY created_at DESC, id DESC`;
}

/** Returns the version of a record active at `asOf` (or null if none existed yet). */
export async function getRecordVersionAsOf(
  tx: TransactionSql,
  recordId: string,
  asOf: Date,
): Promise<{
  id: string; record_id: string; seq: number; parent_version_id: string | null;
  fields: Json; body: string; trashed: boolean; content_hash: string;
  created_at: Date; created_by: string | null; source: string; erased_at: Date | null;
} | null> {
  const [row] = await tx<{
    id: string; record_id: string; seq: number; parent_version_id: string | null;
    fields: Json; body: string; trashed: boolean; content_hash: string;
    created_at: Date; created_by: string | null; source: string; erased_at: Date | null;
  }[]>`
    SELECT id, record_id, seq, parent_version_id, fields, body, trashed, content_hash,
           created_at, created_by, source, erased_at
      FROM record_versions
     WHERE record_id = ${recordId}
       AND date_trunc('milliseconds', created_at) <= ${asOf}
     ORDER BY seq DESC
     LIMIT 1`;
  return row ?? null;
}

/** Exactly the attachment keys the content hash covers, so nothing is stored unhashed. */
function storedAttachments(attachments: Attachment[]): Attachment[] {
  return attachments.map((a) => ({ attachment_id: a.attachment_id, blob_sha256: a.blob_sha256 }));
}

async function currentVersion(tx: TransactionSql, recordId: string): Promise<string | null> {
  const [row] = await tx<{ current_version_id: string }[]>`
    SELECT current_version_id FROM records WHERE id = ${recordId}`;
  return row?.current_version_id ?? null;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}
