// V2-06: RFC 4648 Base32 + RFC 6238 / RFC 4226 6-digit SHA-1 TOTP using Node node:crypto (zero new deps).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i]!;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(encoded: string): Buffer {
  const cleaned = encoded.replace(/[\s=-]+/g, '').toUpperCase();
  if (cleaned.length === 0) throw new RangeError('Base32 secret is empty');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) throw new RangeError('Invalid Base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

export function totpStepForTime(nowMs: number, periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(nowMs / 1000 / periodSeconds);
}

export function computeTotp(secretBase32: string, step: number, digits = TOTP_DIGITS): string {
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new RangeError('TOTP step must be a non-negative integer');
  }
  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code = (
    ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff)
  ) % (10 ** digits);
  return String(code).padStart(digits, '0');
}

/**
 * Verifies a 6-digit TOTP code against `nowMs ± windowSteps`.
 * Returns the matched counter step (for replay protection) or null if invalid.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  nowMs: number,
  windowSteps = 1,
): number | null {
  if (typeof code !== 'string') return null;
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) return null;
  const candidateBuf = Buffer.from(normalized, 'utf8');
  const currentStep = totpStepForTime(nowMs);
  let matchedStep: number | null = null;
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const expected = computeTotp(secretBase32, step);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (expectedBuf.length === candidateBuf.length && timingSafeEqual(expectedBuf, candidateBuf)) {
      // Keep scanning so timing does not leak which offset matched.
      if (matchedStep === null || step > matchedStep) matchedStep = step;
    }
  }
  return matchedStep;
}

export function buildOtpAuthUri(opts: {
  issuer?: string;
  accountName: string;
  secretBase32: string;
}): string {
  const issuer = opts.issuer ?? 'NamBox';
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(opts.accountName)}`;
  const params = new URLSearchParams({
    secret: opts.secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
