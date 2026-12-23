import type { AgeBand, BiologicalSex } from './types.js';

const INVISIBLE_CHARS = /[\u00ad\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;

const GENERIC_TITLES = new Set([
  'dr', 'doctor', 'doc', 'sir', 'madam', 'maam', "ma'am", 'team', 'clinic', 'hospital',
  'patient', 'staff', 'nurse', 'reception', 'receptionist', 'admin', 'office', 'all', 'everyone',
]);

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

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

export function normalizeText(text: string): string {
  return foldUnicodeDigits(text.normalize('NFKC')).replace(INVISIBLE_CHARS, '').replace(/\r\n?/g, '\n');
}

export function addDetectedName(target: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  const cleaned = raw.replace(/\s+/g, ' ').trim().replace(/^[,;:\s-]+|[,;:\s-]+$/g, '');
  if (!cleaned) return;
  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}'.-]/gu, ''))
    .filter((t) => t.length > 0 && !GENERIC_TITLES.has(t.toLowerCase().replace(/\.$/, '')));
  if (tokens.length === 0) return;
  target.add(tokens.join(' '));
}

/** Strips quoted replies and forwarded message blocks from the mail body. */
export function stripQuotedThreads(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (/^-{2,}\s*(?:original message|forwarded message)\s*-{2,}$/i.test(trimmed)) break;
    if (/^begin forwarded message\s*:?\s*$/i.test(trimmed)) break;
    if (/^on\s+.+wrote:\s*$/i.test(trimmed)) break;
    // Wrapped Gmail reply attribution: "On Mon, Jan 12, 2027 at 9:00 AM ..." followed by "... wrote:"
    const nextTrimmed = (lines[i + 1] ?? '').trim();
    if (/^on\s+.{8,}$/i.test(trimmed) && /wrote:\s*$/i.test(nextTrimmed)) break;
    // Embedded forward/reply header block: "From: ..." followed by Sent/Date/To/Subject.
    if (/^from:\s+\S/i.test(trimmed) && /^(?:sent|date|to|subject|cc):\s+\S/i.test(nextTrimmed)) break;
    // Classic Outlook separator before header block.
    if (/^_{5,}\s*$/.test(trimmed) && /^(?:from|sent|to|subject):\s+/i.test(nextTrimmed)) break;

    // Standalone quoted line (drop without keeping quote content).
    if (/^\s*>/.test(line)) continue;

    kept.push(line);
  }

  return kept.join('\n');
}

const STANDALONE_SIGNOFF_RE = /^(?:(?:warm|best|kind|many|sincere|with)?\s*(?:regards|wishes|thanks|gratitude)|thank\s+you(?:\s+(?:very|so)\s+much)?|thanks(?:\s*(?:&|and)\s*regards)?|sincerely|yours\s+(?:sincerely|truly|faithfully)|cheers|best|take\s+care|respectfully|warmly)\s*[,!.:;-]*$/i;
const SIGNOFF_WITH_NAME_RE = /^(?:warm\s+regards|best\s+regards|kind\s+regards|thanks\s*(?:&|and)\s*regards|regards|sincerely|yours\s+(?:sincerely|truly|faithfully)|cheers|warmly|take\s+care|respectfully)\s*,\s*(.+)$/i;
const THANKS_WITH_NAME_RE = /^(?:thanks|thank\s+you|many\s+thanks)\s*,\s*([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})\s*$/;
const CLIENT_FOOTER_RE = /^(?:sent from my (?:iphone|ipad|android|galaxy|pixel|mac|mail|outlook)|get outlook for |confidentiality notice:|disclaimer:|this e-?mail and any attachments)/i;
const INLINE_SIGNOFF_RE = /(?:^|[.!?]\s+)(?:(?:[Ww]arm|[Bb]est|[Kk]ind)\s+[Rr]egards|[Rr]egards|[Tt]hanks\s*(?:&|and)\s*[Rr]egards|[Ss]incerely|[Yy]ours\s+(?:sincerely|truly)|[Ww]armly|[Tt]hanks|[Tt]hank\s+you)\s*,\s*([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3})[.!]?$/;

/** Strips sign-offs, signatures, and client/legal footers, recording any spotted names. */
export function stripSignOffAndSignature(text: string, detectedNames: Set<string>): string {
  const lines = text.split('\n');
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (/^--\s*$/.test(line) || /^—{2,}\s*$/.test(trimmed) || /^-{4,}\s*$/.test(trimmed)) break;
    if (CLIENT_FOOTER_RE.test(trimmed)) break;

    if (STANDALONE_SIGNOFF_RE.test(trimmed)) {
      // Look ahead one or two non-empty lines for a signature name to add to LeakContext.
      for (let j = i + 1; j < Math.min(i + 3, lines.length); j++) {
        const sigLine = (lines[j] ?? '').trim();
        if (sigLine && !/[@\d]/.test(sigLine) && sigLine.split(/\s+/).length <= 4) {
          addDetectedName(detectedNames, sigLine);
          break;
        }
      }
      break;
    }

    const withName = trimmed.match(SIGNOFF_WITH_NAME_RE) ?? trimmed.match(THANKS_WITH_NAME_RE);
    if (withName) {
      addDetectedName(detectedNames, withName[1]);
      break;
    }

    const inline = trimmed.match(INLINE_SIGNOFF_RE);
    if (inline) {
      addDetectedName(detectedNames, inline[1]);
      const cutIndex = inline.index ?? trimmed.length;
      const before = trimmed.slice(0, cutIndex).trim();
      if (before) kept.push(before);
      break;
    }

    kept.push(line);
  }

  return kept.join('\n');
}

