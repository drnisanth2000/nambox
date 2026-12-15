// C5, server-side decoder.
// Decodes codes in the model's answer using the request's ephemeral in-memory Codebook.
// May normalize spelling variants (e.g. "org 1" -> "ORG_1", "person-a3f1" -> "PERSON_A3F1") against
// the current codebook, and remembers learned spelling patterns (code-shape to code-shape ONLY,
// NEVER code to real name). Any code-like token not in the current codebook produces an unmatched
// code result so an owner card is shown instead of guessing.
import type { Codebook } from '../encode/encoder.js';

/** Matches code-like tokens: PERSON_..., ORG_..., or spaced/hyphenated spellings like "org 1", "person 3". */
const CODE_TOKEN = /\b(PERSON|ORG)[\s_-]+([A-Z0-9]{1,12})\b/gi;

export type DecodeResult =
  | { ok: true; text: string }
  | { ok: false; unmatchedCode: string };

/**
 * Optional spelling memory: maps normalized model spellings (e.g. "org 1") to canonical code form
 * ("ORG_1"). Holds NO real names — only spelling patterns of codes.
 */
export class CodeSpellingMemory {
  private readonly variants = new Map<string, string>();

  remember(spelling: string, canonicalCode: string): void {
    this.variants.set(spelling.trim().toLowerCase(), canonicalCode.trim().toUpperCase());
  }

  resolve(token: string): string | undefined {
    return this.variants.get(token.trim().toLowerCase());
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
  const decoded = text.replace(CODE_TOKEN, (raw, prefix: string, suffix: string) => {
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
    unmatched = canonical;
    return raw;
  });

  if (unmatched !== null) {
    return { ok: false, unmatchedCode: unmatched };
  }
  return { ok: true, text: decoded };
}
