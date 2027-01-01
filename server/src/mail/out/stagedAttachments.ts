// R3-18 (#12, D9, C1, M4): Encrypted Staged Attachment Store for outgoing mail replies/sends/drafts.
//
// Invariants:
// - Strict extension allowlist + magic-byte verification (422 `invalid_attachment_type` on mismatch/blocked ext).
// - Filename sanitization: strips path separators, `..`, ASCII control chars, Unicode BiDi overrides, caps at 180 chars.
// - Size caps: 10 MiB per file, 18 MiB raw total per proposal, max 10 files per proposal.
// - Encrypted at rest with tenant Keyring AES-256-GCM under `NAMBOX_STAGED_ATTACHMENTS_DIR` (`/data/staged_attachments`).
// - `readAndVerify` re-verifies SHA-256 in constant time before SMTP/draft dispatch.
// - Deterministic wipe on completion, cancel/refusal, expiry, logout, 401, device revocation, or `record.erase` (V2-25).
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { Keyring } from '../../secrets/keyring.js';

export const ALLOWED_ATTACHMENT_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.txt',
  '.csv',
  '.docx',
  '.xlsx',
  '.pptx',
  '.ics',
  '.zip',
]);

export const MAX_SINGLE_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024; // 18 MiB
export const MAX_ATTACHMENTS_PER_PROPOSAL = 10;
export const DEFAULT_STAGED_TTL_MS = 25 * 60 * 60 * 1000; // proposal TTL (24h) + 1h

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ics': 'text/calendar',
  '.zip': 'application/zip',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TENANT_RE = /^[a-z0-9_-]{1,80}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const BIDI_AND_CONTROL_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;
const MAX_FILENAME_CHARS = 180;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type StagedAttachmentErrorCode =
  | 'invalid_attachment_type'
  | 'attachment_too_large'
  | 'attachment_not_found'
  | 'attachment_hash_mismatch'
  | 'attachment_expired';

export class StagedAttachmentError extends Error {
  constructor(
    readonly status: 400 | 404 | 413 | 422,
    readonly code: StagedAttachmentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StagedAttachmentError';
  }
}

export interface StagedAttachmentMeta {
  attachment_id: string;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  expires_at: string;
}

interface StoredAttachmentRecord extends StagedAttachmentMeta {
  tenant_id: string;
  source_record_id?: string | null;
}

export interface VerifiedAttachmentPayload {
  attachment_id: string;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
  content: Buffer;
}

/**
 * Sanitizes an attachment filename:
 * - Strips path separators (`/`, `\`) and `..` traversal sequences
 * - Strips ASCII control chars (`[\x00-\x1f\x7f]`) and Unicode BiDi override/isolate chars
 * - Caps total length at 180 chars while preserving extension
 */
export function sanitizeAttachmentFilename(raw: string): string {
  const withoutBidi = raw.replace(BIDI_AND_CONTROL_RE, '');
  // Take only the basename after any slash or backslash, then remove any remaining traversal dots.
  const segments = withoutBidi.split(/[/\\]+/).filter(Boolean);
  let base = segments[segments.length - 1] ?? '';
  base = base.replace(/\.\.+/g, '.').replace(/^\.+/, '').trim();
  if (!base) {
    throw new StagedAttachmentError(422, 'invalid_attachment_type', 'Attachment filename is missing or invalid');
  }
  const ext = extname(base).toLowerCase();
  if (base.length > MAX_FILENAME_CHARS) {
    const stemLimit = Math.max(1, MAX_FILENAME_CHARS - ext.length);
    const stem = base.slice(0, base.length - ext.length).slice(0, stemLimit).trimEnd();
    base = `${stem || 'file'}${ext}`;
  }
  return base;
}