const GREETING_LINE_RE = /^(?:dear|hi|hello|hey|respected|namaste|good\s+(?:morning|afternoon|evening))\b(.*)$/i;
const INLINE_GREETING_RE = /^(?:dear|hi|hello|hey|respected|namaste|good\s+(?:morning|afternoon|evening))(?:\s+(?:dr\.?|doctor|sir|madam|ma'am|clinic|team|[A-Z][A-Za-z.'-]+)){0,6}\s*[,!:]\s*/i;
const SELF_INTRO_LINE_RE = /^(?:[Mm]y\s+[Nn]ame\s+[Ii]s|[Ii]\s+[Aa]m|[Tt]his\s+[Ii]s)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})(?:\s*(?:[,.;!]|(?:[Hh]ere|[Ww]riting))\b.*)?$/;
const INLINE_SELF_INTRO_RE = /\b(?:[Mm]y\s+[Nn]ame\s+[Ii]s|[Tt]his\s+[Ii]s)\s+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,3})(?:\s+(?:[Hh]ere|[Ww]riting))?\s*[.,;!]?\s*/g;

/** Strips leading greetings, inline salutations, and self-introductions. */
export function stripGreetings(text: string, detectedNames: Set<string>): string {
  const lines = text.split('\n');
  let start = 0;

  while (start < lines.length) {
    const trimmed = (lines[start] ?? '').trim();
    if (trimmed === '') {
      start++;
      continue;
    }
    const inlineMatch = trimmed.match(INLINE_GREETING_RE);
    if (inlineMatch) {
      addDetectedName(
        detectedNames,
        inlineMatch[0].replace(/^(?:dear|hi|hello|hey|respected|namaste|good\s+(?:morning|afternoon|evening))\b/i, ''),
      );
      const remainder = trimmed.slice(inlineMatch[0].length).trim();
      if (remainder === '') {
        start++;
        continue;
      }
      lines[start] = remainder;
      break;
    }
    const greetingMatch = trimmed.match(GREETING_LINE_RE);
    if (greetingMatch && trimmed.length <= 80 && /[,!:]$/.test(trimmed)) {
      addDetectedName(detectedNames, greetingMatch[1]);
      start++;
      continue;
    }
    const introMatch = trimmed.match(SELF_INTRO_LINE_RE);
    if (introMatch && !/\b(?:years?|yrs?|y\/o|yo|diabetic|pregnant|having|feeling|experiencing)\b/i.test(trimmed)) {
      addDetectedName(detectedNames, introMatch[1]);
      start++;
      continue;
    }
    break;
  }

  let result = lines.slice(start).join('\n').trim();
  const inlineGreeting = result.match(INLINE_GREETING_RE);
  if (inlineGreeting) {
    addDetectedName(detectedNames, inlineGreeting[0].replace(/^(?:dear|hi|hello|hey|respected|namaste|good\s+(?:morning|afternoon|evening))\b/i, ''));
    result = result.slice(inlineGreeting[0].length).trim();
  }

  result = result.replace(INLINE_SELF_INTRO_RE, (_full, name: string) => {
    addDetectedName(detectedNames, name);
    return '';
  });

  return result.trim();
}

export interface MetadataExtraction {
  cleanedText: string;
  ageYears?: number | undefined;
  dobDate?: Date | undefined;
  sex?: BiologicalSex | undefined;
  sexConflict: boolean;
  detectedIds: Set<string>;
}

const STANDALONE_CONTACT_LINE_RE = /^(?:(?:\+?91|0)?[\s().-]*[6-9](?:[\s().-]*\d){9}|[\w.+-]+\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+)+|https?:\/\/\S+|www\.\S+|(?:uhid|mrn|abha(?:\s+id)?|ip\s*no|op\s*no|patient\s*id|hospital\s*no|bed\s*no|reg(?:istration)?\s*no)\b[\s:#-]*[A-Za-z0-9/-]+)$/i;

/** Parses and strips structured metadata lines (Patient, Age, Sex, DOB, UHID, Phone, Email, Hospital, Doctor). */
export function extractAndStripMetadata(
  text: string,
  detectedNames: Set<string>,
  detectedAddresses: Set<string>,
): MetadataExtraction {
  const lines = text.split('\n');
  const kept: string[] = [];
  let ageYears: number | undefined;
  let dobDate: Date | undefined;
  let sex: BiologicalSex | undefined;
  let sexConflict = false;
  const detectedIds = new Set<string>();

  const recordId = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed.length >= 4) detectedIds.add(trimmed);
    const digitsOnly = trimmed.replace(/\D/g, '');
    if (digitsOnly.length >= 4) detectedIds.add(digitsOnly);
  };

  const recordSex = (candidate: BiologicalSex) => {
    if (candidate === 'unspecified') return;
    if (sex && sex !== candidate) {
      sexConflict = true;
      sex = 'unspecified';
    } else if (!sexConflict) {
      sex = candidate;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (STANDALONE_CONTACT_LINE_RE.test(trimmed)) {
      if (trimmed.includes('@')) detectedAddresses.add(trimmed);
      else recordId(trimmed);
      continue;
    }

    const kv = trimmed.match(/^([A-Za-z][A-Za-z\s./-]{1,24})\s*:\s*(.+)$/);
    if (kv) {
      const label = (kv[1] ?? '').trim().toLowerCase();
      const val = (kv[2] ?? '').trim();

      if (/^(?:patient(?:\s+name)?|name)$/.test(label)) {
        const inlineAgeSex = extractInlineAgeSex(val);
        if (inlineAgeSex.ageYears !== undefined) ageYears = inlineAgeSex.ageYears;
        if (inlineAgeSex.sex !== undefined) recordSex(inlineAgeSex.sex);
        const nameOnly = val.replace(/\([^)]*\)/g, '').trim();
        addDetectedName(detectedNames, nameOnly);
        continue;
      }
      if (/^age(?:\s*\/\s*(?:sex|gender))?$/.test(label)) {
        const parsed = extractInlineAgeSex(val);
        if (parsed.ageYears !== undefined) ageYears = parsed.ageYears;
        if (parsed.sex !== undefined) recordSex(parsed.sex);
        continue;
      }
      if (/^(?:sex|gender)$/.test(label)) {
        recordSex(parseSexToken(val));
        continue;
      }
      if (/^(?:dob|date\s+of\s+birth|birth\s+date|born)$/.test(label)) {
        const parsedDob = parseAbsoluteDate(val);
        if (parsedDob) dobDate = parsedDob;
        continue;
      }
      if (/^(?:uhid|mrn|abha(?:\s+id)?|ip\s*no|op\s*no|patient\s*id|hospital\s*no|bed\s*no|reg(?:istration)?\s*no|case\s*no|file\s*no|token\s*no|id)$/.test(label)) {
        recordId(val);
        continue;
      }
      if (/^(?:phone|mobile|mob|tel|telephone|whatsapp|contact(?:\s+no)?)$/.test(label)) {
        recordId(val);
        continue;
      }
      if (/^(?:e-?mail|mail)$/.test(label)) {
        if (val) detectedAddresses.add(val);
        continue;
      }
      if (/^(?:address|location|city|pin(?:code)?)$/.test(label)) {
        if (val) detectedAddresses.add(val);
        continue;
      }
      if (/^(?:hospital|clinic|cent(?:er|re)|facility|branch|department|dept|doctor|dr|consultant|referred\s+by|physician|attending)$/.test(label)) {
        addDetectedName(detectedNames, val);
        continue;
      }
      if (/^(?:date|visit\s+date|consult\s+date|subject|re)$/.test(label)) {
        continue;
      }
    }

    kept.push(line);
  }

  return { cleanedText: kept.join('\n'), ageYears, dobDate, sex, sexConflict, detectedIds };
}

