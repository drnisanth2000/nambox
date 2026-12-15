import { createHash, randomBytes } from 'node:crypto';

/** A JSON value as the canonical form accepts it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * JCS (RFC 8785) canonical JSON: keys sorted by UTF-16 code units, no
 * insignificant whitespace, numbers in ECMAScript form. Text is NFC-normalised
 * first, as §11.1 requires.
 */
export function canonicalize(value: Json): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical JSON has no NaN or Infinity');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value.normalize('NFC'));
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .map((k) => [k.normalize('NFC'), k] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map(([nk, k]) => `${JSON.stringify(nk)}:${canonicalize(value[k] as Json)}`).join(',')}}`;
}

/** SHA-256 over the canonical form, as lowercase hex. */
export function sha256Canonical(value: Json): string {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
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
