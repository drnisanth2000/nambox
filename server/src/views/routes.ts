// GB9 HTTP routes mounted under `/api/v1/views/*`:
//   GET /api/v1/views/lifemap
//   GET /api/v1/views/lifemap/history
//   GET /api/v1/views/outbox
// Owner auth (401 fail-closed) and Server-Timing are enforced by createApiRouter middleware.
import type { Hono } from 'hono';
import { ApiError } from '../../../web/src/api/errors.js';
import type { ViewsService } from './service.js';
import type { OutboxTab } from './types.js';

export interface ViewsRouteDeps {
  service?: Pick<ViewsService, 'getLifeMap' | 'getLifeMapHistory' | 'getOutbox'>
    & Partial<Pick<ViewsService, 'getSnoozed' | 'getBulkCleanup'>>;
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ApiError(422, 'invalid_params', `${name} must be a positive integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ApiError(422, 'invalid_params', `${name} must be a positive integer`);
  }
  return n;
}

export function mountViewsRoutes(api: Hono, deps: ViewsRouteDeps = {}): void {
  const requireService = () => {
    if (!deps.service) return null;
    return deps.service;
  };

  api.get('/views/lifemap', async (c) => {
    const svc = requireService();
    if (!svc) {
      return c.json({ code: 'not_built', message: 'LifeMap views are not configured on this server' }, 501);
    }
    const workspace = c.req.query('workspace');
    const limit = parseOptionalInt(c.req.query('limit'), 'limit');
    const moneyCursor = c.req.query('money_cursor');
    const needsNoteCursor = c.req.query('needs_note_cursor');
    const subsCursor = c.req.query('subscriptions_cursor');
    const loopsCursor = c.req.query('open_loops_cursor');
    const dealsCursor = c.req.query('deals_cursor');
    const data = await svc.getLifeMap({
      ...(workspace ? { workspace } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(moneyCursor ? { money_cursor: moneyCursor } : {}),
      ...(needsNoteCursor ? { needs_note_cursor: needsNoteCursor } : {}),
      ...(subsCursor ? { subscriptions_cursor: subsCursor } : {}),
      ...(loopsCursor ? { open_loops_cursor: loopsCursor } : {}),
      ...(dealsCursor ? { deals_cursor: dealsCursor } : {}),
    });
    return c.json(data);
  });

  api.get('/views/lifemap/history', async (c) => {
    const svc = requireService();
    if (!svc) {
      return c.json({ code: 'not_built', message: 'LifeMap history view is not configured on this server' }, 501);
    }
    const workspace = c.req.query('workspace');
    const q = c.req.query('q');
    const limit = parseOptionalInt(c.req.query('limit'), 'limit');
    const cursor = c.req.query('cursor');
    const data = await svc.getLifeMapHistory({
      ...(workspace ? { workspace } : {}),
      ...(q ? { q } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return c.json(data);
  });

  api.get('/views/outbox', async (c) => {
    const svc = requireService();
    if (!svc) {
      return c.json({ code: 'not_built', message: 'Outbox ledger view is not configured on this server' }, 501);
    }
    const rawTab = c.req.query('tab');
    const tab = (rawTab || 'all') as OutboxTab | 'all';
    const limit = parseOptionalInt(c.req.query('limit'), 'limit');
    const cursor = c.req.query('cursor');
    const data = await svc.getOutbox({
      tab,
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
    return c.json(data);
  });

  api.get('/views/snoozed', async (c) => {
    const svc = requireService();
    if (!svc || typeof svc.getSnoozed !== 'function') {
      return c.json({ code: 'not_built', message: 'Snoozed view is not configured on this server' }, 501);
    }
    const limit = parseOptionalInt(c.req.query('limit'), 'limit');
    return c.json(await svc.getSnoozed({ ...(limit !== undefined ? { limit } : {}) }));
  });

  api.get('/views/bulk-cleanup', async (c) => {
    const svc = requireService();
    if (!svc || typeof svc.getBulkCleanup !== 'function') {
      return c.json({ code: 'not_built', message: 'Bulk cleanup view is not configured on this server' }, 501);
    }
    const limit = parseOptionalInt(c.req.query('limit'), 'limit');
    return c.json(await svc.getBulkCleanup({ ...(limit !== undefined ? { limit } : {}) }));
  });
}
