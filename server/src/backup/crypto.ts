// F3: backup sealing and opening with AES-256-GCM using Node's built-in crypto and zlib.
// Nothing here logs or exposes key material or plaintext dump contents.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Keyring } from '../secrets/keyring.js';

const MAGIC = Buffer.from('NBXBKP01', 'ascii');
const KEY_VERSION_BYTES = 4;
const HEADER_BYTES = MAGIC.length + KEY_VERSION_BYTES;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MIN_SEALED_BYTES = HEADER_BYTES + NONCE_BYTES + AUTH_TAG_BYTES;

/** Raised when a backup cannot be decrypted: wrong key, missing key version, or tampered bytes. */
export class BackupUnreadableError extends Error {
  constructor(reason = 'wrong key, unknown key version, or tampered data') {
    super(`Backup could not be decrypted (${reason})`);
    this.name = 'BackupUnreadableError';
  }
}

/**
 * Reads NAMBOX_BACKUP_KEYS: comma-separated `version:base64key` entries, matching
 * NAMBOX_SECRET_KEYS format. The highest version seals new backups; older versions
 * remain so historical backups stay restorable until rotated out.
 */
export function backupKeyringFromEnv(env: NodeJS.ProcessEnv = process.env): Keyring {
  const raw = env.NAMBOX_BACKUP_KEYS;
  if (!raw) throw new Error('NAMBOX_BACKUP_KEYS is not set');
  const keys = raw.split(',').map((part, i) => {
    const match = /^\s*(\d+):([A-Za-z0-9+/]+={0,2})\s*$/.exec(part);
    if (!match) throw new Error(`NAMBOX_BACKUP_KEYS entry ${i + 1} is not version:base64`);
    return { version: Number(match[1]), key: Buffer.from(match[2]!, 'base64') };
  });
  return new Keyring(keys);
}

/**
 * Compresses and encrypts a plaintext SQL dump with AES-256-GCM and a fresh 12-byte nonce.
 * Header (`NBXBKP01` + uint32BE keyVersion) is bound as additional authenticated data.
 */
export function encryptBackup(plaintext: Buffer, keyring: Keyring): Buffer {
  const version = keyring.currentVersion;
  const key = keyring.key(version);
  if (!key) throw new Error(`backup key version ${version} is missing`);

  const compressed = gzipSync(plaintext);
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(version, MAGIC.length);

  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([header, nonce, authTag, ciphertext]);
}

/**
 * Verifies the authenticated header/tag, decrypts, and decompresses an encrypted backup.
 * Fails closed with BackupUnreadableError on any key mismatch or tampering.
 */
export function decryptBackup(sealed: Buffer, keyring: Keyring): Buffer {
  if (sealed.length < MIN_SEALED_BYTES || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupUnreadableError('invalid backup header');
  }

  const header = sealed.subarray(0, HEADER_BYTES);
  const version = header.readUInt32BE(MAGIC.length);
  const key = keyring.key(version);
  if (!key) {
    throw new BackupUnreadableError('unknown key version');
  }

  const nonceStart = HEADER_BYTES;
  const tagStart = nonceStart + NONCE_BYTES;
  const ciphertextStart = tagStart + AUTH_TAG_BYTES;
  const nonce = sealed.subarray(nonceStart, tagStart);
  const authTag = sealed.subarray(tagStart, ciphertextStart);
  const ciphertext = sealed.subarray(ciphertextStart);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: AUTH_TAG_BYTES });
    decipher.setAAD(header);
    decipher.setAuthTag(authTag);
    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return gunzipSync(compressed);
  } catch {
    throw new BackupUnreadableError();
  }
}
