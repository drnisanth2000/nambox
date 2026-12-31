// V2-37: Owner-authenticated HTTP route for Privacy-First Hybrid Semantic Search:
//   POST /api/v1/search/semantic  ({ query, workspace?, limit? })
// Owner session auth is enforced by the parent createApiRouter middleware.
import type { Hono } from 'hono';
import { ApiError } from '../../../web/src/api/errors.js';
import {
  DEFAULT_SEMANTIC_LIMIT,
  type HybridSemanticSearchService,
  MAX_SEMANTIC_LIMIT,
  MAX_SEMANTIC_QUERY_CHARS,
} from './semanticSearch.js';

export interface SemanticSearchRouteDeps {
  service?: HybridSemanticSearchService;
}

export function mountSemanticSearchRoutes(api: Hono, deps: SemanticSearchRouteDeps = {}): void {
  api.post('/search/semantic', async (c) => {
    if (!deps.service) {
      return c.json({ code: 'not_built', message: 'Semantic search is not configured on this server' }, 501);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'The request body must be a JSON object');
    }
    const body = raw as Record<string, unknown>;
    if (typeof body.query !== 'string' || !body.query.trim()) {
      throw new ApiError(422, 'invalid_params', 'query is required and must be a non-empty string');
    }
    if (body.query.trim().length > MAX_SEMANTIC_QUERY_CHARS) {
      throw new ApiError(422, 'invalid_params', `query must be ${MAX_SEMANTIC_QUERY_CHARS} characters or fewer`);
    }

    let workspace: string | undefined;
    if (body.workspace !== undefined && body.workspace !== null && body.workspace !== '') {
      if (typeof body.workspace !== 'string' || body.workspace.trim().length > 80) {
        throw new ApiError(422, 'invalid_params', 'workspace must be a string up to 80 characters');
      }
      workspace = body.workspace.trim();
    }

    let limit = DEFAULT_SEMANTIC_LIMIT;
    if (body.limit !== undefined && body.limit !== null) {
      if (typeof body.limit !== 'number' || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > MAX_SEMANTIC_LIMIT) {
        throw new ApiError(422, 'invalid_params', `limit must be an integer between 1 and ${MAX_SEMANTIC_LIMIT}`);
      }
      limit = body.limit;
    }

    const result = await deps.service.search({
      query: body.query.trim(),
      ...(workspace ? { workspace } : {}),
      limit,
    });
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  });
}
