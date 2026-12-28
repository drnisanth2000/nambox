// R3-12 (D16): Composite 3-Signal Safe Learning Fingerprint & Hard Breakout Guard.
// Computes a 3-part composite fingerprint for any mail:
//   1. Sender signal: sender_domain + sender_email + list_id
//   2. Content/category signal: subject_pattern + mail_category (promo vs invoice/statement/otp/security/personal)
//   3. Attachment signal: has_attachment + sorted unique attachment_exts
//
// Hard breakout invariant:
//   - A destructive rule (`bin` / `trash` / `spam` / `mute`) learned on a no-attachment promo
//     NEVER matches an email from the same sender carrying a PDF/DOC/DOCX/XLS/XLSX attachment
//     OR an invoice/receipt/statement/OTP/security signal.
//   - Sender-only destructive rules are impossible: matchesCompositeRule returns false when a
//     destructive rule only constrains `sender` with no secondary composite signal.
import { detectTransactionalAnchors, parseSenderHeader } from './mixedSender.js';

export type CompositeMailCategory =
  | 'promo'
  | 'invoice'
  | 'statement'
  | 'otp'
  | 'security'
  | 'personal';

export const PROTECTED_DOCUMENT_EXTS: ReadonlySet<string> = new Set([
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
]);

export const DESTRUCTIVE_RULE_ACTIONS: ReadonlySet<string> = new Set([
  'bin',
  'trash',
  'spam',
  'mute',
  'mail.trash',
  'mail.delete_forever',
]);

export interface CompositeAttachmentLike {
  name: string;
  type?: string;
}

export interface CompositeMailInput {
  sender: string;
  recipient?: string;
  recipient_profile?: string | null;
  subject: string;
  body_text?: string;
  list_id?: string | null;
  list_unsubscribe?: boolean;
  attachments?: ReadonlyArray<CompositeAttachmentLike | string>;
  has_attachment?: boolean;
  attachment_exts?: readonly string[];
  mail_category?: CompositeMailCategory;
}

export interface CompositeFingerprint {
  sender_domain: string;
  sender_email: string;
  list_id: string | null;
  recipient_profile: string | null;
  subject_pattern: string;
  mail_category: CompositeMailCategory;
  has_attachment: boolean;
  attachment_exts: string[];
  has_protected_document: boolean;
  has_transactional_signal: boolean;
  fingerprint_key: string;
}

export interface CompositeRuleWhen {
  sender?: string;
  recipient?: string;
  recipient_profile?: string;
  subject_has?: string;
  subject_pattern?: string;
  list_id?: string;
  mail_category?: string;
  has_attachment?: boolean;
}

export interface CompositeRuleLike {
  enabled?: boolean;
  when: CompositeRuleWhen;
  then?: {
    add_tags?: string[];
    action?: string | null;
  };
  action?: string | null;
  learned_fingerprint?: Partial<CompositeFingerprint>;
}

export interface CompositeRuleMatchExplanation {
  matched: boolean;
  breakout: boolean;
  reason: string | null;
  mailFingerprint: CompositeFingerprint;
}

const MIME_TO_EXT: ReadonlyArray<[RegExp, string]> = [
  [/application\/pdf/i, 'pdf'],
  [/application\/msword/i, 'doc'],
  [/wordprocessingml\.document/i, 'docx'],
  [/application\/vnd\.ms-excel/i, 'xls'],
  [/spreadsheetml\.sheet/i, 'xlsx'],
];

