// R3-16 (#11, D8, C7): HTTP routes for Person Context Cards (Layer B) and
// Manual Topic Context Cards (Layer C):
//   GET    /api/v1/context-cards/people
//   POST   /api/v1/context-cards/people
//   DELETE /api/v1/context-cards/people/:id
//   GET    /api/v1/context-cards/topics
//   POST   /api/v1/context-cards/topics
//   DELETE /api/v1/context-cards/topics/:id
import type { Context, Hono } from 'hono';
import { ContextCardPiiBlockedError, ContextCardValidationError } from './cards.js';
import type { RollingContextService } from './rollingContext.js';

export interface RollingContextRouteDeps {
  rollingContext?: Pick<
    RollingContextService,
    'listPeople' | 'savePerson' | 'deletePerson' | 'listTopics' | 'saveTopic' | 'deleteTopic'
  >;
  tenantId?: string;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'This part of NamBox is not built yet' }, 501);
}

class InvalidJsonBodyError extends Error {
  readonly status = 400 as const;
  readonly code = 'invalid_json' as const;
  constructor() {
    super('Request body must be valid JSON');
    this.name = 'InvalidJsonBodyError';
  }
}

async function parseJsonObject(c: Context): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new InvalidJsonBodyError();
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContextCardValidationError('invalid_params', 'Request body must be a JSON object');
  }
  return raw as Record<string, unknown>;
}

function handleCardError(c: Context, err: unknown) {
  if (err instanceof InvalidJsonBodyError) {
    return c.json({ code: err.code, message: err.message }, 400);
  }
  if (err instanceof ContextCardPiiBlockedError) {
    return c.json({ code: err.code, message: err.message, hits: err.hits }, 422);
  }
  if (err instanceof ContextCardValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountRollingContextRoutes(api: Hono, deps: RollingContextRouteDeps): void {
  const actor = deps.tenantId
    ? { id: deps.tenantId, kind: 'owner' as const }
    : { id: null, kind: 'system' as const };

  // --- Layer B: Person Context Cards ---

  api.get('/context-cards/people', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const people = await deps.rollingContext.listPeople();
    return c.json({ people });
  });

  api.post('/context-cards/people', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const saved = await deps.rollingContext.savePerson({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        display_label: typeof body.display_label === 'string' ? body.display_label : '',
        email_addresses: Array.isArray(body.email_addresses)
          ? body.email_addresses.filter((x): x is string => typeof x === 'string')
          : [],
        ...(typeof body.role === 'string' ? { role: body.role } : {}),
        ...(Array.isArray(body.projects)
          ? { projects: body.projects.filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(typeof body.reply_tone === 'string' ? { reply_tone: body.reply_tone } : {}),
        ...(body.is_patient === true ? { is_patient: true } : {}),
        ...(typeof body.sensitivity === 'string' ? { sensitivity: body.sensitivity } : {}),
        actor,
      });
      return c.json(saved, body.id ? 200 : 201);
    } catch (err) {
      return handleCardError(c, err);
    }
  });

  api.delete('/context-cards/people/:id', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const id = c.req.param('id');
    const deleted = await deps.rollingContext.deletePerson(id, actor);
    if (!deleted) {
      return c.json({ code: 'not_found', message: 'Person context card not found' }, 404);
    }
    return c.json({ ok: true, id });
  });

  // --- Layer C: Manual Topic Context Cards ---

  api.get('/context-cards/topics', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const includeArchived = c.req.query('include_archived') === 'true';
    const topics = await deps.rollingContext.listTopics({ includeArchived });
    return c.json({ topics });
  });

  api.post('/context-cards/topics', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    try {
      const body = await parseJsonObject(c);
      const saved = await deps.rollingContext.saveTopic({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        title: typeof body.title === 'string' ? body.title : '',
        summary: typeof body.summary === 'string' ? body.summary : '',
        ...(Array.isArray(body.keywords)
          ? { keywords: body.keywords.filter((x): x is string => typeof x === 'string') }
          : {}),
        actor,
      });
      return c.json(saved, body.id ? 200 : 201);
    } catch (err) {
      return handleCardError(c, err);
    }
  });

  api.delete('/context-cards/topics/:id', async (c) => {
    if (!deps.rollingContext) return notBuilt(c);
    const id = c.req.param('id');
    const deleted = await deps.rollingContext.deleteTopic(id, actor);
    if (!deleted) {
      return c.json({ code: 'not_found', message: 'Topic context card not found' }, 404);
    }
    return c.json({ ok: true, id });
  });
}