function hasPrefix(buf: Buffer, sig: readonly number[]): boolean {
  if (buf.byteLength < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Validates extension against the strict allowlist AND verifies magic bytes for binary/structured formats.
 * Throws 422 `invalid_attachment_type` on disallowed extensions or mismatched magic bytes.
 */
export function validateAttachmentTypeAndMagic(filename: string, bytes: Buffer): { ext: string; mime: string } {
  const ext = extname(filename).toLowerCase();
  if (!ext || !ALLOWED_ATTACHMENT_EXTENSIONS.has(ext)) {
    throw new StagedAttachmentError(
      422,
      'invalid_attachment_type',
      `Attachment file type "${ext || '(none)'}" is not allowed`,
    );
  }
  if (bytes.byteLength === 0) {
    throw new StagedAttachmentError(422, 'invalid_attachment_type', 'Attachment file is empty');
  }

  switch (ext) {
    case '.pdf':
      // %PDF-
      if (!hasPrefix(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'File content does not match PDF magic bytes');
      }
      break;
    case '.png':
      // \x89PNG\r\n\x1a\n
      if (!hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'File content does not match PNG magic bytes');
      }
      break;
    case '.jpg':
    case '.jpeg':
      // \xff\xd8\xff
      if (!hasPrefix(bytes, [0xff, 0xd8, 0xff])) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'File content does not match JPEG magic bytes');
      }
      break;
    case '.webp':
      // RIFF....WEBP
      if (
        bytes.byteLength < 12
        || bytes.subarray(0, 4).toString('ascii') !== 'RIFF'
        || bytes.subarray(8, 12).toString('ascii') !== 'WEBP'
      ) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'File content does not match WEBP magic bytes');
      }
      break;
    case '.zip':
    case '.docx':
    case '.xlsx':
    case '.pptx':
      // PK\x03\x04
      if (!hasPrefix(bytes, [0x50, 0x4b, 0x03, 0x04])) {
        throw new StagedAttachmentError(
          422,
          'invalid_attachment_type',
          `File content does not match ${ext.slice(1).toUpperCase()} archive magic bytes`,
        );
      }
      break;
    case '.ics': {
      if (bytes.includes(0x00)) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'ICS file contains invalid binary bytes');
      }
      const head = bytes.subarray(0, 256).toString('utf8').trimStart();
      if (!head.startsWith('BEGIN:VCALENDAR')) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'File content does not match ICS calendar header');
      }
      break;
    }
    case '.txt':
    case '.csv': {
      // Reject binary NUL bytes and executable/script magic headers disguised as text.
      if (bytes.includes(0x00) || hasPrefix(bytes, [0x4d, 0x5a]) || hasPrefix(bytes, [0x7f, 0x45, 0x4c, 0x46])) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'Text attachment contains disallowed binary data');
      }
      break;
    }
    default:
      throw new StagedAttachmentError(422, 'invalid_attachment_type', `Attachment file type "${ext}" is not allowed`);
  }

  return { ext, mime: MIME_BY_EXT[ext] ?? 'application/octet-stream' };
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function safeTenantDirName(tenantId: string): string {
  const trimmed = tenantId.trim();
  if (!SAFE_TENANT_RE.test(trimmed)) {
    throw new StagedAttachmentError(400, 'invalid_attachment_type', 'Invalid tenant identifier');
  }
  return trimmed;
}

export class StagedAttachmentStore {
  private readonly dir: string;
  private readonly keyring: Keyring;
  private readonly now: () => Date;
  private readonly metaIndex = new Map<string, StoredAttachmentRecord>();

  constructor(opts: {
    keyring: Keyring;
    dir?: string;
    now?: () => Date;
  }) {
    this.keyring = opts.keyring;
    this.dir = resolve(opts.dir ?? process.env.NAMBOX_STAGED_ATTACHMENTS_DIR ?? '/data/staged_attachments');
    this.now = opts.now ?? (() => new Date());
  }

  private keyFor(tenantId: string, attachmentId: string): string {
    return `${tenantId}:${attachmentId.trim().toLowerCase()}`;
  }

  private tenantDir(tenantId: string): string {
    return join(this.dir, safeTenantDirName(tenantId));
  }

  private encPath(tenantId: string, attachmentId: string): string {
    if (!UUID_RE.test(attachmentId)) {
      throw new StagedAttachmentError(404, 'attachment_not_found', 'Staged attachment not found');
    }
    return join(this.tenantDir(tenantId), `${attachmentId.toLowerCase()}.enc`);
  }

  private metaPath(tenantId: string, attachmentId: string): string {
    if (!UUID_RE.test(attachmentId)) {
      throw new StagedAttachmentError(404, 'attachment_not_found', 'Staged attachment not found');
    }
    return join(this.tenantDir(tenantId), `${attachmentId.toLowerCase()}.meta.json`);
  }

