// GB5 (V2-10, V2-25, V2-29): Least-privilege Google Drive REST v3 OAuth & multipart upload client.
// - Uses Node 22 built-in fetch() and node:crypto (zero new npm packages).
// - Enforces OAuth scope `https://www.googleapis.com/auth/drive.file` ONLY.
// - Uses PKCE (S256) + CSRF state verified in constant time.
// - Stores tokens encrypted via SecretStore (`gdrive_oauth_token`, AES-256-GCM per tenant).
// - Scopes all operations strictly inside the NamBox root folder with a bounded-TTL folder cache
//   flushed deterministically on disconnect, 401, or explicit clearCache().
// - Zeroes every in-memory PDF/multipart buffer via .fill(0) in finally blocks.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Actor } from '../db/records.js';
import type { SecretStore } from '../secrets/store.js';
import {
  DEFAULT_FILING_ROOT,
  assertAllowedFilingPath,
  sanitizePathSegment,
} from './indiaFy.js';

export const GDRIVE_REQUIRED_SCOPE = 'https://www.googleapis.com/auth/drive.file' as const;
export const GDRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly' as const;
export const GDRIVE_TOKEN_SECRET_NAME = 'gdrive_oauth_token' as const;
export const GDRIVE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GDRIVE_FILES_ENDPOINT = 'https://www.googleapis.com/drive/v3/files';
export const GDRIVE_UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/drive/v3/files';
const GDRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

export class GDriveScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GDriveScopeError';
  }
}

export class GDriveApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GDriveApiError';
  }
}

/**
 * Enforces least-privilege scope: ONLY `https://www.googleapis.com/auth/drive.file`.
 * Rejects empty scopes and broader scopes such as `drive`, `drive.readonly`, or extras.
 */
export function assertDriveFileScopeOnly(scope: string): typeof GDRIVE_REQUIRED_SCOPE {
  if (typeof scope !== 'string') {
    throw new GDriveScopeError('Google Drive OAuth scope must be a string.');
  }
  const scopes = [...new Set(scope.trim().split(/\s+/).filter(Boolean))];
  if (scopes.length !== 1 || scopes[0] !== GDRIVE_REQUIRED_SCOPE) {
    throw new GDriveScopeError(
      `Only the least-privilege scope "${GDRIVE_REQUIRED_SCOPE}" is allowed.`,
    );
  }
  return GDRIVE_REQUIRED_SCOPE;
}

/** Returns true when `scope` contains the opt-in `drive.readonly` OAuth scope token. */
export function hasDriveReadonlyScope(scope: string): boolean {
  if (typeof scope !== 'string') return false;
  return scope.trim().split(/\s+/).includes(GDRIVE_READONLY_SCOPE);
}

/**
 * Enforces allowed Google Drive OAuth scopes:
 * - Default (`allowReadonly !== true`): delegates strictly to `assertDriveFileScopeOnly` (`drive.file` ONLY).
 * - Opt-in (`allowReadonly === true`): accepts ONLY `{ drive.file }` or `{ drive.file, drive.readonly }`,
 *   normalizing order to `drive.file` or `drive.file drive.readonly`, and still rejects empty scopes,
 *   `drive.readonly` alone, broad `drive` write-all, `drive.metadata`, or any extra scope.
 */
export function assertAllowedDriveScope(
  scope: string,
  opts?: { allowReadonly?: boolean },
): string {
  if (opts?.allowReadonly !== true) {
    return assertDriveFileScopeOnly(scope);
  }
  if (typeof scope !== 'string') {
    throw new GDriveScopeError('Google Drive OAuth scope must be a string.');
  }
  const scopes = [...new Set(scope.trim().split(/\s+/).filter(Boolean))];
  if (scopes.length === 0) {
    throw new GDriveScopeError(
      `Google Drive OAuth scope must be "${GDRIVE_REQUIRED_SCOPE}" or "${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}".`,
    );
  }
  const allowed = new Set<string>([GDRIVE_REQUIRED_SCOPE, GDRIVE_READONLY_SCOPE]);
  for (const token of scopes) {
    if (!allowed.has(token)) {
      throw new GDriveScopeError(
        `Only "${GDRIVE_REQUIRED_SCOPE}" (and opt-in "${GDRIVE_READONLY_SCOPE}") are allowed.`,
      );
    }
  }
  if (!scopes.includes(GDRIVE_REQUIRED_SCOPE)) {
    throw new GDriveScopeError(
      `Google Drive OAuth scope must include "${GDRIVE_REQUIRED_SCOPE}".`,
    );
  }
  return scopes.includes(GDRIVE_READONLY_SCOPE)
    ? `${GDRIVE_REQUIRED_SCOPE} ${GDRIVE_READONLY_SCOPE}`
    : GDRIVE_REQUIRED_SCOPE;
}

