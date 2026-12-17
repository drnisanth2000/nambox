// F3: object storage adapter for encrypted backups.
// Tests use InMemoryBackupStorage or LocalDirBackupStorage; production uses OciCliBackupStorage
// (Oracle Cloud Infrastructure CLI with instance principals or configured credentials) or
// R2BackupStorage (Cloudflare R2 S3-compatible HTTPS API via AWS SigV4).
import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { inspect, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAFE_BACKUP_KEY = /^(nightly|weekly)\/[A-Za-z0-9._-]+\.pgdump\.enc$/;

export interface BackupObject {
  readonly key: string;
  readonly sizeBytes: number;
  readonly createdAt: Date;
}

export interface BackupStorage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  list(prefix?: string): Promise<BackupObject[]>;
  delete(key: string): Promise<void>;
}

/** Enforces that backup operations only touch `nightly/*.pgdump.enc` or `weekly/*.pgdump.enc`. */
export function assertSafeBackupKey(key: string): void {
  if (!SAFE_BACKUP_KEY.test(key) || key.includes('..')) {
    throw new Error(`unsafe backup object key: ${key}`);
  }
}

/** In-memory object store for unit and integration tests. */
export class InMemoryBackupStorage implements BackupStorage {
  readonly #objects = new Map<string, { data: Buffer; createdAt: Date }>();

  constructor(private readonly clock: () => Date = () => new Date()) {}

  async put(key: string, data: Buffer): Promise<void> {
    assertSafeBackupKey(key);
    this.#objects.set(key, { data: Buffer.from(data), createdAt: this.clock() });
  }

  /** Test helper for seeding historical timestamps without changing keys. */
  async putWithTimestamp(key: string, data: Buffer, createdAt: Date): Promise<void> {
    assertSafeBackupKey(key);
    this.#objects.set(key, { data: Buffer.from(data), createdAt });
  }

  async get(key: string): Promise<Buffer> {
    assertSafeBackupKey(key);
    const entry = this.#objects.get(key);
    if (!entry) throw new Error(`backup object not found: ${key}`);
    return Buffer.from(entry.data);
  }

  async list(prefix = ''): Promise<BackupObject[]> {
    const out: BackupObject[] = [];
    for (const [key, entry] of this.#objects.entries()) {
      if (prefix && !key.startsWith(prefix)) continue;
      out.push({ key, sizeBytes: entry.data.length, createdAt: entry.createdAt });
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    assertSafeBackupKey(key);
    this.#objects.delete(key);
  }
}

/** Local filesystem object store for staging or offline verification. */
export class LocalDirBackupStorage implements BackupStorage {
  readonly #root: string;

  constructor(rootDir: string) {
    this.#root = resolve(rootDir);
  }