const OTP_RE = /\b(otp|one[- ]time\s*(?:password|passcode|code)|verification\s*code|2fa|two[- ]factor|login\s*code|security\s*code)\b/i;
const SECURITY_RE = /\b(security\s*alert|new\s*sign[- ]in|unusual\s*(?:activity|login)|password\s*(?:reset|changed)|suspicious\s*activity|account\s*(?:locked|compromised)|fraud\s*alert|unauthorized\s*(?:access|transaction))\b/i;
const STATEMENT_RE = /\b(account\s*statement|bank\s*statement|credit\s*card\s*statement|monthly\s*statement|consolidated\s*account\s*statement|e[- ]?statement|portfolio\s*statement|demat\s*statement|tax\s*statement|form\s*16|form\s*26as|ais\b)\b/i;
const INVOICE_RE = /\b(invoice|tax\s*invoice|gst\s*invoice|receipt|payment\s*receipt|bill\s*(?:no|number|#)|order\s*confirmation|payment\s*confirmation|debited|credited|upi\s*ref|utr\s*(?:no|number)?|proforma)\b/i;
const PROMO_RE = /\b(sale|off\b|discount|deal|promo|offer|cashback|newsletter|digest|unsubscribe|limited\s*time|exclusive|save\s+\d+%|flat\s+\d+%|flash\s+sale|special\s+offer|weekly\s+roundup|webinar|upgrade\s+now)\b/i;

export function isDestructiveRuleAction(action: string | null | undefined): boolean {
  if (typeof action !== 'string') return false;
  return DESTRUCTIVE_RULE_ACTIONS.has(action.trim().toLowerCase());
}

/** Normalizes a List-Id header into a stable lowercase token (or null if empty). */
export function normalizeListId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const angled = /<([^<>]+)>/.exec(trimmed);
  const value = (angled ? angled[1]! : trimmed).trim().toLowerCase();
  return value || null;
}

/** Extracts a lowercased file extension (without leading dot) from a filename or MIME type. */
function extractExtension(item: CompositeAttachmentLike | string): string | null {
  const name = typeof item === 'string' ? item : item.name;
  const type = typeof item === 'string' ? '' : (item.type ?? '');
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot > 0 && dot < trimmed.length - 1) {
    const ext = trimmed.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (ext.length >= 1 && ext.length <= 10) return ext;
  }
  for (const [re, ext] of MIME_TO_EXT) {
    if (re.test(type)) return ext;
  }
  return null;
}

/**
 * Computes a structural subject pattern by stripping volatile tokens (numbers, dates,
 * currency values, hex IDs, bracketed promo percentages) and normalizing whitespace.
 */
export function normalizeSubjectPattern(subject: string): string {
  const cleaned = subject
    .toLowerCase()
    .replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/i, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/(?:rs\.?|inr|₹|\$|€|£)\s*\d[\d,]*(?:\.\d+)?/gi, '<amt>')
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, '<date>')
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, '<date>')
    .replace(/\b\d+(?:\.\d+)?%/g, '<pct>')
    .replace(/\b\d{3,}\b/g, '<num>')
    .replace(/[^a-z0-9<>]+/g, ' ')
    .trim();
  if (!cleaned) return '(empty)';
  return cleaned.split(/\s+/).slice(0, 8).join(' ');
}

function classifyCompositeCategory(
  subject: string,
  bodyText: string,
  listId: string | null,
  listUnsubscribe: boolean,
  hasProtectedDocument: boolean,
  hasTransactionalAnchors: boolean,
): CompositeMailCategory {
  const combined = `${subject}\n${bodyText.slice(0, 2000)}`;
  if (OTP_RE.test(combined)) return 'otp';
  if (SECURITY_RE.test(combined)) return 'security';
  if (STATEMENT_RE.test(combined)) return 'statement';
  if (INVOICE_RE.test(combined) || hasTransactionalAnchors) return 'invoice';
  if (hasProtectedDocument && !PROMO_RE.test(subject)) return 'invoice';
  if (PROMO_RE.test(subject) || listUnsubscribe || listId !== null) return 'promo';
  return 'personal';
}

/**
 * Computes the 3-signal composite fingerprint for a mail:
 *   1. Sender: sender_domain + sender_email + list_id
 *   2. Content: subject_pattern + mail_category
 *   3. Attachments: has_attachment + attachment_exts
 */
