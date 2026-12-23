// V2-30: Compound (sender, sub-intent) Mixed-Sender Guard.
// Trusted senders (banks, utilities, clinics, fund houses, government portals) send BOTH
// high-value transactional mail (statements, OTPs, debit alerts) and low-value promotional
// offers. This guard:
//   1. Parses the RFC-5322 sender addr-spec safely (strips quoted display names, rejects
//      multiple addr-specs) so spoofed display names cannot impersonate trusted senders.
//   2. Trusts ONLY exact configured emails/domains (or explicit exact-match allowlist),
//      never generic substring keywords like "bank" or "gov".
//   3. Requires confidence >= 0.95 (TAU_DELETE_FROM_TRUSTED) AND zero transactional anchors
//      (account last-4, folio, statement PDF, ₹/INR amount, invoice/order ID) before allowing Bin.
//   4. NEVER routes promos from trusted senders to Gmail Mark Spam (always Bin, never Spam).

export const TAU_DELETE_FROM_TRUSTED = 0.95;

export type MixedSenderSubIntent = 'transactional' | 'promotional' | 'informational';
export type MailDisposition = 'keep' | 'archive' | 'bin' | 'spam';
export type TransactionalAnchorKind =
  | 'account_last4'
  | 'folio_number'
  | 'statement_pdf'
  | 'inr_amount'
  | 'invoice_or_order_id';

export interface TransactionalAnchorHit {
  kind: TransactionalAnchorKind;
  label: string;
}

export interface MixedSenderInput {
  sender: string;
  subject: string;
  body_text?: string;
  attachment_names?: readonly string[];
  proposed_disposition: MailDisposition;
  /** Classifier confidence in [0, 1] for the proposed disposition/sub-intent. */
  confidence: number;
  /** Optional explicit sub-intent override; auto-classified when omitted. */
  sub_intent?: MixedSenderSubIntent;
  /** Optional trusted sender emails or exact domains (e.g. "alerts@coastalbank.example.test" or "coastalbank.example.test"). */
  trusted_senders?: readonly string[];
}

export interface MixedSenderGuardResult {
  sender: string;
  sender_domain: string;
  is_trusted_sender: boolean;
  sub_intent: MixedSenderSubIntent;
  compound_key: string;
  transactional_anchors: TransactionalAnchorHit[];
  confidence: number;
  threshold_required: number;
  proposed_disposition: MailDisposition;
  effective_disposition: MailDisposition;
  allowed: boolean;
  spam_blocked: boolean;
  warning_level: 'none' | 'info' | 'warn' | 'danger';
  warning_title: string | null;
  warning_detail: string | null;
}

/**
 * Built-in exact synthetic trusted institutional domains for V2 Core fixtures.
 * NEVER uses generic substring matching (e.g. "bank" or "gov"), so `phishbank.example.test`
 * is never mistakenly trusted.
 */
export const DEFAULT_TRUSTED_DOMAINS: readonly string[] = [
  'coastalbank.example.test',
  'companybank.example.test',
  'fundhouse.example.test',
  'coastalutility.example.test',
  'apexdiagnostics.example.test',
  'apexpension.example.test',
  'medicalboard.example.test',
];

export interface ParsedSenderHeader {
  email: string;
  domain: string;
  displayName: string;
  malformed: boolean;
}

const ADDR_SPEC_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/**
 * Strips RFC-5322 quoted strings ("...") from a header value, returning both the extracted
 * quoted text (for display-name inspection) and the unquoted remainder.
 */
function stripQuotedStrings(raw: string): { unquoted: string; quotedParts: string[]; unclosedQuote: boolean } {
  let out = '';
  const quotedParts: string[] = [];
  let inQuote = false;
  let currentQuoted = '';
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuote) {
      if (escaped) {
        currentQuoted += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
        quotedParts.push(currentQuoted);
        currentQuoted = '';
        out += ' ';
      } else {
        currentQuoted += ch;
      }
    } else if (ch === '"') {
      inQuote = true;
    } else {
      out += ch;
    }
  }
  return { unquoted: out, quotedParts, unclosedQuote: inQuote };
}