export function ageToBand(ageYears: number): AgeBand {
  if (!Number.isFinite(ageYears) || ageYears < 0 || ageYears > 120) return 'unspecified';
  if (ageYears < 1) return 'infant';
  if (ageYears <= 12) return 'child';
  if (ageYears <= 19) return 'adolescent';
  if (ageYears <= 29) return '20s';
  if (ageYears <= 39) return '30s';
  if (ageYears <= 49) return '40s';
  if (ageYears <= 59) return '50s';
  if (ageYears <= 69) return '60s';
  if (ageYears <= 79) return '70s';
  if (ageYears <= 89) return '80s';
  return '90+';
}

function parseSexToken(val: string): BiologicalSex {
  const v = val.trim().toLowerCase();
  if (v === 'm' || v === 'male' || v === 'man' || v === 'boy') return 'male';
  if (v === 'f' || v === 'female' || v === 'woman' || v === 'girl') return 'female';
  return 'unspecified';
}

function extractInlineAgeSex(text: string): { ageYears?: number | undefined; sex?: BiologicalSex | undefined } {
  let ageYears: number | undefined;
  let sex: BiologicalSex | undefined;

  const ageSexSlash = text.match(/\b(\d{1,3})\s*\/\s*([MF])\b/);
  if (ageSexSlash) {
    ageYears = Number(ageSexSlash[1]);
    sex = ageSexSlash[2] === 'M' ? 'male' : 'female';
    return { ageYears, sex };
  }

  const ageSexCompact = text.match(/\b(\d{1,2})([MF])\b/);
  if (ageSexCompact) {
    ageYears = Number(ageSexCompact[1]);
    sex = ageSexCompact[2] === 'M' ? 'male' : 'female';
    return { ageYears, sex };
  }

  const monthsMatch = text.match(/\b(\d{1,2})\s*(?:months?|mos?)\b/i);
  if (monthsMatch) {
    ageYears = Number(monthsMatch[1]) / 12;
  } else {
    const weeksMatch = text.match(/\b(\d{1,2})\s*(?:weeks?|wks?)\b/i);
    if (weeksMatch) {
      ageYears = Number(weeksMatch[1]) / 52;
    } else {
      const daysMatch = text.match(/\b(\d{1,2})\s*(?:days?)\b/i);
      if (daysMatch) {
        ageYears = Number(daysMatch[1]) / 365;
      } else {
        const ageMatch = text.match(/\b(\d{1,3})\s*(?:years?|yrs?|y\/o|yo)?\b/i);
        if (ageMatch) ageYears = Number(ageMatch[1]);
      }
    }
  }
  if (/\bmale\b/i.test(text)) sex = 'male';
  else if (/\bfemale\b/i.test(text)) sex = 'female';

  return { ageYears, sex };
}

