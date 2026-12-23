// GB4 (V2-01): Owner-visible encrypted patient/classified mail toggle & single-item delete guard.
// Zero AI calls ever sit in the toggle or approval request path.
// Inside NamBox, the owner sees full encrypted patient/classified mail (`fields_enc` / `body_enc`
// encrypted with AES-256-GCM via node:crypto), while plaintext `body` stays empty and external AI
// receives only anonymous Codebook generic case questions gated by Presidio + Indian IDs +
// all 18 HIPAA Safe Harbor identifiers + fail-closed leak check.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { IntentItem, RecordView } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import type { GenericCaseQuestion, PatientMailInput } from './types.js';

export interface PatientToggleRequest {
  classified: boolean;
  /** Required when turning Patient / Classified OFF to prevent accidental declassification. */
  confirmDeclassify?: boolean;
}

export interface EncryptedPhiPayload {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  fields_enc: string;
  body_enc: string;
}

export interface OwnerPhiPlaintext {
  subject: string;
  body: string;
  sender: string;
  receivedAt: string | null;
  caseQuestion: GenericCaseQuestion | null;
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

export interface PhiEnvelopeStore {
  get(recordId: string): Promise<EncryptedPhiPayload | null>;
  set(recordId: string, payload: EncryptedPhiPayload): Promise<void>;
  delete(recordId: string): Promise<void>;
}

export class InMemoryPhiEnvelopeStore implements PhiEnvelopeStore {
  private readonly map = new Map<string, EncryptedPhiPayload>();

  async get(recordId: string): Promise<EncryptedPhiPayload | null> {
    return this.map.get(recordId) ?? null;
  }

  async set(recordId: string, payload: EncryptedPhiPayload): Promise<void> {
    this.map.set(recordId, payload);
  }

