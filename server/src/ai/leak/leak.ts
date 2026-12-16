// C3, the leak check (design §5 step 4). The last gate before anything leaves the server: plain
// code scans the exact outgoing request for every name and address in that request's codebook and
// for ID patterns. Any hit blocks the request. It fails closed: an error inside the check blocks too.
// Patient requests use a stricter set (decision 200). The check never repeats what it found: a
// result and a block record name only the kinds of hit, so the log itself cannot leak.

/** What the check knows about this one request. */
export interface LeakContext {
  /** Every real name in the request's codebook (people and organisations). */
  names: readonly string[];
  /** Every real mail address of the request's parties. */
  addresses: readonly string[];
  /** Patient case questions use the stricter pattern set. */
  strict: boolean;
}

export type HitKind =
  | 'name' | 'address' | 'email' | 'phone' | 'pan' | 'gstin' | 'aadhaar' | 'account_number' | 'ifsc'
  | 'health_id' | 'long_number' | 'date' | 'doctor_name' | 'checker_error';

export type LeakResult = { ok: true } | { ok: false; hits: HitKind[] };

/** A recorded block: when, how strict, and the kinds of hit. Never the text. */
export interface LeakBlock {
  at: string;
  strict: boolean;
  hits: HitKind[];
}

export interface BlockLog {
  record(block: LeakBlock): Promise<void>;
}

export class InMemoryBlockLog implements BlockLog {
  readonly blocks: LeakBlock[] = [];
  async record(block: LeakBlock): Promise<void> {
    this.blocks.push(block);
  }
}

// The text is checked in three forms, so spacing and lookalike tricks do not slip through:
//   spaced:  lower-case, lookalikes folded (NFKC), diacritics/invisible characters removed, any run of
//            spaces or punctuation made one space;
//   compact: the same with every space and punctuation removed;
//   clean:   lookalikes folded, diacritics/invisible characters removed, Unicode decimal digits folded,
//            with separate JSON fields delimited by ASCII Record Separator (\u001e) so intra-field
//            line breaks match without merging across distinct fields.
const INVISIBLE = /[\p{Cf}\u034f\u180e\u2028\u2029\u3164\ufe00-\ufe0f\uffa0]/gu;
const FIELD_SEP = '\u001e';
const MAX_NODES = 10_000;

function stripMarks(text: string): string {
  return text.normalize('NFKC').normalize('NFD').replace(/\p{Mn}/gu, '').replace(INVISIBLE, '');
}

