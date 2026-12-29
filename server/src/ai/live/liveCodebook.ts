// R3-06 & R3-21: Hardened per-request RAM-only Codebook & Decode-Back (C2, D18).
//
// Invariants:
// - Mints fresh per-request random hex tokens (`[NB_E_XXXX]`, `[NB_C_XXXX]`, `[NB_P_XXXX]`) via
//   `crypto.randomBytes(2).toString('hex').toUpperCase()` — never predictable `[CUSTOM-01]`/`[EMAIL-1]`.
// - Neutralizes incoming bracket lookalikes (`[NB_...]`) in untrusted mail text BEFORE encoding so
//   an attacker cannot spoof tokens or trick decode-back.
// - Enforces custom term `length >= 3` and Unicode word boundaries `(?<![\p{L}\p{N}])...(?![\p{L}\p{N}])`.
// - Tracks ONLY tokens actually extracted from THIS mail in a request-scoped RAM Map.
// - `decodeOwnerText(text)` restores ONLY tracked tokens (and matched recipient `[ALIAS]` -> `display_label`),
//   and flags any unknown/hallucinated `[NB_...]` tokens via `hasUnknownTokens` / `unknownTokens`.
// - `wipe()` clears all maps deterministically in a `finally` block (V2-25).
import { randomBytes } from 'node:crypto';
import type { MatchedRecipientProfile } from '../../setup/SettingsConfigService.js';
import type { CustomCodebookTerm } from './liveIntelligence.js';

export type CodebookTokenPrefix = 'E' | 'C' | 'P';

export interface LiveCodebookOptions {
  customTerms?: readonly CustomCodebookTerm[];
  recipientProfile?: MatchedRecipientProfile | null;
}

export interface DecodeOwnerResult {
  text: string;
  hasUnknownTokens: boolean;
  unknownTokens: string[];
}

