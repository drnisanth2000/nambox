// V2-35: HTTP routes for Restricted Streamable HTTP `/mcp` Server and OAuth 2.1 + PKCE admin/public flows.
import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { SlidingWindowRateLimiter } from '../capture/rateLimit.js';
import { readBearerToken } from '../devices/index.js';
import type { McpDataBackend } from './backend.js';
import { createMemoryMcpDataBackend } from './backend.js';
import { McpOAuthService, MemoryMcpOAuthStore } from './oauth.js';
import { handleMcpJsonRpcRequest, JSONRPC_ERR, jsonRpcError } from './protocol.js';
import {
  AuthorizeRequestSchema,
  CreateMcpClientSchema,
  HARD_DENIED_WORKSPACES_LIST,
  MAX_MCP_BODY_BYTES,
  McpAuthError,
  TokenExchangeSchema,
  type JsonRpcRequest,
} from './types.js';

export interface McpRouteDeps {
  oauth?: McpOAuthService;
  backend?: McpDataBackend;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => Date;
  /** Emitted when an MCP tool creates a pending action proposal so SSE clients refresh. */
  onProposalCreated?: () => void;
  /** True when session auth is active on `/api/v1`. */
  hasSessionAuth?: boolean;
  /** Returns whether the current request was authenticated via an owner session cookie. */
  isOwnerSession?: (req: Request) => boolean;
}

function deriveOrigin(req: Request): string | undefined {
  try {
    const url = new URL(req.url);
    return url.origin;
  } catch {
    return undefined;
  }
}

async function readBoundedText(c: { req: { header: (name: string) => string | undefined; text: () => Promise<string> } }): Promise<{ ok: true; text: string } | { ok: false }> {
  const cl = c.req.header('content-length');
  if (cl) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > MAX_MCP_BODY_BYTES) {
      return { ok: false };
    }
  }
  const text = await c.req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_MCP_BODY_BYTES) {
    return { ok: false };
  }
  return { ok: true, text };
}

/**
 * Mounts public / Bearer-authenticated MCP & OAuth 2.1 endpoints at the app root:
 * - `GET /.well-known/oauth-authorization-server`
 * - `POST /mcp/oauth/token`
 * - `POST /mcp` (Streamable HTTP JSON-RPC 2.0, Bearer OAuth token required)
 */
