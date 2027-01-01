// C5, decode-mismatch owner cards (design §5 step 7).
// When the AI emits a code that is not in the request's codebook, NamBox records a DecodeMismatch
// card for the owner (what was sent, what came back, the unmatched code, and the candidate names
// from the mail). Resolving it validates candidates, runs once (409 on repeat), and NEVER writes
// any real name into audit_events or any lasting code-to-name map.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Sql, TransactionSql } from 'postgres';
import type { DecodeMismatch, DecodeResolution } from '../../../../web/src/api/contract.js';
import { ApiError, checkIdempotencyKey, keyReused } from '../../../../web/src/api/errors.js';
import { changeRecord, createRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';
import type { Keyring } from '../../secrets/keyring.js';

const MISMATCH_KIND = 'decode_mismatch';
const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface SealedBlob {
  key_version: number;
  nonce: string;
  ciphertext: string;
  auth_tag: string;
}

interface MismatchFields {
  title?: string;
  mail_id: string;
  phi?: boolean;
  sent?: string;
  answer?: string;
  unmatched_code: string;
  candidates?: string[];
  sealed?: SealedBlob;
  state: DecodeMismatch['state'];
}

interface MismatchRow {
  record_id: string;
  version_id: string;
  fields: MismatchFields;
}

interface StoredError {
  status: ApiError['status'];
  code: ApiError['code'];
  message: string;
  extra: Record<string, unknown>;
}

interface IdempotencyEnvelope {
  method: string;
  value?: { id: string; state: DecodeMismatch['state'] };
  error?: StoredError;
}

export interface CreateMismatchInput {
  mailId: string;
  sent: string;
  answer: string;
  unmatchedCode: string;
  candidates: readonly string[];
  phi?: boolean;
}

function mismatchAad(tenantId: string, mailId: string, keyVersion: number): Buffer {
  return Buffer.from(`nambox:decode_mismatch:${tenantId}:${mailId}:v${keyVersion}`, 'utf8');
}

export class DecodeMismatchService {
  constructor(private readonly o: { sql: Sql; tenantId: string; keyring?: Keyring }) {}

  /** Records a new open decode-mismatch owner card under RLS. Encrypts when `phi` is true. */
  async recordMismatch(input: CreateMismatchInput): Promise<DecodeMismatch> {
    const candidates = [...new Set(input.candidates.map((c) => c.trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b));
    const phi = input.phi === true;
    let fields: VersionContent['fields'];
    if (phi) {
      if (!this.o.keyring) {
        throw new Error('Keyring is required to store encrypted patient decode mismatches');
      }
      const sealed = this.seal(input.mailId, JSON.stringify({
        sent: input.sent,
        answer: input.answer,
        candidates,
      }));
      fields = {
        title: `Encrypted decode mismatch: ${input.unmatchedCode}`,
        mail_id: input.mailId,
        phi: true,
        unmatched_code: input.unmatchedCode,
        sealed: sealed as unknown as VersionContent['fields'][string],
        state: 'open',
      };
    } else {
      fields = {
        title: `Decode mismatch: ${input.unmatchedCode}`,
        mail_id: input.mailId,
        phi: false,
        sent: input.sent,
        answer: input.answer,
        unmatched_code: input.unmatchedCode,
        candidates,
        state: 'open',
      };
    }
    const content: VersionContent = {
      fields,
      body: '',
      attachments: [],
      trashed: false,
    };
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const { recordId } = await createRecord(tx, this.o.tenantId, {
        kind: MISMATCH_KIND,
        content,
        actor: SYSTEM,
        source: 'system',
        action: 'decode.mismatch',
      });
      return {
        id: recordId,
        mail_id: input.mailId,
        sent: input.sent,
        answer: input.answer,
        unmatched_code: input.unmatchedCode,
        candidates,
        state: 'open',
      };
    });
  }

  /** Lists decode-mismatch cards for this tenant, newest first. */
  async listDecodeMismatches(): Promise<DecodeMismatch[]> {
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const rows = await tx<MismatchRow[]>`
        SELECT r.id AS record_id, v.id AS version_id, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = ${MISMATCH_KIND}
        ORDER BY r.created_at DESC, r.id DESC`;
      return rows.map((row) => this.toContract(row));
    });
  }

  /** Resolves an open decode-mismatch card once (map_to, made_up, or retry_model). */
  async resolveDecodeMismatch(
    id: string,
    resolution: DecodeResolution,
    idempotencyKey: string,
  ): Promise<DecodeMismatch> {
    checkIdempotencyKey(idempotencyKey);
    const outcome = await withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.o.tenantId}:${idempotencyKey}`}, 0))`;
      const [seen] = await tx<{ ok: boolean; response: IdempotencyEnvelope }[]>`
        SELECT ok, response FROM idempotency_keys WHERE key = ${idempotencyKey}`;
      if (seen && seen.response.method !== 'resolveDecodeMismatch') throw keyReused();
      if (seen) {
        if (!seen.ok) return { ok: false as const, error: seen.response.error! };
        const saved = seen.response.value!;
        const reloaded = await this.load(tx, saved.id, false);
        if (!reloaded) throw new ApiError(404, 'not_found', 'Decode mismatch not found');
        return { ok: true as const, value: this.toContract({ ...reloaded, fields: { ...reloaded.fields, state: saved.state } }) };
      }

      try {
        if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'Decode mismatch not found');
        const row = await this.load(tx, id, true);
        if (!row) throw new ApiError(404, 'not_found', 'Decode mismatch not found');
        if (row.fields.state !== 'open') {
          throw new ApiError(409, 'proposal_not_pending', 'This decode mismatch was already resolved');
        }

        const decoded = this.toContract(row);
        const nextState = validateResolution(resolution, decoded.candidates);

        // Notice: neither the updated record nor the audit event stores a code-to-name mapping.
        const updatedFields: MismatchFields = {
          ...row.fields,
          state: nextState,
        };
        await changeRecord(tx, this.o.tenantId, {
          recordId: row.record_id,
          baseVersionId: row.version_id,
          content: {
            fields: updatedFields as unknown as VersionContent['fields'],
            body: '',
            attachments: [],
            trashed: false,
          },
          actor: { id: this.o.tenantId, kind: 'owner' },
          source: 'owner_edit',
          action: 'decode.resolve',
        });

        // Store only { id, state } in idempotency_keys so PHI plaintext never enters idempotency_keys.
        const envelope: IdempotencyEnvelope = {
          method: 'resolveDecodeMismatch',
          value: { id: row.record_id, state: nextState },
        };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, true, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: true as const, value: { ...decoded, state: nextState } };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const extra: Record<string, unknown> = {};
        for (const k of ['facet', 'record_id', 'kind', 'current'] as const) {
          if (error[k] !== undefined) extra[k] = error[k];
        }
        const storedErr: StoredError = { status: error.status, code: error.code, message: error.message, extra };
        const envelope: IdempotencyEnvelope = { method: 'resolveDecodeMismatch', error: storedErr };
        await tx`
          INSERT INTO idempotency_keys (tenant_id, key, ok, response)
          VALUES (${this.o.tenantId}, ${idempotencyKey}, false, ${JSON.stringify(envelope)}::text::jsonb)`;
        return { ok: false as const, error: storedErr };
      }
    });

    if (outcome.ok) return outcome.value;
    throw new ApiError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.extra);
  }

  private async load(tx: TransactionSql, id: string, lock: boolean): Promise<MismatchRow | undefined> {
    if (lock) {
      const [rec] = await tx<{ id: string; current_version_id: string }[]>`
        SELECT id, current_version_id
        FROM records
        WHERE id = ${id} AND kind = ${MISMATCH_KIND}
        FOR NO KEY UPDATE`;
      if (!rec) return undefined;
      const [ver] = await tx<{ id: string; fields: MismatchFields }[]>`
        SELECT id, fields FROM record_versions WHERE id = ${rec.current_version_id}`;
      if (!ver) return undefined;
      return { record_id: rec.id, version_id: ver.id, fields: ver.fields };
    }
    const [row] = await tx<MismatchRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${id} AND r.kind = ${MISMATCH_KIND}`;
    return row;
  }

  private seal(mailId: string, plaintext: string): SealedBlob {
    const version = this.o.keyring!.currentVersion;
    const key = this.o.keyring!.key(version);
    if (!key) throw new Error('Active encryption key is unavailable');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(mismatchAad(this.o.tenantId, mailId, version));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      key_version: version,
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      auth_tag: cipher.getAuthTag().toString('base64'),
    };
  }

  private open(mailId: string, blob: SealedBlob): { sent: string; answer: string; candidates: string[] } {
    if (!this.o.keyring) throw new Error('Keyring is required to open encrypted patient decode mismatches');
    const key = this.o.keyring.key(blob.key_version);
    if (!key) throw new Error('Encryption key version not found');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(blob.nonce, 'base64'), { authTagLength: 16 });
    decipher.setAAD(mismatchAad(this.o.tenantId, mailId, blob.key_version));
    decipher.setAuthTag(Buffer.from(blob.auth_tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(blob.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as { sent: string; answer: string; candidates: string[] };
  }

  private toContract(row: MismatchRow): DecodeMismatch {
    if (row.fields.phi === true && row.fields.sealed) {
      const plain = this.open(row.fields.mail_id, row.fields.sealed);
      return {
        id: row.record_id,
        mail_id: row.fields.mail_id,
        sent: plain.sent,
        answer: plain.answer,
        unmatched_code: row.fields.unmatched_code,
        candidates: [...plain.candidates],
        state: row.fields.state,
      };
    }
    return {
      id: row.record_id,
      mail_id: row.fields.mail_id,
      sent: row.fields.sent ?? '',
      answer: row.fields.answer ?? '',
      unmatched_code: row.fields.unmatched_code,
      candidates: [...(row.fields.candidates ?? [])],
      state: row.fields.state,
    };
  }
}

function validateResolution(resolution: DecodeResolution, candidates: readonly string[]): DecodeMismatch['state'] {
  if (resolution === null || typeof resolution !== 'object' || Array.isArray(resolution)) {
    throw new ApiError(422, 'invalid_params', 'Invalid decode resolution');
  }
  const obj = resolution as unknown as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    throw new ApiError(422, 'invalid_params', 'Provide exactly one decode resolution option');
  }
  const [key] = keys;
  if (key === 'map_to') {
    if (typeof obj.map_to !== 'string' || !candidates.includes(obj.map_to)) {
      throw new ApiError(422, 'invalid_params', 'Choose a name from this mail');
    }
    return 'mapped';
  }
  if (key === 'made_up') {
    if (obj.made_up !== true) throw new ApiError(422, 'invalid_params', 'Invalid decode resolution');
    return 'made_up';
  }
  if (key === 'retry_model') {
    if (typeof obj.retry_model !== 'string' || obj.retry_model.trim() === '') {
      throw new ApiError(422, 'invalid_params', 'Invalid decode resolution');
    }
    return 'retried';
  }
  throw new ApiError(422, 'invalid_params', 'Invalid decode resolution');
}