export interface DrivePkceState {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
}

/** Generates a fresh PKCE (S256) verifier/challenge pair and CSRF state token. */
export function createDrivePkceState(): DrivePkceState {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  return {
    state,
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  };
}

/** Constant-time CSRF state check for OAuth callbacks. */
export function verifyOAuthState(expectedState: string, receivedState: string): boolean {
  if (!expectedState || !receivedState) return false;
  const a = Buffer.from(expectedState, 'utf8');
  const b = Buffer.from(receivedState, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Builds a Google OAuth 2.0 authorization URL locked to allowed Drive scopes + PKCE `S256`. */
export function buildDriveAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
  allowReadonly?: boolean;
}): string {
  const scope = assertAllowedDriveScope(opts.scope ?? GDRIVE_REQUIRED_SCOPE, {
    allowReadonly: opts.allowReadonly === true,
  });
  if (!opts.clientId.trim()) throw new Error('Google OAuth clientId is required.');
  if (!opts.redirectUri.trim()) throw new Error('Google OAuth redirectUri is required.');
  if (!opts.codeChallenge.trim()) throw new Error('PKCE codeChallenge is required.');
  if (!opts.state.trim()) throw new Error('OAuth CSRF state is required.');

  const url = new URL(GDRIVE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', opts.clientId.trim());
  url.searchParams.set('redirect_uri', opts.redirectUri.trim());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scope);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', opts.codeChallenge.trim());
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', opts.state.trim());
  return url.toString();
}

export interface StoredGDriveToken {
  access_token: string;
  refresh_token?: string;
  scope: string;
  expires_at?: string;
  root_folder_id?: string;
  root_folder_name?: string;
}

/** Minimal SecretStore interface used for sealing/opening the Google Drive OAuth token. */
export type GDriveSecretStore = Pick<SecretStore, 'put' | 'get' | 'remove'>;

/** Seals the OAuth token JSON in SecretStore under `gdrive_oauth_token` after scope enforcement. */
export async function saveGDriveToken(
  store: GDriveSecretStore,
  tenantId: string,
  token: StoredGDriveToken,
  actor: Actor,
  opts?: { allowReadonly?: boolean },
): Promise<void> {
  if (!token.access_token || typeof token.access_token !== 'string') {
    throw new Error('Google Drive token requires a non-empty access_token.');
  }
  const scope = assertAllowedDriveScope(token.scope, {
    allowReadonly: opts?.allowReadonly === true,
  });
  const payload: StoredGDriveToken = {
    access_token: token.access_token,
    scope,
    ...(token.refresh_token ? { refresh_token: token.refresh_token } : {}),
    ...(token.expires_at ? { expires_at: token.expires_at } : {}),
    ...(token.root_folder_id ? { root_folder_id: token.root_folder_id } : {}),
    ...(token.root_folder_name ? { root_folder_name: token.root_folder_name } : {}),
  };
  await store.put(tenantId, GDRIVE_TOKEN_SECRET_NAME, JSON.stringify(payload), actor);
}

/** Loads and validates the encrypted Google Drive OAuth token; never logs token contents. */
export async function loadGDriveToken(
  store: GDriveSecretStore,
  tenantId: string,
  opts?: { allowReadonly?: boolean },
): Promise<StoredGDriveToken | null> {
  const raw = await store.get(tenantId, GDRIVE_TOKEN_SECRET_NAME);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Stored Google Drive token is unreadable.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored Google Drive token has an invalid shape.');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.access_token !== 'string' || !obj.access_token) {
    throw new Error('Stored Google Drive token is missing access_token.');
  }
  const allowReadonly = opts?.allowReadonly ?? true;
  const scope = assertAllowedDriveScope(typeof obj.scope === 'string' ? obj.scope : '', {
    allowReadonly,
  });
  return {
    access_token: obj.access_token,
    scope,
    ...(typeof obj.refresh_token === 'string' ? { refresh_token: obj.refresh_token } : {}),
    ...(typeof obj.expires_at === 'string' ? { expires_at: obj.expires_at } : {}),
    ...(typeof obj.root_folder_id === 'string' ? { root_folder_id: obj.root_folder_id } : {}),
    ...(typeof obj.root_folder_name === 'string' ? { root_folder_name: obj.root_folder_name } : {}),
  };
}

/** Deletes the encrypted Google Drive OAuth token from SecretStore. */
export async function deleteGDriveToken(
  store: GDriveSecretStore,
  tenantId: string,
  actor: Actor,
): Promise<boolean> {
  return store.remove(tenantId, GDRIVE_TOKEN_SECRET_NAME, actor);
}

/** Bounded-TTL cache for Google Drive folder IDs (V2-25). Cleared deterministically on disconnect/401. */
export class FolderIdCache {
  private readonly entries = new Map<string, { id: string; expiresAt: number }>();

