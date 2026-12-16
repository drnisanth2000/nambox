// C2, the encoder (design §5 step 3; decision 209). It turns the parts of a mail that may leave the
// server into a request with no names, addresses or numbers in it:
//   - every person and organisation becomes a fresh, meaningless code for this one request;
//   - roles travel in their own field;
//   - amounts become bands and dates become distances from now;
//   - quasi-identifiers (places, phones, emails, links, ID and account numbers) are dropped.
// The codebook that maps codes back to names is returned beside the request, never inside it, and
// lives only as long as the request (C5 decodes the answer with it, then it is gone).

import { AMOUNT, DATE, amountBand, amountOf, dateOf, relativeDate } from './bands.js';
import { PresidioUnavailable, type Finding, type PresidioClient } from './presidio.js';

export type PartyKind = 'person' | 'org';

/** A person or organisation NamBox already knows from the mail's headers or the owner's workspaces. */
export interface KnownParty {
  kind: PartyKind;
  /** Every way the name may be written in the mail, for example "Meera Iyer" and "Meera". */
  names: readonly string[];
  /** Their mail addresses: dropped wherever they appear. */
  addresses?: readonly string[];
  /** A role label from the owner's lists, for example "vendor" or "director". Never a name. */
  role: string;
}

export interface EncodeInput {
  parties: readonly KnownParty[];
  /** The text that may leave, by field: for example { subject, firstLines }. */
  fields: Readonly<Record<string, string>>;
}

export interface EncodedParty {
  code: string;
  kind: PartyKind;
  role: string;
}

/** What goes to the AI. Holds codes, roles, bands and placeholders only. */
export interface EncodedRequest {
  parties: EncodedParty[];
  fields: Record<string, string>;
}

/** Code to real name, for decoding the answer. Kept in memory for one request; never stored or sent. */
export type Codebook = ReadonlyMap<string, string>;

export interface EncodeOptions {
  now: Date;
  /** Random bytes for the codes. Defaults to Web Crypto. */
  randomBytes?: (n: number) => Uint8Array;
}

/** A role label: lower-case words, so no name can travel in it. */
const ROLE = /^[a-z][a-z -]{0,30}$/;

/** What each dropped kind becomes. */
const DROPPED: Readonly<Record<string, string>> = {
  LOCATION: '[place]', EMAIL_ADDRESS: '[email]', URL: '[link]', IP_ADDRESS: '[link]',
  PHONE_NUMBER: '[phone]', IN_PHONE: '[phone]', IN_AADHAAR: '[id number]', IN_PAN: '[id number]',
  IN_GSTIN: '[id number]', IN_IFSC: '[bank code]', IN_BANK_ACCOUNT: '[number]', CREDIT_CARD: '[number]',
  IBAN_CODE: '[number]', NUMBER: '[number]',
};

/** Backstops in plain code, so a miss by Presidio still drops these. */
const EMAIL = /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;
const LONG_NUMBER = /\d(?:[\d ,.-]{4,}\d)/g; // six or more digits; spaces, commas, dots or dashes allowed between

type Kind = 'party' | 'drop' | 'amount' | 'date';
interface Span { start: number; end: number; kind: Kind; priority: number; label: string; party?: PartyKind }

const PRIORITY: Readonly<Record<Kind, number>> = { drop: 4, party: 3, amount: 2, date: 1 };

export async function encode(input: EncodeInput, presidio: PresidioClient, options: EncodeOptions): Promise<{ request: EncodedRequest; codebook: Codebook }> {
  for (const party of input.parties) {
    if (!ROLE.test(party.role)) throw new Error('A role is a lower-case label from the owner\'s lists, never a name');
  }
  const codes = new CodeMaker(options.randomBytes ?? webRandom);
  const codeByName = new Map<string, string>();
  const codebook = new Map<string, string>();
  const parties: EncodedParty[] = [];

  const codeFor = (name: string, kind: PartyKind, role: string): string => {
    const key = normalise(name);
    const known = codeByName.get(key);
    if (known) return known;
    const code = codes.next(kind === 'person' ? 'PERSON' : 'ORG');
    codeByName.set(key, code);
    codebook.set(code, name.trim());
    parties.push({ code, kind, role });
    return code;
  };
  // Every name a known party goes by shares the party's one code, and so does each part of a
  // person's name ("Arjun" for "Arjun Rao"), unless another party has already claimed it.
  for (const party of input.parties) {
    const [first, ...others] = namesOf(party);
    if (!first) continue;
    const code = codeFor(first, party.kind, party.role);
    for (const other of others) if (!codeByName.has(normalise(other))) codeByName.set(normalise(other), code);
  }

  const fields: Record<string, string> = {};
  for (const [field, text] of Object.entries(input.fields)) {
    let findings: Finding[];
    try {
      findings = text.trim() === '' ? [] : await presidio.analyze(text);
    } catch (error) {
      throw error instanceof PresidioUnavailable ? error : new PresidioUnavailable('Presidio could not be reached');
    }
    const spans = collectSpans(text, input.parties, findings);
    fields[field] = rewrite(text, spans, options.now, (name, kind) => codeFor(name, kind, kind === 'person' ? 'person mentioned' : 'organisation mentioned'));
  }
  return { request: { parties, fields }, codebook };
}