/**
 * Strips RFC-5322 parenthesized comments `(comment)` outside quoted strings, preserving
 * comment text for display-name inspection while leaving the address structure clean.
 */
function stripRfc5322Comments(raw: string): { text: string; comments: string[]; unclosedComment: boolean } {
  let out = '';
  const comments: string[] = [];
  let depth = 0;
  let current = '';
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (depth > 0) {
      if (escaped) {
        current += ch;
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '(') {
        depth += 1;
        current += ch;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          comments.push(current.trim());
          current = '';
          out += ' ';
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
    } else if (ch === '(') {
      depth = 1;
    } else {
      out += ch;
    }
  }

  return { text: out, comments, unclosedComment: depth > 0 };
}

/**
 * Safely parses an RFC-5322 `From:` header value:
 * - Strips quoted display-name strings and RFC-5322 comments first so
 *   `"CoastalBank <alerts@coastalbank.example.test>" <phish@evil.example.test>` extracts
 *   `phish@evil.example.test` and `alerts@coastalbank.example.test (Alerts)` parses cleanly.
 * - Rejects multiple angle-bracketed addresses or comma-separated multiple addr-specs (`malformed: true`).
 */
export function parseSenderHeader(raw: string): ParsedSenderHeader {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) {
    return { email: '', domain: '', displayName: '', malformed: true };
  }

  const { unquoted, quotedParts, unclosedQuote } = stripQuotedStrings(trimmed);
  if (unclosedQuote) {
    return { email: '', domain: '', displayName: trimmed, malformed: true };
  }

  const { text: cleanedUnquoted, comments, unclosedComment } = stripRfc5322Comments(unquoted);
  if (unclosedComment) {
    return { email: '', domain: '', displayName: trimmed, malformed: true };
  }

  // Reject comma-separated multiple addresses in unquoted, uncommented text.
  if (cleanedUnquoted.includes(',')) {
    return {
      email: '',
      domain: '',
      displayName: [...quotedParts, ...comments, cleanedUnquoted].filter(Boolean).join(' ').trim(),
      malformed: true,
    };
  }

  const angleMatches = [...cleanedUnquoted.matchAll(/<([^<>]*)>/g)];
  if (angleMatches.length > 1) {
    return {
      email: '',
      domain: '',
      displayName: [...quotedParts, ...comments, cleanedUnquoted].filter(Boolean).join(' ').trim(),
      malformed: true,
    };
  }

  let email = '';
  let displayName = '';

  if (angleMatches.length === 1) {
    email = angleMatches[0]![1]!.trim().toLowerCase();
    const withoutAngle = cleanedUnquoted.replace(/<[^<>]*>/g, ' ').trim();
    displayName = [...quotedParts, withoutAngle, ...comments].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  } else {
    // Bare addr-spec (no angle brackets), with optional comments already stripped
    const tokens = cleanedUnquoted.trim().split(/\s+/).filter(Boolean);
    if (tokens.length !== 1) {
      return {
        email: '',
        domain: '',
        displayName: [...quotedParts, ...comments, cleanedUnquoted].filter(Boolean).join(' ').trim(),
        malformed: true,
      };
    }
    email = tokens[0]!.toLowerCase();
    displayName = [...quotedParts, ...comments].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  }

  if (!ADDR_SPEC_RE.test(email)) {
    return { email: '', domain: '', displayName, malformed: true };
  }

  const at = email.lastIndexOf('@');
  const domain = email.slice(at + 1).toLowerCase();
  return { email, domain, displayName, malformed: false };
}