export function computeCompositeFingerprint(mail: CompositeMailInput): CompositeFingerprint {
  const parsed = parseSenderHeader(mail.sender ?? '');
  const sender_email = parsed.email || (mail.sender ?? '').trim().toLowerCase();
  const sender_domain = parsed.domain || (sender_email.includes('@') ? sender_email.split('@')[1] ?? '' : '');
  const list_id = normalizeListId(mail.list_id);

  const exts = new Set<string>();
  const attachmentNames: string[] = [];
  for (const att of mail.attachments ?? []) {
    const name = typeof att === 'string' ? att : att.name;
    if (name) attachmentNames.push(name);
    const ext = extractExtension(att);
    if (ext) exts.add(ext);
  }
  for (const rawExt of mail.attachment_exts ?? []) {
    const norm = rawExt.trim().replace(/^\./, '').toLowerCase();
    if (norm) exts.add(norm);
  }

  const attachment_exts = [...exts].sort();
  const has_attachment = mail.has_attachment === true
    || (mail.attachments !== undefined && mail.attachments.length > 0)
    || attachment_exts.length > 0;

  const has_protected_document = attachment_exts.some((ext) => PROTECTED_DOCUMENT_EXTS.has(ext));
  const subject = (mail.subject ?? '').trim();
  const body = (mail.body_text ?? '').trim();
  const anchors = detectTransactionalAnchors({
    subject,
    body_text: body,
    attachment_names: attachmentNames,
  });

  const mail_category: CompositeMailCategory = mail.mail_category
    ?? classifyCompositeCategory(
      subject,
      body,
      list_id,
      mail.list_unsubscribe === true,
      has_protected_document,
      anchors.length > 0,
    );

  const has_transactional_signal =
    mail_category === 'invoice'
    || mail_category === 'statement'
    || mail_category === 'otp'
    || mail_category === 'security'
    || anchors.length > 0
    || OTP_RE.test(`${subject}\n${body.slice(0, 1000)}`)
    || SECURITY_RE.test(`${subject}\n${body.slice(0, 1000)}`)
    || STATEMENT_RE.test(`${subject}\n${body.slice(0, 1000)}`)
    || INVOICE_RE.test(`${subject}\n${body.slice(0, 1000)}`);

  const recipient_profile = typeof mail.recipient_profile === 'string' && mail.recipient_profile.trim()
    ? mail.recipient_profile.trim().toLowerCase()
    : null;
  const subject_pattern = normalizeSubjectPattern(subject);
  const attPart = has_attachment
    ? `att:${attachment_exts.length > 0 ? attachment_exts.join(',') : 'any'}`
    : 'noatt';
  const fingerprint_key = [
    sender_domain,
    sender_email,
    list_id ?? '',
    ...(recipient_profile ? [`rp:${recipient_profile}`] : []),
    mail_category,
    attPart,
    subject_pattern,
  ].join('|');

  return {
    sender_domain,
    sender_email,
    list_id,
    recipient_profile,
    subject_pattern,
    mail_category,
    has_attachment,
    attachment_exts,
    has_protected_document,
    has_transactional_signal,
    fingerprint_key,
  };
}

/**
 * Returns true if a rule's `when` clause ONLY specifies `sender` (no subject, list_id,
 * category, or attachment constraint). Sender-only destructive rules are forbidden by D16.
 */
export function isSenderOnlyRuleWhen(when: CompositeRuleWhen | undefined): boolean {
  if (!when || typeof when !== 'object') return false;
  const hasSender = typeof when.sender === 'string' && when.sender.trim() !== '';
  const hasSecondary =
    (typeof when.subject_has === 'string' && when.subject_has.trim() !== '')
    || (typeof when.subject_pattern === 'string' && when.subject_pattern.trim() !== '')
    || (typeof when.list_id === 'string' && when.list_id.trim() !== '')
    || (typeof when.mail_category === 'string' && when.mail_category.trim() !== '')
    || typeof when.has_attachment === 'boolean';
  return hasSender && !hasSecondary;
}

/**
 * Checks whether a proposed destructive action (`bin`/`trash`/`spam`/`mute`) must break out
 * because the mail carries a protected document attachment (PDF/DOC/DOCX/XLS/XLSX) or a
 * transactional/security signal (invoice/receipt/statement/OTP/security).
 */
export function shouldBreakOutDestructiveAction(
  mail: CompositeMailInput,
  proposedAction: string | null | undefined,
): { breakout: boolean; reason: string | null; fingerprint: CompositeFingerprint } {
  const fingerprint = computeCompositeFingerprint(mail);
  if (!isDestructiveRuleAction(proposedAction)) {
    return { breakout: false, reason: null, fingerprint };
  }
  if (fingerprint.has_protected_document) {
    return {
      breakout: true,
      reason: `Protected document attachment (${fingerprint.attachment_exts.filter((e) => PROTECTED_DOCUMENT_EXTS.has(e)).join(', ')}) breaks out of destructive rule`,
      fingerprint,
    };
  }
  if (fingerprint.has_transactional_signal) {
    return {
      breakout: true,
      reason: `Transactional or security signal (${fingerprint.mail_category}) breaks out of destructive rule`,
      fingerprint,
    };
  }
  return { breakout: false, reason: null, fingerprint };
}

