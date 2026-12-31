// V2-35: OAuth 2.1 + PKCE (S256-only) client registry, authorization codes, and short-lived Bearer tokens.
// Zero DB migrations (V2-25): hashed auth codes & access tokens live in SecretStore (`mcp_oauth_v1`,
// AES-256-GCM under tenant RLS) and public client metadata is mirrored in canonical `records` (`mcp_client`).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Sql } from 'postgres';
import { appendAuditEvent, type AuditEventInput } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { changeRecord, createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import type { SecretStore } from '../secrets/index.js';
import { validateAllowedWorkspaces } from './sanitize.js';
import {
  AUTH_CODE_TTL_SECONDS,
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  MAX_ACCESS_TOKEN_TTL_SECONDS,
  MAX_ACTIVE_TOKENS_PER_TENANT,
  MAX_MCP_CLIENTS_PER_TENANT,
  MAX_PENDING_AUTH_CODES,
  MCP_ACCESS_TOKEN_PREFIX,
  MCP_AUTH_CODE_PREFIX,
  MCP_CLIENT_KIND,
  MCP_SCOPES_LIST,
  MCP_SECRET_NAME,
  McpAuthError,
  type McpOAuthState,
  type McpScope,
  type OAuthAuthorizationServerMetadata,
  type PublicMcpClient,
  type StoredMcpAccessToken,
  type StoredMcpAuthCode,
  type StoredMcpClient,
  type VerifiedMcpToken,
} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const VALID_SCOPES = new Set<string>(MCP_SCOPES_LIST);

export interface McpOAuthStore {
  load(): Promise<McpOAuthState>;
  save(state: McpOAuthState): Promise<void>;
  mutate?<T>(fn: (state: McpOAuthState) => Promise<{ next: McpOAuthState | null; result: T }>): Promise<T>;
}

function emptyState(): McpOAuthState {
  return { clients: [], auth_codes: [], access_tokens: [] };
}

function cloneState(s: McpOAuthState): McpOAuthState {
  return {
    clients: s.clients.map((c) => ({
      ...c,
      allowed_workspaces: [...c.allowed_workspaces],
      scopes: [...c.scopes],
      redirect_uris: [...c.redirect_uris],
    })),
    auth_codes: s.auth_codes.map((a) => ({ ...a, scopes: [...a.scopes] })),
    access_tokens: s.access_tokens.map((t) => ({ ...t, scopes: [...t.scopes] })),
  };
}

function parseState(raw: string | null): McpOAuthState {
  if (!raw) return emptyState();
  try {
    const parsed = JSON.parse(raw) as Partial<McpOAuthState>;
    if (!parsed || typeof parsed !== 'object') return emptyState();
    return {
      clients: Array.isArray(parsed.clients) ? parsed.clients : [],
      auth_codes: Array.isArray(parsed.auth_codes) ? parsed.auth_codes : [],
      access_tokens: Array.isArray(parsed.access_tokens) ? parsed.access_tokens : [],
    };
  } catch {
    return emptyState();
  }
}

export class MemoryMcpOAuthStore implements McpOAuthStore {
  private state: McpOAuthState = emptyState();

  async load(): Promise<McpOAuthState> {
    return cloneState(this.state);
  }

  async save(state: McpOAuthState): Promise<void> {
    this.state = cloneState(state);
  }
}

export class SecretStoreMcpOAuthStore implements McpOAuthStore {
  constructor(
    private readonly secretStore: SecretStore,
    private readonly tenantId: string,
    private readonly sql?: Sql,
  ) {}

  async load(): Promise<McpOAuthState> {
    return parseState(await this.secretStore.get(this.tenantId, MCP_SECRET_NAME));
  }

  async save(state: McpOAuthState): Promise<void> {
    await this.secretStore.put(
      this.tenantId,
      MCP_SECRET_NAME,
      JSON.stringify(state),
      { id: this.tenantId, kind: 'owner' },
    );
  }

  async mutate<T>(
    fn: (state: McpOAuthState) => Promise<{ next: McpOAuthState | null; result: T }>,
  ): Promise<T> {
    if (!this.sql) {
      const current = await this.load();
      const { next, result } = await fn(current);
      if (next !== null) await this.save(next);
      return result;
    }
    return withTenant(this.sql, this.tenantId, async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${this.tenantId}:${MCP_SECRET_NAME}`}, 0))`;
      const current = parseState(await this.secretStore.get(this.tenantId, MCP_SECRET_NAME, tx));
      const { next, result } = await fn(current);
      if (next !== null) {
        await this.secretStore.put(
          this.tenantId,
          MCP_SECRET_NAME,
          JSON.stringify(next),
          { id: this.tenantId, kind: 'owner' },
          tx,
        );
      }
      return result;
    });
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computePkceS256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function constantTimeStringEquals(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  return aBuf.length === bBuf.length && timingSafeEqual(aBuf, bBuf);
}

function validateRedirectUris(raw?: readonly string[]): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 512 || CONTROL_RE.test(trimmed)) {
      throw new McpAuthError(422, 'invalid_redirect_uri', 'redirect_uri must be a valid URL');
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new McpAuthError(422, 'invalid_redirect_uri', 'redirect_uri must be a valid URL');
    }
    const isLoopbackHttp =
      parsed.protocol === 'http:'
      && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
    if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
      throw new McpAuthError(
        422,
        'invalid_redirect_uri',
        'redirect_uri must use https:// (or http://localhost / http://127.0.0.1 for local desktop clients)',
      );
    }
    if (parsed.hash) {
      throw new McpAuthError(422, 'invalid_redirect_uri', 'redirect_uri must not contain a fragment');
    }
    const normalized = parsed.toString();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function validateScopes(raw?: readonly string[]): McpScope[] {
  if (!raw || raw.length === 0) return ['mcp:read', 'mcp:propose'];
  const out: McpScope[] = [];
  const seen = new Set<string>();
  for (const s of raw) {
    const clean = s.trim();
    if (!VALID_SCOPES.has(clean)) {
      throw new McpAuthError(422, 'invalid_scope', `Unsupported MCP scope: ${clean}`);
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean as McpScope);
    }
  }
  return out;
}