  constructor(
    private readonly options: {
      ttlMs?: number;
      maxEntries?: number;
      now?: () => number;
    } = {},
  ) {}

  private get ttlMs(): number {
    return this.options.ttlMs ?? 5 * 60_000;
  }

  private get maxEntries(): number {
    return this.options.maxEntries ?? 256;
  }

  private get now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  get(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now) {
      this.entries.delete(key);
      return null;
    }
    return entry.id;
  }

  set(key: string, id: string): void {
    const currentNow = this.now;
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= currentNow) this.entries.delete(k);
    }
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(key, { id, expiresAt: currentNow + this.ttlMs });
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface GDriveUploadInput {
  folderPath: string;
  fileName: string;
  bytes: Buffer;
  sha256?: string;
}

export interface GDriveUploadResult {
  fileId: string;
  name: string;
  folderPath: string;
  sha256: string;
  sizeBytes: number;
  webViewLink?: string;
}

export const MAX_GDRIVE_DROP_FILE_BYTES = 15 * 1024 * 1024; // 15 MiB hard cap (W2-D7)

export interface GDriveListedFile {
  fileId: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  modifiedTime?: string;
  md5Checksum?: string;
}

export interface GDriveDocumentUploadInput {
  folderPath: string;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  /** Optional Google Drive target MIME type (e.g. `application/vnd.google-apps.document` for Google Docs conversion). */
  targetMimeType?: string;
  /** Optional private Google Drive appProperties (e.g. `{ nambox_proposal_id }` for idempotent retry reconciliation). */
  appProperties?: Record<string, string>;
}

export interface GDriveClient {
  ensureFolderPath(folderPath: string): Promise<{ folderId: string; folderPath: string }>;
  uploadPdf(input: GDriveUploadInput): Promise<GDriveUploadResult>;
  uploadDocument?(input: GDriveDocumentUploadInput): Promise<GDriveUploadResult>;
  findFileByAppProperty?(key: string, value: string): Promise<GDriveUploadResult | null>;
  downloadPdf<T>(fileId: string, consume: (bytes: Buffer) => Promise<T>): Promise<T>;
  listFolderFiles?(folderId: string, opts?: { pageSize?: number; maxPages?: number }): Promise<GDriveListedFile[]>;
  downloadFileBytes?<T>(
    fileId: string,
    consume: (bytes: Buffer) => Promise<T>,
    opts?: { maxBytes?: number },
  ): Promise<T>;
  getStatus(): { rootFolderName: string; scope: typeof GDRIVE_REQUIRED_SCOPE };
  clearCache(): void;
}

/** Wipes a Buffer/Uint8Array in place. */
export function wipeBuffer(buf: Buffer | Uint8Array | null | undefined): void {
  if (buf && buf.byteLength > 0) {
    buf.fill(0);
  }
}

/** Computes SHA-256 hex digest of a PDF buffer without retaining a copy. */
export function hashPdfBytes(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function escapeDriveQueryValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

function validateFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Unsafe Drive upload filename.');
  }
  return trimmed;
}

export const DEFAULT_GDRIVE_TIMEOUT_MS = 30_000;

export interface HttpGDriveClientOptions {
  rootFolderName?: string;
  getAccessToken: () => Promise<string>;
  fetchFn?: typeof globalThis.fetch;
  onUnauthorized?: () => void;
  cache?: FolderIdCache;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  /** Per-request timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
}

/**
 * Production Google Drive REST v3 client built solely on Node 22 `fetch()` and `node:crypto`.
 * All folders and uploads are scoped strictly under `rootFolderName` (default `NamBox`).
 */
export class HttpGDriveClient implements GDriveClient {
  readonly rootFolderName: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly cache: FolderIdCache;
  private readonly timeoutMs: number;
  private readonly inFlightFolders = new Map<string, Promise<string>>();
  private cacheGen = 0;

  constructor(opts: HttpGDriveClientOptions) {
    this.rootFolderName = sanitizePathSegment(opts.rootFolderName ?? DEFAULT_FILING_ROOT, 'Root folder', 60);
    this.getAccessToken = opts.getAccessToken;
    this.fetchFn = opts.fetchFn ?? ((...args) => globalThis.fetch(...args));
    this.onUnauthorized = opts.onUnauthorized;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GDRIVE_TIMEOUT_MS;
    this.cache = opts.cache ?? new FolderIdCache({
      ...(opts.cacheTtlMs !== undefined ? { ttlMs: opts.cacheTtlMs } : {}),
      ...(opts.maxCacheEntries !== undefined ? { maxEntries: opts.maxCacheEntries } : {}),
    });
  }

  getStatus(): { rootFolderName: string; scope: typeof GDRIVE_REQUIRED_SCOPE } {
    return { rootFolderName: this.rootFolderName, scope: GDRIVE_REQUIRED_SCOPE };
  }