  async delete(recordId: string): Promise<void> {
    this.map.delete(recordId);
  }
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function assertKey(key: Buffer): void {
  if (key.length !== 32) {
    throw new Error('PHI encryption key must be 32 bytes (AES-256-GCM)');
  }
}

/** Encrypts owner-only patient fields & body into `fields_enc` / `body_enc` using AES-256-GCM. */
export function encryptPhiEnvelope(plain: OwnerPhiPlaintext, key: Buffer): EncryptedPhiPayload {
  assertKey(key);
  const iv = randomBytes(12);
  const fieldsCipher = createCipheriv('aes-256-gcm', key, iv);
  const fieldsJson = JSON.stringify({
    subject: plain.subject,
    sender: plain.sender,
    receivedAt: plain.receivedAt,
    caseQuestion: plain.caseQuestion,
  });
  const fieldsEnc = Buffer.concat([fieldsCipher.update(fieldsJson, 'utf8'), fieldsCipher.final()]);
  const fieldsTag = fieldsCipher.getAuthTag();

  // Derive a distinct nonce for body_enc by flipping the last bit of iv.
  const bodyIv = Buffer.from(iv);
  bodyIv[bodyIv.length - 1] = (bodyIv[bodyIv.length - 1] ?? 0) ^ 0x01;
  const bodyCipher = createCipheriv('aes-256-gcm', key, bodyIv);
  const bodyEnc = Buffer.concat([bodyCipher.update(plain.body, 'utf8'), bodyCipher.final()]);
  const bodyTag = bodyCipher.getAuthTag();

  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: `${fieldsTag.toString('base64')}.${bodyTag.toString('base64')}`,
    fields_enc: fieldsEnc.toString('base64'),
    body_enc: bodyEnc.toString('base64'),
  };
}

/** Decrypts owner-only `fields_enc` / `body_enc` envelope for rendering inside NamBox. */
export function decryptPhiEnvelope(payload: EncryptedPhiPayload, key: Buffer): OwnerPhiPlaintext {
  assertKey(key);
  const iv = Buffer.from(payload.iv, 'base64');
  const [fieldsTagB64, bodyTagB64] = payload.tag.split('.');
  if (!fieldsTagB64 || !bodyTagB64) {
    throw new Error('Malformed encrypted PHI auth tag');
  }
  const fieldsDecipher = createDecipheriv('aes-256-gcm', key, iv);
  fieldsDecipher.setAuthTag(Buffer.from(fieldsTagB64, 'base64'));
  const fieldsPlain = Buffer.concat([
    fieldsDecipher.update(Buffer.from(payload.fields_enc, 'base64')),
    fieldsDecipher.final(),
  ]).toString('utf8');
  const parsedFields = JSON.parse(fieldsPlain) as {
    subject?: unknown;
    sender?: unknown;
    receivedAt?: unknown;
    caseQuestion?: unknown;
  };

  const bodyIv = Buffer.from(iv);
  bodyIv[bodyIv.length - 1] = (bodyIv[bodyIv.length - 1] ?? 0) ^ 0x01;
  const bodyDecipher = createDecipheriv('aes-256-gcm', key, bodyIv);
  bodyDecipher.setAuthTag(Buffer.from(bodyTagB64, 'base64'));
  const body = Buffer.concat([
    bodyDecipher.update(Buffer.from(payload.body_enc, 'base64')),
    bodyDecipher.final(),
  ]).toString('utf8');

  const rawQ = parsedFields.caseQuestion;
  const caseQuestion = rawQ && typeof rawQ === 'object' && (rawQ as Record<string, unknown>).kind === 'generic_case_question'
    ? (rawQ as GenericCaseQuestion)
    : null;

  return {
    subject: asString(parsedFields.subject),
    sender: asString(parsedFields.sender),
    receivedAt: typeof parsedFields.receivedAt === 'string' ? parsedFields.receivedAt : null,
    body,
    caseQuestion,
  };
}

/**
 * Extracts the owner-only view of a mail record. When encrypted PHI exists for this record,
 * decrypts it for the authenticated owner inside NamBox while plaintext `body` stays empty
 * and excluded from search, filter, and study telemetry.
 */
export function buildOwnerPatientView(
  record: RecordView,
  decryptedPhi: OwnerPhiPlaintext | null = null,
): OwnerPatientView {
  const fields = record.current.fields;
  const isPhi = decryptedPhi !== null || fields.sensitivity === 'phi' || fields.patient_classified === true;

  const subject = decryptedPhi?.subject || asString(fields.title);
  const body = decryptedPhi !== null ? decryptedPhi.body : record.current.body;
  const sender = decryptedPhi?.sender || asString(fields.sender);
  const receivedAt = decryptedPhi?.receivedAt ?? (asString(fields.received_at) || null);
  const caseQuestion = decryptedPhi?.caseQuestion ?? null;

  return {
    recordId: record.id,
    isPatientClassified: isPhi,
    sensitivity: isPhi ? 'phi' : 'normal',
    telemetryExcluded: isPhi || fields.telemetry_excluded === true,
    externalAiAllowed: false,
    ownerVisible: {
      subject,
      body,
      sender,
      receivedAt,
    },
    caseQuestion,
  };
}

/**
 * Builds an immutable canonical `editRecord` intent for the 1-click red `Patient / Classified`
 * toggle (`V2-01`). Strictly zero AI calls.
 * - Toggle ON: clears plaintext `body` to `''` while the encrypted `fields_enc` / `body_enc`
 *   envelope is stored separately for owner-only decryption.
 * - Toggle OFF: requires `confirmDeclassify: true` and restores plaintext `body` from the
 *   decrypted owner envelope.
 */
export function buildPatientToggleIntent(
  record: RecordView,
  req: PatientToggleRequest,
  decryptedPhi: OwnerPhiPlaintext | null = null,
): {
  intent: Omit<IntentItem, 'record_id' | 'base_version_id'>;
  phiPlaintext: OwnerPhiPlaintext | null;
} {
  if (req.classified) {
    const phiPlaintext: OwnerPhiPlaintext = {
      subject: decryptedPhi?.subject || asString(record.current.fields.title),
      body: decryptedPhi?.body || record.current.body,
      sender: decryptedPhi?.sender || asString(record.current.fields.sender),
      receivedAt: decryptedPhi?.receivedAt ?? (asString(record.current.fields.received_at) || null),
      caseQuestion: decryptedPhi?.caseQuestion ?? null,
    };
    return {
      intent: {
        body: { op: 'replace', text: '' },
      },
      phiPlaintext,
    };
  }

  if (!req.confirmDeclassify) {
    throw new ApiError(
      422,
      'invalid_params',
      'Explicit confirmation is required before removing Patient / Classified protection',
    );
  }

  const restoredBody = decryptedPhi?.body ?? record.current.body;
  return {
    intent: {
      body: { op: 'replace', text: restoredBody },
    },
    phiPlaintext: null,
  };
}

/** Extracts `PatientMailInput` from a canonical `RecordView` + optional owner PHI (owner-only). */
export function recordToPatientMailInput(
  record: RecordView,
  decryptedPhi: OwnerPhiPlaintext | null = null,
): PatientMailInput {
  const view = buildOwnerPatientView(record, decryptedPhi);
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
