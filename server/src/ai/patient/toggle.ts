// GB4 (V2-01): Atomic Postgres owner-visible encrypted patient/classified mail toggle
// (`fields_enc` jsonb + `body_enc` bytea sealed with server Keyring via AES-256-GCM),
// Presidio Deidentifier adapter, and single-item Delete forever guard.
// Zero AI calls ever sit in the toggle or approval request path.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Sql } from 'postgres';
import type { Version } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import { appendAuditEvent } from '../../db/audit.js';
import { type Json, uuidv7 } from '../../db/canonical.js';
import { eraseRecordHistory } from '../../db/erasure.js';
import { contentHash, type Attachment } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { Keyring } from '../../secrets/index.js';
import type { Deidentifier, GenericCaseQuestion, PatientMailInput } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PatientToggleRequest {
  classified: boolean;
  /** Required when turning Patient / Classified OFF to prevent accidental declassification. */
  confirmDeclassify?: boolean;
}

export interface EncryptedFieldsEnvelope {
  [key: string]: Json;
  v: 1;
  key_version: number;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface OwnerPhiPlaintext {
  subject: string;
  body: string;
  sender: string;
  receivedAt: string | null;
  caseQuestion: GenericCaseQuestion | null;
  /** Full original non-encrypted fields preserved inside fields_enc for lossless declassification. */
  originalFields?: Record<string, Json> | undefined;
}

export interface OwnerPatientView {
  recordId: string;
  isPatientClassified: boolean;
  sensitivity: 'phi' | 'normal';
  telemetryExcluded: boolean;
  externalAiAllowed: false;
  ownerVisible: {
    subject: string;
    body: string;
    sender: string;
    receivedAt: string | null;
  };
  caseQuestion: GenericCaseQuestion | null;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function asJsonObject(v: unknown): Record<string, Json> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, Json>)
    : {};
}

function asAttachments(v: unknown): Attachment[] {
  if (!Array.isArray(v)) return [];
  const out: Attachment[] = [];
  for (const item of v) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.attachment_id === 'string' && typeof rec.blob_sha256 === 'string') {
        out.push({ attachment_id: rec.attachment_id, blob_sha256: rec.blob_sha256 });
      }
    }
  }
  return out;
}

/**
 * Encrypts owner-only patient fields & body into `fields_enc` (jsonb) and `body_enc` (bytea)
 * sealed with the server's `Keyring` (AES-256-GCM, versioned for key rotation).
 */
export function encryptPhiForDb(
  plain: OwnerPhiPlaintext,
  keyring: Keyring,
): { fieldsEnc: EncryptedFieldsEnvelope; bodyEnc: Buffer } {
  const version = keyring.currentVersion;
  const key = keyring.key(version);
  if (!key) {
    throw new Error(`Missing keyring key for version ${version}`);
  }
  const iv = randomBytes(12);
  const fieldsCipher = createCipheriv('aes-256-gcm', key, iv);
  const fieldsJson = JSON.stringify({
    subject: plain.subject,
    sender: plain.sender,
    receivedAt: plain.receivedAt,
    caseQuestion: plain.caseQuestion,
    ...(plain.originalFields ? { originalFields: plain.originalFields } : {}),
  });
  const fieldsCiphertext = Buffer.concat([fieldsCipher.update(fieldsJson, 'utf8'), fieldsCipher.final()]);
  const fieldsTag = fieldsCipher.getAuthTag();

  // Distinct nonce for body_enc (flip LSB of iv).
  const bodyIv = Buffer.from(iv);
  bodyIv[bodyIv.length - 1] = (bodyIv[bodyIv.length - 1] ?? 0) ^ 0x01;
  const bodyCipher = createCipheriv('aes-256-gcm', key, bodyIv);
  const bodyCiphertext = Buffer.concat([bodyCipher.update(plain.body, 'utf8'), bodyCipher.final()]);
  const bodyTag = bodyCipher.getAuthTag();

  const header = Buffer.alloc(4);
  header.writeUInt32BE(version, 0);
  const bodyEnc = Buffer.concat([header, bodyIv, bodyTag, bodyCiphertext]);

  return {
    fieldsEnc: {
      v: 1,
      key_version: version,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: fieldsTag.toString('base64'),
      ciphertext: fieldsCiphertext.toString('base64'),
    },
    bodyEnc,
  };
}

