// V2-12, V2-38: Structural-only feature extractor for pure-TS Local ML.
// Strict allowlist: { sender_domain, has_pdf, dept, subject_shape }.
// ZERO body text, ZERO patient names, ZERO raw subject words, ZERO IDs.
// On phi=true records, specialty/clinical/private domains are bucketed to 'phi_clinical_domain'.

export type LengthBucket = 'empty' | 'short' | 'medium' | 'long';

export interface SubjectShape {
  has_digits: boolean;
  length_bucket: LengthBucket;
  has_re_prefix: boolean;
  has_fwd_prefix: boolean;
  has_currency: boolean;
  has_invoice_token_shape: boolean;
}

export interface StructuralFeatures {
  sender_domain: string;
  has_pdf: boolean;
  dept: string;
  subject_shape: SubjectShape;
  recipient_profile_id?: string;
}

export interface FeatureExtractionInput {
  sender?: string | null;
  subject?: string | null;
  hasPdf?: boolean | null;
  dept?: string | null;
  phi?: boolean;
  recipientProfileId?: string | null;
}

export const PHI_CLINICAL_DOMAIN = 'phi_clinical_domain' as const;

export const ALLOWED_FEATURE_KEYS = new Set<string>([
  'sender_domain',
  'has_pdf',
  'dept',
  'subject_shape',
  'recipient_profile_id',
]);

export const ALLOWED_SUBJECT_SHAPE_KEYS = new Set<string>([
  'has_digits',
  'length_bucket',
  'has_re_prefix',
  'has_fwd_prefix',
  'has_currency',
  'has_invoice_token_shape',
]);

export const ALLOWED_TOKEN_PREFIXES = new Set<string>([
  'domain',
  'pdf',
  'dept',
  'len',
  'digits',
  're',
  'fwd',
  'cur',
  'invshape',
  'rcpt',
]);

/** Generic public email providers allowed without specialty bucketing. */
const GENERIC_PUBLIC_DOMAINS = new Set<string>([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'yahoo.co.in',
  'icloud.com',
  'proton.me',
  'protonmail.com',
  'rediffmail.com',
  'zoho.com',
  'example.test',
]);

/** Clinical / specialty domain keywords that must be bucketed on phi=true records. */
const CLINICAL_DOMAIN_KEYWORDS = [
  'hospital', 'hospitals', 'clinic', 'clinics', 'lab', 'labs', 'laboratory',
  'diagnostic', 'diagnostics', 'oncology', 'onco', 'cancer', 'psychiatry', 'psych',
  'mental', 'fertility', 'ivf', 'health', 'healthcare', 'medical', 'med',
  'pharma', 'pharmacy', 'pathology', 'cardio', 'cardiology', 'neuro', 'neurology',
  'ortho', 'orthopedic', 'dental', 'dentist', 'derma', 'dermatology', 'renal',
  'dialysis', 'urology', 'gynec', 'gynecology', 'maternity', 'pediatric', 'pedia',
  'imaging', 'radiology', 'scan', 'scans', 'surgery', 'surgical', 'rehab',
  'therapy', 'counseling', 'counselling', 'doctor', 'nursing', 'biotech',
  'blood', 'hiv', 'std', 'care', 'wellness', 'vision', 'eye', 'ophthalm',
];

const CLINICAL_TLDS = new Set<string>([
  'clinic', 'hospital', 'health', 'healthcare', 'medical', 'med',
  'dental', 'surgery', 'doctor', 'pharmacy', 'care', 'therapy',
]);

const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const MAX_DOMAIN_LENGTH = 153;
const DEPT_RE = /^[a-z0-9_-]{1,32}$/;

/** Explicit allowlist of non-identifying department slugs permitted in Local ML weights. */
export const ALLOWED_DEPTS = new Set<string>([
  'none',
  'general',
  'company',
  'clinic',
  'college',
  'finance',
  'family',
  'personal',
  'admin',
  'billing',
  'hr',
  'legal',
  'ops',
  'tax',
  'travel',
  'other',
]);

/** Checks whether a normalized domain contains specialty/clinical labels or TLDs. */
export function isClinicalDomain(domain: string): boolean {
  const parts = domain.toLowerCase().split('.').filter(Boolean);
  if (parts.length === 0) return false;
  const tld = parts[parts.length - 1] ?? '';
  if (CLINICAL_TLDS.has(tld)) return true;
  for (const label of parts) {
    const tokens = label.split('-').filter(Boolean);
    for (const kw of CLINICAL_DOMAIN_KEYWORDS) {
      if (tokens.includes(kw) || (kw.length >= 5 && label.includes(kw))) {
        return true;
      }
    }
  }
  return false;
}

