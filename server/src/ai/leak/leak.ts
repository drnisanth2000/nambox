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

// The text is checked in normalized forms, so spacing, punctuation, and lookalike tricks do not slip through:
//   spaced:  lower-case, lookalikes folded (NFKC + homoglyphs), diacritics/invisible characters
//            removed, any run of spaces or punctuation made one space;
//   compact: the same with every space and punctuation removed;
//   clean:   lookalikes folded, diacritics/invisible characters removed, Unicode decimal digits folded,
//            with separate JSON fields delimited by ASCII Record Separator (\u001e) so intra-field
//            line breaks match without merging across distinct fields.
const INVISIBLE = /[\p{Cf}\u034f\u180e\u2028\u2029\u3164\ufe00-\ufe0f\uffa0]/gu;
const FIELD_SEP = '\u001e';
const MAX_NODES = 10_000;

const CONFUSABLES: Readonly<Record<string, string>> = {
  // Cyrillic lookalikes
  '\u0410': 'A', '\u0430': 'a', '\u0412': 'B', '\u0432': 'b', '\u0421': 'C', '\u0441': 'c',
  '\u0415': 'E', '\u0435': 'e', '\u0401': 'E', '\u0451': 'e', '\u0405': 'S', '\u0455': 's',
  '\u0406': 'I', '\u0456': 'i', '\u0407': 'I', '\u0457': 'i', '\u0408': 'J', '\u0458': 'j',
  '\u041a': 'K', '\u043a': 'k', '\u041c': 'M', '\u043c': 'm', '\u041d': 'H', '\u043d': 'h',
  '\u041e': 'O', '\u043e': 'o', '\u0420': 'P', '\u0440': 'p', '\u0422': 'T', '\u0442': 't',
  '\u0423': 'Y', '\u0443': 'y', '\u0425': 'X', '\u0445': 'x', '\u04ae': 'Y', '\u04af': 'y',
  '\u04ba': 'H', '\u04bb': 'h', '\u0501': 'd', '\u051b': 'q', '\u051d': 'w',
  // Greek lookalikes
  '\u0391': 'A', '\u03b1': 'a', '\u0392': 'B', '\u03b2': 'b', '\u0395': 'E', '\u03b5': 'e',
  '\u0396': 'Z', '\u03b6': 'z', '\u0397': 'H', '\u03b7': 'n', '\u0399': 'I', '\u03b9': 'i',
  '\u039a': 'K', '\u03ba': 'k', '\u039c': 'M', '\u03bc': 'm', '\u039d': 'N', '\u03bd': 'v',
  '\u039f': 'O', '\u03bf': 'o', '\u03a1': 'P', '\u03c1': 'p', '\u03a4': 'T', '\u03c4': 't',
  '\u03a5': 'Y', '\u03c5': 'u', '\u03a7': 'X', '\u03c7': 'x',
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join('')}]`, 'gu');
const LEET_MAP: Readonly<Record<string, string>> = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g',
};

function foldConfusables(text: string): string {
  return text.replace(CONFUSABLE_RE, (ch) => CONFUSABLES[ch] ?? ch);
}

function stripMarks(text: string): string {
  return foldConfusables(text.normalize('NFKC').normalize('NFD').replace(/\p{Mn}/gu, '').replace(INVISIBLE, ''));
}

function unobfuscateAddress(text: string): string {
  return text
    .replace(/[\[(]\s*at\s*[\])]/gi, '@')
    .replace(/[\[(]\s*dot\s*[\])]/gi, '.');
}

function foldLeetWords(text: string): string {
  return text.replace(/[\p{L}\p{N}]+/gu, (token) => (
    /\p{L}/u.test(token) ? token.replace(/[01345789]/g, (d) => LEET_MAP[d] ?? d) : token
  ));
}

function spaced(text: string): string {
  return ` ${stripMarks(text).toLowerCase().replace(/[^\p{L}\p{N}@]+/gu, ' ').trim()} `;
}
function spacedWords(text: string): string {
  return ` ${stripMarks(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}
function alphaSpacedWords(text: string): string {
  return ` ${stripMarks(text).toLowerCase().replace(/\p{N}+/gu, '').replace(/[^\p{L}]+/gu, ' ').trim()} `;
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
  ['health_id', /(?<![A-Z0-9])(abha|uhid|mrn|ip[\s._#-]*no|ip#|op[\s._#-]*no|op#|cr[\s._#-]*no|reg[\s._#-]*no|patient[\s._-]*id|hospital[\s._#-]*no|bed[\s._#-]*no|ward[\s._#-]*\d+|bed[\s._#-]*\d+)(?![A-Z])/i],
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
    const { text } = snapshotAndFlatten(request);
    return checkFlattened(text, context);
  } catch {
    return { ok: false, hits: ['checker_error'] };
  }
}

function checkFlattened(text: string, context: LeakContext): LeakResult {
  const hits = new Set<HitKind>();
  const spacedWordText = spacedWords(text);
  const leetFolded = foldLeetWords(text);
  const leetSpacedText = spacedWords(leetFolded);
  const alphaSpacedText = alphaSpacedWords(text);
  const compactText = compact(text);
  const leetCompactText = compact(leetFolded);
  const alphaCompactText = alphaSpacedText.replace(/ /g, '');
  const addrUnobfuscated = unobfuscateAddress(text);
  const addrSpacedText = spaced(addrUnobfuscated);
  const addrCompactText = compact(addrUnobfuscated);
  const cleanText = cleaned(text);
  const addrCleanText = cleaned(addrUnobfuscated);

  for (const name of context.names) {
    if (nameFound(name, spacedWordText, leetSpacedText, alphaSpacedText, compactText, leetCompactText, alphaCompactText)) {
      hits.add('name');
    }
  }
  for (const address of context.addresses) {
    const a = address.trim();
    if (a !== '' && (addrSpacedText.includes(spaced(a).trim()) || addrCompactText.includes(compact(a)))) hits.add('address');
  }
  for (const [kind, pattern] of PATTERNS) {
    const target = kind === 'email' ? addrCleanText : cleanText;
    if (pattern.test(target)) hits.add(kind);
  }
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
}

/**
 * Every key and value of the request as plain text, delimited by FIELD_SEP, alongside a deeply
 * frozen plain-data copy so `sendIfClean` checks and sends the exact same snapshot.
 * Anything that is not plain data, has custom serialization (`toJSON`), has accessors/getters,
 * has non-index own properties or holes on an array, exceeds the node budget, or has a loop throws,
 * and the caller blocks.
 */
function snapshotAndFlatten<R>(
  value: R,
  depth = 0,
  seen = new Set<object>(),
  budget = { nodes: 0 },
): { copy: R; text: string } {
  if (depth > 50) throw new Error('too deep');
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) throw new Error('too large');
  if (typeof value === 'string') return { copy: value, text: value.replace(/\u001e/g, ' ') };
  if (typeof value === 'number' || typeof value === 'boolean') return { copy: value, text: String(value) };
  if (value === null || value === undefined) return { copy: value, text: '' };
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
  let copy: unknown;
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
    const arrCopy: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const child = snapshotAndFlatten(value[i], depth + 1, seen, budget);
      arrCopy.push(child.copy);
      parts.push(child.text);
    }
    copy = Object.freeze(arrCopy);
  } else {
    const objCopy: Record<string, unknown> = proto === null ? (Object.create(null) as Record<string, unknown>) : {};
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || desc.get || desc.set || !desc.enumerable) throw new Error('accessor or non-enumerable property');
      const child = snapshotAndFlatten(desc.value, depth + 1, seen, budget);
      Object.defineProperty(objCopy, key, { value: child.copy, enumerable: true, writable: false, configurable: false });
      parts.push(`${key.replace(/\u001e/g, ' ')}${FIELD_SEP}${child.text}`);
    }
    copy = Object.freeze(objCopy);
  }
  seen.delete(value);
  return { copy: copy as R, text: parts.join(FIELD_SEP) };
}

