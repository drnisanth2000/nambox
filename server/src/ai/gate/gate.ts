// C1, the gate (design §5 step 2; decision 210). Plain code, no AI: it sorts each mail into
// ordinary, patient or unsure before anything else looks at it. Unsure is treated as patient.
//
// The rule of this file: when in doubt, say "patient". A mail wrongly gated as patient costs a
// slower, stricter path; a patient mail wrongly gated as ordinary could leak. So any clinical hint
// is enough for "unsure", and only a mail with no hint at all is "ordinary".

/** The parts of a mail the gate reads. Only text NamBox already holds; nothing is fetched. */
export interface GateMail {
  /** The sender's address, for example "billing@vendor.example". */
  from: string;
  /** The sender's display name, if any. */
  fromName?: string;
  subject: string;
  /** The mail's plain-text body. */
  body: string;
  /** File names of attachments, if any. */
  attachmentNames?: readonly string[];
}

export type GateVerdict = 'ordinary' | 'patient' | 'unsure';

export interface GateResult {
  verdict: GateVerdict;
  /** True for patient and unsure: everything after the gate takes the patient path (210). */
  treatAsPatient: boolean;
  /** Why, in plain words, for the card the owner sees. Never quotes the mail itself. */
  reasons: string[];
  /** True when the owner's own earlier correction decided this mail. */
  fromOwnerCorrection: boolean;
}

/** Health ID numbers: a mail carrying one is patient mail, whatever the owner said before. */
const HEALTH_IDS: ReadonlyArray<[RegExp, string]> = [
  // 14 digits in ABHA's 2-4-4-4 groups, with hyphens, spaces, dashes, dots or nothing between them.
  [/(?<!\d)\d{2}[-\s–—.]?\d{4}[-\s–—.]?\d{4}[-\s–—.]?\d{4}(?!\d)/, 'a health ID number (ABHA form)'],
  [/\b(abha|uhid|mrn|ipd?\s*no\.?|opd?\s*no\.?|patient\s*id|hospital\s*no\.?)\b/i, 'a hospital or health ID label'],
];

/** Documents that only exist about a patient. */
const CLINICAL_DOCUMENTS = /\b(discharge\s+summar(y|ies)|lab(oratory)?\s+reports?|test\s+reports?|blood\s+reports?|investigation\s+reports?|prescriptions?|case\s+sheets?|histopathology|biopsy|radiology\s+reports?|(mri|ct|x-?ray|ultrasound|usg|pet)\s+(scan\s+)?reports?|ecg|echo\s*cardiogram|referral\s+letters?)\b/i;

/** Clinical words that, beside the word "patient", make it patient mail. */
const CLINICAL_TERMS = /\b(diagnos(is|ed|es)|symptoms?|medications?|dos(e|age)|treatment|admi(ssion|tted)|surgery|operat(ion|ed)|opd|ipd|ward|refer(ral|red)?|follow[- ]up|post[- ]?op|complaints?\s+of|history\s+of|c\/o|k\/c\/o)\b/i;

/** Lab values. Two different ones together are patient mail. */
const LAB_VALUES: readonly RegExp[] = [
  /\bhba1c\b/i, /\bcreatinine\b/i, /\bha?emoglobin\b/i, /\btsh\b/i, /\bplatelets?\b/i,
  /\b(bp|blood\s+pressure)\s*:?\s*\d{2,3}\s*\/\s*\d{2,3}\b/i, /\bfasting\s+(blood\s+)?sugar\b/i,
  /\b(ldl|hdl|triglycerides)\b/i, /\b(wbc|rbc|esr|crp)\b/i,
];

/** Hints: any one, without a strong sign, makes the mail "unsure". */
const HINT_WORDS = /\b(patients?|doctor|mri|ct|x-?rays?|ultrasound|usg|sonography|ecg|dr\.?|appointments?|consultations?|clinics?|hospitals?|medical|medicines?|health|healthcare|symptoms?|fever|pain|tablets?|capsules?|syrup|injections?|treatment|scans?|surgery|diagnos\w*|pregnan\w*|therapy|physiotherapy|vaccin\w*|allerg\w*|nurse|pharmacy|chemist|insurance\s+claim|cashless|tpa|lab|pathology|reports?\s+(are|is)\s+ready|test\s+results?)\b/i;

