import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { readSessionCookie } from './auth/index.js';
import { health } from './health.js';
import { mountMcpPublicRoutes } from './mcp/routes.js';
import { createApiRouter, type ApiRouterDeps } from './web/routes.js';
import { mountStaticClient } from './web/static.js';

export interface AppOptions extends ApiRouterDeps {
  /** Directory containing the built React client (web/dist). Omit for API-only mode. */
  staticDir?: string;
}

// The NamBox server's web layer: /health, the §11.7 API under /api/v1, and the built web client
// served from the same origin when staticDir is provided.
export function createApp(opts: AppOptions = {}): Hono {
  const app = new Hono();
  const compressMw = compress();

  app.use('*', async (c, next) => {
    const accept = c.req.header('accept') ?? '';
    const normPath = c.req.path.replace(/\/+$/, '');
    if (normPath === '/api/v1/events' || accept.includes('text/event-stream')) {
      await next();
      return;
    }
    return compressMw(c, next);
  });

  app.onError((err, c) => {
    if (opts.onError) {
      opts.onError(err, c.req.path);
    } else {
      const name = err instanceof Error ? err.name : 'UnknownError';
      console.error(`[nambox] unexpected server error (${name}) on ${c.req.path}`);
    }
    if (c.req.path === '/api/v1' || c.req.path.startsWith('/api/v1/')) {
      return c.json({ code: 'internal_error', message: 'Something went wrong on the server' }, 500);
    }
    return c.json({ error: 'internal_error' }, 500);
  });

  app.get('/health', (c) => c.json(health()));

  if (opts.mcp !== undefined) {
    mountMcpPublicRoutes(app, {
      onProposalCreated: () => opts.eventBus?.publish('actions.changed', undefined, opts.tenantId),
      ...(opts.auth
        ? {
            verifyOwnerSession: async (req: Request) => {
              const tok = readSessionCookie(req.headers.get('cookie') ?? undefined);
              if (!tok) return false;
              const session = await opts.auth!.verifySession(tok);
              return session !== null;
            },
          }
        : {}),
      ...opts.mcp,
    });
  }

  if (
    opts.records !== undefined
    || opts.setup !== undefined
    || opts.rules !== undefined
    || opts.decode !== undefined
    || opts.study !== undefined
    || opts.budgets !== undefined
    || opts.auth !== undefined
    || opts.devices !== undefined
    || opts.syncMail !== undefined
    || opts.mailV2 !== undefined
    || opts.filing !== undefined
    || opts.routerV2 !== undefined
    || opts.workflows !== undefined
    || opts.guards !== undefined
    || opts.patient !== undefined
    || opts.views !== undefined
    || opts.capture !== undefined
    || opts.zoho !== undefined
    || opts.settingsConfig !== undefined
    || opts.taxonomy !== undefined
    || opts.liveAi !== undefined
    || opts.rollingContext !== undefined
    || opts.departmentContext !== undefined
    || opts.calendar !== undefined
    || opts.stories !== undefined
    || opts.snippets !== undefined
    || opts.vault !== undefined
    || opts.templateParser !== undefined
    || opts.imprintAndAccounting !== undefined
    || opts.stagedAttachments !== undefined
    || opts.fetchMailAttachment !== undefined
    || opts.finance !== undefined
    || opts.inboxDrop !== undefined
    || opts.semanticSearch !== undefined
    || opts.mcp !== undefined
    || opts.creator !== undefined
  ) {
    app.route('/api/v1', createApiRouter({
      ...(opts.records !== undefined ? { records: opts.records } : {}),
      ...(opts.setup !== undefined ? { setup: opts.setup } : {}),
      ...(opts.decode !== undefined ? { decode: opts.decode } : {}),
      ...(opts.onError !== undefined ? { onError: opts.onError } : {}),
      ...(opts.rules !== undefined ? { rules: opts.rules } : {}),
      ...(opts.study !== undefined ? { study: opts.study } : {}),
      ...(opts.budgets !== undefined ? { budgets: opts.budgets } : {}),
      ...(opts.auth !== undefined ? { auth: opts.auth } : {}),
      ...(opts.devices !== undefined ? { devices: opts.devices } : {}),
      ...(opts.fetchJobAttachment !== undefined
        ? { fetchJobAttachment: opts.fetchJobAttachment }
        : {}),
      ...(opts.verifyCloudflareAccess !== undefined
        ? { verifyCloudflareAccess: opts.verifyCloudflareAccess }
        : {}),
      ...(opts.syncMail !== undefined ? { syncMail: opts.syncMail } : {}),
      ...(opts.mailV2 !== undefined ? { mailV2: opts.mailV2 } : {}),
      ...(opts.secureCookies !== undefined ? { secureCookies: opts.secureCookies } : {}),
      ...(opts.sessionCache !== undefined ? { sessionCache: opts.sessionCache } : {}),
      ...(opts.eventBus !== undefined ? { eventBus: opts.eventBus } : {}),
      ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
      ...(opts.filing !== undefined ? { filing: opts.filing } : {}),
      ...(opts.routerV2 !== undefined ? { routerV2: opts.routerV2 } : {}),
      ...(opts.workflows !== undefined ? { workflows: opts.workflows } : {}),
      ...(opts.guards !== undefined ? { guards: opts.guards } : {}),
      ...(opts.patient !== undefined ? { patient: opts.patient } : {}),
      ...(opts.views !== undefined ? { views: opts.views } : {}),
      ...(opts.capture !== undefined ? { capture: opts.capture } : {}),
      ...(opts.zoho !== undefined ? { zoho: opts.zoho } : {}),
      ...(opts.settingsConfig !== undefined ? { settingsConfig: opts.settingsConfig } : {}),
      ...(opts.taxonomy !== undefined ? { taxonomy: opts.taxonomy } : {}),
      ...(opts.liveAi !== undefined ? { liveAi: opts.liveAi } : {}),
      ...(opts.rollingContext !== undefined ? { rollingContext: opts.rollingContext } : {}),
      ...(opts.departmentContext !== undefined ? { departmentContext: opts.departmentContext } : {}),
      ...(opts.calendar !== undefined ? { calendar: opts.calendar } : {}),
      ...(opts.stories !== undefined ? { stories: opts.stories } : {}),
      ...(opts.snippets !== undefined ? { snippets: opts.snippets } : {}),
      ...(opts.vault !== undefined ? { vault: opts.vault } : {}),
      ...(opts.templateParser !== undefined ? { templateParser: opts.templateParser } : {}),
      ...(opts.imprintAndAccounting !== undefined
        ? { imprintAndAccounting: opts.imprintAndAccounting }
        : {}),
      ...(opts.stagedAttachments !== undefined ? { stagedAttachments: opts.stagedAttachments } : {}),
      ...(opts.fetchMailAttachment !== undefined ? { fetchMailAttachment: opts.fetchMailAttachment } : {}),
      ...(opts.finance !== undefined ? { finance: opts.finance } : {}),
      ...(opts.inboxDrop !== undefined ? { inboxDrop: opts.inboxDrop } : {}),
      ...(opts.semanticSearch !== undefined ? { semanticSearch: opts.semanticSearch } : {}),
      ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
      ...(opts.creator !== undefined ? { creator: opts.creator } : {}),
    }));
  }

  if (opts.staticDir !== undefined) {
    mountStaticClient(app, opts.staticDir);
  }

  app.notFound((c) => {
    if (c.req.path === '/api/v1' || c.req.path.startsWith('/api/v1/')) {
      return c.json({ code: 'not_found', message: 'No such endpoint' }, 404);
    }
    return c.json({ error: 'not_found' }, 404);
  });

  return app;
}
