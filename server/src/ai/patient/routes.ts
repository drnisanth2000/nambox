// GB4 (V2-01): HTTP routes for 1-click Patient / Classified toggle and anonymous Codebook
// generic case question builder. Mounted under `/api/v1` via `mountPatientRoutes(api, deps)`.
// Strictly ZERO external AI calls occur on toggle or approval.

import { randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { NamBoxApi } from '../../../../web/src/api/contract.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import { buildPatientCaseQuestion } from './patient.js';
import {
  buildOwnerPatientView,
  buildPatientToggleIntent,
  decryptPhiEnvelope,
  encryptPhiEnvelope,
  InMemoryPhiEnvelopeStore,
  recordToPatientMailInput,
  type PhiEnvelopeStore,
} from './toggle.js';
import type { Deidentifier } from './types.js';

export interface PatientRouteDeps {
  records?: Pick<NamBoxApi, 'getRecord' | 'editRecord'>;
  deidentifier?: Deidentifier;
  /** Optional persistent store for AES-256-GCM `fields_enc`/`body_enc` envelopes. */
  phiStore?: PhiEnvelopeStore;
  /** Optional 32-byte AES-256-GCM key for PHI envelope encryption (defaults to ephemeral per-router key in tests). */
  phiKey?: Buffer;
  onRecordChanged?: (recordId: string) => void;
}

async function readJsonObject(
  c: Context,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return {
      ok: false,
      response: c.json({ code: 'invalid_json', message: 'Request body must be valid JSON' }, 400),
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Request body must be a JSON object');
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

/**
 * Mounts GB4 Patient / Codebook endpoints under `/api/v1`:
 * - GET  `/patient/:recordId/view` — owner-visible decrypted patient view (never sent to external AI)
 * - POST `/patient/:recordId/toggle` — 1-click red `Patient / Classified` toggle (zero AI calls)
 * - POST `/patient/:recordId/case-question` — builds anonymous Codebook generic case question (fail-closed)
 */
export function mountPatientRoutes(api: Hono, deps: PatientRouteDeps = {}): void {
  const phiStore = deps.phiStore ?? new InMemoryPhiEnvelopeStore();
  const phiKey = deps.phiKey ?? randomBytes(32);

  api.get('/patient/:recordId/view', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Record store is not configured' }, 501);
    }
    const recordId = c.req.param('recordId');
    const record = await deps.records.getRecord(recordId);
    const enc = await phiStore.get(recordId);
    const decrypted = enc ? decryptPhiEnvelope(enc, phiKey) : null;
    return c.json(buildOwnerPatientView(record, decrypted));
  });

  api.post('/patient/:recordId/toggle', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Record store is not configured' }, 501);
    }
    const recordId = c.req.param('recordId');
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (typeof body.classified !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'classified must be a boolean');
    }
    const confirmDeclassify = body.confirm_declassify === true;
    const idempotencyKey = c.req.header('idempotency-key') ?? '';
    const record = await deps.records.getRecord(recordId);
    const existingEnc = await phiStore.get(recordId);
    const existingDecrypted = existingEnc ? decryptPhiEnvelope(existingEnc, phiKey) : null;

    const { intent, phiPlaintext } = buildPatientToggleIntent(
      record,
      { classified: body.classified, confirmDeclassify },
      existingDecrypted,
    );

    const needsRecordEdit = intent.body !== undefined && intent.body.text !== record.current.body;
    const version = needsRecordEdit
      ? await deps.records.editRecord(
          record.id,
          record.current.id,
          record.current.content_hash,
          intent,
          idempotencyKey,
        )
      : record.current;

    if (phiPlaintext) {
      await phiStore.set(record.id, encryptPhiEnvelope(phiPlaintext, phiKey));
    } else {
      await phiStore.delete(record.id);
    }

    deps.onRecordChanged?.(record.id);
    const updatedView = buildOwnerPatientView(
      { id: record.id, kind: record.kind, current: version },
      phiPlaintext,
    );
    return c.json({ version, view: updatedView });
  });

  api.post('/patient/:recordId/case-question', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Record store is not configured' }, 501);
    }
    const recordId = c.req.param('recordId');
    const record = await deps.records.getRecord(recordId);
    const enc = await phiStore.get(recordId);
    const decrypted = enc ? decryptPhiEnvelope(enc, phiKey) : null;
    const mailInput = recordToPatientMailInput(record, decrypted);
    const result = await buildPatientCaseQuestion(mailInput, {
      ...(deps.deidentifier ? { deidentifier: deps.deidentifier } : {}),
    });
    if (!result.ok) {
      return c.json({
        ok: false,
        reason: result.reason,
        causes: result.causes,
        ...(result.leakHits ? { leak_hits: result.leakHits } : {}),
      });
    }
    return c.json({
      ok: true,
      sensitivity: result.sensitivity,
      question: result.question,
    });
  });
}
