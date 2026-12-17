// C5, server-side decoder.
// Decodes codes in the model's answer using the request's ephemeral in-memory Codebook.
// May normalize spelling variants (e.g. "org 1" -> "ORG_1", "person-a3f1" -> "PERSON_A3F1") against
// the current codebook, and remembers learned spelling patterns (code-shape to code-shape ONLY,
// NEVER code to real name). Any code-like token not in the current codebook produces an unmatched
// code result so an owner card is shown instead of guessing.
import type { Codebook } from '../encode/encoder.js';

/** Matches code-like tokens: PERSON_..., ORG_..., or spaced/hyphenated spellings like "org 1", "person 3". */
const CODE_TOKEN = /(?<![A-Za-z0-9])(PERSON|ORG)([\s_-]+)([A-Z0-9]+)(?![A-Za-z0-9])/gi;

const DEFAULT_MAX_SPELLING_ENTRIES = 1000;

export type DecodeResult =
  | { ok: true; text: string }
  | { ok: false; unmatchedCode: string };

/**
 * Optional spelling memory: maps normalized model spellings (e.g. "org 1") to canonical code form
 * ("ORG_1"). Holds NO real names — only spelling patterns of codes.
 */
export class CodeSpellingMemory {
  private readonly variants = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEFAULT_MAX_SPELLING_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  remember(spelling: string, canonicalCode: string): void {
    const key = spelling.trim().toLowerCase();
    const val = canonicalCode.trim().toUpperCase();
    if (this.variants.has(key)) this.variants.delete(key);
    else if (this.variants.size >= this.maxEntries) {
      const oldest = this.variants.keys().next().value;
      if (oldest !== undefined) this.variants.delete(oldest);
    }
    this.variants.set(key, val);
  }

  resolve(token: string): string | undefined {
    return this.variants.get(token.trim().toLowerCase());
  }

  get size(): number {
    return this.variants.size;
  }
}

/**
 * Decodes every code-like token in `text` using the ephemeral `codebook`.
 * Fails closed on the first unmatched code so the owner sees the decode-mismatch card.
 */
export function decodeText(
  text: string,
  codebook: Codebook,
  spellingMemory?: CodeSpellingMemory,
): DecodeResult {
  const byUpper = new Map<string, string>();
  for (const [code, realName] of codebook.entries()) {
    byUpper.set(code.toUpperCase(), realName);
  }

  let unmatched: string | null = null;
  const decoded = text.replace(CODE_TOKEN, (raw, prefix: string, sep: string, suffix: string) => {
    if (unmatched !== null) return raw;
    const canonical = `${prefix.toUpperCase()}_${suffix.toUpperCase()}`;
    const direct = byUpper.get(canonical);
    if (direct !== undefined) {
      if (raw !== canonical) spellingMemory?.remember(raw, canonical);
      return direct;
    }
    const remembered = spellingMemory?.resolve(raw);
    if (remembered) {
      const fromMem = byUpper.get(remembered);
      if (fromMem !== undefined) return fromMem;
    }
    // Space-separated ordinary English (e.g. "person who", "org admin") with no digit and not
    // an all-caps code-like suffix (e.g. "PERSON ABCDE") is prose, not a hallucinated code.
    const isSpaceOnly = !sep.includes('_') && !sep.includes('-');
    const looksLikeCapsCode = /^[A-Z]{4,}$/.test(suffix);
    if (isSpaceOnly && !/\d/.test(suffix) && !looksLikeCapsCode) {
      return raw;
    }
    unmatched = canonical;
    return raw;
  });

  if (unmatched !== null) {
    return { ok: false, unmatchedCode: unmatched };
  }
  return { ok: true, text: decoded };
}