  async put(key: string, data: Buffer): Promise<void> {
    assertSafeBackupKey(key);
    const target = this.#resolveKey(key);
    const dir = dirname(target);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
    try {
      await writeFile(tmp, data, { mode: 0o600 });
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  async get(key: string): Promise<Buffer> {
    assertSafeBackupKey(key);
    return readFile(this.#resolveKey(key));
  }

  async list(prefix = ''): Promise<BackupObject[]> {
    const out: BackupObject[] = [];
    for (const tier of ['nightly', 'weekly'] as const) {
      const dir = join(this.#root, tier);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const key = `${tier}/${name}`;
        if (!SAFE_BACKUP_KEY.test(key)) continue;
        if (prefix && !key.startsWith(prefix)) continue;
        const info = await stat(join(dir, name));
        if (!info.isFile()) continue;
        out.push({ key, sizeBytes: info.size, createdAt: info.mtime });
      }
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    assertSafeBackupKey(key);
    try {
      await unlink(this.#resolveKey(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  #resolveKey(key: string): string {
    const full = resolve(this.#root, key);
    if (!full.startsWith(`${this.#root}/`)) {
      throw new Error(`backup key escapes root directory: ${key}`);
    }
    return full;
  }
}

export interface OciCliStorageOptions {
  readonly bucketName: string;
  readonly namespace?: string;
  readonly prefix?: string;
  readonly auth?: 'instance_principal' | 'api_key' | 'security_token';
  readonly ociBin?: string;
}

interface OciListResponse {
  data?: Array<{
    name?: string;
    size?: number;
    'time-created'?: string;
  }>;
}

/**
 * Oracle Object Storage adapter backed by the official `oci` CLI (`execFile`, no shell).
 * Uses Instance Principals on Oracle Cloud Arm64 VMs when `auth` is `instance_principal`.
 */
export class OciCliBackupStorage implements BackupStorage {
  readonly #ociBin: string;
  readonly #prefix: string;

  constructor(private readonly options: OciCliStorageOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.bucketName)) {
      throw new Error('invalid Oracle Object Storage bucket name');
    }
    if (options.namespace && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.namespace)) {
      throw new Error('invalid Oracle Object Storage namespace');
    }
    this.#prefix = options.prefix ? options.prefix.replace(/^\/+|\/+$/g, '') : '';
    if (this.#prefix && !/^[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(this.#prefix)) {
      throw new Error('invalid Oracle Object Storage key prefix');
    }
    this.#ociBin = options.ociBin ?? 'oci';
  }

  async put(key: string, data: Buffer): Promise<void> {
    assertSafeBackupKey(key);
    const dir = await mkdtemp(join(tmpdir(), 'nambox-oci-put-'));
    const filePath = join(dir, 'backup.pgdump.enc');
    try {
      await writeFile(filePath, data, { mode: 0o600 });
      await this.#run([
        'os', 'object', 'put',
        '--bucket-name', this.options.bucketName,
        '--name', this.#remoteName(key),
        '--file', filePath,
        '--force',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async get(key: string): Promise<Buffer> {
    assertSafeBackupKey(key);
    const dir = await mkdtemp(join(tmpdir(), 'nambox-oci-get-'));
    const filePath = join(dir, 'backup.pgdump.enc');
    try {
      await this.#run([
        'os', 'object', 'get',
        '--bucket-name', this.options.bucketName,
        '--name', this.#remoteName(key),
        '--file', filePath,
      ]);
      return await readFile(filePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async list(prefix = ''): Promise<BackupObject[]> {
    if (prefix && !/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/.test(prefix)) {
      throw new Error('invalid Oracle Object Storage list prefix');
    }
    const fullPrefix = this.#remoteName(prefix);
    const args = [
      'os', 'object', 'list',
      '--bucket-name', this.options.bucketName,
      '--all',
      '--fields', 'name,size,timeCreated',
    ];
    if (fullPrefix) args.push('--prefix', fullPrefix);

    const stdout = await this.#run(args);
    const parsed = JSON.parse(stdout || '{}') as OciListResponse;
    const stripPrefix = this.#prefix ? `${this.#prefix}/` : '';
    const out: BackupObject[] = [];
    for (const item of parsed.data ?? []) {
      if (!item.name) continue;
      const localKey = stripPrefix && item.name.startsWith(stripPrefix)
        ? item.name.slice(stripPrefix.length)
        : item.name;
      out.push({
        key: localKey,
        sizeBytes: typeof item.size === 'number' ? item.size : 0,
        createdAt: item['time-created'] ? new Date(item['time-created']) : new Date(0),
      });
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    assertSafeBackupKey(key);
    await this.#run([
      'os', 'object', 'delete',
      '--bucket-name', this.options.bucketName,
      '--name', this.#remoteName(key),
      '--force',
    ]);
  }

  #remoteName(key: string): string {
    if (!this.#prefix) return key;
    return key ? `${this.#prefix}/${key}` : `${this.#prefix}/`;
  }

  async #run(args: string[]): Promise<string> {
    const fullArgs = [...args];
    if (this.options.namespace) fullArgs.push('--namespace', this.options.namespace);
    if (this.options.auth) fullArgs.push('--auth', this.options.auth);
    const { stdout } = await execFileAsync(this.#ociBin, fullArgs, {
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }
}

export interface R2StorageOptions {
  readonly accountId: string;
  readonly bucketName: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly prefix?: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
}

const R2_REGION = 'auto';
const R2_SERVICE = 's3';
const MAX_R2_LIST_PAGES = 100;
const DEFAULT_R2_TIMEOUT_MS = 300_000;
const EMPTY_SHA256_HEX = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SAFE_R2_ID = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function hasDotSegment(path: string): boolean {
  return path.split('/').some((seg) => seg === '.' || seg === '..');
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (entity, token: string) => {
    switch (token) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const codePoint = token.startsWith('#x')
          ? Number.parseInt(token.slice(2), 16)
          : Number.parseInt(token.slice(1), 10);
        return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      }
    }
  });
}

function extractXmlTag(block: string, tagName: string): string | undefined {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i').exec(block);
  if (!match || match[1] === undefined) return undefined;
  return unescapeXml(match[1]);
}

/**
 * Cloudflare R2 object storage adapter using the S3-compatible HTTPS API signed with AWS SigV4.
 * Implemented solely on Node.js built-ins (`node:crypto`, `fetch`) so backups add zero dependencies.
 */
export class R2BackupStorage implements BackupStorage {
  readonly #accountId: string;
  readonly #bucketName: string;
  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #prefix: string;
  readonly #origin: string;
  readonly #host: string;
  readonly #basePath: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => Date;
  readonly #timeoutMs: number;

  constructor(options: R2StorageOptions) {
    const accountId = options.accountId.trim();
    if (!accountId || !SAFE_R2_ID.test(accountId) || accountId.includes('..')) {
      throw new Error('R2 accountId must be non-empty and contain only safe identifier characters');
    }
    const bucketName = options.bucketName.trim();
    if (!bucketName || !SAFE_R2_ID.test(bucketName) || bucketName.includes('..')) {
      throw new Error('R2 bucketName must be non-empty and contain only safe bucket characters');
    }
    const accessKeyId = options.accessKeyId.trim();
    if (!accessKeyId) {
      throw new Error('R2 accessKeyId is required');
    }
    const secretAccessKey = options.secretAccessKey.trim();
    if (!secretAccessKey) {
      throw new Error('R2 secretAccessKey is required');
    }

    const prefix = options.prefix?.trim().replace(/^\/+|\/+$/g, '') ?? '';
    if (prefix.includes('..') || hasDotSegment(prefix) || /[\r\n\\?#]/.test(prefix)) {
      throw new Error('invalid R2 key prefix');
    }

    const rawEndpoint = options.endpoint?.trim() || `https://${accountId}.r2.cloudflarestorage.com`;
    let parsedEndpoint: URL;
    try {
      parsedEndpoint = new URL(rawEndpoint);
    } catch {
      throw new Error('invalid R2 endpoint URL');
    }
    const hostname = parsedEndpoint.hostname.toLowerCase();
    if (parsedEndpoint.protocol === 'http:') {
      if (!LOOPBACK_HOSTS.has(hostname)) {
        throw new Error('unsupported R2 endpoint protocol: http: is only allowed for loopback hosts (use https:)');
      }
    } else if (parsedEndpoint.protocol !== 'https:') {
      throw new Error(`unsupported R2 endpoint protocol: ${parsedEndpoint.protocol}`);
    }
    if (parsedEndpoint.username || parsedEndpoint.password) {
      throw new Error('R2 endpoint URL must not include embedded credentials');
    }
    if (parsedEndpoint.search || parsedEndpoint.hash) {
      throw new Error('R2 endpoint URL must not include query parameters or hash');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_R2_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error('R2 timeoutMs must be an integer between 1 and 2147483647');
    }

    const fetchFn = options.fetch ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new Error('fetch implementation is required for R2BackupStorage');
    }

    this.#accountId = accountId;
    this.#bucketName = bucketName;
    this.#accessKeyId = accessKeyId;
    this.#secretAccessKey = secretAccessKey;
    this.#prefix = prefix;
    this.#origin = parsedEndpoint.origin;
    this.#host = parsedEndpoint.host.toLowerCase();
    this.#basePath = parsedEndpoint.pathname.replace(/\/+$/, '');
    this.#fetch = fetchFn;
    this.#now = options.now ?? (() => new Date());
    this.#timeoutMs = timeoutMs;
  }

  async put(key: string, data: Buffer): Promise<void> {
    assertSafeBackupKey(key);
    const remoteKey = this.#remoteName(key);
    const canonicalUri = `${this.#basePath}/${encodeS3Path(this.#bucketName)}/${encodeS3Path(remoteKey)}`;
    const body = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const res = await this.#signedFetch('PUT', canonicalUri, [], {
      body,
      payloadHash: sha256Hex(data),
      contentType: 'application/octet-stream',
    });
    try {
      if (!res.ok) {
        await this.#throwHttpError('PUT', key, res);
      }
    } finally {
      await res.body?.cancel?.().catch(() => undefined);
    }
  }

  async get(key: string): Promise<Buffer> {
    assertSafeBackupKey(key);
    const remoteKey = this.#remoteName(key);
    const canonicalUri = `${this.#basePath}/${encodeS3Path(this.#bucketName)}/${encodeS3Path(remoteKey)}`;
    const res = await this.#signedFetch('GET', canonicalUri, [], {
      payloadHash: EMPTY_SHA256_HEX,
    });
    if (res.status === 404) {
      await res.body?.cancel?.().catch(() => undefined);
      throw new Error(`R2 backup object not found: ${key} (HTTP 404)`);
    }
    if (!res.ok) {
      await this.#throwHttpError('GET', key, res);
    }
    return Buffer.from(await res.arrayBuffer());
  }