function spaced(text: string): string {
  return ` ${stripMarks(text).toLowerCase().replace(/[^\p{L}\p{N}@]+/gu, ' ').trim()} `;
}
function spacedWords(text: string): string {
  return ` ${stripMarks(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}
function compact(text: string): string {
  return stripMarks(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
function foldUnicodeDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x30 && cp <= 0x39) return ch;
    let start = cp;
    while (start > 0 && /^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) {
      start -= 1;
    }
    return String((cp - start) % 10);
  });
}

function cleaned(text: string): string {
  return foldUnicodeDigits(stripMarks(text));
}

// Run on the cleaned text (lookalikes folded, invisible characters removed). Any case, and a space,
// dot or dash may sit between the groups ("ABCPK 1234 F"), so these do not slip through either.
const SEP = '[\\s.\\-–—]*';
const GSEP = '[\\s./\\-–—]*';
// Separators allowed within a single numeric ID/phone (includes intra-field line breaks, excludes FIELD_SEP and '/').
const DSEP = '[\\s.\\-–—()]*';
const MON = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const PATTERNS: ReadonlyArray<[HitKind, RegExp]> = [
  // Bounded local part (1..64) prevents quadratic backtracking on long runs without '@'.
  ['email', /[\w.+-]{1,64}\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+)+/i],
  // Lookarounds exclude only letters/digits so underscore-prefixed IDs (PAN_ABCPK1234F) are caught.
  ['pan', new RegExp(`(?<![A-Z0-9])(?:[A-Z]${SEP}){3}[ABCFGHLJPT]${SEP}[A-Z](?:${SEP}\\d){4}${SEP}[A-Z](?![A-Z0-9])`, 'i')],
  ['gstin', new RegExp(`(?<![A-Z0-9])\\d{2}${GSEP}[A-Z]{5}${GSEP}\\d{4}${GSEP}[A-Z]${GSEP}[1-9A-Z]${GSEP}Z${GSEP}[0-9A-Z](?![A-Z0-9])`, 'i')],
  ['ifsc', new RegExp(`(?<![A-Z0-9])[A-Z]{4}${SEP}0(?:${SEP}[A-Z0-9]){6}(?![A-Z0-9])`, 'i')],
];
const DIGIT_PATTERNS: ReadonlyArray<[HitKind, RegExp]> = [
  ['aadhaar', new RegExp(`(?<!\\d)[2-9](?:${DSEP}\\d){11}(?!\\d)`)],
  ['phone', new RegExp(`(?<!\\d)(?:\\+?91${DSEP}|0${DSEP})?[6-9](?:${DSEP}\\d){9}(?!\\d)`)],
  ['account_number', new RegExp(`(?<!\\d)\\d(?:${DSEP}\\d){8,}(?!\\d)`)],
];
/** Added for patient requests. */
const STRICT_PATTERNS: ReadonlyArray<[HitKind, RegExp]> = [
  ['health_id', /(?<![A-Z0-9])(abha|uhid|mrn|ip[\s.#]*no|ip#|op[\s.#]*no|op#|cr[\s.#]*no|reg[\s.#]*no|patient[\s._-]*id|hospital[\s.#]*no|bed[\s.#]*no|ward[\s.#]*\d+|bed[\s.#]*\d+)(?![A-Z])/i],
  ['date', new RegExp(
    `(?<![A-Z0-9])(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?[\\s/-]+${MON}\\.?(?:[\\s.,/-]+'?\\d{2,4})?(?![A-Z0-9])`
    + `|(?<![A-Z0-9])${MON}\\.?[\\s/-]+(?:0?[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?(?:[\\s.,/-]+'?\\d{2,4})?(?![A-Z0-9])`
    + `|(?<![A-Z0-9])${MON}\\.?(?:[\\s.,/-]+\\d{4}|[\\s.,/-]*['’]\\d{2})(?![A-Z0-9])`
    + `|(?<!\\d)(?:\\d{1,2}\\s*[/.-]\\s*\\d{1,2}\\s*[/.-]\\s*\\d{2,4}|\\d{4}\\s*[/.-]\\s*\\d{1,2}\\s*[/.-]\\s*\\d{1,2})(?!\\d)`,
    'i',
  )],
  // Any case and a lone initial too: "Dr. A. Rao", "DR RAO", "Doctor Rao", "Dr.(Mrs.) Rao", "M.D.", "MBBS".
  // Exclude '(', ')', and FIELD_SEP (\u001e) so repeated "Dr.(" never backtracks quadratically while multiline and longer qualifiers still match.
  ['doctor_name', /(?<![\p{L}\p{N}])(?:dr\.?|doctor)(?:[\s._-]+|\s*\([^()\u001e]*\)\s*)\p{L}|(?<![\p{L}\p{N}])(?:m\.?d\.?|m\.?b\.?b\.?s\.?)(?![\p{L}\p{N}])/iu],
];
const STRICT_DIGIT_PATTERNS: ReadonlyArray<[HitKind, RegExp]> = [
  ['long_number', new RegExp(`(?<!\\d)\\d(?:${DSEP}\\d){4,}(?!\\d)`)],
];

/** Checks one outgoing request. Any problem, including an error in the check, is a block. */
export function checkLeak(request: unknown, context: LeakContext): LeakResult {
  try {
    const text = flatten(request);
    const hits = new Set<HitKind>();
    const spacedText = spaced(text);
    const spacedWordText = spacedWords(text);
    const compactText = compact(text);
    const cleanText = cleaned(text);

    for (const name of context.names) {
      if (nameFound(name, spacedWordText, compactText)) hits.add('name');
    }
    for (const address of context.addresses) {
      const a = address.trim();
      if (a !== '' && (spacedText.includes(spaced(a).trim()) || compactText.includes(compact(a)))) hits.add('address');
    }
    for (const [kind, pattern] of PATTERNS) if (pattern.test(cleanText)) hits.add(kind);
    for (const [kind, pattern] of DIGIT_PATTERNS) {
      if (pattern.test(cleanText)) hits.add(kind);
    }
    if (context.strict) {
      for (const [kind, pattern] of STRICT_PATTERNS) if (pattern.test(cleanText)) hits.add(kind);
      for (const [kind, pattern] of STRICT_DIGIT_PATTERNS) {
        if (pattern.test(cleanText)) hits.add(kind);
      }
    }
    return hits.size === 0 ? { ok: true } : { ok: false, hits: [...hits].sort() };
  } catch {
    return { ok: false, hits: ['checker_error'] };
  }
}

