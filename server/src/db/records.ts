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
  },
): Promise<void> {
  await tx`
    INSERT INTO record_versions
      (id, record_id, tenant_id, seq, parent_version_id, trashed, trashed_at, fields,
       body, attachments, content_hash, created_by, source, audit_event_id)
    VALUES
      (${v.versionId}, ${v.recordId}, ${tenantId}, ${v.seq}, ${v.parentVersionId},
       ${v.content.trashed}, ${v.content.trashed ? tx`now()` : null},
       ${JSON.stringify(v.content.fields)}::text::jsonb, ${v.content.body},
       ${JSON.stringify(storedAttachments(v.content.attachments))}::text::jsonb, ${v.hash}, ${v.actor.id},
       ${v.source}, ${v.eventId})`;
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