/**
 * Decrypts owner-only `fields_enc` (jsonb) and `body_enc` (bytea) using the server's `Keyring`.
 * Fails closed if the key version is unavailable or authentication fails.
 */
export function decryptPhiFromDb(
  fieldsEnc: unknown,
  bodyEnc: Buffer | Uint8Array | null,
  keyring: Keyring,
): OwnerPhiPlaintext {
  if (!fieldsEnc || typeof fieldsEnc !== 'object' || Array.isArray(fieldsEnc)) {
    throw new Error('Malformed encrypted fields_enc envelope');
  }
  const env = fieldsEnc as Partial<EncryptedFieldsEnvelope>;
  if (
    env.v !== 1
    || env.alg !== 'aes-256-gcm'
    || typeof env.key_version !== 'number'
    || typeof env.iv !== 'string'
    || typeof env.tag !== 'string'
    || typeof env.ciphertext !== 'string'
  ) {
    throw new Error('Unsupported encrypted fields_enc envelope');
  }
  const key = keyring.key(env.key_version);
  if (!key) {
    throw new Error(`No keyring key for version ${env.key_version}`);
  }
  const fieldsDecipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'), { authTagLength: 16 });
  fieldsDecipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const fieldsPlain = Buffer.concat([
    fieldsDecipher.update(Buffer.from(env.ciphertext, 'base64')),
    fieldsDecipher.final(),
  ]).toString('utf8');
  const parsedFields = JSON.parse(fieldsPlain) as {
    subject?: unknown;
    sender?: unknown;
    receivedAt?: unknown;
    caseQuestion?: unknown;
    originalFields?: unknown;
  };

  let body = '';
  if (bodyEnc && bodyEnc.length > 0) {
    const buf = Buffer.isBuffer(bodyEnc) ? bodyEnc : Buffer.from(bodyEnc);
    if (buf.length < 4 + 12 + 16) {
      throw new Error('Malformed encrypted body_enc payload');
    }
    const bodyVersion = buf.readUInt32BE(0);
    const bodyKey = keyring.key(bodyVersion);
    if (!bodyKey) {
      throw new Error(`No keyring key for body_enc version ${bodyVersion}`);
    }
    const bodyIv = buf.subarray(4, 16);
    const bodyTag = buf.subarray(16, 32);
    const bodyCiphertext = buf.subarray(32);
    const bodyDecipher = createDecipheriv('aes-256-gcm', bodyKey, bodyIv, { authTagLength: 16 });
    bodyDecipher.setAuthTag(bodyTag);
    body = Buffer.concat([bodyDecipher.update(bodyCiphertext), bodyDecipher.final()]).toString('utf8');
  }

  const rawQ = parsedFields.caseQuestion;
  const caseQuestion = rawQ && typeof rawQ === 'object' && (rawQ as Record<string, unknown>).kind === 'generic_case_question'
    ? (rawQ as GenericCaseQuestion)
    : null;
  const originalFields = parsedFields.originalFields
    && typeof parsedFields.originalFields === 'object'
    && !Array.isArray(parsedFields.originalFields)
    ? (parsedFields.originalFields as Record<string, Json>)
    : undefined;

  return {
    subject: asString(parsedFields.subject),
    sender: asString(parsedFields.sender),
    receivedAt: typeof parsedFields.receivedAt === 'string' ? parsedFields.receivedAt : null,
    body,
    caseQuestion,
    ...(originalFields ? { originalFields } : {}),
  };
}

interface DbVersionRow {
  record_id: string;
  kind: string;
  version_id: string;
  seq: number;
  parent_version_id: string | null;
  fields: Record<string, Json>;
  fields_enc: unknown;
  body: string;
  body_enc: Buffer | null;
  attachments: unknown;
  trashed: boolean;
  content_hash: string;
  created_at: Date | string;
  created_by: string | null;
  source: string;
  sensitivity: string;
}