  async list(prefix = ''): Promise<BackupObject[]> {
    if (prefix.includes('..') || hasDotSegment(prefix) || prefix.startsWith('/') || /[\r\n\\?#]/.test(prefix)) {
      throw new Error(`invalid backup list prefix: ${prefix}`);
    }
    const remotePrefix = this.#remoteName(prefix);
    const canonicalUri = `${this.#basePath}/${encodeS3Path(this.#bucketName)}`;
    const results: BackupObject[] = [];
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;

    for (let page = 0; page < MAX_R2_LIST_PAGES; page++) {
      const queryParams: [string, string][] = [['list-type', '2']];
      if (remotePrefix) {
        queryParams.push(['prefix', remotePrefix]);
      }
      if (continuationToken !== undefined) {
        queryParams.push(['continuation-token', continuationToken]);
      }

      const res = await this.#signedFetch('GET', canonicalUri, queryParams, {
        payloadHash: EMPTY_SHA256_HEX,
      });
      if (!res.ok) {
        await this.#throwHttpError('LIST', prefix || '*', res);
      }
      const xml = await res.text();
      results.push(...this.#parseListXml(xml));

      const isTruncated = extractXmlTag(xml, 'IsTruncated')?.trim().toLowerCase() === 'true';
      if (!isTruncated) {
        return results;
      }

      const nextToken = extractXmlTag(xml, 'NextContinuationToken');
      if (!nextToken) {
        throw new Error('R2 list response truncated without NextContinuationToken');
      }
      if (seenTokens.has(nextToken)) {
        throw new Error('R2 list pagination cursor repeated');
      }
      if (page + 1 >= MAX_R2_LIST_PAGES) {
        throw new Error(`R2 list exceeded maximum of ${MAX_R2_LIST_PAGES} pages`);
      }
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }

    throw new Error(`R2 list exceeded maximum of ${MAX_R2_LIST_PAGES} pages`);
  }