const NB_TOKEN_RE = /\[NB_[A-Z0-9_]+\]/g;
const NB_TOKEN_LOOKALIKE_RE = /\[(NB_[A-Za-z0-9_]+)\]/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class LiveCodebook {
  private readonly customTerms: readonly CustomCodebookTerm[];
  private readonly recipientProfile: MatchedRecipientProfile | null;
  private readonly tokenToValue = new Map<string, string>();
  private readonly valueToToken = new Map<string, string>();
  private readonly extractedEmails = new Set<string>();
  private readonly extractedNames = new Set<string>();
  private readonly aliasToDisplay = new Map<string, string>();
  private readonly passthroughTokens = new Set<string>();

  constructor(opts: LiveCodebookOptions = {}) {
    this.customTerms = opts.customTerms ?? [];
    this.recipientProfile = opts.recipientProfile ?? null;
    if (this.recipientProfile) {
      this.aliasToDisplay.set(
        `[${this.recipientProfile.profile.ai_alias}]`,
        this.recipientProfile.profile.display_label,
      );
    }
  }

  /** Registers previously minted `[NB_...]` tokens from an owner-edited prompt as valid passthrough markers. */
  registerPassthroughTokens(text: string): void {
    const matches = text.match(NB_TOKEN_RE);
    if (!matches) return;
    for (const tok of matches) {
      if (!this.tokenToValue.has(tok)) {
        this.passthroughTokens.add(tok);
      }
    }
  }

  private mintToken(prefix: CodebookTokenPrefix): string {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const hex = randomBytes(2).toString('hex').toUpperCase();
      const token = `[NB_${prefix}_${hex}]`;
      if (!this.tokenToValue.has(token)) {
        return token;
      }
    }
    const fallback = randomBytes(4).toString('hex').toUpperCase();
    return `[NB_${prefix}_${fallback}]`;
  }

  private getOrMint(prefix: CodebookTokenPrefix, rawValue: string, kind: 'email' | 'custom' | 'id'): string {
    const key = `${prefix}:${rawValue.toLowerCase()}`;
    const existing = this.valueToToken.get(key);
    if (existing) return existing;
    const token = this.mintToken(prefix);
    this.valueToToken.set(key, token);
    this.tokenToValue.set(token, rawValue);
    if (kind === 'email') this.extractedEmails.add(rawValue);
    if (kind === 'custom') this.extractedNames.add(rawValue);
    return token;
  }

  /** Mints or reuses a tracked `[NB_C_XXXX]` token for an explicit sensitive label (e.g. collaborator name). */
  encodeTerm(rawValue: string): string {
    const trimmed = rawValue.trim();
    if (!trimmed) return '';
    return this.getOrMint('C', trimmed, 'custom');
  }

  /**
   * Neutralizes any incoming `[NB_...]` (and matched recipient `[ALIAS]`) bracket lookalikes in
   * untrusted email text BEFORE encoding so an attacker cannot spoof tokens.
   */
  escapeBracketLookalikes(text: string): string {
    if (!text) return '';
    let out = text.replace(NB_TOKEN_LOOKALIKE_RE, '($1)');
    if (this.recipientProfile) {
      const alias = this.recipientProfile.profile.ai_alias;
      const aliasRe = new RegExp(`\\[(${escapeRegExp(alias)})\\]`, 'gi');
      out = out.replace(aliasRe, '($1)');
    }
    return out;
  }

  /**
   * Encodes emails, PAN, Aadhaar, Indian phones, long account numbers, and custom Codebook terms
   * (length >= 3, Unicode word boundaries) into per-request random tokens.
   */
  encode(rawText: string, opts?: { preserveExistingTokens?: boolean }): string {
    if (!rawText) return '';
    let out = opts?.preserveExistingTokens ? rawText : this.escapeBracketLookalikes(rawText);

    // 1. Emails -> [NB_E_XXXX]
    out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, (match) =>
      this.getOrMint('E', match, 'email'),
    );

    // 2. Indian PAN -> [NB_P_XXXX]
    out = out.replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, (match) =>
      this.getOrMint('P', match, 'id'),
    );

    // 3. Indian Aadhaar (12 digits with optional spaces/dashes) -> [NB_P_XXXX]
    out = out.replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, (match) =>
      this.getOrMint('P', match, 'id'),
    );

    // 4. Indian phone numbers (+91 or 10-digit mobile, including 5+5 spaced/dashed) -> [NB_P_XXXX]
    out = out.replace(/(?:\+91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, (match) =>
      this.getOrMint('P', match, 'id'),
    );

    // 5. Long account / card numbers (9-18 digits) -> [NB_P_XXXX]
    out = out.replace(/\b\d{9,18}\b/g, (match) =>
      this.getOrMint('P', match, 'id'),
    );

    // 6. Custom terms: strictly length >= 3, longest-first, Unicode word boundaries.
    // Split on already-minted [NB_...] tokens so minted hex tokens (e.g. [NB_E_CAFE]) are untouched
    // while bracketed custom terms (e.g. "[Acme Corp] Invoice") ARE properly redacted.
    if (this.customTerms.length > 0) {
      const uniqueTerms: string[] = [];
      const seenLower = new Set<string>();
      for (const entry of this.customTerms) {
        const trimmed = entry.term.trim();
        if (trimmed.length < 3) continue;
        const lower = trimmed.toLowerCase();
        if (!seenLower.has(lower)) {
          seenLower.add(lower);
          uniqueTerms.push(trimmed);
        }
      }
      if (uniqueTerms.length > 0) {
        uniqueTerms.sort((a, b) => b.length - a.length);
        const alternation = uniqueTerms.map(escapeRegExp).join('|');
        const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`, 'giu');
        const segments = out.split(/(\[NB_[A-Z0-9_]+\])/g);
        out = segments
          .map((seg, idx) => (idx % 2 === 1 ? seg : seg.replace(re, (match) => this.getOrMint('C', match, 'custom'))))
          .join('');
      }
    }

    return out;
  }

  /** Returns the anonymous recipient context line (`For: [ALIAS] (Role: ...)`) when a profile matched. */
  getRecipientContextLine(): string | null {
    return this.recipientProfile ? this.recipientProfile.ai_context_line : null;
  }

  /** Returns tracked values extracted from THIS mail for strict C3 `checkLeak`. */
  getTrackedLeakSeed(): { names: string[]; addresses: string[] } {
    return {
      names: [...this.extractedNames],
      addresses: [...this.extractedEmails],
    };
  }

  /** Number of tokens tracked in this request's RAM map. */
  get size(): number {
    return this.tokenToValue.size;
  }

  /**
   * Restores ONLY tokens tracked in this request's map (plus matched recipient `[ALIAS]` -> `display_label`).
   * Detects any unknown/hallucinated `[NB_...]` tokens remaining in the text.
   */
  decodeOwnerText(text: string): DecodeOwnerResult {
    if (!text) {
      return { text: '', hasUnknownTokens: false, unknownTokens: [] };
    }
    const unknownSet = new Set<string>();
    let decoded = text.replace(NB_TOKEN_RE, (tok) => {
      const real = this.tokenToValue.get(tok);
      if (real !== undefined) return real;
      if (this.passthroughTokens.has(tok)) return tok;
      unknownSet.add(tok);
      return tok;
    });

    if (this.aliasToDisplay.size > 0) {
      for (const [aliasToken, displayLabel] of this.aliasToDisplay) {
        if (decoded.includes(aliasToken)) {
          decoded = decoded.split(aliasToken).join(displayLabel);
        }
      }
    }

    const unknownTokens = [...unknownSet];
    return {
      text: decoded,
      hasUnknownTokens: unknownTokens.length > 0,
      unknownTokens,
    };
  }

  /** Deterministically wipes all per-request RAM maps (call in `finally`). */
  wipe(): void {
    this.tokenToValue.clear();
    this.valueToToken.clear();
    this.extractedEmails.clear();
    this.extractedNames.clear();
    this.aliasToDisplay.clear();
    this.passthroughTokens.clear();
  }
}