export interface McpOAuthServiceOptions {
  store: McpOAuthStore;
  now?: () => Date;
  baseUrl?: string;
  accessTokenTtlSeconds?: number;
  /** Optional Postgres pool + tenantId for canonical `mcp_client` record mirror & audit events. */
  sql?: Sql;
  tenantId?: string;
  /** Optional audit hook when running without Postgres (e.g. unit tests). */
  onAudit?: (event: Omit<AuditEventInput, 'id'>) => Promise<void> | void;
}

export class McpOAuthService {
  private readonly store: McpOAuthStore;
  private readonly now: () => Date;
  private readonly baseUrl: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly sql: Sql | undefined;
  private readonly tenantId: string | undefined;
  private readonly onAudit: ((event: Omit<AuditEventInput, 'id'>) => Promise<void> | void) | undefined;
  private mutationTail: Promise<void> = Promise.resolve();
  /** Bounded in-memory last_used_at map (V2-25) to avoid SecretStore writes on every bearer read. */
  private readonly lastUsedByClientId = new Map<string, string>();

  constructor(opts: McpOAuthServiceOptions) {
    this.store = opts.store;
    this.now = opts.now ?? (() => new Date());
    this.baseUrl = (opts.baseUrl ?? 'https://your-nambox-host').replace(/\/+$/, '');
    const ttl = opts.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    this.accessTokenTtlSeconds = Math.max(60, Math.min(MAX_ACCESS_TOKEN_TTL_SECONDS, Math.floor(ttl)));
    this.sql = opts.sql;
    this.tenantId = opts.tenantId;
    this.onAudit = opts.onAudit;
  }