const ACCOUNT_LAST4_RE =
  /\b(?:a\/c|acct|account|card)\s*(?:no\.?|number|ending(?:\s+in)?|xx+|\*{2,4})?\s*[:#-]?\s*(?:in\s+)?(?:x{2,4}|\*{2,4})?\s*(\d{4})\b/i;

const MASKED_LAST4_RE = /(?<![a-z0-9])(?:x{2,4}|\*{2,4})\s*\d{4}\b/i;

const FOLIO_RE = /\b(?:folio\s*(?:no\.?|number|#)?\s*[:#-]?\s*[a-z0-9][a-z0-9/-]{3,}|dp\s*id\s*[:#-]?\s*[a-z0-9]{6,})\b/i;

const INR_AMOUNT_RE =
  /(?:₹\s*[\d,]+(?:\.\d{1,2})?|\b(?:rs\.?|inr)\s*[\d,]+(?:\.\d{1,2})?)/i;

const INVOICE_ORDER_RE =
  /\b(?:invoice|inv|order|receipt|txn|transaction|utr|policy|booking|bill)\s*(?:no\.?|number|id|#)?\s*[:#-]?\s*[a-z0-9]*\d[a-z0-9/-]{2,}\b/i;

const STATEMENT_PDF_NAME_RE =
  /(?:statement|bill|invoice|receipt|passbook|tax|cas|payslip|policy|contract|ledger|report|e-?stmt).*\.pdf$/i;

const STATEMENT_CONTEXT_RE =
  /\b(?:statement|bill|invoice|receipt|tax|ledger|folio|e-?statement|payment\s+confirmation)\b/i;

const PROMO_SIGNAL_RE =
  /\b(?:pre-?approved|exclusive\s+offer|limited[- ]time|cashback|discount|flat\s+\d+%\s+off|upgrade\s+your\s+card|instant\s+personal\s+loan|festive\s+offer|earn\s+\d+x\s+reward|apply\s+now|special\s+offer|zero\s+processing\s+fee|promotional)\b/i;

const TRANSACTIONAL_SIGNAL_RE =
  /\b(?:debited|credited|statement\s+for|e-?statement|payment\s+received|payment\s+due|bill\s+generated|otp|one[- ]time\s+password|security\s+alert|transaction\s+alert|invoice|order\s+confirmed|receipt|folio|netbanking|upi)\b/i;

/**
 * Checks whether the sender matches an exact configured trusted email/domain or exact
 * default trusted domain. Never uses generic substring matching.
 */
export function isTrustedSender(
  rawSender: string,
  trustedSenders: readonly string[] = [],
): boolean {
  const parsed = parseSenderHeader(rawSender);
  if (parsed.malformed || !parsed.email || !parsed.domain) return false;

  const { email, domain } = parsed;
  const allowlist = trustedSenders.length > 0
    ? [...trustedSenders, ...DEFAULT_TRUSTED_DOMAINS]
    : DEFAULT_TRUSTED_DOMAINS;

  for (const rawEntry of allowlist) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry.includes('@')) {
      if (email === entry) return true;
    } else if (entry.includes('.')) {
      // Exact domain match or subdomain of an explicit multi-label trusted domain
      if (domain === entry || domain.endsWith(`.${entry}`)) return true;
    }
  }

  return false;
}

/**
 * Detects transactional anchors that MUST block automatic/trusted-sender Bin routing:
 *  - account last-4
 *  - folio number / DP ID
 *  - statement / bill / invoice PDF attachment
 *  - ₹ / Rs. / INR amount
 *  - invoice / order / receipt / UTR / policy ID
 */
export function detectTransactionalAnchors(input: {
  subject: string;
  body_text?: string;
  attachment_names?: readonly string[];
}): TransactionalAnchorHit[] {
  const text = `${input.subject}\n${input.body_text ?? ''}`;
  const hits: TransactionalAnchorHit[] = [];

  if (ACCOUNT_LAST4_RE.test(text) || MASKED_LAST4_RE.test(text)) {
    hits.push({ kind: 'account_last4', label: 'Account or card last-4' });
  }

  if (FOLIO_RE.test(text)) {
    hits.push({ kind: 'folio_number', label: 'Folio / DP ID' });
  }

  const attachments = input.attachment_names ?? [];
  const hasStatementPdf = attachments.some((name) => {
    const trimmed = name.trim();
    if (!trimmed.toLowerCase().endsWith('.pdf')) return false;
    return STATEMENT_PDF_NAME_RE.test(trimmed) || STATEMENT_CONTEXT_RE.test(input.subject);
  });
  if (hasStatementPdf) {
    hits.push({ kind: 'statement_pdf', label: 'Statement / bill PDF attachment' });
  }

  if (INR_AMOUNT_RE.test(text)) {
    hits.push({ kind: 'inr_amount', label: 'INR / ₹ amount' });
  }

  if (INVOICE_ORDER_RE.test(text)) {
    hits.push({ kind: 'invoice_or_order_id', label: 'Invoice / order / reference ID' });
  }

  return hits;
}

/**
 * Classifies the sub-intent of a message from a mixed sender.
 * Any transactional anchor biases strongly toward 'transactional'.
 */
export function classifySubIntent(input: {
  subject: string;
  body_text?: string;
  anchors: readonly TransactionalAnchorHit[];
}): MixedSenderSubIntent {
  const text = `${input.subject}\n${input.body_text ?? ''}`;
  const hasPromo = PROMO_SIGNAL_RE.test(text);
  const hasTransactional = TRANSACTIONAL_SIGNAL_RE.test(text);

  if (input.anchors.length > 0 || (hasTransactional && !hasPromo)) {
    return 'transactional';
  }
  if (hasPromo) {
    return 'promotional';
  }
  if (hasTransactional) {
    return 'transactional';
  }
  return 'informational';
}

/**
 * Evaluates the V2-30 Mixed-Sender Guard for a compound `(sender, sub-intent)` pair.
 */
export function evaluateMixedSenderGuard(input: MixedSenderInput): MixedSenderGuardResult {
  const parsed = parseSenderHeader(input.sender);
  const email = parsed.email;
  const domain = parsed.domain;
  const trusted = isTrustedSender(input.sender, input.trusted_senders);
  const anchors = detectTransactionalAnchors({
    subject: input.subject,
    ...(input.body_text !== undefined ? { body_text: input.body_text } : {}),
    ...(input.attachment_names !== undefined ? { attachment_names: input.attachment_names } : {}),
  });
  const subIntent = input.sub_intent ?? classifySubIntent({
    subject: input.subject,
    ...(input.body_text !== undefined ? { body_text: input.body_text } : {}),
    anchors,
  });
  const rawConfidence = Number.isFinite(input.confidence)
    ? Math.max(0, Math.min(1, input.confidence))
    : 0;
  const confidence = Number(rawConfidence.toFixed(4));
  const compoundKey = `${email || domain || 'unknown'}::${subIntent}`;

  // Non-trusted sender: no trusted-sender block applies.
  if (!trusted) {
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: false,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: input.proposed_disposition,
      effective_disposition: input.proposed_disposition,
      allowed: true,
      spam_blocked: false,
      warning_level: 'none',
      warning_title: null,
      warning_detail: null,
    };
  }

  // Trusted sender + keep/archive: safe, no warning needed.
  if (input.proposed_disposition === 'keep' || input.proposed_disposition === 'archive') {
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: true,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: input.proposed_disposition,
      effective_disposition: input.proposed_disposition,
      allowed: true,
      spam_blocked: false,
      warning_level: 'none',
      warning_title: null,
      warning_detail: null,
    };
  }

  const promoEligibleForBin =
    subIntent === 'promotional'
    && anchors.length === 0
    && rawConfidence >= TAU_DELETE_FROM_TRUSTED;

  // Hard rule: NEVER route trusted senders to Gmail Mark Spam.
  if (input.proposed_disposition === 'spam') {
    if (promoEligibleForBin) {
      return {
        sender: email || input.sender,
        sender_domain: domain,
        is_trusted_sender: true,
        sub_intent: subIntent,
        compound_key: compoundKey,
        transactional_anchors: anchors,
        confidence,
        threshold_required: TAU_DELETE_FROM_TRUSTED,
        proposed_disposition: 'spam',
        effective_disposition: 'bin',
        allowed: false,
        spam_blocked: true,
        warning_level: 'warn',
        warning_title: 'Trusted sender — routed to Bin, never Spam',
        warning_detail:
          `Marking ${domain || 'a trusted sender'} as Spam would suppress future statements or alerts. Routed to Bin instead (30-day safety net).`,
      };
    }

    const anchorSummary = anchors.length > 0
      ? ` Contains transactional anchor(s): ${anchors.map((a) => a.label).join(', ')}.`
      : '';
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: true,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: 'spam',
      effective_disposition: 'keep',
      allowed: false,
      spam_blocked: true,
      warning_level: 'danger',
      warning_title: 'Blocked: never mark a trusted sender as Spam',
      warning_detail:
        `${domain || 'This trusted sender'} sends important transactional mail.${anchorSummary} Kept in Inbox for review.`,
    };
  }

  // Trusted sender + Bin disposition:
  // Requires confidence >= 0.95 AND zero transactional anchors AND promotional sub-intent.
  if (anchors.length > 0) {
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: true,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: 'bin',
      effective_disposition: 'keep',
      allowed: false,
      spam_blocked: false,
      warning_level: 'danger',
      warning_title: 'Trusted sender — transactional anchor detected',
      warning_detail:
        `Blocked Bin routing because this message contains: ${anchors.map((a) => a.label).join(', ')}. Review manually before deleting.`,
    };
  }

  if (subIntent !== 'promotional') {
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: true,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: 'bin',
      effective_disposition: 'keep',
      allowed: false,
      spam_blocked: false,
      warning_level: 'warn',
      warning_title: 'Trusted sender — non-promotional mail protected',
      warning_detail:
        `Classified as ${subIntent} from ${domain || 'trusted sender'}. Only confirmed promotional mail (≥95% confidence, zero anchors) may route to Bin.`,
    };
  }

  if (rawConfidence < TAU_DELETE_FROM_TRUSTED) {
    return {
      sender: email || input.sender,
      sender_domain: domain,
      is_trusted_sender: true,
      sub_intent: subIntent,
      compound_key: compoundKey,
      transactional_anchors: anchors,
      confidence,
      threshold_required: TAU_DELETE_FROM_TRUSTED,
      proposed_disposition: 'bin',
      effective_disposition: 'keep',
      allowed: false,
      spam_blocked: false,
      warning_level: 'warn',
      warning_title: 'Trusted sender — confidence below 95% threshold',
      warning_detail:
        `Promotional confidence is ${Math.round(confidence * 100)}% (requires ≥${Math.round(TAU_DELETE_FROM_TRUSTED * 100)}% with zero transactional anchors). Kept in Inbox.`,
    };
  }

  return {
    sender: email || input.sender,
    sender_domain: domain,
    is_trusted_sender: true,
    sub_intent: subIntent,
    compound_key: compoundKey,
    transactional_anchors: anchors,
    confidence,
    threshold_required: TAU_DELETE_FROM_TRUSTED,
    proposed_disposition: 'bin',
    effective_disposition: 'bin',
    allowed: true,
    spam_blocked: false,
    warning_level: 'info',
    warning_title: 'Trusted sender promo — Bin only (never Spam)',
    warning_detail:
      `Verified promotional mail (${Math.round(confidence * 100)}% confidence, zero transactional anchors). Safe to move to Bin — never Mark Spam.`,
  };
}
