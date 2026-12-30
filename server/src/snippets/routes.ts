// V2-28a: HTTP routes for Multi-Line Snippets under `/api/v1/snippets`.
// All routes inherit the API router's fail-closed session auth middleware (401 without session).
// Routes:
//   GET    /api/v1/snippets
//   POST   /api/v1/snippets
//   PATCH  /api/v1/snippets/:id
//   DELETE /api/v1/snippets/:id
//   POST   /api/v1/snippets/reorder
import type { Context, Hono } from 'hono';
import { RecordConflict } from '../db/records.js';
import {
  SnippetConflictError,
  SnippetNotFoundError,
  SnippetService,
  SnippetValidationError,
} from './service.js';

export interface SnippetsRouteDeps {
  snippets?: SnippetService;
  onRecordChanged?: (recordId?: string) => void;
}

function notBuilt(c: Context) {
  return c.json({ code: 'not_built', message: 'Snippets service is not configured' }, 501);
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

function handleSnippetError(c: Context, err: unknown) {
  if (err instanceof SnippetNotFoundError) {
    return c.json({ code: err.code, message: err.message }, 404);
  }
  if (err instanceof SnippetConflictError || err instanceof RecordConflict) {
    return c.json({ code: 'conflict', message: err.message }, 409);
  }
  if (err instanceof SnippetValidationError) {
    return c.json({ code: err.code, message: err.message }, 422);
  }
  throw err;
}

export function mountSnippetsRoutes(api: Hono, deps: SnippetsRouteDeps): void {
  api.get('/snippets', async (c) => {
    if (!deps.snippets) return notBuilt(c);
    try {
      const workspace = c.req.query('workspace');
      const q = c.req.query('q');
      const rawLimit = c.req.query('limit');
      const parsedLimit = rawLimit !== undefined && rawLimit.trim() !== '' ? Number(rawLimit) : undefined;
      const rawOffset = c.req.query('offset');
      const parsedOffset = rawOffset !== undefined && rawOffset.trim() !== '' ? Number(rawOffset) : undefined;
      const page = await deps.snippets.listPage({
        ...(workspace !== undefined ? { workspace } : {}),
        ...(q !== undefined ? { q } : {}),
        ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
        ...(parsedOffset !== undefined && Number.isFinite(parsedOffset) ? { offset: parsedOffset } : {}),
      });
      return c.json(page);
    } catch (err) {
      return handleSnippetError(c, err);
    }
  });

  api.post('/snippets', async (c) => {
    if (!deps.snippets) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    const idempotencyKey = c.req.header('idempotency-key')?.trim() || null;
    try {
      const { snippet, created } = await deps.snippets.create({
        title: typeof body.title === 'string' ? body.title : '',
        ...(body.body !== undefined ? { body: body.body as string } : {}),
        ...(body.lines !== undefined ? { lines: body.lines as string[] } : {}),
        ...(body.workspace !== undefined ? { workspace: body.workspace as string | null } : {}),
        ...(body.order_index !== undefined ? { order_index: body.order_index as number } : {}),
        ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity as string } : {}),
        ...(body.media_ref !== undefined ? { media_ref: body.media_ref as string | null } : {}),
        ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
        idempotency_key: idempotencyKey,
      });
      if (created) {
        deps.onRecordChanged?.(snippet.id);
      }
      return c.json({ snippet }, created ? 201 : 200);
    } catch (err) {
      return handleSnippetError(c, err);
    }
  });

  api.post('/snippets/reorder', async (c) => {
    if (!deps.snippets) return notBuilt(c);
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    const rawIds = body.ids !== undefined ? body.ids : body.ordered_ids;
    try {
      const snippets = await deps.snippets.reorder(rawIds as string[]);
      deps.onRecordChanged?.();
      return c.json({ snippets, total_count: snippets.length, has_more: false, next_offset: null });
    } catch (err) {
      return handleSnippetError(c, err);
    }
  });

  api.patch('/snippets/:id', async (c) => {
    if (!deps.snippets) return notBuilt(c);
    const id = c.req.param('id');
    const body = await readJsonObj(c);
    if (!body) {
      return c.json({ code: 'invalid_json', message: 'Request body must be a valid JSON object' }, 400);
    }
    try {
      const snippet = await deps.snippets.update(id, {
        ...(body.title !== undefined ? { title: body.title as string } : {}),
        ...(body.body !== undefined ? { body: body.body as string } : {}),
        ...(body.lines !== undefined ? { lines: body.lines as string[] } : {}),
        ...(body.workspace !== undefined ? { workspace: body.workspace as string | null } : {}),
        ...(body.order_index !== undefined ? { order_index: body.order_index as number } : {}),
        ...(body.sensitivity !== undefined ? { sensitivity: body.sensitivity as string } : {}),
        ...(body.media_ref !== undefined ? { media_ref: body.media_ref as string | null } : {}),
        ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
      });
      deps.onRecordChanged?.(snippet.id);
      return c.json({ snippet });
    } catch (err) {
      return handleSnippetError(c, err);
    }
  });

  api.delete('/snippets/:id', async (c) => {
    if (!deps.snippets) return notBuilt(c);
    const id = c.req.param('id');
    try {
      const result = await deps.snippets.delete(id);
      deps.onRecordChanged?.(result.id);
      return c.json(result);
    } catch (err) {
      return handleSnippetError(c, err);
    }
  });
}
