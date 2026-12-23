// GB4 (V2-01): HTTP routes for 1-click Patient / Classified toggle and anonymous Codebook
// generic case question builder. Mounted under `/api/v1` via `mountPatientRoutes(api, deps)`.
// Strictly ZERO external AI calls occur on toggle or approval.
// Fails closed (503) whenever persistent Postgres+Keyring storage or Presidio deidentifier is absent.

import type { Context, Hono } from 'hono';
import type { Sql } from 'postgres';
import { ApiError } from '../../../../web/src/api/errors.js';
import type { Keyring } from '../../secrets/index.js';
import { buildPatientCaseQuestion } from './patient.js';
import {
  ownerViewToPatientMailInput,
  readOwnerPatientViewInDb,
  togglePatientInDb,
} from './toggle.js';
import { NO_AI_HELP_REASON, type Deidentifier } from './types.js';

export interface PatientRouteDeps {
  sql?: Sql;
  tenantId?: string;
  keyring?: Keyring;
  deidentifier?: Deidentifier;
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
  api.get('/patient/:recordId/view', async (c) => {
    if (!deps.sql || !deps.tenantId || !deps.keyring) {
      return c.json(
        { code: 'service_unavailable', message: 'Encrypted patient storage is not configured' },
        503,
      );
    }
    const recordId = c.req.param('recordId');
    const view = await readOwnerPatientViewInDb(deps.sql, deps.tenantId, deps.keyring, recordId);
    return c.json(view);
  });

  api.post('/patient/:recordId/toggle', async (c) => {
    if (!deps.sql || !deps.tenantId || !deps.keyring) {
      return c.json(
        { code: 'service_unavailable', message: 'Encrypted patient storage is not configured' },
        503,
      );
    }
    const recordId = c.req.param('recordId');
    const parsed = await readJsonObject(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (typeof body.classified !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'classified must be a boolean');
    }
    const confirmDeclassify = body.confirm_declassify === true;
    const result = await togglePatientInDb(deps.sql, deps.tenantId, deps.keyring, recordId, {
      classified: body.classified,
      confirmDeclassify,
    });
    deps.onRecordChanged?.(recordId);
    return c.json(result);
  });

  api.post('/patient/:recordId/case-question', async (c) => {
    // Critical #2: Fail closed when Presidio deidentifier is absent — never bypass Presidio.
    if (!deps.deidentifier) {
      return c.json(
        {
          ok: false,
          reason: NO_AI_HELP_REASON,
          causes: ['presidio_error'],
        },
        503,
      );
    }
    if (!deps.sql || !deps.tenantId || !deps.keyring) {
      return c.json(
        {
          ok: false,
          reason: NO_AI_HELP_REASON,
          causes: ['presidio_error'],
        },
        503,
      );
    }
    const recordId = c.req.param('recordId');
    const view = await readOwnerPatientViewInDb(deps.sql, deps.tenantId, deps.keyring, recordId);
    const mailInput = ownerViewToPatientMailInput(view);
    const result = await buildPatientCaseQuestion(mailInput, {
      deidentifier: deps.deidentifier,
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