/**
 * Evaluates a rule against a mail using the 3-signal composite fingerprint and hard breakout guard.
 */
export function explainCompositeRuleMatch(
  rule: CompositeRuleLike,
  mail: CompositeMailInput,
): CompositeRuleMatchExplanation {
  const mailFingerprint = computeCompositeFingerprint(mail);
  if (rule.enabled === false) {
    return { matched: false, breakout: false, reason: 'rule disabled', mailFingerprint };
  }

  const when = rule.when ?? {};
  const action = rule.then?.action ?? rule.action ?? null;
  const destructive = isDestructiveRuleAction(action);

  // D16: Sender-only destructive rules are impossible unless backed by a learned composite fingerprint
  // carrying at least one secondary composite signal (empty `{}` cannot bypass this check).
  const lf = rule.learned_fingerprint;
  const hasSecondaryLearnedSignal = Boolean(
    lf
    && (
      (typeof lf.mail_category === 'string' && lf.mail_category.trim() !== '')
      || (typeof lf.subject_pattern === 'string' && lf.subject_pattern.trim() !== '')
      || (typeof lf.list_id === 'string' && lf.list_id.trim() !== '')
      || typeof lf.has_attachment === 'boolean'
    ),
  );
  if (destructive && isSenderOnlyRuleWhen(when) && !hasSecondaryLearnedSignal) {
    return {
      matched: false,
      breakout: true,
      reason: 'Sender-only destructive rules are blocked by composite fingerprint policy (D16)',
      mailFingerprint,
    };
  }

  // Hard breakout rule: a destructive rule NEVER matches an email carrying a PDF/DOC/DOCX/XLS/XLSX
  // attachment OR an invoice/receipt/statement/OTP/security signal.
  if (destructive) {
    if (mailFingerprint.has_protected_document) {
      return {
        matched: false,
        breakout: true,
        reason: `Hard breakout: mail carries protected document attachment (${mailFingerprint.attachment_exts.join(', ')})`,
        mailFingerprint,
      };
    }
    if (mailFingerprint.has_transactional_signal) {
      return {
        matched: false,
        breakout: true,
        reason: `Hard breakout: mail carries transactional/security signal (${mailFingerprint.mail_category})`,
        mailFingerprint,
      };
    }
  }

  let checked = 0;

  if (typeof when.sender === 'string' && when.sender.trim() !== '') {
    checked += 1;
    const expected = parseSenderHeader(when.sender).email || when.sender.trim().toLowerCase();
    const expectedDomain = expected.includes('@') ? expected.split('@')[1] ?? '' : expected;
    const matchesEmail = mailFingerprint.sender_email === expected;
    const matchesDomainOnly = !expected.includes('@') && mailFingerprint.sender_domain === expectedDomain;
    if (!matchesEmail && !matchesDomainOnly) {
      return { matched: false, breakout: false, reason: 'sender mismatch', mailFingerprint };
    }
  }

  if (typeof when.recipient === 'string' && when.recipient.trim() !== '') {
    checked += 1;
    const expected = parseSenderHeader(when.recipient).email || when.recipient.trim().toLowerCase();
    const actualList = (mail.recipient ?? '')
      .split(',')
      .map((r) => parseSenderHeader(r).email || r.trim().toLowerCase())
      .filter(Boolean);
    if (!actualList.includes(expected)) {
      return { matched: false, breakout: false, reason: 'recipient mismatch', mailFingerprint };
    }
  }

  if (typeof when.recipient_profile === 'string' && when.recipient_profile.trim() !== '') {
    checked += 1;
    const expectedProfile = when.recipient_profile.trim().toLowerCase();
    if (mailFingerprint.recipient_profile !== expectedProfile) {
      return { matched: false, breakout: false, reason: 'recipient_profile mismatch', mailFingerprint };
    }
  }

  if (typeof when.subject_has === 'string' && when.subject_has.trim() !== '') {
    checked += 1;
    if (!(mail.subject ?? '').toLowerCase().includes(when.subject_has.trim().toLowerCase())) {
      return { matched: false, breakout: false, reason: 'subject_has mismatch', mailFingerprint };
    }
  }

  if (typeof when.subject_pattern === 'string' && when.subject_pattern.trim() !== '') {
    checked += 1;
    const expectedPattern = normalizeSubjectPattern(when.subject_pattern);
    if (mailFingerprint.subject_pattern !== expectedPattern) {
      return { matched: false, breakout: false, reason: 'subject_pattern mismatch', mailFingerprint };
    }
  }

  if (typeof when.list_id === 'string' && when.list_id.trim() !== '') {
    checked += 1;
    const expectedListId = normalizeListId(when.list_id);
    if (!expectedListId || mailFingerprint.list_id !== expectedListId) {
      return { matched: false, breakout: false, reason: 'list_id mismatch', mailFingerprint };
    }
  }

  if (typeof when.mail_category === 'string' && when.mail_category.trim() !== '') {
    checked += 1;
    if (mailFingerprint.mail_category !== when.mail_category.trim().toLowerCase()) {
      return { matched: false, breakout: false, reason: 'mail_category mismatch', mailFingerprint };
    }
  }

  if (typeof when.has_attachment === 'boolean') {
    checked += 1;
    if (mailFingerprint.has_attachment !== when.has_attachment) {
      return { matched: false, breakout: false, reason: 'attachment_state mismatch', mailFingerprint };
    }
  }

  // If the rule carries a learned composite fingerprint, enforce its signals as well.
  if (rule.learned_fingerprint) {
    const lf = rule.learned_fingerprint;
    if (lf.sender_domain && mailFingerprint.sender_domain !== lf.sender_domain.toLowerCase()) {
      return { matched: false, breakout: false, reason: 'learned sender_domain mismatch', mailFingerprint };
    }
    if (lf.sender_email && mailFingerprint.sender_email !== lf.sender_email.toLowerCase()) {
      return { matched: false, breakout: false, reason: 'learned sender_email mismatch', mailFingerprint };
    }
    if (lf.list_id !== undefined && lf.list_id !== null && mailFingerprint.list_id !== normalizeListId(lf.list_id)) {
      return { matched: false, breakout: false, reason: 'learned list_id mismatch', mailFingerprint };
    }
    if (lf.recipient_profile && mailFingerprint.recipient_profile !== lf.recipient_profile.trim().toLowerCase()) {
      return { matched: false, breakout: false, reason: 'learned recipient_profile mismatch', mailFingerprint };
    }
    if (lf.mail_category && mailFingerprint.mail_category !== lf.mail_category) {
      return { matched: false, breakout: true, reason: 'learned mail_category mismatch', mailFingerprint };
    }
    if (typeof lf.has_attachment === 'boolean' && mailFingerprint.has_attachment !== lf.has_attachment) {
      return { matched: false, breakout: true, reason: 'learned attachment_state mismatch', mailFingerprint };
    }
    if (
      lf.has_attachment === true
      && Array.isArray(lf.attachment_exts)
      && lf.attachment_exts.length > 0
    ) {
      const learnedSet = new Set(lf.attachment_exts.map((e) => e.trim().replace(/^\./, '').toLowerCase()).filter(Boolean));
      const hasUnlearnedExt =
        mailFingerprint.attachment_exts.length === 0
        || mailFingerprint.attachment_exts.some((ext) => !learnedSet.has(ext));
      if (hasUnlearnedExt) {
        return { matched: false, breakout: true, reason: 'learned attachment_exts mismatch', mailFingerprint };
      }
    }
    if (lf.subject_pattern && mailFingerprint.subject_pattern !== lf.subject_pattern) {
      return { matched: false, breakout: false, reason: 'learned subject_pattern mismatch', mailFingerprint };
    }
    checked += 1;
  }

  if (checked === 0) {
    return { matched: false, breakout: false, reason: 'empty rule conditions', mailFingerprint };
  }

  return { matched: true, breakout: false, reason: null, mailFingerprint };
}

/**
 * Predicate enforcing D16 3-signal composite fingerprint matching and hard breakout rules.
 */
export function matchesCompositeRule(rule: CompositeRuleLike, mail: CompositeMailInput): boolean {
  return explainCompositeRuleMatch(rule, mail).matched;
}