export function extractDemographicsAndScrubAges(
  text: string,
  meta: MetadataExtraction,
  referenceDate: Date,
): { text: string; ageBand: AgeBand; sex: BiologicalSex } {
  const ageBands = new Set<AgeBand>();
  let sex: BiologicalSex = meta.sex ?? 'unspecified';
  let sexConflict = meta.sexConflict;

  const addAge = (years: number) => {
    const band = ageToBand(years);
    if (band !== 'unspecified') ageBands.add(band);
  };
  const recordSex = (candidate: BiologicalSex) => {
    if (candidate === 'unspecified') return;
    if (sex !== 'unspecified' && sex !== candidate) {
      sexConflict = true;
      sex = 'unspecified';
    } else if (!sexConflict) {
      sex = candidate;
    }
  };

  if (meta.ageYears !== undefined) addAge(meta.ageYears);
  if (meta.dobDate !== undefined) {
    addAge(computeAgeYears(meta.dobDate, referenceDate));
  }

  let out = text;

  // Scrub inline DOB phrases after computing age band.
  out = out.replace(/(?:,\s+)?\b(?:dob|date\s+of\s+birth|born(?:\s+on)?)\s*[:=]?\s*(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}(?:st|nd|rd|th)?\s+[a-z]+\.?,?\s+\d{2,4}|[a-z]+\.?\s+\d{1,2},?\s+\d{4})\b/gi, (match) => {
    const datePart = match.replace(/^(?:,\s+)?\b(?:dob|date\s+of\s+birth|born(?:\s+on)?)\s*[:=]?\s*/i, '');
    const parsed = parseAbsoluteDate(datePart);
    if (parsed) addAge(computeAgeYears(parsed, referenceDate));
    return '';
  });
  out = out.replace(/(?:,\s+)?\bborn\s+in\s+((?:19|20)\d{2})\b/gi, (_m, yr: string) => {
    const approxAge = referenceDate.getUTCFullYear() - Number(yr);
    if (approxAge >= 0 && approxAge <= 120) addAge(approxAge);
    return '';
  });

  // Extract & scrub infant months-old expressions (e.g. "8 months old").
  out = out.replace(/\b(\d{1,2})\s*(?:-|\s)?(?:months?|mos?)(?:\s+|-)?old\b/gi, (_m, mos: string) => {
    const months = Number(mos);
    const band = months < 12 ? 'infant' : 'child';
    ageBands.add(band);
    return band;
  });

  // Extract & scrub age-sex shorthand like "34F", "62/M" (avoiding fever temperatures like 101F / 98.6F).
  out = out.replace(/(?<![.\d°])(\d{1,2})\s*(\/?)\s*([MF])\b(?!\s*°)/g, (full, ageStr: string, slash: string, mf: string, offset: number, src: string) => {
    const age = Number(ageStr);
    // Do not misread 95F..99F fever temperature as age 95..99 female when there is no slash.
    if (!slash && mf === 'F' && age >= 95) return full;
    // Also skip if immediately preceded by "temp" / "temperature" / "fever".
    const before = src.slice(Math.max(0, offset - 20), offset).toLowerCase();
    if (/(?:temp|temperature|fever)\s*(?:of|is|:)?\s*$/.test(before)) return full;
    const band = ageToBand(age);
    addAge(age);
    const s: BiologicalSex = mf === 'M' ? 'male' : 'female';
    recordSex(s);
    return `patient (${band}, ${s})`;
  });

  // Extract & scrub explicit age phrases ("a 34-year-old", "34 years of age", "19.5 years old", "45yo", "age 52").
  out = out.replace(/\b(?:an?\s+)?(\d{1,3}(?:\.\d+)?)\s*(?:-|\s)?(?:years?\s+old|yrs?\s+old|years?\s+of\s+age|yrs?\s+of\s+age|y\/o|yo|years?-old|yrs?-old)\b/gi, (full, ageStr: string) => {
    const parsedAge = Math.floor(Number(ageStr));
    const band = ageToBand(parsedAge);
    addAge(parsedAge);
    const hasArticle = /^an?\s+/i.test(full);
    if (band === 'unspecified') return hasArticle ? 'a patient' : 'patient';
    return hasArticle ? `a patient (${band})` : `in ${band}`;
  });
  out = out.replace(/\b(?:age(?:d)?)\s*[:=]?\s*(\d{1,3}(?:\.\d+)?)\b/gi, (_m, ageStr: string) => {
    const parsedAge = Math.floor(Number(ageStr));
    const band = ageToBand(parsedAge);
    addAge(parsedAge);
    return band === 'unspecified' ? '' : `in ${band}`;
  });
  out = out.replace(/\b(i\s+am|i'm)\s+(\d{1,3}(?:\.\d+)?)(?=\s*(?:[,.;]|\band\b|\bwith\b|\bmale\b|\bfemale\b|\bman\b|\bwoman\b|\bgirl\b|\bboy\b))/gi, (_m, prefix: string, ageStr: string) => {
    const age = Math.floor(Number(ageStr));
    if (age < 1 || age > 110) return _m;
    const band = ageToBand(age);
    addAge(age);
    return `${prefix} in my ${band}`;
  });

  // Extract biological sex from explicit terms in remaining text.
  if (/\b(?:male|man|gentleman|boy)\b/i.test(out)) recordSex('male');
  if (/\b(?:female|woman|lady|girl)\b/i.test(out)) recordSex('female');
  if (sex === 'unspecified' && !sexConflict) {
    if (/\bmy\s+(?:[a-z]+\s+){0,2}(?:father|dad|husband|son|brother|grandfather|uncle)\b/i.test(out)) recordSex('male');
    if (/\bmy\s+(?:[a-z]+\s+){0,2}(?:mother|mom|mum|wife|daughter|sister|grandmother|aunt)\b/i.test(out)) recordSex('female');
  }

  const ageBand: AgeBand = ageBands.size === 1 ? [...ageBands][0]! : 'unspecified';
  return { text: out, ageBand, sex };
}

function computeAgeYears(dob: Date, ref: Date): number {
  let years = ref.getUTCFullYear() - dob.getUTCFullYear();
  const m = ref.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && ref.getUTCDate() < dob.getUTCDate())) years--;
  return years;
}

function makeUtcDate(year: number, monthIndex: number, day: number): Date | null {
  if (year < 1900 || year > 2100 || monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, monthIndex, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== monthIndex || d.getUTCDate() !== day) return null;
  return d;
}