/** Extracts only the normalized sender domain, bucketing PHI clinical/private and oversized domains. */
export function extractSenderDomain(sender: string | null | undefined, phi: boolean): string {
  if (typeof sender !== 'string') return phi ? PHI_CLINICAL_DOMAIN : 'unknown_domain';
  const trimmed = sender.trim().toLowerCase();
  if (!trimmed) return phi ? PHI_CLINICAL_DOMAIN : 'unknown_domain';

  // Extract domain inside angle brackets if present: "Name <user@domain.tld>".
  const angleMatch = /<([^<>]+)>/.exec(trimmed);
  const candidate = (angleMatch ? angleMatch[1] ?? '' : trimmed).trim();
  const atIdx = candidate.lastIndexOf('@');
  const rawDomain = atIdx >= 0 ? candidate.slice(atIdx + 1).trim() : candidate;
  const domain = rawDomain.replace(/\.+$/, '');

  if (domain.length > MAX_DOMAIN_LENGTH) {
    return phi ? PHI_CLINICAL_DOMAIN : 'long_domain';
  }
  if (!DOMAIN_RE.test(domain)) {
    return phi ? PHI_CLINICAL_DOMAIN : 'unknown_domain';
  }
  if (phi) {
    if (isClinicalDomain(domain)) return PHI_CLINICAL_DOMAIN;
    if (GENERIC_PUBLIC_DOMAINS.has(domain)) return domain;
    // Fail-safe on PHI: non-generic private domains could identify a clinic or specialty.
    return PHI_CLINICAL_DOMAIN;
  }
  return domain;
}

/** Extracts structural-only shape indicators from a subject line. Never retains words. */
export function extractSubjectShape(subject: string | null | undefined): SubjectShape {
  const s = typeof subject === 'string' ? subject.trim() : '';
  const len = s.length;
  const length_bucket: LengthBucket =
    len === 0 ? 'empty'
      : len <= 25 ? 'short'
        : len <= 60 ? 'medium'
          : 'long';
  return {
    has_digits: /\d/.test(s),
    length_bucket,
    has_re_prefix: /^(?:\s*re\s*:)+/i.test(s),
    has_fwd_prefix: /^(?:\s*(?:fwd|fw)\s*:)+/i.test(s),
    has_currency: /[₹$€£]|\b(?:inr|rs\.?|usd|eur|gbp)\b/i.test(s),
    has_invoice_token_shape: /\b[a-z]{1,6}[-/_#]\d{2,}\b/i.test(s) || /#\d{2,}/.test(s),
  };
}

/** Restricts department keys to an explicit non-identifying allowlist (unknown -> 'other'). */
export function sanitizeDept(dept: string | null | undefined): string {
  if (typeof dept !== 'string') return 'none';
  const normalized = dept.trim().toLowerCase();
  if (!normalized) return 'none';
  return ALLOWED_DEPTS.has(normalized) ? normalized : 'other';
}

const RCPT_ID_RE = /^[a-z0-9_-]{1,32}$/;

/** Sanitizes an optional recipient profile ID to a safe lowercase slug (never raw email/name). */
export function sanitizeRecipientProfileId(id: string | null | undefined): string | undefined {
  if (typeof id !== 'string') return undefined;
  const normalized = id.trim().toLowerCase();
  if (!normalized) return undefined;
  return RCPT_ID_RE.test(normalized) ? normalized : 'other';
}

/** Builds strictly allowlisted structural features from mail metadata. */
export function extractStructuralFeatures(input: FeatureExtractionInput): StructuralFeatures {
  const isPhi = input.phi === true;
  const rcptId = sanitizeRecipientProfileId(input.recipientProfileId);
  return {
    sender_domain: extractSenderDomain(input.sender, isPhi),
    has_pdf: Boolean(input.hasPdf),
    dept: sanitizeDept(input.dept),
    subject_shape: extractSubjectShape(input.subject),
    ...(rcptId !== undefined ? { recipient_profile_id: rcptId } : {}),
  };
}

/** Runtime guard ensuring no extra keys or raw text can enter the model. */
export function assertAllowlistedFeatures(features: unknown): asserts features is StructuralFeatures {
  if (features === null || typeof features !== 'object' || Array.isArray(features)) {
    throw new TypeError('Structural features must be a plain object');
  }
  const obj = features as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_FEATURE_KEYS.has(key)) {
      throw new TypeError(`Disallowed ML feature key: ${key}`);
    }
  }
  if (typeof obj.sender_domain !== 'string' || /\s|@/.test(obj.sender_domain) || obj.sender_domain.length > MAX_DOMAIN_LENGTH) {
    throw new TypeError('sender_domain must be a sanitized domain token without spaces or @');
  }
  if (typeof obj.has_pdf !== 'boolean') {
    throw new TypeError('has_pdf must be a boolean');
  }
  if (typeof obj.dept !== 'string' || !ALLOWED_DEPTS.has(obj.dept)) {
    throw new TypeError('dept must be an allowlisted department slug');
  }
  if (obj.recipient_profile_id !== undefined) {
    if (typeof obj.recipient_profile_id !== 'string' || !RCPT_ID_RE.test(obj.recipient_profile_id)) {
      throw new TypeError('recipient_profile_id must be a safe lowercase slug');
    }
  }
  if (obj.subject_shape === null || typeof obj.subject_shape !== 'object' || Array.isArray(obj.subject_shape)) {
    throw new TypeError('subject_shape must be a plain object');
  }
  const shape = obj.subject_shape as Record<string, unknown>;
  for (const key of Object.keys(shape)) {
    if (!ALLOWED_SUBJECT_SHAPE_KEYS.has(key)) {
      throw new TypeError(`Disallowed subject_shape key: ${key}`);
    }
  }
  const validBuckets = new Set(['empty', 'short', 'medium', 'long']);
  if (typeof shape.length_bucket !== 'string' || !validBuckets.has(shape.length_bucket)) {
    throw new TypeError('subject_shape.length_bucket is invalid');
  }
  for (const flag of ['has_digits', 'has_re_prefix', 'has_fwd_prefix', 'has_currency', 'has_invoice_token_shape'] as const) {
    if (typeof shape[flag] !== 'boolean') {
      throw new TypeError(`subject_shape.${flag} must be a boolean`);
    }
  }
}