export function mountMcpPublicRoutes(app: Hono, deps: McpRouteDeps): {
  oauth: McpOAuthService;
  rateLimiter: SlidingWindowRateLimiter;
  preAuthLimiter: SlidingWindowRateLimiter;
} {
  const now = deps.now ?? (() => new Date());
  const oauth = deps.oauth ?? new McpOAuthService({ store: new MemoryMcpOAuthStore(), now });
  const backend = deps.backend ?? createMemoryMcpDataBackend({}, now).backend;
  const rateLimiter = deps.rateLimiter ?? new SlidingWindowRateLimiter({
    maxRequests: 60,
    windowMs: 60_000,
    now: () => now().getTime(),
  });
  const preAuthLimiter = new SlidingWindowRateLimiter({
    maxRequests: 60,
    windowMs: 60_000,
    now: () => now().getTime(),
  });

  // RFC 8414 OAuth 2.1 Authorization Server Metadata
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const meta = oauth.getAuthorizationServerMetadata(deriveOrigin(c.req.raw));
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(meta);
  });

  // OAuth 2.1 Token Endpoint (PKCE S256 verification)
  app.post('/mcp/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    if (await backend.isKillSwitchEngaged()) {
      await backend.recordAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'kill_switch_engaged',
        detail: { endpoint: '/mcp/oauth/token' },
      });
      return c.json(
        { error: 'temporarily_unavailable', error_description: 'NamBox Kill Switch is active' },
        503,
      );
    }

    const rawIp = c.req.header('cf-connecting-ip')
      ?? c.req.header('x-forwarded-for')?.split(',', 1)[0]?.trim()
      ?? 'global';
    const preVerdict = preAuthLimiter.check(`mcp-token:ip:${rawIp.slice(0, 64)}`);
    if (!preVerdict.allowed) {
      c.header('Retry-After', String(preVerdict.retry_after_seconds));
      return c.json(
        { error: 'slow_down', error_description: 'Too many token requests; try again shortly' },
        429,
      );
    }

    const bounded = await readBoundedText(c);
    if (!bounded.ok) {
      return c.json({ error: 'invalid_request', error_description: 'Request body exceeds 64 KiB limit' }, 413);
    }

    const ct = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
    let rawParams: Record<string, unknown>;
    if (ct === 'application/x-www-form-urlencoded') {
      const sp = new URLSearchParams(bounded.text);
      rawParams = Object.fromEntries(sp.entries());
    } else if (ct === 'application/json') {
      try {
        const parsed = JSON.parse(bounded.text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ error: 'invalid_request', error_description: 'Request body must be a JSON object' }, 400);
        }
        rawParams = parsed as Record<string, unknown>;
      } catch {
        return c.json({ error: 'invalid_request', error_description: 'Invalid JSON body' }, 400);
      }
    } else {
      return c.json(
        { error: 'invalid_request', error_description: 'Content-Type must be application/x-www-form-urlencoded or application/json' },
        415,
      );
    }

    const validated = TokenExchangeSchema.safeParse(rawParams);
    if (!validated.success) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: validated.error.issues[0]?.message ?? 'Invalid token request',
        },
        400,
      );
    }

    try {
      const tokenRes = await oauth.exchangeToken({
        grant_type: validated.data.grant_type,
        code: validated.data.code,
        code_verifier: validated.data.code_verifier,
        client_id: validated.data.client_id,
        ...(validated.data.redirect_uri !== undefined ? { redirect_uri: validated.data.redirect_uri } : {}),
      });
      return c.json(tokenRes, 200);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ error: err.code, error_description: err.message }, err.status);
      }
      throw err;
    }
  });

  // Streamable HTTP JSON-RPC 2.0 MCP endpoint (Bearer OAuth 2.1 ONLY, Kill Switch enforced)
  app.post('/mcp', async (c) => {
    c.header('Cache-Control', 'no-store');

    // 1. Kill Switch check (fail closed with 503 + JSON-RPC error)
    if (await backend.isKillSwitchEngaged()) {
      await backend.recordAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'kill_switch_engaged',
        detail: { endpoint: '/mcp' },
      });
      return c.json(
        jsonRpcError(null, JSONRPC_ERR.KILL_SWITCH, 'NamBox Kill Switch is active; MCP access is suspended', {
          code: 'kill_switch_engaged',
        }),
        503,
      );
    }

    // 2. Pre-auth rate limit before touching SecretStore
    const authHeader = c.req.header('authorization');
    const rawIp = c.req.header('cf-connecting-ip')
      ?? c.req.header('x-forwarded-for')?.split(',', 1)[0]?.trim()
      ?? 'global';
    const ipVerdict = preAuthLimiter.check(`mcp:ip:${rawIp.slice(0, 64)}`);
    const hdrHash = createHash('sha256').update(authHeader ?? '', 'utf8').digest('hex').slice(0, 16);
    const hdrVerdict = ipVerdict.allowed ? preAuthLimiter.check(`mcp:hdr:${hdrHash}`) : ipVerdict;
    const preVerdict = !ipVerdict.allowed ? ipVerdict : hdrVerdict;
    if (!preVerdict.allowed) {
      c.header('Retry-After', String(preVerdict.retry_after_seconds));
      return c.json(
        jsonRpcError(null, -32029, 'Too many MCP requests; try again shortly', { code: 'rate_limited' }),
        429,
      );
    }

    // 3. Bearer OAuth 2.1 token authentication (never falls back to cookies)
    const bearer = readBearerToken(authHeader);
    const verified = await oauth.verifyBearerToken(bearer);
    if (!verified) {
      await backend.recordAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'invalid_bearer_token',
        detail: { endpoint: '/mcp' },
      });
      c.header('WWW-Authenticate', 'Bearer realm="nambox-mcp", error="invalid_token"');
      return c.json(
        jsonRpcError(null, -32001, 'Invalid, expired, or revoked MCP bearer token', { code: 'unauthenticated' }),
        401,
      );
    }

    // 4. Per-client sliding-window rate limit
    const verdict = rateLimiter.check(`mcp-client:${verified.client.id}`);
    c.header('X-RateLimit-Limit', String(verdict.limit));
    c.header('X-RateLimit-Remaining', String(verdict.remaining));
    if (!verdict.allowed) {
      c.header('Retry-After', String(verdict.retry_after_seconds));
      return c.json(
        jsonRpcError(null, -32029, 'MCP client rate limit exceeded', { code: 'rate_limited' }),
        429,
      );
    }

    // 5. Enforce 64 KiB body limit & JSON-RPC 2.0 envelope
    const bounded = await readBoundedText(c);
    if (!bounded.ok) {
      return c.json(
        jsonRpcError(null, JSONRPC_ERR.INVALID_REQUEST, 'MCP request exceeds 64 KiB limit'),
        413,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(bounded.text);
    } catch {
      return c.json(jsonRpcError(null, JSONRPC_ERR.PARSE_ERROR, 'Invalid JSON'), 400);
    }

    if (
      !parsed
      || typeof parsed !== 'object'
      || Array.isArray(parsed)
      || (parsed as { jsonrpc?: unknown }).jsonrpc !== '2.0'
      || typeof (parsed as { method?: unknown }).method !== 'string'
    ) {
      return c.json(
        jsonRpcError(null, JSONRPC_ERR.INVALID_REQUEST, 'Request must be a valid JSON-RPC 2.0 object'),
        400,
      );
    }

    const rpcReq = parsed as JsonRpcRequest;
    const outcome = await handleMcpJsonRpcRequest(rpcReq, verified, backend, {
      ...(deps.onProposalCreated ? { onProposalCreated: deps.onProposalCreated } : {}),
    });

    if (outcome.status === 202 || outcome.body === null) {
      return c.body(null, 202);
    }
    return c.json(outcome.body, 200);
  });

  return { oauth, rateLimiter, preAuthLimiter };
}