  clearCache(): void {
    this.cacheGen += 1;
    this.cache.clear();
    this.inFlightFolders.clear();
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const token = await this.getAccessToken();
    if (!token) {
      this.clearCache();
      throw new GDriveApiError('Google Drive is not connected.', 401);
    }
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    const res = await this.fetchFn(url, { ...init, headers, signal });
    if (res.status === 401) {
      // Deterministic cache flush on auth expiry or revocation (V2-25).
      this.clearCache();
      this.onUnauthorized?.();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    if (!res.ok) {
      throw new GDriveApiError(`Google Drive request failed (${res.status}).`, res.status);
    }
    return res;
  }

  private async findOrCreateFolder(name: string, parentId: string | null): Promise<string> {
    const cacheKey = `${parentId ?? 'ROOT'}/${name}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const existingPromise = this.inFlightFolders.get(cacheKey);
    if (existingPromise) return existingPromise;

    const gen = this.cacheGen;
    const work = (async () => {
      const queryParts = [
        `name = '${escapeDriveQueryValue(name)}'`,
        `mimeType = '${GDRIVE_FOLDER_MIME}'`,
        'trashed = false',
        parentId ? `'${escapeDriveQueryValue(parentId)}' in parents` : `'root' in parents`,
      ];

      const searchUrl = new URL(GDRIVE_FILES_ENDPOINT);
      searchUrl.searchParams.set('q', queryParts.join(' and '));
      searchUrl.searchParams.set('fields', 'files(id,name)');
      searchUrl.searchParams.set('pageSize', '1');
      searchUrl.searchParams.set('spaces', 'drive');

      const searchRes = await this.request(searchUrl.toString(), { method: 'GET' });
      const searchJson = (await searchRes.json()) as { files?: Array<{ id?: string }> };
      const existingId = searchJson.files?.[0]?.id;
      if (typeof existingId === 'string' && existingId.length > 0) {
        if (gen === this.cacheGen) this.cache.set(cacheKey, existingId);
        return existingId;
      }

      const createRes = await this.request(`${GDRIVE_FILES_ENDPOINT}?fields=id,name`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          mimeType: GDRIVE_FOLDER_MIME,
          parents: [parentId ?? 'root'],
        }),
      });
      const created = (await createRes.json()) as { id?: string };
      if (typeof created.id !== 'string' || !created.id) {
        throw new GDriveApiError('Google Drive did not return a folder ID.', 502);
      }
      if (gen === this.cacheGen) this.cache.set(cacheKey, created.id);
      return created.id;
    })().finally(() => {
      if (this.inFlightFolders.get(cacheKey) === work) {
        this.inFlightFolders.delete(cacheKey);
      }
    });

    this.inFlightFolders.set(cacheKey, work);
    return work;
  }

  async ensureFolderPath(folderPath: string): Promise<{ folderId: string; folderPath: string }> {
    const validated = assertAllowedFilingPath(folderPath);
    const segments = validated.split('/');
    // Avoid duplicating rootFolderName if caller already prefixed it.
    const relativeSegments = segments[0] === this.rootFolderName ? segments.slice(1) : segments;
    let parentId = await this.findOrCreateFolder(this.rootFolderName, null);
    for (const segment of relativeSegments) {
      parentId = await this.findOrCreateFolder(segment, parentId);
    }
    const fullPath = [this.rootFolderName, ...relativeSegments].join('/');
    return { folderId: parentId, folderPath: fullPath };
  }

  async uploadPdf(input: GDriveUploadInput): Promise<GDriveUploadResult> {
    const safeName = validateFileName(input.fileName);
    const { folderId, folderPath } = await this.ensureFolderPath(input.folderPath);
    const localSha256 = hashPdfBytes(input.bytes);
    if (input.sha256 && input.sha256.toLowerCase() !== localSha256.toLowerCase()) {
      throw new Error('PDF SHA-256 checksum mismatch before Google Drive upload.');
    }

    const boundary = `nambox_${randomBytes(16).toString('hex')}`;
    let preambleBuf: Buffer | null = null;
    let epilogueBuf: Buffer | null = null;
    let multipartBuf: Buffer | null = null;
    try {
      const metadata = JSON.stringify({
        name: safeName,
        parents: [folderId],
        mimeType: 'application/pdf',
      });
      preambleBuf = Buffer.from(
        `--${boundary}\r\n`
        + 'Content-Type: application/json; charset=UTF-8\r\n\r\n'
        + `${metadata}\r\n`
        + `--${boundary}\r\n`
        + 'Content-Type: application/pdf\r\n\r\n',
        'utf8',
      );
      epilogueBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      multipartBuf = Buffer.concat([preambleBuf, input.bytes, epilogueBuf]);

      const uploadUrl = `${GDRIVE_UPLOAD_ENDPOINT}?uploadType=multipart&fields=id,name,sha256Checksum,size,webViewLink`;
      const res = await this.request(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(multipartBuf.byteLength),
        },
        body: new Uint8Array(multipartBuf.buffer, multipartBuf.byteOffset, multipartBuf.byteLength),
      });

      const body = (await res.json()) as {
        id?: string;
        name?: string;
        sha256Checksum?: string;
        size?: string | number;
        webViewLink?: string;
      };
      if (typeof body.id !== 'string' || !body.id) {
        throw new GDriveApiError('Google Drive upload did not return a file ID.', 502);
      }
      if (
        typeof body.sha256Checksum === 'string'
        && body.sha256Checksum.toLowerCase() !== localSha256.toLowerCase()
      ) {
        throw new GDriveApiError('Google Drive returned a mismatched SHA-256 checksum.', 502);
      }
      return {
        fileId: body.id,
        name: typeof body.name === 'string' ? body.name : safeName,
        folderPath,
        sha256: localSha256,
        sizeBytes: input.bytes.byteLength,
        ...(typeof body.webViewLink === 'string' ? { webViewLink: body.webViewLink } : {}),
      };
    } finally {
      // Wipe all assembled multipart buffers immediately (V2-25).
      wipeBuffer(preambleBuf);
      wipeBuffer(epilogueBuf);
      wipeBuffer(multipartBuf);
      preambleBuf = null;
      epilogueBuf = null;
      multipartBuf = null;
    }
  }

  /**
   * Uploads a document (Markdown / DOCX / Google Doc conversion) into a folder under `rootFolderName`
   * using the existing `drive.file` scope. Always wipes multipart buffers in `finally` (V2-25).
   */
  async uploadDocument(input: GDriveDocumentUploadInput): Promise<GDriveUploadResult> {
    const safeName = validateFileName(input.fileName);
    const { folderId, folderPath } = await this.ensureFolderPath(input.folderPath);
    const localSha256 = hashPdfBytes(input.bytes);
    const boundary = `nambox_${randomBytes(16).toString('hex')}`;
    let preambleBuf: Buffer | null = null;
    let epilogueBuf: Buffer | null = null;
    let multipartBuf: Buffer | null = null;
    try {
      const metadata = JSON.stringify({
        name: safeName,
        parents: [folderId],
        mimeType: input.targetMimeType ?? input.mimeType,
        ...(input.appProperties && Object.keys(input.appProperties).length > 0
          ? { appProperties: input.appProperties }
          : {}),
      });
      preambleBuf = Buffer.from(
        `--${boundary}\r\n`
        + 'Content-Type: application/json; charset=UTF-8\r\n\r\n'
        + `${metadata}\r\n`
        + `--${boundary}\r\n`
        + `Content-Type: ${input.mimeType}\r\n\r\n`,
        'utf8',
      );
      epilogueBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      multipartBuf = Buffer.concat([preambleBuf, input.bytes, epilogueBuf]);

      const uploadUrl = `${GDRIVE_UPLOAD_ENDPOINT}?uploadType=multipart&fields=id,name,size,webViewLink`;
      const res = await this.request(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(multipartBuf.byteLength),
        },
        body: new Uint8Array(multipartBuf.buffer, multipartBuf.byteOffset, multipartBuf.byteLength),
      });
      const body = (await res.json()) as { id?: string; name?: string; webViewLink?: string };
      if (typeof body.id !== 'string' || !body.id) {
        throw new GDriveApiError('Google Drive document upload did not return a file ID.', 502);
      }
      return {
        fileId: body.id,
        name: typeof body.name === 'string' ? body.name : safeName,
        folderPath,
        sha256: localSha256,
        sizeBytes: input.bytes.byteLength,
        ...(typeof body.webViewLink === 'string' ? { webViewLink: body.webViewLink } : {}),
      };
    } finally {
      wipeBuffer(preambleBuf);
      wipeBuffer(epilogueBuf);
      wipeBuffer(multipartBuf);
      preambleBuf = null;
      epilogueBuf = null;
      multipartBuf = null;
    }
  }

  /**
   * Finds an existing non-trashed file previously uploaded by NamBox with the given private `appProperties`
   * key/value pair (e.g. `nambox_proposal_id`) so interrupted executions reconcile without duplicate uploads.
   */
  async findFileByAppProperty(key: string, value: string): Promise<GDriveUploadResult | null> {
    if (!key || !value || !/^[a-zA-Z0-9_-]{1,64}$/.test(key)) {
      return null;
    }
    const url = new URL(GDRIVE_FILES_ENDPOINT);
    url.searchParams.set(
      'q',
      `appProperties has { key='${escapeDriveQueryValue(key)}' and value='${escapeDriveQueryValue(value)}' } and trashed = false`,
    );
    url.searchParams.set('fields', 'files(id,name,size,sha256Checksum,webViewLink)');
    url.searchParams.set('pageSize', '1');
    url.searchParams.set('spaces', 'drive');

    const res = await this.request(url.toString(), { method: 'GET' });
    const body = (await res.json()) as {
      files?: Array<{
        id?: unknown;
        name?: unknown;
        size?: unknown;
        sha256Checksum?: unknown;
        webViewLink?: unknown;
      }>;
    };
    const item = body.files?.[0];
    if (!item || typeof item.id !== 'string' || !item.id) return null;
    const sizeBytes = typeof item.size === 'number'
      ? item.size
      : typeof item.size === 'string' && /^\d+$/.test(item.size)
        ? Number(item.size)
        : 0;
    return {
      fileId: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : 'Document',
      folderPath: '',
      sha256: typeof item.sha256Checksum === 'string' ? item.sha256Checksum : '',
      sizeBytes,
      ...(typeof item.webViewLink === 'string' ? { webViewLink: item.webViewLink } : {}),
    };
  }

  /** Downloads PDF bytes into memory, passes to `consume`, and always zeroes the buffer in `finally`. */
  async downloadPdf<T>(fileId: string, consume: (bytes: Buffer) => Promise<T>): Promise<T> {
    return this.downloadFileBytes(fileId, consume);
  }

  /**
   * Lists non-folder, non-trashed files directly inside `folderId` using NamBox's least-privilege
   * `drive.file` scope (which sees files created/shared via NamBox, Google Picker, or Shortcut uploads;
   * reading arbitrary manually-dropped Drive-app files requires a future opt-in scope upgrade).
   * Paginates via `nextPageToken` up to `maxPages` (default 10, max 500 files) so older unimported
   * files are never starved behind newer already-imported files. Never logs file contents.
   */
  async listFolderFiles(
    folderId: string,
    opts: { pageSize?: number; maxPages?: number } = {},
  ): Promise<GDriveListedFile[]> {
    if (!folderId || !/^[a-zA-Z0-9_-]{1,128}$/.test(folderId)) {
      throw new Error('Invalid Google Drive folder ID.');
    }
    const pageSize = Math.max(1, Math.min(100, Math.floor(opts.pageSize ?? 50)));
    const maxPages = Math.max(1, Math.min(10, Math.floor(opts.maxPages ?? 10)));
    const maxTotalFiles = 500;
    const out: GDriveListedFile[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages && out.length < maxTotalFiles; page += 1) {
      const url = new URL(GDRIVE_FILES_ENDPOINT);
      url.searchParams.set(
        'q',
        `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false and mimeType != '${GDRIVE_FOLDER_MIME}'`,
      );
      url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum)');
      url.searchParams.set('orderBy', 'modifiedTime desc');
      url.searchParams.set('pageSize', String(Math.min(pageSize, maxTotalFiles - out.length)));
      url.searchParams.set('spaces', 'drive');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const res = await this.request(url.toString(), { method: 'GET' });
      const body = (await res.json()) as {
        nextPageToken?: unknown;
        files?: Array<{
          id?: unknown;
          name?: unknown;
          mimeType?: unknown;
          size?: unknown;
          modifiedTime?: unknown;
          md5Checksum?: unknown;
        }>;
      };
      for (const item of body.files ?? []) {
        if (out.length >= maxTotalFiles) break;
        if (typeof item.id !== 'string' || !item.id || typeof item.name !== 'string' || !item.name) {
          continue;
        }
        const parsedSize = typeof item.size === 'number'
          ? item.size
          : typeof item.size === 'string' && /^\d+$/.test(item.size)
            ? Number(item.size)
            : undefined;
        out.push({
          fileId: item.id,
          name: item.name,
          mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'application/octet-stream',
          ...(parsedSize !== undefined && Number.isSafeInteger(parsedSize) && parsedSize >= 0
            ? { sizeBytes: parsedSize }
            : {}),
          ...(typeof item.modifiedTime === 'string' && item.modifiedTime
            ? { modifiedTime: item.modifiedTime }
            : {}),
          ...(typeof item.md5Checksum === 'string' && item.md5Checksum
            ? { md5Checksum: item.md5Checksum }
            : {}),
        });
      }
      if (typeof body.nextPageToken === 'string' && body.nextPageToken.length > 0) {
        pageToken = body.nextPageToken;
      } else {
        break;
      }
    }
    return out;
  }

  /**
   * Downloads bounded file bytes (<= 15 MiB) into memory, passes to `consume`,
   * and always zeroes every temporary buffer in `finally` (V2-25).
   */
  async downloadFileBytes<T>(
    fileId: string,
    consume: (bytes: Buffer) => Promise<T>,
    opts: { maxBytes?: number } = {},
  ): Promise<T> {
    if (!fileId || !/^[a-zA-Z0-9_-]{1,128}$/.test(fileId)) {
      throw new Error('Invalid Google Drive file ID.');
    }
    const maxBytes = Math.max(1, Math.min(MAX_GDRIVE_DROP_FILE_BYTES, opts.maxBytes ?? MAX_GDRIVE_DROP_FILE_BYTES));
    const url = `${GDRIVE_FILES_ENDPOINT}/${encodeURIComponent(fileId)}?alt=media`;
    const res = await this.request(url, { method: 'GET' });
    const declaredLen = res.headers.get('content-length');
    if (declaredLen && /^\d+$/.test(declaredLen) && Number(declaredLen) > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new GDriveApiError(`Google Drive file exceeds the ${maxBytes}-byte safety cap.`, 413);
    }

    const chunks: Uint8Array[] = [];
    let buf: Buffer | null = null;
    try {
      if (res.body) {
        const reader = res.body.getReader();
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > maxBytes) {
              wipeBuffer(value);
              await reader.cancel().catch(() => {});
              throw new GDriveApiError(`Google Drive file exceeds the ${maxBytes}-byte safety cap.`, 413);
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks, total);
      } else {
        const raw = Buffer.from(await res.arrayBuffer());
        if (raw.byteLength > maxBytes) {
          wipeBuffer(raw);
          throw new GDriveApiError(`Google Drive file exceeds the ${maxBytes}-byte safety cap.`, 413);
        }
        buf = raw;
      }
      return await consume(buf);
    } finally {
      for (const chunk of chunks) wipeBuffer(chunk);
      chunks.length = 0;
      wipeBuffer(buf);
      buf = null;
    }
  }
}

export interface FakeGDriveFile {
  fileId: string;
  name: string;
  folderPath: string;
  sha256: string;
  sizeBytes: number;
  mimeType?: string;
  modifiedTime?: string;
  rawBytes?: Buffer;
  appProperties?: Record<string, string>;
}

/** Synthetic in-memory GDriveClient for deterministic unit and integration tests. */
export class FakeGDriveClient implements GDriveClient {
  readonly rootFolderName: string;
  readonly cache = new FolderIdCache();
  readonly folders = new Map<string, string>();
  readonly files = new Map<string, FakeGDriveFile>();
  uploadCalls = 0;
  failNextUpload: Error | null = null;
  simulateUnauthorized = false;
  private nextId = 1;

  constructor(rootFolderName = DEFAULT_FILING_ROOT) {
    this.rootFolderName = sanitizePathSegment(rootFolderName, 'Root folder', 60);
  }

  getStatus(): { rootFolderName: string; scope: typeof GDRIVE_REQUIRED_SCOPE } {
    return { rootFolderName: this.rootFolderName, scope: GDRIVE_REQUIRED_SCOPE };
  }

  clearCache(): void {
    this.cache.clear();
  }

  async ensureFolderPath(folderPath: string): Promise<{ folderId: string; folderPath: string }> {
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    const validated = assertAllowedFilingPath(folderPath);
    const segments = validated.split('/');
    const rel = segments[0] === this.rootFolderName ? segments.slice(1) : segments;
    const fullPath = [this.rootFolderName, ...rel].join('/');
    let id = this.cache.get(fullPath) ?? this.folders.get(fullPath);
    if (!id) {
      id = `gdrive-folder-${this.nextId++}`;
      this.folders.set(fullPath, id);
    }
    this.cache.set(fullPath, id);
    return { folderId: id, folderPath: fullPath };
  }

  /** Test helper: seeds a synthetic file inside a folder path so Inbox-Drop sync tests can poll it. */
  async seedDropFile(input: {
    folderPath: string;
    fileId?: string;
    name: string;
    mimeType: string;
    bytes: Buffer;
    sizeBytes?: number;
    modifiedTime?: string;
  }): Promise<GDriveListedFile> {
    const { folderPath } = await this.ensureFolderPath(input.folderPath);
    const fileId = input.fileId ?? `gdrive-drop-${this.nextId++}`;
    const stored: FakeGDriveFile = {
      fileId,
      name: input.name,
      folderPath,
      sha256: hashPdfBytes(input.bytes),
      sizeBytes: input.sizeBytes ?? input.bytes.byteLength,
      mimeType: input.mimeType,
      modifiedTime: input.modifiedTime ?? new Date().toISOString(),
      rawBytes: Buffer.from(input.bytes),
    };
    this.files.set(fileId, stored);
    return {
      fileId: stored.fileId,
      name: stored.name,
      mimeType: stored.mimeType ?? 'application/octet-stream',
      sizeBytes: stored.sizeBytes,
      ...(stored.modifiedTime ? { modifiedTime: stored.modifiedTime } : {}),
    };
  }

  async listFolderFiles(folderId: string, opts: { pageSize?: number } = {}): Promise<GDriveListedFile[]> {
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    const pageSize = Math.max(1, Math.min(100, Math.floor(opts.pageSize ?? 50)));
    let targetPath: string | null = null;
    for (const [path, id] of this.folders) {
      if (id === folderId) {
        targetPath = path;
        break;
      }
    }
    if (!targetPath) return [];
    const results: GDriveListedFile[] = [];
    for (const file of this.files.values()) {
      if (file.folderPath !== targetPath) continue;
      results.push({
        fileId: file.fileId,
        name: file.name,
        mimeType: file.mimeType ?? 'application/pdf',
        sizeBytes: file.sizeBytes,
        ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}),
      });
      if (results.length >= pageSize) break;
    }
    return results;
  }

  async uploadPdf(input: GDriveUploadInput): Promise<GDriveUploadResult> {
    this.uploadCalls += 1;
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    if (this.failNextUpload) {
      const err = this.failNextUpload;
      this.failNextUpload = null;
      throw err;
    }
    const safeName = validateFileName(input.fileName);
    const { folderPath } = await this.ensureFolderPath(input.folderPath);
    const localSha256 = hashPdfBytes(input.bytes);
    if (input.sha256 && input.sha256.toLowerCase() !== localSha256.toLowerCase()) {
      throw new Error('PDF SHA-256 checksum mismatch before Google Drive upload.');
    }
    const fileId = `gdrive-file-${this.nextId++}`;
    const stored: FakeGDriveFile = {
      fileId,
      name: safeName,
      folderPath,
      sha256: localSha256,
      sizeBytes: input.bytes.byteLength,
      mimeType: 'application/pdf',
    };
    this.files.set(fileId, stored);
    return {
      fileId: stored.fileId,
      name: stored.name,
      folderPath: stored.folderPath,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
    };
  }

  async uploadDocument(input: GDriveDocumentUploadInput): Promise<GDriveUploadResult> {
    this.uploadCalls += 1;
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    if (this.failNextUpload) {
      const err = this.failNextUpload;
      this.failNextUpload = null;
      throw err;
    }
    const safeName = validateFileName(input.fileName);
    const { folderPath } = await this.ensureFolderPath(input.folderPath);
    const localSha256 = hashPdfBytes(input.bytes);
    const fileId = `gdrive-doc-${this.nextId++}`;
    const stored: FakeGDriveFile = {
      fileId,
      name: safeName,
      folderPath,
      sha256: localSha256,
      sizeBytes: input.bytes.byteLength,
      mimeType: input.targetMimeType ?? input.mimeType,
      rawBytes: Buffer.from(input.bytes),
      ...(input.appProperties ? { appProperties: { ...input.appProperties } } : {}),
    };
    this.files.set(fileId, stored);
    return {
      fileId: stored.fileId,
      name: stored.name,
      folderPath: stored.folderPath,
      sha256: stored.sha256,
      sizeBytes: stored.sizeBytes,
    };
  }

  async findFileByAppProperty(key: string, value: string): Promise<GDriveUploadResult | null> {
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    for (const file of this.files.values()) {
      if (file.appProperties?.[key] === value) {
        return {
          fileId: file.fileId,
          name: file.name,
          folderPath: file.folderPath,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
        };
      }
    }
    return null;
  }

  async downloadFileBytes<T>(
    fileId: string,
    consume: (bytes: Buffer) => Promise<T>,
    opts: { maxBytes?: number } = {},
  ): Promise<T> {
    if (this.simulateUnauthorized) {
      this.clearCache();
      throw new GDriveApiError('Google Drive authorization expired or was revoked.', 401);
    }
    const stored = this.files.get(fileId);
    if (!stored) throw new GDriveApiError('File not found.', 404);
    const maxBytes = Math.max(1, Math.min(MAX_GDRIVE_DROP_FILE_BYTES, opts.maxBytes ?? MAX_GDRIVE_DROP_FILE_BYTES));
    if (stored.sizeBytes > maxBytes) {
      throw new GDriveApiError(`Google Drive file exceeds the ${maxBytes}-byte safety cap.`, 413);
    }
    let buf: Buffer | null = stored.rawBytes
      ? Buffer.from(stored.rawBytes)
      : Buffer.from(`%PDF-1.4\n%synthetic:${stored.sha256}\n`, 'utf8');
    if (buf.byteLength > maxBytes) {
      wipeBuffer(buf);
      throw new GDriveApiError(`Google Drive file exceeds the ${maxBytes}-byte safety cap.`, 413);
    }
    try {
      return await consume(buf);
    } finally {
      wipeBuffer(buf);
      buf = null;
    }
  }

  async downloadPdf<T>(fileId: string, consume: (bytes: Buffer) => Promise<T>): Promise<T> {
    return this.downloadFileBytes(fileId, consume);
  }
}