function rowToOwnerView(row: DbVersionRow, keyring: Keyring): OwnerPatientView {
  const isPhi = row.sensitivity === 'phi' || row.fields_enc !== null;
  const decrypted = row.fields_enc !== null
    ? decryptPhiFromDb(row.fields_enc, row.body_enc, keyring)
    : null;

  const fields = asJsonObject(row.fields);
  return {
    recordId: row.record_id,
    isPatientClassified: isPhi,
    sensitivity: isPhi ? 'phi' : 'normal',
    telemetryExcluded: isPhi || fields.telemetry_excluded === true,
    externalAiAllowed: false,
    ownerVisible: {
      subject: decrypted?.subject || asString(fields.title),
      body: decrypted !== null ? decrypted.body : row.body,
      sender: decrypted?.sender || asString(fields.sender),
      receivedAt: decrypted?.receivedAt ?? (asString(fields.received_at) || null),
    },
    caseQuestion: decrypted?.caseQuestion ?? null,
  };
}

function rowToVersion(row: {
  id: string;
  record_id: string;
  seq: number;
  parent_version_id: string | null;
  fields: Record<string, Json>;
  body: string;
  trashed: boolean;
  content_hash: string;
  created_at: Date | string;
  created_by: string | null;
  source: string;
}): Version {
  return {
    id: row.id,
    record_id: row.record_id,
    seq: row.seq,
    parent_version_id: row.parent_version_id,
    fields: row.fields,
    body: row.body,
    trashed: row.trashed,
    content_hash: row.content_hash,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    created_by: row.created_by ?? 'owner',
    source: row.source as Version['source'],
  };
}

/** Reads the owner-visible decrypted view of a record directly from Postgres. */
export async function readOwnerPatientViewInDb(
  sql: Sql,
  tenantId: string,
  keyring: Keyring,
  recordId: string,
): Promise<OwnerPatientView> {
  if (!UUID_RE.test(recordId)) {
    throw new ApiError(404, 'not_found', 'No such record');
  }
  return withTenant(sql, tenantId, async (tx) => {
    const [row] = await tx<DbVersionRow[]>`
      SELECT r.id AS record_id, r.kind, v.id AS version_id, v.seq, v.parent_version_id,
             v.fields, v.fields_enc, v.body, v.body_enc, v.attachments, v.trashed,
             v.content_hash, v.created_at, v.created_by, v.source, v.sensitivity
        FROM records r
        JOIN record_versions v
          ON v.id = r.current_version_id
         AND v.tenant_id = r.tenant_id
       WHERE r.id = ${recordId}::uuid
    `;
    if (!row) {
      throw new ApiError(404, 'not_found', 'No such record');
    }
    return rowToOwnerView(row, keyring);
  });
}

/**
 * Atomically toggles `Patient / Classified` on a canonical record inside a single Postgres
 * transaction:
 * - Toggle ON: writes a new immutable `record_versions` row with `sensitivity = 'phi'`,
 *   `body = ''`, stripped non-PHI `fields`, `workspaces = '{}'`, and Keyring-encrypted
 *   `fields_enc` + `body_enc`; swaps `records.current_version_id`; appends `audit_events`.
 * - Toggle OFF: requires `confirmDeclassify: true`; decrypts `fields_enc`/`body_enc`, restores
 *   plaintext `fields`/`body`, writes a new immutable version with `sensitivity = 'normal'`,
 *   `fields_enc = NULL`, `body_enc = NULL`, and appends `audit_events`.
 * Strictly ZERO AI calls.
 */