function expandTwoDigitYear(yy: number): number {
  return yy <= 49 ? 2000 + yy : 1900 + yy;
}

export function parseAbsoluteDate(raw: string): Date | null {
  const s = raw.trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (iso) return makeUtcDate(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));

  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (dmy) {
    const a = Number(dmy[1]);
    const b = Number(dmy[2]);
    const rawYear = Number(dmy[3]);
    const year = (dmy[3]?.length ?? 0) === 2 ? expandTwoDigitYear(rawYear) : rawYear;
    if (b > 12 && a <= 12) return makeUtcDate(year, a - 1, b);
    return makeUtcDate(year, b - 1, a);
  }

  const dayMonYear = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]+)\.?,?\s+(\d{2,4})$/i);
  if (dayMonYear) {
    const month = MONTHS[(dayMonYear[2] ?? '').toLowerCase()];
    if (month === undefined) return null;
    const rawYear = Number(dayMonYear[3]);
    const year = (dayMonYear[3]?.length ?? 0) === 2 ? expandTwoDigitYear(rawYear) : rawYear;
    return makeUtcDate(year, month, Number(dayMonYear[1]));
  }

  const monDayYear = s.match(/^([a-z]+)\.?\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{2,4})$/i);
  if (monDayYear) {
    const month = MONTHS[(monDayYear[1] ?? '').toLowerCase()];
    if (month === undefined) return null;
    const rawYear = Number(monDayYear[3]);
    const year = (monDayYear[3]?.length ?? 0) === 2 ? expandTwoDigitYear(rawYear) : rawYear;
    return makeUtcDate(year, month, Number(monDayYear[2]));
  }

  return null;
}

export function formatRelativeDate(target: Date, reference: Date): string {
  const targetMidnight = Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate());
  const refMidnight = Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), reference.getUTCDate());
  const diffDays = Math.round((targetMidnight - refMidnight) / 86_400_000);

  if (diffDays === 0) return 'today';
  if (diffDays === -1) return 'yesterday';
  if (diffDays <= -2 && diffDays >= -6) return `${-diffDays} days ago`;
  if (diffDays <= -7 && diffDays >= -13) return '1 week ago';
  if (diffDays <= -14 && diffDays >= -27) return `${Math.round(-diffDays / 7)} weeks ago`;
  if (diffDays <= -28 && diffDays >= -44) return 'about 1 month ago';
  if (diffDays <= -45 && diffDays >= -334) return `about ${Math.round(-diffDays / 30)} months ago`;
  if (diffDays <= -335 && diffDays >= -547) return 'about 1 year ago';
  if (diffDays <= -548) return `about ${Math.round(-diffDays / 365)} years ago`;

  if (diffDays === 1) return 'tomorrow';
  if (diffDays >= 2 && diffDays <= 13) return `in ${diffDays} days`;
  if (diffDays >= 14 && diffDays <= 44) return `in about ${Math.round(diffDays / 7)} weeks`;
  if (diffDays >= 45 && diffDays <= 334) return `in about ${Math.round(diffDays / 30)} months`;
  return `in about ${Math.round(diffDays / 365)} years`;
}