function collectSpans(text: string, parties: readonly KnownParty[], findings: readonly Finding[]): Span[] {
  const spans: Span[] = [];
  const add = (start: number, end: number, kind: Kind, label: string, party?: PartyKind, priority = PRIORITY[kind]): void => {
    if (end > start) spans.push({ start, end, kind, priority, label, ...(party ? { party } : {}) });
  };
  for (const party of parties) {
    for (const name of namesOf(party)) for (const [s, e] of occurrences(text, name)) add(s, e, 'party', '', party.kind);
    for (const address of party.addresses ?? []) for (const [s, e] of occurrences(text, address)) add(s, e, 'drop', '[email]');
  }
  for (const f of findings) {
    if (f.type === 'PERSON') add(f.start, f.end, 'party', '', 'person');
    else if (f.type === 'ORGANIZATION') add(f.start, f.end, 'party', '', 'org');
    else if (f.type === 'DATE_TIME') add(f.start, f.end, 'date', '[date]');
    else add(f.start, f.end, 'drop', DROPPED[f.type] ?? '[removed]');
  }
  for (const m of text.matchAll(EMAIL)) add(m.index, m.index + m[0].length, 'drop', '[email]');
  for (const m of text.matchAll(LINK)) add(m.index, m.index + m[0].length, 'drop', '[link]');
  for (const m of matchAll(AMOUNT, text)) {
    const rupees = amountOf(m);
    add(m.index, m.index + m[0].length, 'amount', rupees === undefined ? '[amount]' : `[amount ${amountBand(rupees)}]`);
  }
  // A written date beats the long-number backstop (12-01-2027 is a date), but not Presidio's IDs.
  for (const m of matchAll(DATE, text)) add(m.index, m.index + m[0].length, 'date', '', undefined, 2.5);
  for (const m of text.matchAll(LONG_NUMBER)) {
    if (m[0].replace(/\D/g, '').length >= 6) add(m.index, m.index + m[0].length, 'drop', '[number]', undefined, 2);
  }
  return spans;
}

/**
 * Replaces every span. Overlapping spans are merged into one, replaced as its highest-priority
 * member says, so no part of a name or number survives at the edge of an overlap.
 */
function rewrite(text: string, spans: Span[], now: Date, codeFor: (name: string, kind: PartyKind) => string): string {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.start < last.end) {
      const winner = span.priority > last.priority ? span : last;
      merged[merged.length - 1] = { ...winner, start: last.start, end: Math.max(last.end, span.end) };
    } else {
      merged.push({ ...span });
    }
  }
  let out = '';
  let at = 0;
  for (const span of merged) {
    out += text.slice(at, span.start);
    const original = text.slice(span.start, span.end);
    out += replacement(span, original, now, codeFor);
    at = span.end;
  }
  return out + text.slice(at);
}

function replacement(span: Span, original: string, now: Date, codeFor: (name: string, kind: PartyKind) => string): string {
  switch (span.kind) {
    case 'party':
      return codeFor(original, span.party ?? 'person');
    case 'date': {
      const m = new RegExp(DATE.source, 'i').exec(original);
      const date = m && m[0].length === original.trim().length ? dateOf(m) : undefined;
      return date ? `[date: ${relativeDate(date, now)}]` : '[date]';
    }
    default:
      return span.label;
  }
}

/** A party's names, and for a person each part of three letters or more. */
function namesOf(party: KnownParty): string[] {
  const names = [...party.names];
  if (party.kind === 'person') {
    for (const name of party.names) for (const part of name.split(/\s+/)) if (part.length >= 3) names.push(part);
  }
  return names;
}

function occurrences(text: string, needle: string): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const n = needle.trim();
  if (n.length < 2) return found;
  const pattern = new RegExp(`(?<![\\w])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![\\w])`, 'gi');
  for (const m of text.matchAll(pattern)) found.push([m.index, m.index + m[0].length]);
  return found;
}

function matchAll(pattern: RegExp, text: string): RegExpExecArray[] {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
  return [...text.matchAll(re)] as RegExpExecArray[];
}

function normalise(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Codes like PERSON_K7Q2: random, so the same person gets a different code in every request. */
class CodeMaker {
  private static readonly ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  private readonly used = new Set<string>();
  constructor(private readonly randomBytes: (n: number) => Uint8Array) {}

  next(prefix: 'PERSON' | 'ORG'): string {
    for (;;) {
      const bytes = this.randomBytes(5);
      const suffix = [...bytes].map((b) => CodeMaker.ALPHABET[b % CodeMaker.ALPHABET.length]).join('');
      const code = `${prefix}_${suffix}`;
      if (!this.used.has(code)) {
        this.used.add(code);
        return code;
      }
    }
  }
}

function webRandom(n: number): Uint8Array {
  const bytes = new Uint8Array(n);
  (globalThis as unknown as { crypto: { getRandomValues(a: Uint8Array): Uint8Array } }).crypto.getRandomValues(bytes);
  return bytes;
}