export async function togglePatientInDb(
  sql: Sql,
  tenantId: string,
  keyring: Keyring,
  recordId: string,
  req: PatientToggleRequest,
): Promise<{ version: Version; view: OwnerPatientView }> {
  if (!UUID_RE.test(recordId)) {
    throw new ApiError(404, 'not_found', 'No such record');
  }
  if (!req.classified && !req.confirmDeclassify) {
    throw new ApiError(
      422,
      'invalid_params',
      'Explicit confirmation is required before removing Patient / Classified protection',
    );
  }

  return withTenant(sql, tenantId, async (tx) => {
    const [row] = await tx<DbVersionRow[]>`
      SELECT r.id AS record_id, r.kind, v.id AS version_id, v.seq, v.parent_version_id,
             v.fields, v.fields_enc, v.body, v.body_enc, v.attachments, v.trashed,
             v.content_hash, v.created_at, v.created_by, v.source, v.sensitivity
        FROM records r
        JOIN record_versions v
          ON v.id = r.current_version_id
         AND v.tenant_id = r.tenant_id
       WHERE r.id = ${recordId}::uuid
         FOR NO KEY UPDATE OF r
    `;
    if (!row) {
      throw new ApiError(404, 'not_found', 'No such record');
    }

    const existingFields = asJsonObject(row.fields);
    const existingDecrypted = row.fields_enc !== null
      ? decryptPhiFromDb(row.fields_enc, row.body_enc, keyring)
      : null;
    const attachments = asAttachments(row.attachments);

    const versionId = uuidv7();
    const eventId = uuidv7();
    const nextSeq = row.seq + 1;

    let nextFields: Record<string, Json>;
    let nextFieldsEnc: EncryptedFieldsEnvelope | null = null;
    let nextBody: string;
    let nextBodyEnc: Buffer | null = null;
    let nextSensitivity: 'phi' | 'normal';
    let nextWorkspaces: string[] = [];
    let hashPhi: Record<string, Json> | undefined;
    let ownerViewPlain: OwnerPhiPlaintext | null = null;

    if (req.classified) {
      const sourceFields = existingDecrypted?.originalFields ?? existingFields;
      ownerViewPlain = {
        subject: existingDecrypted?.subject || asString(sourceFields.title),
        body: existingDecrypted !== null ? existingDecrypted.body : row.body,
        sender: existingDecrypted?.sender || asString(sourceFields.sender),
        receivedAt: existingDecrypted?.receivedAt ?? (asString(sourceFields.received_at) || null),
        caseQuestion: existingDecrypted?.caseQuestion ?? null,
        originalFields: sourceFields,
      };
      const sealed = encryptPhiForDb(ownerViewPlain, keyring);
      nextFieldsEnc = sealed.fieldsEnc;
      nextBodyEnc = sealed.bodyEnc;

      // Preserve ONLY opaque non-PHI Gmail machine IDs (message_key, gmail_id) so inbound sync
      // never re-imports this mail as plaintext and approved archive/bin actions still run.
      const rawGmail = sourceFields.gmail;
      const safeGmailRef: Record<string, Json> = {};
      if (rawGmail && typeof rawGmail === 'object' && !Array.isArray(rawGmail)) {
        const g = rawGmail as Record<string, unknown>;
        if (typeof g.message_key === 'string' && g.message_key) safeGmailRef.message_key = g.message_key;
        if (typeof g.gmail_id === 'string' && g.gmail_id) safeGmailRef.gmail_id = g.gmail_id;
        if (typeof g.folder_kind === 'string' && g.folder_kind) safeGmailRef.folder_kind = g.folder_kind;
      }

      nextFields = {
        sensitivity: 'phi',
        patient_classified: true,
        telemetry_excluded: true,
        ai_help_status: ownerViewPlain.caseQuestion ? 'case_question_ready' : 'no_ai_help',
        ...(Object.keys(safeGmailRef).length > 0 ? { gmail: safeGmailRef } : {}),
      };
      nextBody = '';
      nextSensitivity = 'phi';
      nextWorkspaces = [];
      hashPhi = {
        sensitivity: 'phi',
        subject: ownerViewPlain.subject,
        body: ownerViewPlain.body,
        sender: ownerViewPlain.sender,
        received_at: ownerViewPlain.receivedAt,
      };
    } else {
      const restoredBase = existingDecrypted?.originalFields
        ? { ...existingDecrypted.originalFields }
        : { ...existingFields };
      const restoredFields: Record<string, Json> = {
        ...restoredBase,
        sensitivity: 'normal',
        patient_classified: false,
        telemetry_excluded: false,
      };
      delete restoredFields.ai_help_status;
      delete restoredFields.ai_help_notice;
      if (existingDecrypted?.subject && !restoredFields.title) restoredFields.title = existingDecrypted.subject;
      if (existingDecrypted?.sender && !restoredFields.sender) restoredFields.sender = existingDecrypted.sender;
      if (existingDecrypted?.receivedAt && !restoredFields.received_at) restoredFields.received_at = existingDecrypted.receivedAt;
      // Finding #4: Retain current version's triage/snooze state (including explicitly cleared values)
      // rather than resurrecting stale snooze fields from the old encrypted snapshot.
      if (existingFields.inbox_state !== undefined) {
        restoredFields.inbox_state = existingFields.inbox_state;
      } else {
        delete restoredFields.inbox_state;
      }
      if (existingFields.snoozed_until !== undefined) {
        restoredFields.snoozed_until = existingFields.snoozed_until;
      } else {
        delete restoredFields.snoozed_until;
      }
      if (existingFields.snooze_note !== undefined) {
        restoredFields.snooze_note = existingFields.snooze_note;
      } else {
        delete restoredFields.snooze_note;
      }
      nextFields = restoredFields;
      nextBody = existingDecrypted !== null ? existingDecrypted.body : row.body;
      nextSensitivity = 'normal';
      const rawTags = restoredFields.workspace_tags;
      nextWorkspaces = Array.isArray(rawTags)
        ? rawTags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : [];
    }

    const hash = contentHash(row.record_id, row.kind, {
      fields: nextFields,
      ...(hashPhi ? { phi: hashPhi } : {}),
      body: nextBody,
      attachments,
      trashed: row.trashed,
    });

    const [inserted] = await tx<{ created_at: Date }[]>`
      INSERT INTO record_versions
        (id, record_id, tenant_id, seq, parent_version_id, trashed, trashed_at,
         fields, fields_enc, body, body_enc, attachments, content_hash,
         created_by, source, audit_event_id, workspaces, sensitivity)
      VALUES
        (${versionId}, ${row.record_id}, ${tenantId}, ${nextSeq}, ${row.version_id},
         ${row.trashed}, ${row.trashed ? tx`now()` : null},
         ${JSON.stringify(nextFields)}::text::jsonb,
         ${nextFieldsEnc ? JSON.stringify(nextFieldsEnc) : null}::text::jsonb,
         ${nextBody},
         ${nextBodyEnc},
         ${JSON.stringify(attachments)}::text::jsonb,
         ${hash},
         ${tenantId},
         ${'owner_edit'},
         ${eventId},
         ${nextWorkspaces}::text[],
         ${nextSensitivity})
      RETURNING created_at
    `;

    const swap = await tx`
      UPDATE records
         SET current_version_id = ${versionId}
       WHERE id = ${row.record_id}::uuid
         AND current_version_id = ${row.version_id}::uuid
    `;
    if (swap.count === 0) {
      throw new ApiError(409, 'record_moved', 'The record changed since it was read');
    }

    await appendAuditEvent(tx, tenantId, {
      id: eventId,
      actorId: tenantId,
      actorKind: 'owner',
      action: req.classified ? 'patient.classify' : 'patient.declassify',
      outcome: 'committed',
      recordId: row.record_id,
      versionId,
      contentHash: hash,
    });

    if (req.classified) {
      await eraseRecordHistory(tx, tenantId, {
        recordId: row.record_id,
        actor: { id: tenantId, kind: 'owner' },
        keepCurrent: true,
        reason: 'patient_classified',
      });
    }

    const version = rowToVersion({
      id: versionId,
      record_id: row.record_id,
      seq: nextSeq,
      parent_version_id: row.version_id,
      fields: nextFields,
      body: nextBody,
      trashed: row.trashed,
      content_hash: hash,
      created_at: inserted?.created_at ?? new Date(),
      created_by: null,
      source: 'owner_edit',
    });

    const view: OwnerPatientView = {
      recordId: row.record_id,
      isPatientClassified: req.classified,
      sensitivity: nextSensitivity,
      telemetryExcluded: req.classified,
      externalAiAllowed: false,
      ownerVisible: {
        subject: ownerViewPlain?.subject ?? asString(nextFields.title),
        body: ownerViewPlain?.body ?? nextBody,
        sender: ownerViewPlain?.sender ?? asString(nextFields.sender),
        receivedAt: ownerViewPlain?.receivedAt ?? (asString(nextFields.received_at) || null),
      },
      caseQuestion: ownerViewPlain?.caseQuestion ?? null,
    };

    return { version, view };
  });
}