/** Converts strictly allowlisted structural features into bounded sparse tokens. */
export function toFeatureTokens(features: StructuralFeatures): string[] {
  assertAllowlistedFeatures(features);
  const s = features.subject_shape;
  const tokens = [
    `domain:${features.sender_domain.toLowerCase()}`,
    `pdf:${features.has_pdf ? '1' : '0'}`,
    `dept:${features.dept.toLowerCase()}`,
    `len:${s.length_bucket}`,
    `digits:${s.has_digits ? '1' : '0'}`,
    `re:${s.has_re_prefix ? '1' : '0'}`,
    `fwd:${s.has_fwd_prefix ? '1' : '0'}`,
    `cur:${s.has_currency ? '1' : '0'}`,
    `invshape:${s.has_invoice_token_shape ? '1' : '0'}`,
  ];
  if (features.recipient_profile_id) {
    tokens.push(`rcpt:${features.recipient_profile_id.toLowerCase()}`);
  }
  return tokens;
}

/** Checks that a persisted vocabulary token matches the strict structural-only grammar. */
export function isValidStructuralToken(token: string): boolean {
  if (typeof token !== 'string' || token.length < 3 || token.length > 160) return false;
  if (/[\s@]/.test(token)) return false;
  const colonIdx = token.indexOf(':');
  if (colonIdx <= 0) return false;
  const prefix = token.slice(0, colonIdx);
  const value = token.slice(colonIdx + 1);
  if (!ALLOWED_TOKEN_PREFIXES.has(prefix) || value.length === 0) return false;
  if (prefix === 'domain') {
    return (
      value === PHI_CLINICAL_DOMAIN
      || value === 'unknown_domain'
      || value === 'long_domain'
      || (value.length <= MAX_DOMAIN_LENGTH && DOMAIN_RE.test(value))
    );
  }
  if (prefix === 'dept') {
    return DEPT_RE.test(value) && ALLOWED_DEPTS.has(value);
  }
  if (prefix === 'rcpt') {
    return RCPT_ID_RE.test(value);
  }
  if (prefix === 'len') {
    return value === 'empty' || value === 'short' || value === 'medium' || value === 'long';
  }
  return value === '0' || value === '1';
}
