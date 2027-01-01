// V2-35: HTTP routes for Restricted Streamable HTTP `/mcp` Server and OAuth 2.1 + PKCE admin/public flows.
import { createHash, randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { SlidingWindowRateLimiter } from '../capture/rateLimit.js';
import { readBearerToken } from '../devices/index.js';
import type { McpDataBackend } from './backend.js';
import { createMemoryMcpDataBackend } from './backend.js';
import { constantTimeStringEquals, McpOAuthService, MemoryMcpOAuthStore } from './oauth.js';
import { handleMcpJsonRpcRequest, JSONRPC_ERR, jsonRpcError } from './protocol.js';
import {
  AuthorizeRequestSchema,
  CreateMcpClientSchema,
  HARD_DENIED_WORKSPACES_LIST,
  MAX_MCP_BODY_BYTES,
  McpAuthError,
  TokenExchangeSchema,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './types.js';

const MAX_MCP_BATCH_SIZE = 20;
const CONSENT_CSRF_TTL_MS = 10 * 60 * 1000;
const MAX_CONSENT_CSRF_ENTRIES = 100;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export interface McpRouteDeps {
  oauth?: McpOAuthService;
  backend?: McpDataBackend;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => Date;
  /** Emitted when an MCP tool creates a pending action proposal so SSE clients refresh. */
  onProposalCreated?: () => void;
  /** True when session auth is active on `/api/v1`. */
  hasSessionAuth?: boolean;
  /** Returns whether the current request was authenticated via an owner session cookie (sync, inside `/api/v1`). */
  isOwnerSession?: (req: Request) => boolean;
  /** Verifies an owner session cookie on top-level browser OAuth routes (`/mcp/oauth/authorize`). */
  verifyOwnerSession?: (req: Request) => Promise<boolean>;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidJsonRpcRequest(item: unknown): item is JsonRpcRequest {
  return Boolean(
    item
    && typeof item === 'object'
    && !Array.isArray(item)
    && (item as { jsonrpc?: unknown }).jsonrpc === '2.0'
    && typeof (item as { method?: unknown }).method === 'string',
  );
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
 * - `GET /mcp/oauth/authorize` & `POST /mcp/oauth/authorize` (owner-session-gated browser consent)
 * - `POST /mcp/oauth/token`
 * - `GET /mcp` (405 Method Not Allowed, Allow: POST)
 * - `POST /mcp` (Streamable HTTP JSON-RPC 2.0, single or batch <= 20, Bearer OAuth token required)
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
  /** Bounded single-use CSRF token store for browser OAuth consent form (V2-25). */
  const consentCsrfTokens = new Map<string, { expiresAt: number; clientId: string }>();

  const mintConsentCsrf = (clientId: string): string => {
    const nowMs = now().getTime();
    for (const [k, v] of consentCsrfTokens) {
      if (v.expiresAt <= nowMs) consentCsrfTokens.delete(k);
    }
    if (consentCsrfTokens.size >= MAX_CONSENT_CSRF_ENTRIES) {
      const oldest = consentCsrfTokens.keys().next().value;
      if (oldest !== undefined) consentCsrfTokens.delete(oldest);
    }
    const token = randomBytes(24).toString('base64url');
    consentCsrfTokens.set(token, { expiresAt: nowMs + CONSENT_CSRF_TTL_MS, clientId });
    return token;
  };

  const consumeConsentCsrf = (candidate: string | undefined, clientId: string): boolean => {
    if (!candidate) return false;
    const nowMs = now().getTime();
    let matchedKey: string | null = null;
    for (const [k, v] of consentCsrfTokens) {
      if (v.expiresAt <= nowMs) {
        consentCsrfTokens.delete(k);
        continue;
      }
      if (constantTimeStringEquals(k, candidate) && v.clientId === clientId) {
        matchedKey = k;
      }
    }
    if (!matchedKey) return false;
    consentCsrfTokens.delete(matchedKey);
    return true;
  };

  // RFC 8414 OAuth 2.1 Authorization Server Metadata (strictly over configured baseUrl, never Host header)
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const meta = oauth.getAuthorizationServerMetadata();
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(meta);
  });

  // Owner-authenticated browser OAuth 2.1 consent page (`GET /mcp/oauth/authorize`)
  app.get('/mcp/oauth/authorize', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");

    const responseType = c.req.query('response_type') ?? 'code';
    const clientId = c.req.query('client_id') ?? '';
    const redirectUri = c.req.query('redirect_uri') ?? '';
    const codeChallenge = c.req.query('code_challenge') ?? '';
    const codeChallengeMethod = c.req.query('code_challenge_method') ?? '';
    const scope = c.req.query('scope') ?? '';
    const state = c.req.query('state') ?? '';

    const isOwner = deps.verifyOwnerSession ? await deps.verifyOwnerSession(c.req.raw) : false;
    if (!isOwner) {
      // SameSite=Strict omits `nambox_session` on cross-site top-level navigations.
      // Return a safe same-origin continuation page (strictly allowlisted query params, never redirecting to redirect_uri).
      const safeParams = new URLSearchParams();
      if (responseType) safeParams.set('response_type', responseType);
      if (clientId) safeParams.set('client_id', clientId);
      if (redirectUri) safeParams.set('redirect_uri', redirectUri);
      if (codeChallenge) safeParams.set('code_challenge', codeChallenge);
      if (codeChallengeMethod) safeParams.set('code_challenge_method', codeChallengeMethod);
      if (scope) safeParams.set('scope', scope);
      if (state) safeParams.set('state', state);
      const continueHref = `/mcp/oauth/authorize?${safeParams.toString()}`;
      c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      const continueHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Continue to NamBox Consent</title></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;">
  <h1>Confirm NamBox Session</h1>
  <p>Because NamBox protects your session with strict same-origin cookies, click below to continue to the MCP authorization prompt.</p>
  <p><a href="${escapeHtml(continueHref)}">Continue to NamBox consent</a></p>
  <p>Not signed in yet? <a href="/">Sign in to NamBox first</a>, then return to this tab and click Continue.</p>
</body>
</html>`;
      return c.html(continueHtml, 401);
    }

    if (await backend.isKillSwitchEngaged()) {
      return c.json({ code: 'kill_switch_engaged', message: 'NamBox Kill Switch is active' }, 503);
    }

    if (responseType !== 'code') {
      return c.json({ error: 'unsupported_response_type', error_description: 'Only response_type=code is supported' }, 400);
    }
    if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
      return c.json({ error: 'invalid_request', error_description: 'PKCE S256 with valid code_challenge is required' }, 400);
    }

    const client = await oauth.getActiveClient(clientId);
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown or revoked MCP client' }, 401);
    }

    let verifiedRedirectUri: string;
    try {
      verifiedRedirectUri = oauth.validateRegisteredRedirectUri(client, redirectUri);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ error: err.code, error_description: err.message }, err.status);
      }
      throw err;
    }

    // Validate requested scopes AFTER client_id and registered redirect_uri are verified;
    // per OAuth 2.1, redirect invalid_scope back to the verified redirect_uri.
    const requestedScopes = scope.split(/\s+/).filter(Boolean);
    if (requestedScopes.length > 0 && requestedScopes.some((s) => !client.scopes.includes(s as typeof client.scopes[number]))) {
      const errUrl = new URL(verifiedRedirectUri);
      errUrl.searchParams.set('error', 'invalid_scope');
      if (state) errUrl.searchParams.set('state', state);
      return c.redirect(errUrl.toString(), 302);
    }

    const csrfToken = mintConsentCsrf(client.id);
    const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Authorize MCP Client — NamBox</title></head>
<body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;">
  <h1>Authorize MCP Client</h1>
  <p><strong>${escapeHtml(client.name)}</strong> is requesting restricted MCP access to NamBox.</p>
  <p><strong>Allowed workspaces:</strong> ${escapeHtml(client.allowed_workspaces.join(', '))}</p>
  <p><strong>Scopes:</strong> ${escapeHtml(scope || client.scopes.join(' '))}</p>
  <p>Clinic, Patient, Classified, Vault, and encrypted/held records are always hard-denied. Writes create pending proposals only.</p>
  <form method="POST" action="/mcp/oauth/authorize">
    <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}" />
    <input type="hidden" name="client_id" value="${escapeHtml(client.id)}" />
    <input type="hidden" name="redirect_uri" value="${escapeHtml(verifiedRedirectUri)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="S256" />
    <input type="hidden" name="scope" value="${escapeHtml(scope)}" />
    <input type="hidden" name="state" value="${escapeHtml(state)}" />
    <button type="submit" name="decision" value="approve">Approve</button>
    <button type="submit" name="decision" value="deny">Deny</button>
  </form>
</body>
</html>`;
    return c.html(html, 200);
  });

  // Owner-authenticated browser OAuth 2.1 consent submission (`POST /mcp/oauth/authorize`)
  app.post('/mcp/oauth/authorize', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.header('sec-fetch-site') !== 'same-origin') {
      return c.json({ code: 'forbidden', message: 'Cross-site requests are not allowed' }, 403);
    }

    const isOwner = deps.verifyOwnerSession ? await deps.verifyOwnerSession(c.req.raw) : false;
    if (!isOwner) {
      return c.json(
        { code: 'unauthenticated', message: 'Sign in with your NamBox passkey before authorizing an MCP client' },
        401,
      );
    }

    if (await backend.isKillSwitchEngaged()) {
      return c.json({ code: 'kill_switch_engaged', message: 'NamBox Kill Switch is active' }, 503);
    }

    const bounded = await readBoundedText(c);
    if (!bounded.ok) {
      return c.json({ error: 'invalid_request', error_description: 'Request body exceeds 64 KiB limit' }, 413);
    }

    const ct = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
    let params: Record<string, string>;
    if (ct === 'application/x-www-form-urlencoded') {
      params = Object.fromEntries(new URLSearchParams(bounded.text).entries());
    } else if (ct === 'application/json') {
      try {
        const parsed = JSON.parse(bounded.text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return c.json({ error: 'invalid_request', error_description: 'Invalid JSON body' }, 400);
        }
        params = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string')
            .map(([k, v]) => [k, v as string]),
        );
      } catch {
        return c.json({ error: 'invalid_request', error_description: 'Invalid JSON body' }, 400);
      }
    } else {
      return c.json({ error: 'invalid_request', error_description: 'Unsupported Content-Type' }, 415);
    }

    const clientId = params.client_id ?? '';
    const client = await oauth.getActiveClient(clientId);
    if (!client) {
      return c.json({ error: 'invalid_client', error_description: 'Unknown or revoked MCP client' }, 401);
    }

    if (!consumeConsentCsrf(params.csrf_token, client.id)) {
      return c.json({ code: 'invalid_csrf', message: 'Consent form token is missing, invalid, or expired' }, 403);
    }

    let verifiedRedirectUri: string;
    try {
      verifiedRedirectUri = oauth.validateRegisteredRedirectUri(client, params.redirect_uri);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ error: err.code, error_description: err.message }, err.status);
      }
      throw err;
    }

    const redirectUrl = new URL(verifiedRedirectUri);
    const state = params.state;
    if (params.decision !== 'approve') {
      redirectUrl.searchParams.set('error', 'access_denied');
      if (state) redirectUrl.searchParams.set('state', state);
      return c.redirect(redirectUrl.toString(), 302);
    }

    const requestedScopes = (params.scope ?? '').split(/\s+/).filter(Boolean);
    if (requestedScopes.length > 0 && requestedScopes.some((s) => !client.scopes.includes(s as typeof client.scopes[number]))) {
      redirectUrl.searchParams.set('error', 'invalid_scope');
      if (state) redirectUrl.searchParams.set('state', state);
      return c.redirect(redirectUrl.toString(), 302);
    }

    try {
      const issued = await oauth.issueAuthorizationCode({
        client_id: client.id,
        code_challenge: params.code_challenge ?? '',
        code_challenge_method: params.code_challenge_method ?? '',
        redirect_uri: verifiedRedirectUri,
        ...(params.scope ? { scope: params.scope } : {}),
        ...(state ? { state } : {}),
      });
      redirectUrl.searchParams.set('code', issued.code);
      if (state) redirectUrl.searchParams.set('state', state);
      return c.redirect(redirectUrl.toString(), 302);
    } catch (err) {
      if (err instanceof McpAuthError) {
        return c.json({ error: err.code, error_description: err.message }, err.status);
      }
      throw err;
    }
  });

  // OAuth 2.1 Token Endpoint (PKCE S256 verification)
  app.post('/mcp/oauth/token', async (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    // 1. Pre-auth rate limit BEFORE Kill Switch / audit writes to prevent unauthenticated audit_events flooding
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

    // 2. Kill Switch check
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

  // Explicit 405 on GET /mcp so it never falls through to SPA index.html
  app.get('/mcp', (c) => {
    c.header('Allow', 'POST');
    return c.json(
      jsonRpcError(null, JSONRPC_ERR.INVALID_REQUEST, 'Method Not Allowed: use POST /mcp'),
      405,
    );
  });

  // Streamable HTTP JSON-RPC 2.0 MCP endpoint (Bearer OAuth 2.1 ONLY, Kill Switch enforced)
  app.post('/mcp', async (c) => {
    c.header('Cache-Control', 'no-store');

    // 1. Pre-auth rate limit BEFORE Kill Switch / audit writes / SecretStore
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

    // 2. Kill Switch check (fail closed with 503 + JSON-RPC error)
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

    // 5. Enforce 64 KiB body limit & JSON-RPC 2.0 envelope (single object OR batch array <= 20)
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

    const handleOpts = deps.onProposalCreated ? { onProposalCreated: deps.onProposalCreated } : {};

    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_MCP_BATCH_SIZE) {
        return c.json(
          jsonRpcError(
            null,
            JSONRPC_ERR.INVALID_REQUEST,
            `JSON-RPC batch must contain between 1 and ${MAX_MCP_BATCH_SIZE} items`,
          ),
          400,
        );
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (!isValidJsonRpcRequest(item)) {
          responses.push(jsonRpcError(null, JSONRPC_ERR.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request object'));
          continue;
        }
        if (item.method === 'initialize') {
          if (item.id !== undefined) {
            responses.push(
              jsonRpcError(item.id, JSONRPC_ERR.INVALID_REQUEST, 'initialize is not allowed inside a JSON-RPC batch'),
            );
          }
          continue;
        }
        const outcome = await handleMcpJsonRpcRequest(item, verified, backend, handleOpts);
        if (outcome.body !== null) {
          responses.push(outcome.body);
        }
      }
      if (responses.length === 0) {
        return c.body(null, 202);
      }
      return c.json(responses, 200);
    }

    if (!isValidJsonRpcRequest(parsed)) {
      return c.json(
        jsonRpcError(null, JSONRPC_ERR.INVALID_REQUEST, 'Request must be a valid JSON-RPC 2.0 object'),
        400,
      );
    }

    const outcome = await handleMcpJsonRpcRequest(parsed, verified, backend, handleOpts);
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
      const endpoints = oauth.getEndpoints();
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
      const endpoints = oauth.getEndpoints();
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