  async delete(key: string): Promise<void> {
    assertSafeBackupKey(key);
    const remoteKey = this.#remoteName(key);
    const canonicalUri = `${this.#basePath}/${encodeS3Path(this.#bucketName)}/${encodeS3Path(remoteKey)}`;
    const res = await this.#signedFetch('DELETE', canonicalUri, [], {
      payloadHash: EMPTY_SHA256_HEX,
    });
    try {
      if (!res.ok) {
        await this.#throwHttpError('DELETE', key, res);
      }
    } finally {
      await res.body?.cancel?.().catch(() => undefined);
    }
  }

  toJSON(): Record<string, string> {
    return {
      backend: 'r2',
      accountId: this.#accountId,
      bucketName: this.#bucketName,
      prefix: this.#prefix,
      endpoint: `${this.#origin}${this.#basePath}`,
      accessKeyId: '[REDACTED]',
      secretAccessKey: '[REDACTED]',
    };
  }

  toString(): string {
    return `R2BackupStorage(${this.#bucketName})`;
  }

  [inspect.custom](): Record<string, string> {
    return this.toJSON();
  }

  #remoteName(key: string): string {
    if (!this.#prefix) return key;
    return key ? `${this.#prefix}/${key}` : `${this.#prefix}/`;
  }

  #parseListXml(xml: string): BackupObject[] {
    const out: BackupObject[] = [];
    const expectedPrefix = this.#prefix ? `${this.#prefix}/` : '';
    for (const blockMatch of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gi)) {
      const block = blockMatch[1];
      if (block === undefined) continue;
      const rawKey = extractXmlTag(block, 'Key');
      const sizeText = extractXmlTag(block, 'Size');
      const lastModifiedText = extractXmlTag(block, 'LastModified');
      if (rawKey === undefined || sizeText === undefined || lastModifiedText === undefined) {
        throw new Error('R2 list XML entry missing required Key, Size, or LastModified element');
      }

      let key = rawKey;
      if (expectedPrefix) {
        if (!rawKey.startsWith(expectedPrefix)) {
          continue;
        }
        key = rawKey.slice(expectedPrefix.length);
      }
      if (!key || key.endsWith('/')) {
        continue;
      }

      const sizeBytes = Number(sizeText.trim());
      const createdAt = new Date(lastModifiedText.trim());
      if (!Number.isFinite(sizeBytes) || sizeBytes < 0 || Number.isNaN(createdAt.getTime())) {
        throw new Error(`R2 list XML entry has invalid metadata for key: ${key}`);
      }
      out.push({ key, sizeBytes, createdAt });
    }
    return out;
  }

  async #signedFetch(
    method: 'PUT' | 'GET' | 'DELETE',
    canonicalUri: string,
    queryParams: readonly [string, string][],
    opts: { readonly body?: Uint8Array; readonly payloadHash: string; readonly contentType?: string },
  ): Promise<Response> {
    const encodedQuery = queryParams
      .map(([k, v]): [string, string] => [encodeRfc3986(k), encodeRfc3986(v)])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');

    const nowDate = this.#now();
    const amzDate = formatAmzDate(nowDate);
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;

    const headersToSign: Record<string, string> = {
      host: this.#host,
      'x-amz-content-sha256': opts.payloadHash,
      'x-amz-date': amzDate,
    };
    if (opts.contentType !== undefined) {
      headersToSign['content-type'] = opts.contentType;
    }

    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${(headersToSign[name] ?? '').trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaders = sortedHeaderNames.join(';');

    const canonicalRequest = [
      method,
      canonicalUri,
      encodedQuery,
      canonicalHeaders,
      signedHeaders,
      opts.payloadHash,
    ].join('\n');

    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kDate = hmacSha256(`AWS4${this.#secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, R2_REGION);
    const kService = hmacSha256(kRegion, R2_SERVICE);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    const headers: Record<string, string> = {
      ...headersToSign,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${this.#accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };

    const url = `${this.#origin}${canonicalUri}${encodedQuery ? `?${encodedQuery}` : ''}`;
    const init: RequestInit = {
      method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.#timeoutMs),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    };

    let res: Response;
    try {
      res = await this.#fetch(url, init);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`R2 ${method} request failed: ${this.#redact(msg)}`);
    }

    // Never allow an HTTP redirect to stand in for confirmation of a signed R2 operation.
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => undefined);
      throw new Error(`R2 ${method} request received unexpected redirect (HTTP ${res.status})`);
    }

    return res;
  }

  async #throwHttpError(op: string, target: string, res: Response): Promise<never> {
    let rawBody = '';
    try {
      rawBody = await res.text();
    } catch {
      rawBody = '';
    }
    const snippet = this.#redact(rawBody.replace(/\s+/g, ' ').trim()).slice(0, 240);
    throw new Error(`R2 ${op} failed for ${target}: HTTP ${res.status}${snippet ? ` (${snippet})` : ''}`);
  }

  #redact(text: string): string {
    let safe = text;
    if (this.#accessKeyId) {
      safe = safe.split(this.#accessKeyId).join('[REDACTED]');
    }
    if (this.#secretAccessKey) {
      safe = safe.split(this.#secretAccessKey).join('[REDACTED]');
    }
    return safe
      .replace(/Credential=[^,\s]+/gi, 'Credential=[REDACTED]')
      .replace(/Signature=[0-9a-f]+/gi, 'Signature=[REDACTED]');
  }
}
