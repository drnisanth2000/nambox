import { createHash, randomBytes } from 'node:crypto';

/** A JSON value as the canonical form accepts it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface CanonicalOptions {
  /** NFC-normalise text first. §11.1 asks it for record content; the audit chain (§11.4) is strict JCS. */
  nfc: boolean;
}

/**
 * JCS (RFC 8785) canonical JSON: keys sorted by UTF-16 code units, no
 * insignificant whitespace, numbers in ECMAScript form. With `nfc`, text is
 * NFC-normalised first, and two keys that become the same name are refused.
 */
export function canonicalize(value: Json, options: CanonicalOptions = { nfc: true }): string {
  const text = (s: string) => (options.nfc ? s.normalize('NFC') : s);
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON has no NaN or Infinity');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(text(value));
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v, options)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .map((k) => [text(k), k] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 1; i < keys.length; i++) {
    if (keys[i]![0] === keys[i - 1]![0]) throw new TypeError('two keys name the same text after normalising');
  }
  return `{${keys.map(([nk, k]) => `${JSON.stringify(nk)}:${canonicalize(value[k] as Json, options)}`).join(',')}}`;
}

/** SHA-256 over the canonical form, as lowercase hex. */
export function sha256Canonical(value: Json, options: CanonicalOptions = { nfc: true }): string {
  return createHash('sha256').update(canonicalize(value, options), 'utf8').digest('hex');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A UUID in the form Postgres returns it (lowercase), so hashes match what is read back. */
export function canonicalUuid(id: string): string {
  const lower = id.toLowerCase();
  if (!UUID.test(lower)) throw new TypeError('not a UUID');
  return lower;
}

export function canonicalUuidOrNull(id: string | null | undefined): string | null {
  return id === null || id === undefined ? null : canonicalUuid(id);
}

/** A UUID version 7: time-ordered, so ids sort by when they were made. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  const ms = BigInt(now);
  for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