/** "My mother is unwell": a family word, then an illness word within a short window (no unbounded scan). */
const FAMILY = /\bmy\s+(mother|father|wife|husband|son|daughter|child)\b/gi;
const ILLNESS = /\b(unwell|sick|ill|admitted)\b/i;
const FAMILY_WINDOW = 120;
function familyIllness(text: string): boolean {
  for (const m of text.matchAll(FAMILY)) {
    const end = m.index + m[0].length;
    if (ILLNESS.test(text.slice(end, end + FAMILY_WINDOW))) return true;
  }
  return false;
}

/** A sender whose domain looks like a health provider. Only the domain: "care@" is any helpdesk. */
const HEALTH_DOMAIN = /(hospital|clinic|health|medical|medicare|diagnostic|pathology|pharma|nursing|dental|derma|ortho|cardio|onco|neuro|maternity|ayurved)/i;

/** Attachments named like clinical documents or images of them. */
const CLINICAL_ATTACHMENT = /(report|scan|rx|prescription|discharge|lab|xray|x-ray|mri|usg|ecg|echo|case[\s_.-]*sheet|(?<![a-z])ct(?![a-z]))/i;

/** Lookalike letters folded and invisible characters removed, so neither hides a sign. */
// U+2028 and U+2029 separate lines, so they become a line break rather than vanish and join two words.
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202f\u2060-\u206f\ufeff]/g;
const clean = (text: string): string => text.normalize('NFKC').replace(/[\u2028\u2029]/g, '\n').replace(INVISIBLE, '');
/** A file name read as words: "case_sheet-bed12.pdf" becomes "case sheet bed12 pdf". */
const asWords = (name: string): string => name.replace(/[_.\-]+/g, ' ');

function mailText(mail: GateMail): { text: string; attachments: string } {
  const attachments = clean((mail.attachmentNames ?? []).join('\n'));
  return { attachments, text: clean([mail.fromName ?? '', mail.subject, mail.body].join('\n')) + '\n' + attachments };
}

function patientSigns(mail: GateMail): { strong: string[]; hints: string[] } {
  const { text, attachments } = mailText(mail);
  const strong: string[] = [];
  const hints: string[] = [];

  for (const [pattern, label] of HEALTH_IDS) if (pattern.test(text)) strong.push(`it carries ${label}`);
  if (CLINICAL_DOCUMENTS.test(text) || CLINICAL_DOCUMENTS.test(asWords(attachments))) {
    strong.push('it names a clinical document');
  }
  if (/\bpatients?\b/i.test(text) && CLINICAL_TERMS.test(text)) strong.push('it speaks of a patient in clinical terms');
  if (LAB_VALUES.filter((p) => p.test(text)).length >= 2) strong.push('it carries lab values');

  if (HINT_WORDS.test(text) || familyIllness(text)) hints.push('it uses medical words');
  // Clinical words without the word "patient" are a hint; beside it they are a strong sign (above).
  if (CLINICAL_TERMS.test(text)) hints.push('it uses clinical words');
  if (HEALTH_DOMAIN.test(mail.from.split('@').at(-1) ?? '')) hints.push('the sender looks like a health provider');
  if (CLINICAL_ATTACHMENT.test(attachments)) hints.push('an attachment is named like a clinical document');
  if (LAB_VALUES.some((p) => p.test(text))) hints.push('it mentions a lab value');
  // Checked after cleaning, so a body of invisible characters counts as empty.
  if (clean(mail.subject).trim() === '' && clean(mail.body).trim() === '') hints.push('it has no text to read');
  return { strong, hints };
}

/** True when the mail carries a health ID: no correction can make such a mail ordinary. */
export function carriesHealthId(mail: GateMail): boolean {
  const { text } = mailText(mail);
  return HEALTH_IDS.some(([pattern]) => pattern.test(text));
}

/** Sorts one mail by plain code alone. */
export function classify(mail: GateMail): GateResult {
  const { strong, hints } = patientSigns(mail);
  if (strong.length > 0) return { verdict: 'patient', treatAsPatient: true, reasons: strong, fromOwnerCorrection: false };
  if (hints.length > 0) return { verdict: 'unsure', treatAsPatient: true, reasons: hints, fromOwnerCorrection: false };
  return { verdict: 'ordinary', treatAsPatient: false, reasons: ['no clinical sign found'], fromOwnerCorrection: false };
}