/**
 * Every key and value of the request as plain text, delimited by FIELD_SEP. Not JSON: JSON writes
 * a line break as "\\n", which would glue the "n" to the next word and hide a short name from the
 * word check. Anything that is not plain data, has custom serialization (`toJSON`), has
 * accessors/getters, has non-index own properties or holes on an array, exceeds the node budget,
 * or has a loop throws, and the caller blocks.
 */
function flatten(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
  budget = { nodes: 0 },
): string {
  if (depth > 50) throw new Error('too deep');
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) throw new Error('too large');
  if (typeof value === 'string') return value.replace(/\u001e/g, ' ');
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';
  if (typeof value !== 'object') throw new Error('not plain data');
  // Reject custom serialization (own or inherited, enumerable or not).
  if ('toJSON' in value) throw new Error('custom toJSON is not allowed');
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error('symbol properties are not allowed');
  const proto = Object.getPrototypeOf(value) as unknown;
  const isArr = Array.isArray(value);
  if (isArr) {
    if (proto !== Array.prototype) throw new Error('not a plain array');
  } else if (proto !== Object.prototype && proto !== null) {
    throw new Error('not plain data');
  }
  if (seen.has(value)) throw new Error('a loop');
  seen.add(value);
  const parts: string[] = [];
  if (isArr) {
    const ownNames = Object.getOwnPropertyNames(value);
    if (ownNames.length - 1 !== value.length) {
      throw new Error('sparse array is not allowed');
    }
    for (const key of ownNames) {
      if (key === 'length') continue;
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= value.length || String(idx) !== key) {
        throw new Error('non-index property on array');
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || desc.get || desc.set) throw new Error('accessor on array');
    }
    for (let i = 0; i < value.length; i++) {
      parts.push(flatten(value[i], depth + 1, seen, budget));
    }
  } else {
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || desc.get || desc.set || !desc.enumerable) throw new Error('accessor or non-enumerable property');
      parts.push(`${key.replace(/\u001e/g, ' ')}${FIELD_SEP}${flatten(desc.value, depth + 1, seen, budget)}`);
    }
  }
  seen.delete(value);
  return parts.join(FIELD_SEP);
}

/**
 * A name is found if the whole name appears with any spacing or punctuation ("Meera-Iyer"), if any
 * part of three letters or more appears as a word on its own ("Iyer"), if all words of a multi-word
 * name appear in any order ("Wu Li"), if two or more of its words appear run together
 * ("SunriseTraders"), or if the name or a part is spelt out ("M e e r a", "R am", "L.i").
 */
function nameFound(name: string, spacedText: string, compactText: string): boolean {
  const whole = compact(name);
  if (whole.length === 0) return false;
  if (whole.length >= 4 && compactText.includes(whole)) return true;
  const words = spacedWords(name).trim().split(' ').filter((w) => w.length > 0);
  if (words.length === 0) return false;
  if (spacedText.includes(` ${words.join(' ')} `)) return true;
  if (words.length >= 2 && words.every((w) => spacedText.includes(` ${w} `))) return true;
  if (words.some((w) => w.length >= 3 && spacedText.includes(` ${w} `))) return true;
  // Two or more of the name's words run together, in any spacing: "SunriseTraders", "meera.iyer".
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 2; j <= words.length; j++) {
      const run = words.slice(i, j).join('');
      if (run.length >= 6 && compactText.includes(run)) return true;
    }
  }
  if (lettersSpacedOut(whole, spacedText, 2)) return true;
  return words.some((w) => lettersSpacedOut(compact(w), spacedText, 3));
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** "m e e r a", "r am", "l i": fully or partially spaced letters spelling the name, word-bounded. */
function lettersSpacedOut(whole: string, spacedText: string, minLen = 3): boolean {
  if (whole.length < minLen) return false;
  const pattern = new RegExp(`(?<!\\p{L})${[...whole].map(escapeRegex).join(' ?')}(?!\\p{L})`, 'u');
  return pattern.test(spacedText);
}

/**
 * The only way a request leaves: it is checked, and sent only if clean. A block is recorded and
 * nothing is sent; the caller shows the mail to the owner without an AI suggestion.
 */
export async function sendIfClean<T>(
  request: unknown,
  context: LeakContext,
  send: () => Promise<T>,
  log: BlockLog,
  now: () => Date = () => new Date(),
): Promise<{ sent: true; answer: T } | { sent: false; hits: HitKind[] }> {
  const result = checkLeak(request, context);
  if (!result.ok) {
    await log.record({ at: now().toISOString(), strict: Boolean(context?.strict), hits: result.hits });
    return { sent: false, hits: result.hits };
  }
  return { sent: true, answer: await send() };
}
