// F3: object storage adapter for encrypted backups.
// Tests use InMemoryBackupStorage or LocalDirBackupStorage; production uses OciCliBackupStorage
// (Oracle Cloud Infrastructure CLI with instance principals or configured credentials).
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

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