  /** Clears bounded in-memory cache (V2-25 shutdown/reset). */
  clearCache(): void {
    this.lastUsedByClientId.clear();
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async atomicMutate<T>(
    fn: (state: McpOAuthState) => Promise<{ next: McpOAuthState | null; result: T }>,
  ): Promise<T> {
    return this.runSerialized(async () => {
      if (this.store.mutate) {
        return this.store.mutate(fn);
      }
      const current = await this.store.load();
      const { next, result } = await fn(current);
      if (next !== null) await this.store.save(next);
      return result;
    });
  }

  private async emitAudit(input: Omit<AuditEventInput, 'id'>): Promise<void> {
    if (this.sql && this.tenantId) {
      await withTenant(this.sql, this.tenantId, async (tx) => {
        await appendAuditEvent(tx, this.tenantId!, input);
      });
    }
    if (this.onAudit) {
      await this.onAudit(input);
    }
  }

  private toPublicClient(c: StoredMcpClient): PublicMcpClient {
    const memLastUsed = this.lastUsedByClientId.get(c.id) ?? null;
    const lastUsed =
      memLastUsed && (!c.last_used_at || memLastUsed > c.last_used_at)
        ? memLastUsed
        : c.last_used_at;
    return {
      id: c.id,
      name: c.name,
      allowed_workspaces: [...c.allowed_workspaces],
      scopes: [...c.scopes],
      redirect_uris: [...c.redirect_uris],
      created_at: c.created_at,
      revoked_at: c.revoked_at,
      last_used_at: lastUsed,
      active: c.revoked_at === null,
    };
  }

  getAuthorizationServerMetadata(requestOrigin?: string): OAuthAuthorizationServerMetadata {
    const issuer = (requestOrigin ?? this.baseUrl).replace(/\/+$/, '');
    return {
      issuer,
      authorization_endpoint: `${issuer}/mcp/oauth/authorize`,
      token_endpoint: `${issuer}/mcp/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...MCP_SCOPES_LIST],
    };
  }

  getEndpoints(requestOrigin?: string): { mcp_endpoint: string; oauth_metadata_url: string } {
    const base = (requestOrigin ?? this.baseUrl).replace(/\/+$/, '');
    return {
      mcp_endpoint: `${base}/mcp`,
      oauth_metadata_url: `${base}/.well-known/oauth-authorization-server`,
    };
  }

  async getActiveClient(clientId: string): Promise<PublicMcpClient | null> {
    if (!UUID_RE.test(clientId)) return null;
    const state = await this.store.load();
    const client = state.clients.find((c) => c.id === clientId && c.revoked_at === null);
    return client ? this.toPublicClient(client) : null;
  }

  /**
   * Strictly validates a browser OAuth `redirect_uri` against a client's registered `redirect_uris`.
   * Browser redirects REQUIRE `client.redirect_uris.length > 0` and an exact normalized match.
   */
  validateRegisteredRedirectUri(client: PublicMcpClient, rawRedirectUri: string | undefined): string {
    if (!rawRedirectUri || rawRedirectUri.trim().length === 0) {
      throw new McpAuthError(400, 'invalid_request', 'redirect_uri is required for browser OAuth authorization');
    }
    if (client.redirect_uris.length === 0) {
      throw new McpAuthError(400, 'invalid_request', 'Client has no registered redirect_uris');
    }
    const normalized = validateRedirectUris([rawRedirectUri])[0];
    if (!normalized || !client.redirect_uris.includes(normalized)) {
      throw new McpAuthError(400, 'invalid_request', 'redirect_uri does not match registered client redirect_uris');
    }
    return normalized;
  }

  async createClient(input: {
    name: string;
    allowed_workspaces: readonly string[];
    scopes?: readonly string[];
    redirect_uris?: readonly string[];
  }): Promise<PublicMcpClient> {
    const cleanName = input.name.trim();
    if (!cleanName || cleanName.length > 80 || CONTROL_RE.test(cleanName)) {
      throw new McpAuthError(422, 'invalid_client', 'Client name must be 1–80 printable characters');
    }
    const allowedWorkspaces = validateAllowedWorkspaces(input.allowed_workspaces);
    const scopes = validateScopes(input.scopes);
    const redirectUris = validateRedirectUris(input.redirect_uris);

    const nowIso = this.now().toISOString();
    const id = uuidv7();
    const stored: StoredMcpClient = {
      id,
      name: cleanName,
      allowed_workspaces: allowedWorkspaces,
      scopes,
      redirect_uris: redirectUris,
      created_at: nowIso,
      revoked_at: null,
      last_used_at: null,
    };

    const created = await this.atomicMutate(async (state) => {
      const activeCount = state.clients.filter((c) => c.revoked_at === null).length;
      if (activeCount >= MAX_MCP_CLIENTS_PER_TENANT) {
        throw new McpAuthError(
          409,
          'client_limit_reached',
          `At most ${MAX_MCP_CLIENTS_PER_TENANT} active MCP clients are allowed; revoke an unused client first`,
        );
      }
      const next: McpOAuthState = {
        ...state,
        clients: [stored, ...state.clients],
      };
      return { next, result: this.toPublicClient(stored) };
    });

    // Mirror public client metadata in canonical `records` (`mcp_client`) + audit_events (V2-25).
    // Roll back SecretStore entry if canonical record creation fails so no orphaned active client remains.
    if (this.sql && this.tenantId) {
      try {
        await withTenant(this.sql, this.tenantId, async (tx) => {
          await createRecord(tx, this.tenantId!, {
            recordId: id,
            kind: MCP_CLIENT_KIND,
            content: {
              fields: {
                title: cleanName,
                allowed_workspaces: allowedWorkspaces,
                scopes,
                redirect_uris: redirectUris,
              },
              body: '',
              attachments: [],
              trashed: false,
            },
            source: 'owner_edit',
            actor: { id: this.tenantId!, kind: 'owner' },
            action: 'mcp.client_create',
            audit: {
              detail: {
                client_id: id,
                allowed_workspaces: allowedWorkspaces,
                scopes,
              },
            },
          });
        });
      } catch (err) {
        await this.atomicMutate(async (state) => ({
          next: {
            ...state,
            clients: state.clients.filter((c) => c.id !== id),
          },
          result: undefined,
        })).catch(() => {});
        throw err;
      }
    } else if (this.onAudit) {
      await this.onAudit({
        actorId: this.tenantId ?? id,
        actorKind: 'owner',
        action: 'mcp.client_create',
        outcome: 'committed',
        detail: { client_id: id, allowed_workspaces: allowedWorkspaces, scopes },
      });
    }

    return created;
  }

  async listClients(): Promise<PublicMcpClient[]> {
    const state = await this.store.load();
    return state.clients.map((c) => this.toPublicClient(c));
  }

  async revokeClient(clientId: string): Promise<{ id: string; revoked: true; revoked_at: string }> {
    if (!UUID_RE.test(clientId)) {
      throw new McpAuthError(404, 'not_found', 'No such MCP client');
    }
    const nowIso = this.now().toISOString();
    const result = await this.atomicMutate(async (state) => {
      const idx = state.clients.findIndex((c) => c.id === clientId);
      if (idx === -1) {
        throw new McpAuthError(404, 'not_found', 'No such MCP client');
      }
      const existing = state.clients[idx]!;
      const revokedAt = existing.revoked_at ?? nowIso;
      const nextClients = [...state.clients];
      nextClients[idx] = { ...existing, revoked_at: revokedAt };
      // Immediately purge all access tokens and pending auth codes belonging to this client
      const nextCodes = state.auth_codes.filter((a) => a.client_id !== clientId);
      const nextTokens = state.access_tokens.filter((t) => t.client_id !== clientId);
      return {
        next: { clients: nextClients, auth_codes: nextCodes, access_tokens: nextTokens },
        result: { id: clientId, revoked: true as const, revoked_at: revokedAt },
      };
    });

    this.lastUsedByClientId.delete(clientId);

    if (this.sql && this.tenantId) {
      await withTenant(this.sql, this.tenantId, async (tx) => {
        const [rec] = await tx<{ current_version_id: string }[]>`
          SELECT current_version_id FROM records WHERE id = ${clientId} AND kind = ${MCP_CLIENT_KIND}
        `;
        if (rec) {
          await changeRecord(tx, this.tenantId!, {
            recordId: clientId,
            baseVersionId: rec.current_version_id,
            content: {
              trashed: true,
              fields: { revoked_at: result.revoked_at },
              body: '',
              attachments: [],
            },
            source: 'owner_edit',
            actor: { id: this.tenantId!, kind: 'owner' },
            action: 'mcp.client_revoke',
            audit: {
              detail: { client_id: clientId },
            },
          });
        } else {
          await appendAuditEvent(tx, this.tenantId!, {
            actorId: this.tenantId!,
            actorKind: 'owner',
            action: 'mcp.client_revoke',
            outcome: 'committed',
            detail: { client_id: clientId },
          });
        }
      });
    } else if (this.onAudit) {
      await this.onAudit({
        actorId: this.tenantId ?? clientId,
        actorKind: 'owner',
        action: 'mcp.client_revoke',
        outcome: 'committed',
        detail: { client_id: clientId },
      });
    }

    return result;
  }

  /**
   * Owner-session-gated OAuth 2.1 authorization code issuance.
   * Strictly requires PKCE `code_challenge_method === 'S256'` (rejects `plain` and all other methods).
   */
  async issueAuthorizationCode(input: {
    client_id: string;
    code_challenge: string;
    code_challenge_method: string;
    redirect_uri?: string;
    scope?: string;
    state?: string;
  }): Promise<{ code: string; expires_in: number; state?: string }> {
    if (input.code_challenge_method !== 'S256') {
      await this.emitAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'pkce_s256_required',
        detail: { client_id: input.client_id },
      });
      throw new McpAuthError(
        400,
        'invalid_request',
        'OAuth 2.1 PKCE with code_challenge_method=S256 is required; plain is not allowed',
      );
    }

    if (!PKCE_CHALLENGE_RE.test(input.code_challenge)) {
      await this.emitAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'invalid_code_challenge',
        detail: { client_id: input.client_id },
      });
      throw new McpAuthError(400, 'invalid_request', 'code_challenge must be a 43-character base64url SHA-256 digest');
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const expiresAtIso = new Date(nowMs + AUTH_CODE_TTL_SECONDS * 1000).toISOString();
    const rawCode = `${MCP_AUTH_CODE_PREFIX}${randomBytes(32).toString('base64url')}`;
    const codeHash = sha256Hex(rawCode);

    const requestedScopes = input.scope
      ? validateScopes(input.scope.split(/\s+/).filter(Boolean))
      : null;

    let normalizedRedirectUri: string | null = null;
    if (input.redirect_uri !== undefined && input.redirect_uri.trim().length > 0) {
      try {
        normalizedRedirectUri = validateRedirectUris([input.redirect_uri])[0] ?? null;
      } catch (err) {
        await this.emitAudit({
          actorId: null,
          actorKind: 'system',
          action: 'mcp.auth_denied',
          outcome: 'refused',
          reason: 'invalid_redirect_uri',
          detail: { client_id: input.client_id },
        });
        if (err instanceof McpAuthError) {
          throw new McpAuthError(400, 'invalid_request', err.message);
        }
        throw err;
      }
    }

    await this.atomicMutate(async (state) => {
      const client = state.clients.find((c) => c.id === input.client_id);
      if (!client || client.revoked_at !== null) {
        throw new McpAuthError(401, 'invalid_client', 'Unknown or revoked MCP client');
      }
      if (client.redirect_uris.length > 0) {
        if (!normalizedRedirectUri || !client.redirect_uris.includes(normalizedRedirectUri)) {
          throw new McpAuthError(400, 'invalid_request', 'redirect_uri does not match registered client redirect_uris');
        }
      }
      const grantedScopes = requestedScopes
        ? requestedScopes.filter((s) => client.scopes.includes(s))
        : [...client.scopes];
      if (grantedScopes.length === 0) {
        throw new McpAuthError(400, 'invalid_scope', 'Requested scope is not permitted for this MCP client');
      }

      // Prune expired / used codes
      const liveCodes = state.auth_codes
        .filter((a) => a.used_at === null && Date.parse(a.expires_at) > nowMs)
        .slice(0, MAX_PENDING_AUTH_CODES - 1);

      const newCode: StoredMcpAuthCode = {
        id: uuidv7(),
        code_hash: codeHash,
        client_id: client.id,
        code_challenge: input.code_challenge,
        code_challenge_method: 'S256',
        redirect_uri: normalizedRedirectUri,
        scopes: grantedScopes,
        created_at: nowDate.toISOString(),
        expires_at: expiresAtIso,
        used_at: null,
      };

      return {
        next: {
          ...state,
          auth_codes: [newCode, ...liveCodes],
        },
        result: undefined,
      };
    });

    return {
      code: rawCode,
      expires_in: AUTH_CODE_TTL_SECONDS,
      ...(input.state !== undefined ? { state: input.state } : {}),
    };
  }

  /**
   * OAuth 2.1 token exchange (`POST /mcp/oauth/token`):
   * Verifies single-use authorization code + strict PKCE S256 `code_verifier` with `timingSafeEqual`,
   * then mints a short-lived Bearer access token.
   */
  async exchangeToken(input: {
    grant_type: string;
    code: string;
    code_verifier: string;
    client_id: string;
    redirect_uri?: string;
  }): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; scope: string }> {
    if (input.grant_type !== 'authorization_code') {
      await this.emitAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'unsupported_grant_type',
        detail: { client_id: input.client_id },
      });
      throw new McpAuthError(400, 'unsupported_grant_type', 'Only grant_type=authorization_code is supported');
    }

    if (!PKCE_VERIFIER_RE.test(input.code_verifier)) {
      await this.emitAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: 'invalid_code_verifier',
        detail: { client_id: input.client_id },
      });
      throw new McpAuthError(400, 'invalid_grant', 'Invalid PKCE code_verifier format');
    }

    let normalizedTokenRedirectUri: string | null = null;
    if (input.redirect_uri !== undefined && input.redirect_uri.trim().length > 0) {
      try {
        normalizedTokenRedirectUri = validateRedirectUris([input.redirect_uri])[0] ?? null;
      } catch {
        await this.emitAudit({
          actorId: null,
          actorKind: 'system',
          action: 'mcp.auth_denied',
          outcome: 'refused',
          reason: 'invalid_redirect_uri',
          detail: { client_id: input.client_id },
        });
        throw new McpAuthError(400, 'invalid_grant', 'Invalid redirect_uri');
      }
    }

    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const codeHash = sha256Hex(input.code);
    const derivedChallenge = computePkceS256Challenge(input.code_verifier);

    const rawToken = `${MCP_ACCESS_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const tokenHash = sha256Hex(rawToken);
    const tokenExpiresIso = new Date(nowMs + this.accessTokenTtlSeconds * 1000).toISOString();

    let deniedReason: string | null = null;

    const exchanged = await this.atomicMutate(async (state) => {
      // Constant-time scan over auth codes
      let matchedIndex = -1;
      for (let i = 0; i < state.auth_codes.length; i += 1) {
        if (constantTimeStringEquals(state.auth_codes[i]!.code_hash, codeHash)) {
          matchedIndex = i;
        }
      }

      if (matchedIndex === -1) {
        deniedReason = 'invalid_auth_code';
        return { next: null, result: null };
      }

      const authCode = state.auth_codes[matchedIndex]!;
      // Single-use check: consume code unconditionally on any exchange attempt (even on mismatch)
      const nextCodes = state.auth_codes.filter((_, i) => i !== matchedIndex);

      if (authCode.used_at !== null || Date.parse(authCode.expires_at) <= nowMs) {
        deniedReason = 'expired_or_used_auth_code';
        return { next: { ...state, auth_codes: nextCodes }, result: null };
      }

      if (authCode.client_id !== input.client_id) {
        deniedReason = 'client_id_mismatch';
        return { next: { ...state, auth_codes: nextCodes }, result: null };
      }

      if (authCode.redirect_uri !== null && authCode.redirect_uri !== normalizedTokenRedirectUri) {
        deniedReason = 'redirect_uri_mismatch';
        return { next: { ...state, auth_codes: nextCodes }, result: null };
      }

      const client = state.clients.find((c) => c.id === authCode.client_id);
      if (!client || client.revoked_at !== null) {
        deniedReason = 'revoked_client';
        return { next: { ...state, auth_codes: nextCodes }, result: null };
      }

      if (
        authCode.code_challenge_method !== 'S256'
        || !constantTimeStringEquals(authCode.code_challenge, derivedChallenge)
      ) {
        deniedReason = 'pkce_verification_failed';
        return { next: { ...state, auth_codes: nextCodes }, result: null };
      }

      const liveTokens = state.access_tokens
        .filter((t) => t.revoked_at === null && Date.parse(t.expires_at) > nowMs)
        .slice(0, MAX_ACTIVE_TOKENS_PER_TENANT - 1);

      const newToken: StoredMcpAccessToken = {
        id: uuidv7(),
        token_hash: tokenHash,
        client_id: client.id,
        scopes: [...authCode.scopes],
        created_at: nowDate.toISOString(),
        expires_at: tokenExpiresIso,
        revoked_at: null,
      };

      return {
        next: {
          ...state,
          auth_codes: nextCodes,
          access_tokens: [newToken, ...liveTokens],
        },
        result: {
          access_token: rawToken,
          token_type: 'Bearer' as const,
          expires_in: this.accessTokenTtlSeconds,
          scope: authCode.scopes.join(' '),
        },
      };
    });

    if (!exchanged) {
      await this.emitAudit({
        actorId: null,
        actorKind: 'system',
        action: 'mcp.auth_denied',
        outcome: 'refused',
        reason: deniedReason ?? 'invalid_grant',
        detail: { client_id: input.client_id },
      });
      throw new McpAuthError(400, 'invalid_grant', 'Authorization code is invalid, expired, already used, or failed PKCE verification');
    }

    return exchanged;
  }

  /**
   * Verifies a Bearer access token with constant-time SHA-256 comparison (`timingSafeEqual`).
   * Returns `null` if invalid, expired, or owning client is revoked.
   */
  async verifyBearerToken(rawToken: string | null): Promise<VerifiedMcpToken | null> {
    if (!rawToken || !rawToken.startsWith(MCP_ACCESS_TOKEN_PREFIX)) return null;
    const candidateHash = sha256Hex(rawToken);
    const nowMs = this.now().getTime();
    const state = await this.store.load();

    let matched: StoredMcpAccessToken | null = null;
    for (const tok of state.access_tokens) {
      if (constantTimeStringEquals(tok.token_hash, candidateHash)) {
        matched = tok;
      }
    }
    if (!matched) return null;
    if (matched.revoked_at !== null) return null;
    if (Date.parse(matched.expires_at) <= nowMs) return null;

    const client = state.clients.find((c) => c.id === matched.client_id);
    if (!client || client.revoked_at !== null) return null;

    const nowIso = new Date(nowMs).toISOString();
    if (this.lastUsedByClientId.size >= MAX_MCP_CLIENTS_PER_TENANT * 2) {
      this.lastUsedByClientId.clear();
    }
    this.lastUsedByClientId.set(client.id, nowIso);

    return {
      token_id: matched.id,
      client: this.toPublicClient(client),
      scopes: [...matched.scopes],
      expires_at: matched.expires_at,
    };
  }
}
