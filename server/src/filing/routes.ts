// GB5 (V2-10, V2-26, V2-29): HTTP routes for unified Google Drive + Mac filing.
// Mounted under `/api/v1` via `mountFilingRoutes(api, deps)`.
import type { Context, Hono } from 'hono';
import type { FilingTarget, NamBoxApi } from '../../../web/src/api/contract.js';
import { ApiError } from '../../../web/src/api/errors.js';
import type { Actor } from '../db/records.js';
import {
  assertAllowedDriveScope,
  buildDriveAuthUrl,
  createDrivePkceState,
  deleteGDriveToken,
  GDRIVE_READONLY_SCOPE,
  GDRIVE_REQUIRED_SCOPE,
  GDriveApiError,
  GDriveScopeError,
  hasDriveReadonlyScope,
  loadGDriveToken,
  saveGDriveToken,
  verifyOAuthState,
  wipeBuffer,
  type GDriveClient,
  type GDriveSecretStore,
} from './gdrive.js';
import {
  buildFilingTargetPreview,
  DEFAULT_FILING_ROOT,
  FilingPathError,
} from './indiaFy.js';
import {
  proposeUnifiedFiling,
  type ExecuteFilingOutcome,
} from './orchestrator.js';
import { ServerPdfUnlockError, type ServerPdfUnlocker } from './serverPdfUnlock.js';

export interface DrivePkceEntry {
  codeVerifier: string;
  allowReadonly: boolean;
  expiresAt: number;
}

/**
 * Bounded, single-use in-memory PKCE store for Google Drive OAuth callbacks (V2-25).
 * Enforces constant-time state lookup via `verifyOAuthState`, 10-minute TTL, max 50 entries,
 * and immediate deletion on consume.
 */