/**
 * Mounts owner-session-gated MCP client management & OAuth authorize endpoints under `/api/v1`:
 * - `GET /api/v1/mcp/clients`
 * - `POST /api/v1/mcp/clients`
 * - `DELETE /api/v1/mcp/clients/:id`
 * - `POST /api/v1/mcp/oauth/authorize`
 */
export function mountMcpAdminRoutes(api: Hono, deps: McpRouteDeps): void {
  const now = deps.now ?? (() => new Date());
  const oauth = deps.oauth ?? new McpOAuthService({ store: new MemoryMcpOAuthStore(), now });
  const backend = deps.backend ?? createMemoryMcpDataBackend({}, now).backend;

  const requireOwnerOnly = (authHeader: string | undefined, req: Request) => {
    if (authHeader && authHeader.trim().length > 0) {
      throw new McpAuthError(
        403,
        'forbidden',
        'MCP bearer tokens cannot manage clients; sign in as the owner',
      );
    }
    if (deps.hasSessionAuth && (!deps.isOwnerSession || !deps.isOwnerSession(req))) {
      throw new McpAuthError(401, 'unauthenticated', 'Sign in with your passkey to manage MCP access');
    }
  };

  api.get('/mcp/clients', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      const clients = await oauth.listClients();
      const endpoints = oauth.getEndpoints(deriveOrigin(c.req.raw));
      return c.json({
        clients,
        ...endpoints,
        hard_denied_workspaces: [...HARD_DENIED_WORKSPACES_LIST],
      });
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/mcp/clients', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
      }
      const parsed = CreateMcpClientSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json(
          { code: 'invalid_params', message: parsed.error.issues[0]?.message ?? 'Invalid MCP client parameters' },
          422,
        );
      }
      const client = await oauth.createClient({
        name: parsed.data.name,
        allowed_workspaces: parsed.data.allowed_workspaces,
        ...(parsed.data.scopes !== undefined ? { scopes: parsed.data.scopes } : {}),
        ...(parsed.data.redirect_uris !== undefined ? { redirect_uris: parsed.data.redirect_uris } : {}),
      });
      const endpoints = oauth.getEndpoints(deriveOrigin(c.req.raw));
      return c.json({ client, ...endpoints }, 201);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.delete('/mcp/clients/:id', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      const id = c.req.param('id');
      const result = await oauth.revokeClient(id);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/mcp/oauth/authorize', async (c) => {
    try {
      requireOwnerOnly(c.req.header('authorization'), c.req.raw);
      if (await backend.isKillSwitchEngaged()) {
        await backend.recordAudit({
          actorId: null,
          actorKind: 'system',
          action: 'mcp.auth_denied',
          outcome: 'refused',
          reason: 'kill_switch_engaged',
          detail: { endpoint: '/api/v1/mcp/oauth/authorize' },
        });
        return c.json({ code: 'kill_switch_engaged', message: 'NamBox Kill Switch is active' }, 503);
      }
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ code: 'invalid_json', message: 'The request body must be valid JSON' }, 400);
      }
      const parsed = AuthorizeRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return c.json(
          { code: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Invalid authorize request' },
          400,
        );
      }
      const issued = await oauth.issueAuthorizationCode({
        client_id: parsed.data.client_id,
        code_challenge: parsed.data.code_challenge,
        code_challenge_method: parsed.data.code_challenge_method,
        ...(parsed.data.redirect_uri !== undefined ? { redirect_uri: parsed.data.redirect_uri } : {}),
        ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
        ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
      });
      c.header('Cache-Control', 'no-store');
      return c.json(issued, 200);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });
}