  private sealBytes(tenantId: string, attachmentId: string, sha256: string, plaintext: Buffer): Buffer {
    const version = this.keyring.currentVersion;
    const key = this.keyring.key(version);
    if (!key) throw new Error('Keyring current key unavailable');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`nambox-staged:${tenantId}:${attachmentId}:${sha256}`, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const header = Buffer.alloc(4);
    header.writeUInt32BE(version, 0);
    return Buffer.concat([header, iv, tag, encrypted]);
  }

  private openBytes(tenantId: string, attachmentId: string, sha256: string, blob: Buffer): Buffer {
    if (blob.byteLength < 4 + IV_BYTES + TAG_BYTES) {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Staged attachment ciphertext is corrupted');
    }
    const version = blob.readUInt32BE(0);
    const key = this.keyring.key(version);
    if (!key) {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Encryption key version unavailable');
    }
    const iv = blob.subarray(4, 4 + IV_BYTES);
    const tag = blob.subarray(4 + IV_BYTES, 4 + IV_BYTES + TAG_BYTES);
    const ciphertext = blob.subarray(4 + IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(`nambox-staged:${tenantId}:${attachmentId}:${sha256}`, 'utf8'));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Staged attachment integrity check failed');
    }
  }

  /**
   * Validates, sanitizes, encrypts with tenant Keyring AES-256-GCM, and stages an attachment on disk.
   */
  async stage(
    tenantId: string,
    input: {
      filename: string;
      bytes: Buffer | Uint8Array;
      expiresAt?: Date | string;
      sourceRecordId?: string;
    },
  ): Promise<StagedAttachmentMeta> {
    const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    if (buf.byteLength > MAX_SINGLE_ATTACHMENT_BYTES) {
      throw new StagedAttachmentError(
        413,
        'attachment_too_large',
        `Attachment exceeds maximum single-file limit of ${MAX_SINGLE_ATTACHMENT_BYTES / (1024 * 1024)} MiB`,
      );
    }
    const filename = sanitizeAttachmentFilename(input.filename);
    const { mime } = validateAttachmentTypeAndMagic(filename, buf);

    const attachmentId = randomUUID();
    const sha256 = sha256Hex(buf);
    const nowMs = this.now().getTime();
    const maxExpiresMs = nowMs + DEFAULT_STAGED_TTL_MS;
    let expiresDate: Date;
    if (input.expiresAt !== undefined) {
      const parsed = input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new StagedAttachmentError(422, 'invalid_attachment_type', 'expires_at must be a valid ISO-8601 timestamp');
      }
      if (parsed.getTime() <= nowMs) {
        throw new StagedAttachmentError(422, 'attachment_expired', 'expires_at must be in the future');
      }
      expiresDate = new Date(Math.min(parsed.getTime(), maxExpiresMs));
    } else {
      expiresDate = new Date(maxExpiresMs);
    }
    const expiresAt = expiresDate.toISOString();

    const sealed = this.sealBytes(tenantId, attachmentId, sha256, buf);
    const tDir = this.tenantDir(tenantId);
    await mkdir(tDir, { recursive: true, mode: 0o700 });

    const sourceRecordId = typeof input.sourceRecordId === 'string' && UUID_RE.test(input.sourceRecordId.trim())
      ? input.sourceRecordId.trim().toLowerCase()
      : null;

    const record: StoredAttachmentRecord = {
      tenant_id: tenantId,
      attachment_id: attachmentId,
      filename,
      mime,
      size_bytes: buf.byteLength,
      sha256,
      expires_at: expiresAt,
      ...(sourceRecordId ? { source_record_id: sourceRecordId } : {}),
    };
    const encFile = this.encPath(tenantId, attachmentId);
    const metaFile = this.metaPath(tenantId, attachmentId);
    try {
      await writeFile(encFile, sealed, { mode: 0o600 });
      await writeFile(metaFile, JSON.stringify(record), { mode: 0o600 });
    } catch (err) {
      await unlink(encFile).catch(() => {});
      await unlink(metaFile).catch(() => {});
      throw err;
    }
    this.metaIndex.set(this.keyFor(tenantId, attachmentId), record);

    return {
      attachment_id: attachmentId,
      filename,
      mime,
      size_bytes: buf.byteLength,
      sha256,
      expires_at: expiresAt,
    };
  }

  private async loadMeta(tenantId: string, attachmentId: string): Promise<StoredAttachmentRecord | null> {
    const normId = attachmentId.trim().toLowerCase();
    const cached = this.metaIndex.get(this.keyFor(tenantId, normId));
    if (cached) return cached;
    try {
      const raw = await readFile(this.metaPath(tenantId, normId), 'utf8');
      const parsed = JSON.parse(raw) as StoredAttachmentRecord;
      if (parsed.tenant_id !== tenantId || parsed.attachment_id.trim().toLowerCase() !== normId) return null;
      this.metaIndex.set(this.keyFor(tenantId, normId), parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  /**
   * Decrypts a staged attachment and re-verifies its SHA-256 hash in constant time before SMTP/draft send.
   */
  async readAndVerify(
    tenantId: string,
    attachmentId: string,
    expectedSha256: string,
  ): Promise<VerifiedAttachmentPayload> {
    const normId = attachmentId.trim().toLowerCase();
    if (!UUID_RE.test(normId) || !SHA256_RE.test(expectedSha256)) {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Invalid attachment reference or hash');
    }
    const meta = await this.loadMeta(tenantId, normId);
    if (!meta) {
      throw new StagedAttachmentError(404, 'attachment_not_found', 'Staged attachment not found');
    }
    if (Date.parse(meta.expires_at) <= this.now().getTime()) {
      await this.wipe(tenantId, [normId]);
      throw new StagedAttachmentError(422, 'attachment_expired', 'Staged attachment has expired');
    }

    const expectedBuf = Buffer.from(expectedSha256.toLowerCase(), 'hex');
    const metaHashBuf = Buffer.from(meta.sha256.toLowerCase(), 'hex');
    if (expectedBuf.length !== metaHashBuf.length || !timingSafeEqual(expectedBuf, metaHashBuf)) {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Staged attachment hash mismatch');
    }

    let blob: Buffer;
    try {
      blob = await readFile(this.encPath(tenantId, normId));
    } catch {
      this.metaIndex.delete(this.keyFor(tenantId, normId));
      throw new StagedAttachmentError(404, 'attachment_not_found', 'Staged attachment file missing');
    }

    const plaintext = this.openBytes(tenantId, attachmentId, meta.sha256, blob);
    const actualHashBuf = Buffer.from(sha256Hex(plaintext), 'hex');
    if (actualHashBuf.length !== expectedBuf.length || !timingSafeEqual(actualHashBuf, expectedBuf)) {
      throw new StagedAttachmentError(422, 'attachment_hash_mismatch', 'Decrypted attachment SHA-256 verification failed');
    }

    return {
      attachment_id: meta.attachment_id,
      filename: meta.filename,
      mime: meta.mime,
      size_bytes: plaintext.byteLength,
      sha256: meta.sha256,
      content: plaintext,
    };
  }

  /** Deterministically wipes specific staged attachments for a tenant. */
  async wipe(tenantId: string, attachmentIds: readonly string[]): Promise<number> {
    let wiped = 0;
    for (const rawId of attachmentIds) {
      const id = rawId.trim().toLowerCase();
      if (!UUID_RE.test(id)) continue;
      this.metaIndex.delete(this.keyFor(tenantId, id));
      let existed = false;
      for (const path of [this.encPath(tenantId, id), this.metaPath(tenantId, id)]) {
        try {
          await unlink(path);
          existed = true;
        } catch {
          // Ignore ENOENT
        }
      }
      if (existed) wiped += 1;
    }
    return wiped;
  }

  /**
   * Deterministically wipes staged attachments for a tenant, optionally preserving IDs
   * referenced by already-approved queued Outbox actions.
   */
  async wipeAllForTenant(tenantId: string, preserveIds?: ReadonlySet<string>): Promise<void> {
    const normalizedPreserve = preserveIds && preserveIds.size > 0
      ? new Set([...preserveIds].map((id) => id.trim().toLowerCase()))
      : null;

    if (!normalizedPreserve) {
      for (const key of [...this.metaIndex.keys()]) {
        if (key.startsWith(`${tenantId}:`)) {
          this.metaIndex.delete(key);
        }
      }
      try {
        await rm(this.tenantDir(tenantId), { recursive: true, force: true });
      } catch {
        // Ignore if directory does not exist
      }
      return;
    }

    const idsToWipe = new Set<string>();
    for (const [key, rec] of this.metaIndex.entries()) {
      if (key.startsWith(`${tenantId}:`) && !normalizedPreserve.has(rec.attachment_id.toLowerCase())) {
        idsToWipe.add(rec.attachment_id);
      }
    }
    try {
      const files = await readdir(this.tenantDir(tenantId));
      for (const file of files) {
        const id = file.endsWith('.meta.json')
          ? file.slice(0, -'.meta.json'.length)
          : file.endsWith('.enc')
            ? file.slice(0, -'.enc'.length)
            : '';
        if (id && UUID_RE.test(id) && !normalizedPreserve.has(id.toLowerCase())) {
          idsToWipe.add(id);
        }
      }
    } catch {
      // Ignore if directory does not exist
    }
    if (idsToWipe.size > 0) {
      await this.wipe(tenantId, [...idsToWipe]);
    }
  }

  /**
   * Deterministically wipes only staged attachments linked to `sourceRecordId`,
   * preserving any IDs referenced by already-approved queued actions.
   */
  async wipeBySourceRecord(
    tenantId: string,
    sourceRecordId: string,
    preserveIds?: ReadonlySet<string>,
  ): Promise<number> {
    const target = sourceRecordId.trim().toLowerCase();
    if (!UUID_RE.test(target)) return 0;
    const normalizedPreserve = preserveIds && preserveIds.size > 0
      ? new Set([...preserveIds].map((id) => id.trim().toLowerCase()))
      : null;

    const matchingIds = new Set<string>();
    for (const [key, rec] of this.metaIndex.entries()) {
      if (
        key.startsWith(`${tenantId}:`)
        && rec.source_record_id?.toLowerCase() === target
        && !normalizedPreserve?.has(rec.attachment_id.toLowerCase())
      ) {
        matchingIds.add(rec.attachment_id);
      }
    }
    try {
      const tPath = this.tenantDir(tenantId);
      const files = await readdir(tPath);
      for (const file of files) {
        if (!file.endsWith('.meta.json')) continue;
        try {
          const raw = await readFile(join(tPath, file), 'utf8');
          const rec = JSON.parse(raw) as StoredAttachmentRecord;
          if (
            rec.tenant_id === tenantId
            && rec.source_record_id?.toLowerCase() === target
            && !normalizedPreserve?.has(rec.attachment_id.toLowerCase())
          ) {
            matchingIds.add(rec.attachment_id);
          }
        } catch {
          // Ignore malformed meta
        }
      }
    } catch {
      // Ignore if directory does not exist
    }
    if (matchingIds.size === 0) return 0;
    return this.wipe(tenantId, [...matchingIds]);
  }

  /** Sweeps expired staged attachments across all tenants on disk and in memory. */
  async sweepExpired(nowDate: Date = this.now()): Promise<number> {
    const nowMs = nowDate.getTime();
    let swept = 0;

    // 1. In-memory check
    for (const [key, rec] of [...this.metaIndex.entries()]) {
      if (Date.parse(rec.expires_at) <= nowMs) {
        this.metaIndex.delete(key);
        swept += await this.wipe(rec.tenant_id, [rec.attachment_id]);
      }
    }

    // 2. Disk scan to catch anything from prior process runs
    let tenantDirs: string[];
    try {
      tenantDirs = await readdir(this.dir);
    } catch {
      return swept;
    }
    for (const tDirName of tenantDirs) {
      if (!SAFE_TENANT_RE.test(tDirName)) continue;
      const tPath = join(this.dir, tDirName);
      let files: string[];
      try {
        files = await readdir(tPath);
      } catch {
        continue;
      }
      const fileSet = new Set(files);
      for (const file of files) {
        if (file.endsWith('.meta.json')) {
          try {
            const raw = await readFile(join(tPath, file), 'utf8');
            const rec = JSON.parse(raw) as StoredAttachmentRecord;
            if (Date.parse(rec.expires_at) <= nowMs) {
              swept += await this.wipe(rec.tenant_id, [rec.attachment_id]);
            }
          } catch {
            // Ignore malformed meta file
          }
        } else if (file.endsWith('.enc')) {
          const id = file.slice(0, -'.enc'.length);
          const siblingMeta = `${id}.meta.json`;
          if (!fileSet.has(siblingMeta)) {
            try {
              const info = await stat(join(tPath, file));
              if (nowMs - info.mtimeMs >= DEFAULT_STAGED_TTL_MS) {
                await unlink(join(tPath, file));
                swept += 1;
              }
            } catch {
              // Ignore ENOENT / stat errors
            }
          }
        }
      }
    }
    return swept;
  }
}