/**
 * A name is found if:
 * - the whole name, any 3+ char part, or any consecutive multi-word run appears word-bounded
 *   (including reordered words, spaced-out letters "M e e r a"/"L.i", leet, or digit-interleaving); OR
 * - a multi-word run or 5+ char part appears glued inside a compound/prefixed/suffixed token
 *   ("xMeeraIyerx", "MeeraIyerReport", "XSunriseTradersY", "qM33raq") — short <=4-char parts
 *   ("Li", "Anil") remain strictly word-bounded so "clinical" and "vanilla" are not flagged.
 */
function nameFound(
  name: string,
  spacedText: string,
  leetSpacedText: string,
  alphaSpacedText: string,
  compactText: string,
  leetCompactText: string,
  alphaCompactText: string,
): boolean {
  const whole = compact(name);
  if (whole.length === 0) return false;
  const words = spacedWords(name).trim().split(' ').filter((w) => w.length > 0);
  if (words.length === 0) return false;
  const candidates = new Set<string>([whole, ...words.filter((w) => w.length >= 2)]);
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 2; j <= words.length; j++) {
      const run = words.slice(i, j).join('');
      if (run.length >= 6) candidates.add(run);
    }
  }
  const matchWordBounded = (target: string, haystack: string): boolean => {
    if (haystack.includes(` ${target} `)) return true;
    return target.length >= 2 && lettersSpacedOut(target, haystack, 2);
  };
  if (spacedText.includes(` ${words.join(' ')} `)) return true;
  if (words.length >= 2 && words.every((w) => matchWordBounded(compact(w), spacedText))) return true;
  if (words.some((w) => w.length >= 3 && spacedText.includes(` ${w} `))) return true;
  for (const candidate of candidates) {
    if (candidate.length >= 5 && (
      compactText.includes(candidate)
      || leetCompactText.includes(candidate)
      || alphaCompactText.includes(candidate)
    )) {
      return true;
    }
    if (candidate.length >= 4 && matchWordBounded(candidate, spacedText)) return true;
    if (candidate.length >= 3 && (matchWordBounded(candidate, leetSpacedText) || matchWordBounded(candidate, alphaSpacedText))) {
      return true;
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
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${[...whole].map(escapeRegex).join(' ?')}(?![\\p{L}\\p{N}])`, 'u');
  return pattern.test(spacedText);
}

/**
 * The only way a request leaves: a stable frozen snapshot is checked, and passed directly to
 * `send` only if clean. A block is recorded and nothing is sent; the caller shows the mail to
 * the owner without an AI suggestion.
 */
export async function sendIfClean<T, R = unknown>(
  request: R,
  context: LeakContext,
  send: (checkedRequest: R) => Promise<T>,
  log: BlockLog,
  now: () => Date = () => new Date(),
): Promise<{ sent: true; answer: T } | { sent: false; hits: HitKind[] }> {
  let snapshot: { copy: R; text: string };
  let result: LeakResult;
  try {
    snapshot = snapshotAndFlatten(request);
    result = checkFlattened(snapshot.text, context);
  } catch {
    result = { ok: false, hits: ['checker_error'] };
    await log.record({ at: now().toISOString(), strict: Boolean(context?.strict), hits: result.hits });
    return { sent: false, hits: result.hits };
  }
  if (!result.ok) {
    await log.record({ at: now().toISOString(), strict: Boolean(context?.strict), hits: result.hits });
    return { sent: false, hits: result.hits };
  }
  return { sent: true, answer: await send(snapshot.copy) };
}