/** Converts an `OwnerPatientView` to `PatientMailInput` for Codebook case-question generation. */
export function ownerViewToPatientMailInput(view: OwnerPatientView): PatientMailInput {
  const senderStr = view.ownerVisible.sender;
  const emailMatch = senderStr.match(/<([^>]+)>/);
  const address = emailMatch?.[1]?.trim() ?? (senderStr.includes('@') ? senderStr.trim() : undefined);
  const name = emailMatch
    ? senderStr.slice(0, emailMatch.index).trim().replace(/^"|"$/g, '') || undefined
    : (!senderStr.includes('@') && senderStr.trim() ? senderStr.trim() : undefined);

  return {
    subject: view.ownerVisible.subject,
    body: view.ownerVisible.body,
    from: {
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
    },
    ...(view.ownerVisible.receivedAt ? { receivedAt: view.ownerVisible.receivedAt } : {}),
  };
}

/**
 * Adapts a Presidio client (`SerializedPresidioClient(new HttpPresidio(url))`) into the
 * `Deidentifier` interface expected by `buildPatientCaseQuestion`.
 */
export function createPresidioDeidentifier(presidio: {
  analyze(text: string): Promise<Array<{ type: string; start: number; end: number; score: number }>>;
}): Deidentifier {
  return {
    async deidentify(text: string) {
      const findings = await presidio.analyze(text);
      const valid = findings.filter(
        (f) => Number.isInteger(f.start) && Number.isInteger(f.end) && f.start >= 0 && f.end > f.start && f.end <= text.length,
      );
      if (valid.length === 0) return { text, detectedNames: [] };

      // Collect all PERSON snippets before merging so overlapping/nested spans never drop a name.
      const detectedNamesSet = new Set<string>();
      for (const f of valid) {
        if (f.type === 'PERSON') {
          const snippet = text.slice(f.start, f.end).trim();
          if (snippet) detectedNamesSet.add(snippet);
        }
      }

      // Sort ascending by start (longest span first on ties) and merge overlapping/nested intervals.
      const sorted = [...valid].sort((a, b) => a.start - b.start || b.end - a.end);
      const merged: Array<{ start: number; end: number; type: string }> = [];
      for (const f of sorted) {
        const prev = merged[merged.length - 1];
        if (!prev || f.start >= prev.end) {
          merged.push({ start: f.start, end: f.end, type: f.type });
        } else {
          prev.end = Math.max(prev.end, f.end);
          if (f.type === 'PERSON' && prev.type !== 'PERSON') {
            prev.type = 'PERSON';
          }
        }
      }

      // Apply merged intervals right-to-left so earlier offsets stay intact.
      let out = text;
      for (let i = merged.length - 1; i >= 0; i -= 1) {
        const span = merged[i]!;
        out = `${out.slice(0, span.start)}<${span.type}>${out.slice(span.end)}`;
      }
      return { text: out, detectedNames: [...detectedNamesSet] };
    },
  };
}

/**
 * Enforces the GB4 / V2-36 single-item confirmation invariant for `mail.delete_forever`:
 * never batched (rejects `mail_ids` arrays) and requires explicit single-item confirmation.
 */
export function validateSingleItemDeleteForever(input: {
  mail_id?: unknown;
  mail_ids?: unknown;
  explicit_confirm?: unknown;
}): { mail_id: string } {
  if (Array.isArray(input.mail_ids)) {
    throw new ApiError(
      422,
      'invalid_params',
      'Delete forever is strictly single-item and can never be batched',
    );
  }
  if (typeof input.mail_id !== 'string' || input.mail_id.trim() === '') {
    throw new ApiError(422, 'invalid_params', 'Delete forever requires a single mail_id');
  }
  if (input.explicit_confirm !== true) {
    throw new ApiError(
      422,
      'invalid_params',
      'Delete forever requires explicit single-item confirmation',
    );
  }
  return { mail_id: input.mail_id.trim() };
}
