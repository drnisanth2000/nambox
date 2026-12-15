// C5, decode-mismatch owner cards (design §5 step 7).
// When the AI emits a code that is not in the request's codebook, NamBox records a DecodeMismatch
// card for the owner (what was sent, what came back, the unmatched code, and the candidate names
// from the mail). Resolving it validates candidates, runs once (409 on repeat), and NEVER writes
// any real name into audit_events or any lasting code-to-name map.
import type { Sql, TransactionSql } from 'postgres';
import type { DecodeMismatch, DecodeResolution } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import { changeRecord, createRecord, type VersionContent } from '../../db/records.js';
import { withTenant } from '../../db/tenant.js';

const MISMATCH_KIND = 'decode_mismatch';
const SYSTEM = { id: null, kind: 'system' } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface MismatchRow {
  record_id: string;
  version_id: string;
  fields: {
    mail_id: string;
    sent: string;
    answer: string;
    unmatched_code: string;
    candidates: string[];
    state: DecodeMismatch['state'];
  };
}

export interface CreateMismatchInput {
  mailId: string;
  sent: string;
  answer: string;
  unmatchedCode: string;
  candidates: readonly string[];
}

export class DecodeMismatchService {
  constructor(private readonly o: { sql: Sql; tenantId: string }) {}

  /** Records a new open decode-mismatch owner card under RLS. */
  async recordMismatch(input: CreateMismatchInput): Promise<DecodeMismatch> {
    const candidates = [...new Set(input.candidates.map((c) => c.trim()).filter(Boolean))];
    const content: VersionContent = {
      fields: {
        title: `Decode mismatch: ${input.unmatchedCode}`,
        mail_id: input.mailId,
        sent: input.sent,
        answer: input.answer,
        unmatched_code: input.unmatchedCode,
        candidates,
        state: 'open',
      },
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
      return rows.map(toContract);
    });
  }

  /** Resolves an open decode-mismatch card once (map_to, made_up, or retry_model). */
  async resolveDecodeMismatch(
    id: string,
    resolution: DecodeResolution,
    _idempotencyKey: string,
  ): Promise<DecodeMismatch> {
    if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'Decode mismatch not found');
    return withTenant(this.o.sql, this.o.tenantId, async (tx) => {
      const row = await this.load(tx, id);
      if (!row) throw new ApiError(404, 'not_found', 'Decode mismatch not found');
      if (row.fields.state !== 'open') {
        throw new ApiError(409, 'proposal_not_pending', 'This decode mismatch was already resolved');
      }

      let nextState: DecodeMismatch['state'];
      if ('map_to' in resolution) {
        if (typeof resolution.map_to !== 'string' || !row.fields.candidates.includes(resolution.map_to)) {
          throw new ApiError(422, 'invalid_params', 'Choose a name from this mail');
        }
        nextState = 'mapped';
      } else if ('made_up' in resolution && resolution.made_up === true) {
        nextState = 'made_up';
      } else if ('retry_model' in resolution && typeof resolution.retry_model === 'string' && resolution.retry_model.trim() !== '') {
        nextState = 'retried';
      } else {
        throw new ApiError(422, 'invalid_params', 'Invalid decode resolution');
      }

      // Notice: neither the updated record nor the audit event stores a code-to-name mapping.
      const updatedFields = {
        ...row.fields,
        state: nextState,
      };
      await changeRecord(tx, this.o.tenantId, {
        recordId: row.record_id,
        baseVersionId: row.version_id,
        content: {
          fields: updatedFields,
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: { id: this.o.tenantId, kind: 'owner' },
        source: 'owner_edit',
        action: 'decode.resolve',
      });
      return toContract({ ...row, fields: updatedFields });
    });
  }

  private async load(tx: TransactionSql, id: string): Promise<MismatchRow | undefined> {
    const [row] = await tx<MismatchRow[]>`
      SELECT r.id AS record_id, v.id AS version_id, v.fields
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${id} AND r.kind = ${MISMATCH_KIND}
      FOR UPDATE OF r`;
    return row;
  }
}

function toContract(row: MismatchRow): DecodeMismatch {
  return {
    id: row.record_id,
    mail_id: row.fields.mail_id,
    sent: row.fields.sent,
    answer: row.fields.answer,
    unmatched_code: row.fields.unmatched_code,
    candidates: [...row.fields.candidates],
    state: row.fields.state,
  };
}
