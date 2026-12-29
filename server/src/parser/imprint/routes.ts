// W2-D2 / W2-D5: HTTP routes for Imprint PDF Recipe Engine and Accounting Connectors.
// Mounted behind `/api/v1` auth middleware (unauthenticated requests receive 401):
//   GET  /api/v1/finance/imprint/recipes
//   POST /api/v1/finance/imprint/compile
//   POST /api/v1/finance/imprint/parse
//   POST /api/v1/finance/imprint/recipes/:id/demote
//   POST /api/v1/finance/imprint/recipes/:id/override
//   GET  /api/v1/accounting/connectors
import type { Context, Hono } from 'hono';
import type { NamBoxApi } from '../../../../web/src/api/contract.js';
import {
  listAccountingConnectors,
  type AccountingConnectorRegistry,
} from '../../accounting/index.js';
import type { ParsedInvoice } from '../../accounting/types.js';
import { PhiLocalOnlyError } from '../../ai/live/liveIntelligence.js';
import { RecordConflict } from '../../db/records.js';
import {
  ImprintLeakBlockedError,
  ImprintLinkerError,
  ImprintNotFoundError,
  ImprintRecipeService,
  ImprintValidationError,
} from './service.js';

export interface ImprintAndAccountingRouteDeps {
  imprint?: ImprintRecipeService;
  accountingRegistry?: AccountingConnectorRegistry;
  records?: Pick<NamBoxApi, 'getRecord'>;
  onRecordChanged?: (recordId?: string) => void;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'Imprint recipe service is not configured' }, 501);
}