const MONTH_PATTERN = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_PATTERNS: RegExp[] = [
  /(?<!\d)\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g,
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_PATTERN}\\.?,?\\s+\\d{2,4}\\b`, 'gi'),
  new RegExp(`\\b${MONTH_PATTERN}\\.?\\s+(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{2,4}\\b`, 'gi'),
  /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/g,
];

/** Converts recognizable absolute dates and ISO timestamps to relative expressions. */
export function relativizeDates(text: string, referenceDate: Date): string {
  let out = text;
  for (const pattern of DATE_PATTERNS) {
    out = out.replace(pattern, (match, offset: number, src: string) => {
      const parsed = parseAbsoluteDate(match);
      if (!parsed) return match;
      const rel = formatRelativeDate(parsed, referenceDate);
      // Avoid awkward "on yesterday" / "on 3 days ago" when preceded by "on ".
      const before = src.slice(Math.max(0, offset - 4), offset);
      if (/\bon\s+$/i.test(before) && /^(?:today|yesterday|tomorrow|\d+|about)/.test(rel)) {
        return rel;
      }
      return rel;
    });
  }
  return out.replace(/\bon\s+(today|yesterday|tomorrow|\d+\s+(?:days|weeks)\s+ago|about\s+\d+\s+(?:month|months|year|years)\s+ago)\b/gi, '$1');
}

/** Normalizes standard Presidio placeholders left inside clinical prose. */
export function normalizePresidioPlaceholders(text: string): string {
  return text
    .replace(/\bdr\.?\s*(?:<PERSON>|\[PERSON\])/gi, 'a clinician')
    .replace(/(?:<PERSON>|\[PERSON\])/gi, 'the patient')
    .replace(/(?:<LOCATION>|\[LOCATION\]|<GPE>|\[GPE\])/gi, 'a facility')
    .replace(/(?:<ORGANIZATION>|\[ORGANIZATION\]|<ORG>|\[ORG\])/gi, 'a clinic')
    .replace(/(?:<DATE_TIME>|\[DATE_TIME\])/gi, 'earlier');
}

const ABBREVIATIONS_TO_PROTECT = [
  'mg.', 'mcg.', 'ml.', 'dl.', 'g.', 'kg.', 'yrs.', 'yr.', 'mo.', 'mos.',
  'approx.', 'e.g.', 'i.e.', 'etc.', 'vs.', 'b.d.', 't.d.s.', 'o.d.', 'q.d.', 'h.s.', 's.o.s.', 'p.r.n.',
  'a.m.', 'p.m.', 'no.', 'dr.',
];

export function splitSentences(text: string): string[] {
  const DOT_TOKEN = '\uE000';
  let safe = text;
  for (const abbr of ABBREVIATIONS_TO_PROTECT) {
    const escaped = abbr.replace(/\./g, '\\.');
    safe = safe.replace(new RegExp(`\\b${escaped}`, 'gi'), (m) => m.replace(/\./g, DOT_TOKEN));
  }
  // Protect decimal dots between digits ("98.6", "101.4").
  safe = safe.replace(/(\d)\.(\d)/g, `$1${DOT_TOKEN}$2`);

  return safe
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replaceAll(DOT_TOKEN, '.').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0);
}

const LEADING_BOILERPLATE_PREFIX_RE = /^(?:(?:please\s+)?(?:find\s+attached|see\s+attached|attached\s+(?:is|are|please\s+find))|please\s+(?:advise|let\s+me\s+know|reply|call\s+me|get\s+back)|kindly\s+(?:advise|check\s+and\s+revert))\s*[:,;-]?\s*/i;
const NON_CLINICAL_BOILERPLATE_RE = /^(?:(?:can|could|may)\s+i\s+(?:book|schedule|reschedule|cancel|confirm)\s+(?:an?\s+)?appointment|please\s+(?:confirm|send|share|provide)\s+(?:my\s+)?(?:appointment|slot|timing|receipt|invoice|bill|fee)|hope\s+(?:you\s+are|this\s+finds\s+you)|looking\s+forward\s+to|thank\s+you\s+in\s+advance|kindly\s+do\s+the\s+needful)\b/i;
const BILLING_SENTENCE_RE = /\b(?:invoice|receipt|bill(?:ing)?|fee|fees|payment|paid|rupees|rs\.?|inr|usd)\b|\$\s*\d/i;

const CLINICAL_SIGNAL_RE = new RegExp(
  '\\b(?:' +
    [
      'fever', 'chills', 'cough', 'coughing', 'cold', 'sneezing', 'congestion', 'sore\\s+throat',
      'pain', 'ache', 'headache', 'migraine', 'dizzy', 'dizziness', 'vertigo', 'nausea', 'vomiting',
      'diarrh(?:ea|oea)', 'constipation', 'rash', 'itch(?:ing|y)?', 'swelling', 'edema',
      'shortness\\s+of\\s+breath', 'breathless(?:ness)?', 'dyspnea', 'wheez(?:ing|e)', 'palpitations',
      'chest\\s+tightness', 'fatigue', 'weakness', 'tiredness', 'numbness', 'tingling', 'bleeding',
      'discharge', 'infection', 'ulcer', 'sweating', 'insomnia', 'weight\\s+(?:loss|gain)',
      'blurr(?:ed|y)\\s+vision', 'stiffness', 'cramps', 'spasm', 'seizure', 'fainting', 'syncope',
      'burning', 'fracture', 'sprain', 'wound', 'lump', 'nodule', 'anaphylaxis', 'reaction',
      'bp', 'blood\\s+pressure', 'sugar', 'glucose', 'hba1c', 'cholesterol', 'triglycerides',
      'h(?:a)?emoglobin', 'hb', 'wbc', 'platelet', 'creatinine', 'urea', 'tsh', 'thyroid',
      'lft', 'kft', 'cbc', 'ecg', 'ekg', 'echo', 'x-?ray', 'mri', 'ct\\s+scan', 'ultrasound', 'spo2',
      'temperature', 'temp', 'pulse', 'heart\\s+rate', 'bmi',
      'diabetes', 'diabetic', 'hypertension', 'asthma', 'copd', 'hypothyroid', 'hyperthyroid',
      'arthritis', 'gastritis', 'gerd', 'acid\\s+reflux', 'acidity', 'an(?:a)?emia', 'allergy', 'allergic',
      'kidney', 'renal', 'liver', 'hepatic', 'cardiac', 'stroke', 'pregnancy', 'pregnant', 'postpartum',
      'menstrual', 'pcos', 'uti', 'pneumonia', 'bronchitis', 'sinusitis', 'conjunctivitis',
      'dermatitis', 'eczema', 'psoriasis', 'dengue', 'malaria', 'typhoid', 'covid',
      'tablet', 'tablets', 'tab', 'capsule', 'capsules', 'syrup', 'drops', 'ointment', 'cream',
      'inhaler', 'insulin', 'injection', 'vaccine', 'antibiotic', 'steroid', 'painkiller', 'antacid',
      'dose', 'dosage', 'prescribed', 'prescription', 'medication', 'medicine', 'meds',
      'paracetamol', 'ibuprofen', 'metformin', 'amlodipine', 'atorvastatin', 'omeprazole',
      'pantoprazole', 'azithromycin', 'amoxicillin', 'penicillin', 'cetirizine', 'levothyroxine', 'aspirin',
      'side\\s+effect', 'missed\\s+dose', 'symptom', 'symptoms', 'diagnosis', 'worsening',
      'chest', 'abdomen', 'abdominal', 'stomach', 'back', 'neck', 'shoulder', 'knee', 'ankle',
      'wrist', 'joint', 'joints', 'throat', 'ear', 'eye', 'nose', 'sinus', 'skin', 'urine', 'urinary',
      'stool', 'bowel', 'lungs', 'breathing', 'respiratory', 'blood',
    ].join('|') +
    ')\\b|\\d+(?:\\.\\d+)?\\s*(?:mg\\/dl|mg|mcg|ml|iu|mmhg|bpm|°[fc]|[fc]\\b|%)',
  'i',
);

const STANDALONE_MATERIAL_REQUEST_RE = /^\s*(?:please\s+|could\s+you\s+|can\s+you\s+)?(?:send|share|email|mail|forward|give|provide)\s+(?:me\s+|us\s+)?(?:a|an|the|your)?\s*[^.?!]*\b(?:leaflet|brochure|pamphlet|handout|flyer|guide|sheet|form)\b/i;

export function isolateClinicalSentences(text: string): string[] {
  const sentences = splitSentences(text);
  const clinical: string[] = [];

  for (const raw of sentences) {
    if (NON_CLINICAL_BOILERPLATE_RE.test(raw)) continue;
    if (BILLING_SENTENCE_RE.test(raw)) continue;
    if (STANDALONE_MATERIAL_REQUEST_RE.test(raw)) continue;
    const stripped = raw.replace(LEADING_BOILERPLATE_PREFIX_RE, '').trim();
    const sentence = stripped.length >= 6 ? stripped : raw;
    if (sentence.length < 6) continue;
    if (LEADING_BOILERPLATE_PREFIX_RE.test(raw) && stripped.length < 6) continue;
    if (STANDALONE_MATERIAL_REQUEST_RE.test(sentence)) continue;
    if (!CLINICAL_SIGNAL_RE.test(sentence)) continue;
    clinical.push(sentence);
  }

  return clinical;
}

const RESIDUAL_URL_RE = /https?:\/\/|www\./i;
const RESIDUAL_PLACEHOLDER_RE = /<[A-Z][A-Z0-9_-]{1,}>|\[[A-Z][A-Z0-9_-]{1,}\]/;
const RESIDUAL_FACILITY_NOUN_RE = /\b([A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3})\s+(?:hospitals?|clinics?|medical\s+cent(?:er|re)s?|nursing\s+homes?|diagnostics|pathology|institutes?)\b/gi;
const FACILITY_PREPOSITIONS = new Set([
  'to', 'at', 'in', 'from', 'into', 'of', 'for', 'with', 'near', 'by', 'on',
  'was', 'were', 'is', 'are', 'been', 'be', 'am', 'admitted', 'discharged',
  'visited', 'visit', 'went', 'go', 'going', 'patient', 'brought', 'taken', 'referred',
]);
const GENERIC_FACILITY_MODIFIERS = new Set([
  'a', 'an', 'the', 'my', 'our', 'their', 'his', 'her', 'your', 'this', 'that',
  'local', 'nearby', 'nearest', 'private', 'government', 'public', 'general',
  'any', 'other', 'another', 'same', 'outpatient', 'emergency', 'eye', 'dental',
  'skin', 'heart', 'ent', 'pediatric', 'paediatric', 'orthopedic', 'orthopaedic',
]);
const RESIDUAL_STREET_RE = /\b\d{1,5}\s+[A-Za-z.\s]{2,25}\s+(?:Road|Rd|Street|St|Avenue|Ave|Lane|Ln|Nagar|Colony|Layout|Sector)\b/i;
const RESIDUAL_PINCODE_RE = /\bpin\s*(?:code)?\s*[:\-]?\s*\d{6}\b/i;
const RESIDUAL_EXACT_AGE_RE = /\b(?:dob|date\s+of\s+birth|born\s+(?:on|in\s+(?:19|20)\d{2}))\b|\b\d{1,3}\s*(?:-|\s)?(?:years?\s+old|yrs?\s+old|years?\s+of\s+age|yrs?\s+of\s+age|y\/o|yo|years?-old|yrs?-old)\b|\bi(?:\s+am|'m)\s+\d{1,3}\b/i;
const RESIDUAL_LOCATION_RE = /\b(?:live|lives|living|reside|resides|residing|stay|staying|located|born|from)\s+(?:in|at|near)\s+[A-Z][A-Za-z.'-]{2,}\b/;
const RESIDUAL_CASE_CODE_RE = /\b(?:case|patient|file|record|ref(?:erence)?|token|reg(?:istration)?|op|ip|uhid|mrn|study|subject|specimen|barcode)\s*(?:code|id|no\.?|number|#)\s*(?:is|:|#|-)?\s*[A-Za-z0-9/_-]{3,}\b/i;
const RESIDUAL_HIPAA_FAX_RE = /\bfax\s*(?:no\.?|number|#|:|-)?\s*(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}\b/i;
const RESIDUAL_HIPAA_SSN_RE = /\b(?!000|666|9\d{2})\d{3}[- ](?!00)\d{2}[- ](?!0000)\d{4}\b/;
const RESIDUAL_HIPAA_HEALTH_PLAN_RE = /\b(?:policy|member|beneficiary|subscriber|insurance|tpa|health\s+plan)\s*(?:id|no\.?|number|#)\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/-]{3,24}\b/i;
const RESIDUAL_HIPAA_LICENSE_RE = /\b(?:licen[cs]e|certificate|mci|nmc|dea|driver'?s?\s+licen[cs]e)\s*(?:no\.?|number|id|#)\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9/-]{3,20}\b/i;
const RESIDUAL_HIPAA_VEHICLE_RE = /\b(?:vin\s*[:#\-]?\s*[a-hj-npr-z0-9]{17}|[a-z]{2}[- ]?\d{2}[- ]?[a-z]{1,2}[- ]?\d{4})\b/i;
const RESIDUAL_HIPAA_DEVICE_RE = /\b(?:udi|imei|device[\s_-]*id|serial[\s_-]*(?:no\.?|number)|implant[\s_-]*(?:id|serial))\s*[:#\-]?\s*[A-Za-z0-9][A-Za-z0-9()/-]{4,28}\b/i;
const RESIDUAL_HIPAA_IP_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b|\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{0,4}(?::[0-9a-f]{1,4}){0,5}\b/i;
const RESIDUAL_HIPAA_BIOMETRIC_RE = /\b(?:fingerprint|voiceprint|voice[\s_-]*print|iris[\s_-]*scan|retina[\s_-]*scan|biometric)\s*(?:id|hash|template|ref(?:erence)?|no\.?|#)?\s*[:#\-]?\s*[A-Za-z0-9_-]{4,32}\b/i;
const RESIDUAL_HIPAA_PHOTO_RE = /\b(?:full[\s_-]*face[\s_-]*photo(?:graph)?|facial[\s_-]*photo|patient[\s_-]*photo|headshot|portrait)\b/i;
const RESIDUAL_PROPER_NAME_PAIR_RE = /\b([A-Z][a-z]{1,20})\s+([A-Z][a-z]{1,20})\b/g;
const SAFE_CAPITALIZED_WORDS = new Set([
  'a', 'an', 'the', 'my', 'our', 'his', 'her', 'their', 'this', 'that', 'these', 'those',
  'patient', 'doctor', 'clinician', 'mild', 'moderate', 'severe', 'acute', 'chronic',
  'high', 'low', 'left', 'right', 'upper', 'lower', 'blood', 'pressure', 'heart', 'rate',
  'chest', 'pain', 'fever', 'cough', 'type', 'vitamin', 'daily', 'twice', 'once', 'since',
  'after', 'before', 'during', 'no', 'not', 'none', 'history', 'family', 'medical', 'drug',
  'allergy', 'penicillin', 'paracetamol', 'ibuprofen', 'metformin', 'insulin', 'aspirin',
  'covid', 'dengue', 'malaria', 'typhoid', 'asthma', 'diabetes', 'hypertension',
  'pulmonary', 'embolism', 'myocardial', 'infarction', 'atrial', 'fibrillation', 'pneumonia',
  'bronchitis', 'appendicitis', 'gastritis', 'hepatitis', 'arthritis', 'migraine', 'sepsis',
  'stroke', 'angina', 'syndrome', 'disease', 'disorder', 'failure', 'carcinoma', 'lymphoma',
  'leukemia', 'thyroid', 'renal', 'hepatic', 'cardiac', 'coronary', 'cerebral', 'deep',
  'vein', 'thrombosis', 'anemia', 'anaemia', 'ulcer', 'reflux',
]);
const MAX_TRACKED_IDS = 200;

function hasNamedFacility(sentence: string): boolean {
  RESIDUAL_FACILITY_NOUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESIDUAL_FACILITY_NOUN_RE.exec(sentence)) !== null) {
    const prefix = (match[1] ?? '').trim();
    const tokens = prefix.split(/\s+/).filter(Boolean);
    // Only inspect tokens after the last preposition/verb ("admitted to hospital" -> []).
    let startIdx = 0;
    for (let i = 0; i < tokens.length; i++) {
      const lower = (tokens[i] ?? '').toLowerCase().replace(/^['.]+|['.]+$/g, '');
      if (FACILITY_PREPOSITIONS.has(lower)) startIdx = i + 1;
    }
    const candidateTokens = tokens.slice(startIdx);
    const hasSpecificToken = candidateTokens.some((t) => {
      const lower = t.toLowerCase().replace(/^['.]+|['.]+$/g, '');
      return lower.length >= 2 && !GENERIC_FACILITY_MODIFIERS.has(lower);
    });
    if (hasSpecificToken) return true;
  }
  return false;
}

function hasResidualProperName(sentence: string): boolean {
  RESIDUAL_PROPER_NAME_PAIR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RESIDUAL_PROPER_NAME_PAIR_RE.exec(sentence)) !== null) {
    const first = (match[1] ?? '').toLowerCase();
    const second = (match[2] ?? '').toLowerCase();
    if (!SAFE_CAPITALIZED_WORDS.has(first) && !SAFE_CAPITALIZED_WORDS.has(second)) {
      return true;
    }
  }
  return false;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Fails closed if any non-clinical identifier pattern, stripped ID, or leftover placeholder survived scrubbing. */
export function hasResidualIdentifiers(
  sentences: readonly string[],
  detectedIds?: ReadonlySet<string>,
): boolean {
  if (detectedIds && detectedIds.size > MAX_TRACKED_IDS) return true;
  const combinedIdPattern = detectedIds && detectedIds.size > 0
    ? new RegExp(`(?<![A-Za-z0-9])(?:${[...detectedIds].map(escapeRegex).join('|')})(?![A-Za-z0-9])`, 'i')
    : null;

  for (const raw of sentences) {
    const s = foldUnicodeDigits(raw.normalize('NFKC'));
    if (/^\s*>/.test(s)) return true;
    if (RESIDUAL_URL_RE.test(s)) return true;
    if (RESIDUAL_PLACEHOLDER_RE.test(s)) return true;
    if (hasNamedFacility(s)) return true;
    if (RESIDUAL_STREET_RE.test(s)) return true;
    if (RESIDUAL_PINCODE_RE.test(s)) return true;
    if (RESIDUAL_EXACT_AGE_RE.test(s)) return true;
    if (RESIDUAL_LOCATION_RE.test(s)) return true;
    if (RESIDUAL_CASE_CODE_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_FAX_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_SSN_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_HEALTH_PLAN_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_LICENSE_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_VEHICLE_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_DEVICE_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_IP_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_BIOMETRIC_RE.test(s)) return true;
    if (RESIDUAL_HIPAA_PHOTO_RE.test(s)) return true;
    if (hasResidualProperName(s)) return true;
    if (combinedIdPattern && combinedIdPattern.test(s)) return true;
  }
  return false;
}
