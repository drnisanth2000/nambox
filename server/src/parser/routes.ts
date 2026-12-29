// R3-22 (D19): HTTP routes for Self-Improving TypeScript Template Parser.
// Routes:
//   GET    /api/v1/parser/templates
//   POST   /api/v1/parser/templates/learn
//   POST   /api/v1/parser/templates/:id/override
//   DELETE /api/v1/parser/templates/:id
import type { Context, Hono } from 'hono';
import { PhiLocalOnlyError } from '../ai/live/liveIntelligence.js';
import { RecordConflict } from '../db/records.js';
import {
  TemplateLeakBlockedError,
  TemplateNotFoundError,
  TemplateParserService,
  TemplateValidationError,
  type TemplateDisposition,
} from './templateParser.js';

export interface ParserTemplateRouteDeps {
  templateParser?: TemplateParserService;
  onRecordChanged?: (recordId?: string) => void;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'Template parser service is not configured' }, 501);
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

function handleParserError(c: Context, err: unknown) {
  if (err instanceof PhiLocalOnlyError) {
    return c.json({ code: err.code, message: err.message }, 403);
  }
  if (err instanceof TemplateNotFoundError) {
    return c.json({ code: err.code, message: err.message }, 404);
  }
  if (err instanceof RecordConflict) {
    return c.json({ code: 'conflict', message: err.message }, 409);
  }
  if (err instanceof TemplateLeakBlockedError) {
    return c.json({ code: err.code, message: err.message, hits: err.hits }, 422);
  }
  if (err instanceof TemplateValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountParserTemplateRoutes(api: Hono, deps: ParserTemplateRouteDeps): void {
  api.get('/parser/templates', async (c) => {
    if (!deps.templateParser) return notBuilt(c);
    try {
      const templates = await deps.templateParser.listTemplates();
      return c.json({ templates });
    } catch (err) {
      return handleParserError(c, err);
    }
  });

  api.post('/parser/templates/learn', async (c) => {
    if (!deps.templateParser) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const result = await deps.templateParser.learnFromApprovedExample({
        record_id: typeof body.record_id === 'string' ? body.record_id : '',
        workspace: typeof body.workspace === 'string' ? body.workspace : null,
        workspaces: Array.isArray(body.workspaces)
          ? body.workspaces.filter((v): v is string => typeof v === 'string')
          : null,
        tags: Array.isArray(body.tags)
          ? body.tags.filter((v): v is string => typeof v === 'string')
          : null,
        disposition: (typeof body.disposition === 'string' ? body.disposition : '') as TemplateDisposition,
        filing_folder: typeof body.filing_folder === 'string' ? body.filing_folder : null,
        known_names: Array.isArray(body.known_names)
          ? body.known_names.filter((v): v is string => typeof v === 'string')
          : null,
      });
      deps.onRecordChanged?.(result.template.id);
      return c.json(result, 200);
    } catch (err) {
      return handleParserError(c, err);
    }
  });

  api.post('/parser/templates/:id/override', async (c) => {
    if (!deps.templateParser) return notBuilt(c);
    const id = c.req.param('id');
    const rawText = await c.req.text();
    let body: Record<string, unknown> = {};
    if (rawText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
      }
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || null;
    try {
      const result = await deps.templateParser.recordTemplateOverride(id, {
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(typeof body.extraction_mismatch === 'boolean'
          ? { extraction_mismatch: body.extraction_mismatch }
          : {}),
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      });
      deps.onRecordChanged?.(id);
      return c.json(result);
    } catch (err) {
      return handleParserError(c, err);
    }
  });

  api.delete('/parser/templates/:id', async (c) => {
    if (!deps.templateParser) return notBuilt(c);
    const id = c.req.param('id');
    try {
      const result = await deps.templateParser.deleteTemplate(id);
      deps.onRecordChanged?.(id);
      return c.json(result);
    } catch (err) {
      return handleParserError(c, err);
    }
  });
}