async function readJsonObj(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await c.req.json();
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function handleImprintError(c: Context, err: unknown) {
  if (err instanceof PhiLocalOnlyError) {
    return c.json({ code: err.code, message: err.message }, 403);
  }
  if (err instanceof ImprintNotFoundError) {
    return c.json({ code: err.code, message: err.message }, 404);
  }
  if (err instanceof RecordConflict) {
    return c.json({ code: 'conflict', message: err.message }, 409);
  }
  if (err instanceof ImprintLeakBlockedError) {
    return c.json({ code: err.code, message: err.message, hits: err.hits }, 422);
  }
  if (err instanceof ImprintLinkerError) {
    return c.json({ code: err.code, message: err.message, failures: err.failures }, 422);
  }
  if (err instanceof ImprintValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountImprintAndAccountingRoutes(
  api: Hono,
  deps: ImprintAndAccountingRouteDeps = {},
): void {
  api.get('/accounting/connectors', (c) => {
    const connectors = deps.accountingRegistry
      ? deps.accountingRegistry.list()
      : listAccountingConnectors();
    return c.json({ connectors });
  });

  api.get('/finance/imprint/recipes', async (c) => {
    if (!deps.imprint) return notBuilt(c);
    try {
      const recipes = await deps.imprint.listRecipes();
      return c.json({ recipes });
    } catch (err) {
      return handleImprintError(c, err);
    }
  });

  api.post('/finance/imprint/compile', async (c) => {
    if (!deps.imprint) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const pdfPages = Array.isArray(body.pdf_pages_text)
        ? body.pdf_pages_text.filter((p): p is string => typeof p === 'string')
        : [];
      const redactedPages = Array.isArray(body.redacted_pages_text)
        ? body.redacted_pages_text.filter((p): p is string => typeof p === 'string')
        : undefined;
      const PROTECTED_SENS = new Set(['vault', 'patient', 'classified', 'phi']);
      const callerSensitivity = typeof body.sensitivity === 'string' ? body.sensitivity.trim() : undefined;
      let derivedSensitivity = callerSensitivity;
      let derivedPhiFlag =
        body.is_patient_or_classified === true
        || Boolean(callerSensitivity && PROTECTED_SENS.has(callerSensitivity.toLowerCase()));
      let derivedRecordFields =
        body.record_fields && typeof body.record_fields === 'object' && !Array.isArray(body.record_fields)
          ? (body.record_fields as Record<string, unknown>)
          : undefined;
      if (typeof body.record_id === 'string' && body.record_id.trim()) {
        if (!deps.records) {
          return c.json({ code: 'not_built', message: 'Record store is not configured for record_id lookup' }, 501);
        }
        const storedRec = await deps.records.getRecord(body.record_id.trim());
        if (!storedRec) {
          throw new ImprintNotFoundError(`Source record not found: ${body.record_id.trim()}`);
        }
        const storedFields = (storedRec.current?.fields ?? {}) as Record<string, unknown>;
        derivedRecordFields = { ...derivedRecordFields, ...storedFields };
        if (storedRec.has_encrypted_fields) {
          derivedPhiFlag = true;
        }
        const recSens =
          (typeof storedRec.sensitivity === 'string' && storedRec.sensitivity.trim()
            ? storedRec.sensitivity.trim()
            : undefined)
          ?? (typeof storedFields.sensitivity === 'string' && storedFields.sensitivity.trim()
            ? storedFields.sensitivity.trim()
            : undefined);
        if (recSens) {
          if (PROTECTED_SENS.has(recSens.toLowerCase())) {
            derivedPhiFlag = true;
            derivedSensitivity = recSens;
          } else if (!derivedSensitivity) {
            derivedSensitivity = recSens;
          }
        }
      }

      const result = await deps.imprint.compileFromPdf({
        pdf_pages_text: pdfPages,
        ...(redactedPages ? { redacted_pages_text: redactedPages } : {}),
        ...(body.candidate_recipe !== undefined ? { candidate_recipe: body.candidate_recipe } : {}),
        ...(body.llm_transcription !== undefined
          ? { llm_transcription: body.llm_transcription as ParsedInvoice }
          : {}),
        ...(typeof body.vendor_hint === 'string' ? { vendor_hint: body.vendor_hint } : {}),
        ...(derivedPhiFlag ? { is_patient_or_classified: true } : {}),
        ...(derivedSensitivity !== undefined ? { sensitivity: derivedSensitivity } : {}),
        ...(derivedRecordFields !== undefined ? { record_fields: derivedRecordFields } : {}),
        ...(Array.isArray(body.known_names)
          ? { known_names: body.known_names.filter((v): v is string => typeof v === 'string') }
          : {}),
        ...(Array.isArray(body.known_addresses)
          ? { known_addresses: body.known_addresses.filter((v): v is string => typeof v === 'string') }
          : {}),
      });
      deps.onRecordChanged?.(result.recipe.id);
      return c.json(result, 200);
    } catch (err) {
      return handleImprintError(c, err);
    }
  });

  api.post('/finance/imprint/parse', async (c) => {
    if (!deps.imprint) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const pdfPages = Array.isArray(body.pdf_pages_text)
        ? body.pdf_pages_text.filter((p): p is string => typeof p === 'string')
        : [];
      const result = await deps.imprint.parsePdf(pdfPages);
      return c.json(result, 200);
    } catch (err) {
      return handleImprintError(c, err);
    }
  });

  api.post('/finance/imprint/recipes/:id/demote', async (c) => {
    if (!deps.imprint) return notBuilt(c);
    const id = c.req.param('id');
    let reason = 'owner_demoted';
    const rawText = await c.req.text();
    if (rawText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
        }
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.reason === 'string' && obj.reason.trim()) {
          reason = obj.reason.trim();
        }
      } catch {
        return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
      }
    }
    try {
      const recipe = await deps.imprint.demoteRecipe(id, reason);
      deps.onRecordChanged?.(id);
      return c.json({ recipe }, 200);
    } catch (err) {
      return handleImprintError(c, err);
    }
  });

  api.post('/finance/imprint/recipes/:id/override', async (c) => {
    if (!deps.imprint) return notBuilt(c);
    const id = c.req.param('id');
    let reason: string | undefined;
    const rawText = await c.req.text();
    if (rawText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
        }
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.reason === 'string') reason = obj.reason;
      } catch {
        return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
      }
    }
    try {
      const result = await deps.imprint.recordOverride(id, { ...(reason ? { reason } : {}) });
      deps.onRecordChanged?.(id);
      return c.json(result, 200);
    } catch (err) {
      return handleImprintError(c, err);
    }
  });
}