export class DrivePkceStore {
  private readonly entries = new Map<string, DrivePkceEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    this.maxEntries = opts.maxEntries ?? 50;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(currentNow: number): void {
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= currentNow) {
        this.entries.delete(k);
      }
    }
  }

  put(state: string, codeVerifier: string, allowReadonly = false): void {
    const currentNow = this.now();
    this.prune(currentNow);
    if (!this.entries.has(state) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(state, {
      codeVerifier,
      allowReadonly,
      expiresAt: currentNow + this.ttlMs,
    });
  }

  consume(receivedState: string): DrivePkceEntry | null {
    if (!receivedState) return null;
    const currentNow = this.now();
    let matchedKey: string | null = null;
    let matchedEntry: DrivePkceEntry | null = null;
    for (const [storedState, entry] of this.entries) {
      if (verifyOAuthState(storedState, receivedState)) {
        matchedKey = storedState;
        matchedEntry = entry;
      }
    }
    if (matchedKey !== null) {
      this.entries.delete(matchedKey);
    }
    this.prune(currentNow);
    if (!matchedEntry || matchedEntry.expiresAt <= currentNow) {
      return null;
    }
    return matchedEntry;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface FilingRouteDeps {
  records?: Pick<NamBoxApi, 'createActionProposal'>;
  secretStore?: GDriveSecretStore;
  tenantId?: string;
  gdrive?: GDriveClient;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthRedirectUri?: string;
  /** Bounded single-use PKCE store for `/filing/drive/auth-url` and `/filing/drive/callback`. */
  pkceStore?: DrivePkceStore;
  /** Injectable fetch implementation for Google OAuth token exchange in tests. */
  oauthTokenFetch?: typeof globalThis.fetch;
  rootFolderName?: string;
  /** Whether a Mac helper device is available/paired. */
  macAvailable?: boolean | (() => boolean | Promise<boolean>);
  /** Explicit tenant opt-in flag for Google Drive `drive.readonly` scope (default false). */
  allowGDriveReadonly?: boolean | (() => boolean | Promise<boolean>);
  /** W2-D4 opt-in flag for server-side in-memory PDF unlock (default false). */
  allowServerPdfUnlock?: boolean | (() => Promise<boolean>);
  /** W2-D4 optional in-memory PyMuPDF unlock client (only used when opted in). */
  serverPdfUnlocker?: ServerPdfUnlocker;
  /** W2-D4 optional sealed password resolver (only invoked when allowServerPdfUnlock === true). */
  resolvePdfPassword?: (proposal: import('../../../web/src/api/contract.js').ActionProposal) => Promise<string | null>;
  /** Optional approved pdf.file proposal executor (executes via executeApprovedFiling). */
  executeProposal?: (
    proposalId: string,
    opts?: { unlockedPdfBytes?: Buffer },
  ) => Promise<ExecuteFilingOutcome>;
  /** Called with generated PKCE verifier (never returned in HTTP response). */
  onPkceCreated?: (state: string, codeVerifier: string, meta?: { allowReadonly: boolean }) => void | Promise<void>;
  /** Called after token removal and cache flush on disconnect. */
  onDisconnected?: () => void | Promise<void>;
  /** Optional hook fired after POST /filing/propose creates a pending proposal (e.g. SSE invalidation). */
  onProposalCreated?: () => void;
  /** Resolves the actor for SecretStore audit events. */
  actor?: Actor;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SENSITIVE_PASSWORD_KEY_RE = /(?:pass(?:word|phrase)|pdf_?pw)/i;

/** Recursively checks request JSON for any password/passphrase key so PDF passwords never reach the server. */
function containsSensitivePasswordKey(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => containsSensitivePasswordKey(item, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // Allow the exact boolean metadata field `password_protected` (reject non-booleans at any depth).
    if (k.toLowerCase() === 'password_protected') {
      if (typeof v !== 'boolean') return true;
      continue;
    }
    if (SENSITIVE_PASSWORD_KEY_RE.test(k)) return true;
    if (containsSensitivePasswordKey(v, depth + 1)) return true;
  }
  return false;
}

async function readJson(c: Context): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return {
      ok: false,
      response: c.json({ code: 'invalid_json', message: 'Request body must be valid JSON' }, 400),
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Request body must be a JSON object');
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

/**
 * Mounts GB5 filing endpoints under `/api/v1`:
 * - GET  `/filing/status`
 * - POST `/filing/preview`
 * - POST `/filing/drive/auth-url`
 * - GET  `/filing/drive/callback`
 * - POST `/filing/drive/callback`
 * - POST `/filing/drive/disconnect`
 * - POST `/filing/propose`
 */
export function mountFilingRoutes(api: Hono, deps: FilingRouteDeps = {}): void {
  const rootFolderName = deps.rootFolderName ?? deps.gdrive?.getStatus().rootFolderName ?? DEFAULT_FILING_ROOT;
  const actor: Actor = deps.actor ?? (deps.tenantId ? { id: deps.tenantId, kind: 'owner' } : { id: null, kind: 'system' });
  const oauthTokenFetch = deps.oauthTokenFetch ?? ((...args) => globalThis.fetch(...args));
  let disconnectEpoch = 0;

  api.get('/filing/status', async (c) => {
    let connected = false;
    let scope: string = GDRIVE_REQUIRED_SCOPE;
    let resolvedRoot = rootFolderName;

    if (deps.secretStore && deps.tenantId) {
      try {
        const token = await loadGDriveToken(deps.secretStore, deps.tenantId);
        if (token) {
          connected = true;
          scope = token.scope;
          if (token.root_folder_name) resolvedRoot = token.root_folder_name;
        }
      } catch {
        // Never leak token parsing errors or secrets to client.
        connected = false;
      }
    }

    const macAvailable = typeof deps.macAvailable === 'function'
      ? await deps.macAvailable()
      : (deps.macAvailable ?? false);

    return c.json({
      gdrive: {
        connected,
        scope,
        has_readonly_scope: connected && hasDriveReadonlyScope(scope),
        root_folder_name: resolvedRoot,
      },
      mac: {
        available: macAvailable,
      },
    });
  });

  api.post('/filing/preview', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    try {
      const preview = buildFilingTargetPreview({
        workspace: typeof body.workspace === 'string' ? body.workspace : 'General',
        category: typeof body.category === 'string' ? body.category : 'General',
        permanent: body.permanent === true,
        documentDate: typeof body.document_date === 'string' ? body.document_date : null,
        allowMissingDocumentDate: body.allow_missing_document_date === true,
        fallbackDate: typeof body.fallback_date === 'string' ? body.fallback_date : null,
        entity: typeof body.entity === 'string' ? body.entity : 'Document',
        docType: typeof body.doc_type === 'string' ? body.doc_type : 'File',
        shortRef: typeof body.short_ref === 'string' ? body.short_ref : null,
        ...(typeof body.extension === 'string' ? { extension: body.extension } : {}),
        ...(typeof body.root_folder === 'string' ? { rootFolder: body.root_folder } : {}),
        ...(typeof body.custom_folder_path === 'string' ? { customFolderPath: body.custom_folder_path } : {}),
      });
      return c.json({
        fy_folder: preview.fyFolder,
        folder_path: preview.folderPath,
        file_name: preview.fileName,
        full_path: preview.fullPath,
        segments: preview.segments,
        permanent: preview.permanent,
        document_date_used: preview.documentDateUsed,
      });
    } catch (err) {
      if (err instanceof FilingPathError) {
        return c.json({ code: 'invalid_filing_path', message: err.message }, 422);
      }
      throw err;
    }
  });

  api.post('/filing/drive/auth-url', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (body.scope !== undefined && typeof body.scope !== 'string') {
      return c.json(
        { code: 'invalid_scope', message: `Scope must be "${GDRIVE_REQUIRED_SCOPE}" only.` },
        422,
      );
    }
    if (body.include_readonly !== undefined && typeof body.include_readonly !== 'boolean') {
      return c.json(
        { code: 'invalid_params', message: 'include_readonly must be a boolean.' },
        422,
      );
    }
    const clientId = deps.oauthClientId?.trim();
    const redirectUri = deps.oauthRedirectUri?.trim();
    if (!clientId || !redirectUri) {
      return c.json(
        { code: 'gdrive_not_configured', message: 'Google Drive OAuth is not configured on this server.' },
        503,
      );
    }
    if (!deps.pkceStore && !deps.onPkceCreated) {
      return c.json(
        { code: 'gdrive_oauth_not_configured', message: 'Google Drive OAuth PKCE storage is not configured on this server.' },
        503,
      );
    }

    const allowReadonly = typeof deps.allowGDriveReadonly === 'function'
      ? Boolean(await deps.allowGDriveReadonly())
      : deps.allowGDriveReadonly === true;
    const requestedScopeHasReadonly = typeof body.scope === 'string' && hasDriveReadonlyScope(body.scope);
    if ((body.include_readonly === true || requestedScopeHasReadonly) && !allowReadonly) {
      return c.json(
        {
          code: 'invalid_scope',
          message: 'Enable the Inbox-Drop drive.readonly opt-in in Settings first.',
        },
        422,
      );
    }

    const effectiveAllowReadonly = allowReadonly && body.include_readonly !== false;
    const rawScope = typeof body.scope === 'string'
      ? (body.include_readonly === true ? `${body.scope} ${GDRIVE_READONLY_SCOPE}` : body.scope)
      : (effectiveAllowReadonly
        ? `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`
        : GDRIVE_REQUIRED_SCOPE);

    const pkce = createDrivePkceState();
    try {
      const normalizedScope = assertAllowedDriveScope(rawScope, {
        allowReadonly: effectiveAllowReadonly,
      });
      const authUrl = buildDriveAuthUrl({
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
        scope: normalizedScope,
        allowReadonly: effectiveAllowReadonly,
      });
      deps.pkceStore?.put(pkce.state, pkce.codeVerifier, effectiveAllowReadonly);
      await deps.onPkceCreated?.(pkce.state, pkce.codeVerifier, {
        allowReadonly: effectiveAllowReadonly,
      });
      // Never return code_verifier over HTTP.
      return c.json({
        auth_url: authUrl,
        state: pkce.state,
        scope: normalizedScope,
        code_challenge_method: pkce.codeChallengeMethod,
      });
    } catch (err) {
      if (err instanceof GDriveScopeError) {
        return c.json({ code: 'invalid_scope', message: err.message }, 422);
      }
      throw err;
    }
  });

  type DriveCallbackExchangeOutcome =
    | { ok: true; scope: string; hasReadonlyScope: boolean }
    | { ok: false; status: 400 | 409 | 422 | 502 | 503; code: string; message: string };

  async function completeDriveOAuthCallback(
    code: string,
    state: string,
  ): Promise<DriveCallbackExchangeOutcome> {
    const trimmedCode = code.trim();
    const trimmedState = state.trim();
    if (!trimmedCode || !trimmedState) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_oauth_callback',
        message: 'Google Drive OAuth callback requires non-empty code and state.',
      };
    }
    const clientId = deps.oauthClientId?.trim();
    const clientSecret = deps.oauthClientSecret?.trim();
    const redirectUri = deps.oauthRedirectUri?.trim();
    if (!clientId || !clientSecret || !redirectUri || !deps.pkceStore || !deps.secretStore || !deps.tenantId) {
      return {
        ok: false,
        status: 503,
        code: 'gdrive_oauth_not_configured',
        message: 'Google Drive OAuth callback is not configured on this server.',
      };
    }

    const pkce = deps.pkceStore.consume(trimmedState);
    if (!pkce) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_oauth_state',
        message: 'Invalid or expired Google Drive OAuth state. Please try connecting again.',
      };
    }

    const epoch = disconnectEpoch;
    let tokenRes: Response;
    try {
      tokenRes = await oauthTokenFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: trimmedCode,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          code_verifier: pkce.codeVerifier,
          grant_type: 'authorization_code',
        }).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      return {
        ok: false,
        status: 502,
        code: 'gdrive_token_exchange_failed',
        message: 'Google Drive token exchange failed. Please try connecting again.',
      };
    }
    if (!tokenRes.ok) {
      return {
        ok: false,
        status: 502,
        code: 'gdrive_token_exchange_failed',
        message: 'Google Drive token exchange failed. Please try connecting again.',
      };
    }
    const tokenJson = (await tokenRes.json().catch(() => null)) as {
      access_token?: unknown;
      refresh_token?: unknown;
      expires_in?: unknown;
      scope?: unknown;
    } | null;
    if (!tokenJson || typeof tokenJson.access_token !== 'string' || !tokenJson.access_token) {
      return {
        ok: false,
        status: 502,
        code: 'gdrive_token_exchange_failed',
        message: 'Google Drive token exchange did not return an access token.',
      };
    }

    const tenantAllowsReadonly = typeof deps.allowGDriveReadonly === 'function'
      ? Boolean(await deps.allowGDriveReadonly())
      : deps.allowGDriveReadonly === true;
    const allowReadonly = pkce.allowReadonly && tenantAllowsReadonly;
    const rawScope = typeof tokenJson.scope === 'string' ? tokenJson.scope : '';
    const expiresAt = typeof tokenJson.expires_in === 'number' && tokenJson.expires_in > 0
      ? new Date(Date.now() + tokenJson.expires_in * 1000).toISOString()
      : undefined;

    if (disconnectEpoch !== epoch) {
      return {
        ok: false,
        status: 409,
        code: 'gdrive_disconnected',
        message: 'Google Drive was disconnected while authorization was completing.',
      };
    }

    let normalizedScope: string;
    try {
      normalizedScope = assertAllowedDriveScope(rawScope, { allowReadonly });
      await saveGDriveToken(
        deps.secretStore,
        deps.tenantId,
        {
          access_token: tokenJson.access_token,
          ...(typeof tokenJson.refresh_token === 'string' && tokenJson.refresh_token
            ? { refresh_token: tokenJson.refresh_token }
            : {}),
          scope: normalizedScope,
          ...(expiresAt ? { expires_at: expiresAt } : {}),
          root_folder_name: rootFolderName,
        },
        actor,
        { allowReadonly },
      );
    } catch (err) {
      if (err instanceof GDriveScopeError) {
        return {
          ok: false,
          status: 422,
          code: 'invalid_scope',
          message: err.message,
        };
      }
      throw err;
    }

    deps.gdrive?.clearCache();
    return {
      ok: true,
      scope: normalizedScope,
      hasReadonlyScope: hasDriveReadonlyScope(normalizedScope),
    };
  }

  api.get('/filing/drive/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const oauthError = c.req.query('error')?.trim();
    if (oauthError) {
      return c.redirect('/settings', 302);
    }
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    const outcome = await completeDriveOAuthCallback(code, state);
    if (!outcome.ok) {
      return c.json({ code: outcome.code, message: outcome.message }, outcome.status);
    }
    return c.redirect('/settings', 302);
  });

  api.post('/filing/drive/callback', async (c) => {
    c.header('Cache-Control', 'no-store');
    const parsed = await readJson(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const code = typeof body.code === 'string' ? body.code : '';
    const state = typeof body.state === 'string' ? body.state : '';
    const outcome = await completeDriveOAuthCallback(code, state);
    if (!outcome.ok) {
      return c.json({ code: outcome.code, message: outcome.message }, outcome.status);
    }
    return c.json({
      ok: true,
      connected: true,
      scope: outcome.scope,
      has_readonly_scope: outcome.hasReadonlyScope,
    });
  });

  api.post('/filing/drive/disconnect', async (c) => {
    const parsed = await readJson(c);
    if (!parsed.ok) return parsed.response;
    disconnectEpoch += 1;
    let removed = false;
    if (deps.secretStore && deps.tenantId) {
      removed = await deleteGDriveToken(deps.secretStore, deps.tenantId, actor);
    }
    const cacheCleared = Boolean(deps.gdrive);
    deps.gdrive?.clearCache();
    deps.pkceStore?.clear();
    await deps.onDisconnected?.();
    return c.json({
      ok: true,
      connected: false,
      removed,
      cache_cleared: cacheCleared,
    });
  });

  api.post('/filing/propose', async (c) => {
    if (!deps.records) {
      return c.json({ code: 'not_built', message: 'Filing proposals require a configured record store.' }, 501);
    }
    const parsed = await readJson(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    // Recursively reject any attempt to send a PDF password/passphrase to the server (Decision A2).
    if (containsSensitivePasswordKey(body)) {
      return c.json(
        { code: 'password_not_allowed', message: 'PDF passwords stay strictly on your Mac and are never sent to the server.' },
        422,
      );
    }
    if (body.password_protected !== undefined && typeof body.password_protected !== 'boolean') {
      return c.json(
        { code: 'invalid_params', message: 'password_protected must be a boolean.' },
        422,
      );
    }
    const serverUnlockAllowed = Boolean(
      deps.serverPdfUnlocker
      && (typeof deps.allowServerPdfUnlock === 'function'
        ? await deps.allowServerPdfUnlock()
        : deps.allowServerPdfUnlock === true),
    );
    if (body.target === 'gdrive' && body.password_protected === true && !serverUnlockAllowed) {
      return c.json(
        { code: 'invalid_params', message: 'Password-protected PDFs must target mac or both so your Mac helper can unlock them first.' },
        422,
      );
    }

    const idempotencyKey = c.req.header('idempotency-key')
      ?? (typeof body.idempotency_key === 'string' ? body.idempotency_key : '');
    if (!idempotencyKey.trim()) {
      return c.json({ code: 'invalid_params', message: 'Idempotency-Key header is required.' }, 422);
    }

    const mailId = typeof body.mail_id === 'string' ? body.mail_id : '';
    const attachmentName = typeof body.attachment_name === 'string' ? body.attachment_name : '';
    const attachmentHash = typeof body.attachment_hash === 'string' ? body.attachment_hash.trim() : '';
    if (!mailId.trim() || !attachmentName.trim() || !attachmentHash) {
      return c.json(
        { code: 'invalid_params', message: 'mail_id, attachment_name, and attachment_hash are required.' },
        422,
      );
    }
    if (!SHA256_HEX_RE.test(attachmentHash)) {
      return c.json(
        { code: 'invalid_params', message: 'attachment_hash must be a valid 64-character hex SHA-256 digest.' },
        422,
      );
    }

    try {
      const proposal = await proposeUnifiedFiling(
        { createActionProposal: deps.records.createActionProposal.bind(deps.records) },
        {
          mailId,
          attachmentName,
          attachmentHash: attachmentHash.toLowerCase(),
          target: body.target as FilingTarget,
          ...(typeof body.workspace === 'string' ? { workspace: body.workspace } : {}),
          ...(typeof body.category === 'string' ? { category: body.category } : {}),
          permanent: body.permanent === true,
          documentDate: typeof body.document_date === 'string' ? body.document_date : null,
          allowMissingDocumentDate: body.allow_missing_document_date === true,
          fallbackDate: typeof body.fallback_date === 'string' ? body.fallback_date : null,
          ...(typeof body.entity === 'string' ? { entity: body.entity } : {}),
          ...(typeof body.doc_type === 'string' ? { docType: body.doc_type } : {}),
          shortRef: typeof body.short_ref === 'string' ? body.short_ref : null,
          ...(typeof body.extension === 'string' ? { extension: body.extension } : {}),
          ...(typeof body.folder === 'string' ? { folder: body.folder } : {}),
          fileName: typeof body.file_name === 'string' ? body.file_name : null,
          passwordProtected: body.password_protected === true,
          ...(serverUnlockAllowed ? { allowServerPdfUnlock: true } : {}),
          ...(typeof body.rationale === 'string' ? { rationale: body.rationale } : {}),
          aboutRecordId: typeof body.about_record_id === 'string' ? body.about_record_id : null,
          idempotencyKey,
        },
      );
      deps.onProposalCreated?.();
      return c.json(proposal, 201);
    } catch (err) {
      if (err instanceof FilingPathError) {
        return c.json({ code: 'invalid_filing_path', message: err.message }, 422);
      }
      if (err instanceof ApiError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      throw err;
    }
  });

  api.post('/filing/execute/:id', async (c) => {
    if (!deps.executeProposal) {
      return c.json({ code: 'not_built', message: 'Filing execution is not configured.' }, 501);
    }
    const proposalId = c.req.param('id')?.trim() ?? '';
    if (!proposalId) {
      return c.json({ code: 'invalid_params', message: 'Proposal id is required.' }, 422);
    }
    let unlockedPdfBytes: Buffer | undefined;
    const rawBody = await c.req.text();
    if (rawBody.trim() !== '') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ code: 'invalid_json', message: 'Request body must be valid JSON.' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ code: 'invalid_params', message: 'Request body must be a JSON object.' }, 422);
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.unlocked_pdf_base64 !== undefined) {
        if (typeof obj.unlocked_pdf_base64 !== 'string' || !obj.unlocked_pdf_base64.trim()) {
          return c.json({ code: 'invalid_params', message: 'unlocked_pdf_base64 must be a non-empty base64 string.' }, 422);
        }
        unlockedPdfBytes = Buffer.from(obj.unlocked_pdf_base64.trim(), 'base64');
        if (unlockedPdfBytes.length === 0) {
          return c.json({ code: 'invalid_params', message: 'unlocked_pdf_base64 decoded to empty bytes.' }, 422);
        }
      }
    }
    try {
      const outcome = await deps.executeProposal(
        proposalId,
        unlockedPdfBytes ? { unlockedPdfBytes } : undefined,
      );
      deps.onProposalCreated?.();
      return c.json(outcome, 200);
    } catch (err) {
      if (err instanceof ServerPdfUnlockError) {
        if (err.code === 'invalid_password') {
          return c.json(
            { code: 'pdf_unlock_invalid_password', message: 'PDF password is missing or incorrect.' },
            422,
          );
        }
        if (err.code === 'payload_too_large' || err.status === 413) {
          return c.json(
            { code: 'pdf_unlock_payload_too_large', message: 'PDF exceeds server unlock size limit.' },
            413,
          );
        }
        return c.json(
          { code: 'pdf_unlock_failed', message: 'Server-side in-memory PDF unlock failed.' },
          502,
        );
      }
      if (err instanceof GDriveApiError && err.status === 401) {
        return c.json(
          {
            code: 'gdrive_reconnect_required',
            message: 'Google Drive access token expired; please reconnect Google Drive in Settings.',
          },
          401,
        );
      }
      if (err instanceof FilingPathError) {
        return c.json({ code: 'invalid_filing_path', message: err.message }, 422);
      }
      if (err instanceof ApiError) {
        return c.json({ code: err.code, message: err.message }, err.status);
      }
      if (err instanceof Error && /not found/i.test(err.message)) {
        return c.json({ code: 'not_found', message: err.message }, 404);
      }
      if (err instanceof Error && (/approved action proposal/i.test(err.message) || /kill switch/i.test(err.message))) {
        return c.json({ code: 'not_approved', message: err.message }, 409);
      }
      throw err;
    } finally {
      if (unlockedPdfBytes) wipeBuffer(unlockedPdfBytes);
    }
  });
}
