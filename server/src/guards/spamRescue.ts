// V2-31: Read-Only [Gmail]/Spam Rescue Watchdog.
// - Scans the account's Spam/Junk folder (\Junk special-use or fallback [Gmail]/Spam)
//   strictly read-only via MailClient.openReadOnly (IMAP EXAMINE), using bounded UID search
//   without traversing the entire folder.
// - Decodes RFC 2047 encoded-words on From display names & Subject, plus MIME multipart
//   Base64 / Quoted-Printable text parts before anchor & impersonation checks.
// - Never loads remote tracking images/pixels (strips all <img>, external URLs, CSS url/@import).
// - Strips RFC 5322 comments (e.g. Gmail's `arc=pass (i=1 spf=pass ...)`) from
//   Authentication-Results before matching SPF/DKIM/DMARC, validates authserv-id against a
//   trusted receiver allowlist (default `mx.google.com`), and supports relaxed DMARC sibling
//   subdomain alignment.
// - Distinguishes authentic unknown institutional senders from actual identity impersonation.
// - Builds owner-approved `mail.unspam` §11 action proposals (exact-byte action_hash binding,
//   idempotent reuse of live pending proposals, kill-switch check, expiry check, canonical lock
//   order, persisted refusal audit_events, human-readable sender/subject preview).
// - Tracks a monotonic generation counter in SpamRescueScanCache so in-flight scans started
//   before logout/401/revocation/shutdown never repopulate the cache.
import type { Sql } from 'postgres';
import { ApiError, type ApiErrorCode } from '../../../web/src/api/errors.js';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import { type Json, sha256Canonical, uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import type { MailClient } from '../mail/in/client.js';
import {
  detectTransactionalAnchors,
  isTrustedSender,
  parseSenderHeader,
} from './mixedSender.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SpoofedSenderBlockedError extends Error {
  readonly status = 422 as const;
  readonly code = 'spoofed_sender_blocked' as const;

  constructor(message: string) {
    super(message);
    this.name = 'SpoofedSenderBlockedError';
  }
}

export const SPAM_FOLDER_PATH = '[Gmail]/Spam' as const;
export const SPAM_SCAN_MIN_INTERVAL_MS = 15 * 60 * 1000;
export const SPAM_SCAN_MAX_INTERVAL_MS = 30 * 60 * 1000;
export const UNSPAM_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Trusted receiver `authserv-id` values whose `Authentication-Results` headers are honored.
 * Forged/injected headers from unknown MTAs are ignored (fail closed).
 */
export const DEFAULT_TRUSTED_AUTHSERV_IDS: readonly string[] = ['mx.google.com'];

/**
 * Multi-label public/synthetic suffixes that MUST NEVER match as an organizational parent
 * domain during SPF/DKIM/DMARC alignment checks.
 */
const PUBLIC_SUFFIX_BLOCKLIST = new Set([
  'example.test',
  'co.in',
  'org.in',
  'net.in',
  'gov.in',
  'ac.in',
  'co.uk',
  'org.uk',
  'com.au',
  'co.nz',
]);

export type AuthVerdict = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror';
export type SpoofStatus = 'verified' | 'unverified' | 'spoofed';

export interface EmailAuthSummary {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  authserv_id: string | null;
  authserv_trusted: boolean;
  header_from_domain: string;
  dkim_domain: string | null;
  spf_domain: string | null;
  alignment_mismatch: boolean;
}

export interface RawSpamHeaderMessage {
  uid: number;
  gmail_id: string | null;
  from: string;
  /** True when the raw RFC-5322 message contained >1 From: header (always treated as spoofed). */
  multiple_from_headers?: boolean;
  subject: string;
  received_at: string;
  /** Single or multiple Authentication-Results headers in top-down arrival order. */
  authentication_results?: string | readonly string[] | null;
  received_spf?: string | null;
  dkim_signature?: string | null;
  /** Raw text or HTML snippet from the message; remote images/pixels are always stripped. */
  raw_snippet?: string;
}

export interface SpamRescueCandidate {
  id: string;
  uid: number;
  gmail_id: string | null;
  sender: string;
  sender_domain: string;
  subject: string;
  received_at: string;
  safe_snippet: string;
  remote_images_blocked: number;
  auth: EmailAuthSummary;
  spoof_status: SpoofStatus;
  spoof_reason: string | null;
  rescue_recommended: boolean;
  rescue_blocked: boolean;
  rescue_reason: string;
  proposal_id: string | null;
  action_hash: string | null;
  dismissed: boolean;
}

export interface SpamRescueScanResult {
  scanned_at: string;
  folder: string;
  read_only_examine: true;
  remote_images_blocked: number;
  total_inspected: number;
  rescue_count: number;
  spoofed_count: number;
  candidates: SpamRescueCandidate[];
}

export interface UnspamProposalResult {
  id: string;
  action_type: 'mail.unspam';
  action_hash: string;
  state: 'pending' | 'approved';
  rationale: string;
  expires_at: string;
  created_at: string;
  decided_at: string | null;
  params: Record<string, unknown>;
}

const HIGH_RISK_BANK_CLAIM_RE =
  /\b(bank|coastalbank|companybank|hdfc|icici|sbi|axis|kotak|upi|netbanking|credit\s+card|debit\s+card|kyc|income\s+tax|gst|fundhouse|pension|clinic|hospital)\b/i;

const SPECIFIC_BRAND_TOKENS: readonly string[] = [
  'coastalbank',
  'companybank',
  'fundhouse',
  'coastalutility',
  'apexdiagnostics',
  'apexpension',
  'medicalboard',
  'hdfc',
  'icici',
  'sbi',
  'axis',
  'kotak',
];

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const STYLE_URL_RE = /url\(\s*['"]?\s*https?:\/\/[^)'"\s]+['"]?\s*\)/gi;
const CSS_IMPORT_RE = /@import\s+(?:url\()?['"]?https?:\/\/[^;)'"\s]+['"]?\)?;?/gi;
const EXTERNAL_SRC_ATTR_RE = /\b(?:src|background|poster|href)\s*=\s*['"]?\s*https?:\/\/[^'"\s>]+['"]?/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const TRACKING_PIXEL_URL_RE = /https?:\/\/[^\s"'<>]+(?:pixel|track|open|beacon|1x1|spacer)[^\s"'<>]*/gi;

/**
 * Decodes RFC 2047 encoded-words (`=?charset?B?...?=` and `=?charset?Q?...?=`) in header values
 * (CR #27 / Qodo #16) so encoded display names and subjects cannot bypass impersonation or anchor checks.
 */
export function decodeRfc2047(raw: string): string {
  if (!raw || !raw.includes('=?')) return raw;
  // RFC 2047 §6.2: whitespace between adjacent encoded-words is ignored.
  const collapsed = raw.replace(/\?=\s+=\?/g, '?==?');
  return collapsed.replace(
    /=\?([^?\s]+)\?([bqBQ])\?([^?\s]*)\?=/g,
    (_match, charsetRaw: string, encoding: string, payload: string) => {
      try {
        const charset = charsetRaw.toLowerCase();
        const encodingUpper = encoding.toUpperCase();
        let bytes: Buffer;
        if (encodingUpper === 'B') {
          bytes = Buffer.from(payload, 'base64');
        } else {
          // Q-encoding: '_' represents space (0x20), '=XX' represents hex byte.
          const outBytes: number[] = [];
          for (let i = 0; i < payload.length; i += 1) {
            const ch = payload[i]!;
            if (ch === '_') {
              outBytes.push(0x20);
            } else if (ch === '=' && i + 2 < payload.length && /^[0-9a-f]{2}$/i.test(payload.slice(i + 1, i + 3))) {
              outBytes.push(parseInt(payload.slice(i + 1, i + 3), 16));
              i += 2;
            } else {
              outBytes.push(ch.charCodeAt(0) & 0xff);
            }
          }
          bytes = Buffer.from(outBytes);
        }
        if (charset === 'iso-8859-1' || charset === 'latin1') {
          return bytes.toString('latin1');
        }
        return bytes.toString('utf8');
      } catch {
        return payload;
      }
    },
  );
}

/** Decodes Quoted-Printable MIME body text. */
function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\r?\n/g, '');
  const outBytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i]!;
    if (ch === '=' && i + 2 < unfolded.length && /^[0-9a-f]{2}$/i.test(unfolded.slice(i + 1, i + 3))) {
      outBytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      outBytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return Buffer.from(outBytes).toString('utf8');
}

function decodeBodyTransferEncoding(rawBody: string, encoding: string | null): string {
  const enc = (encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') {
    const compact = rawBody.replace(/\s+/g, '');
    if (!compact) return '';
    try {
      return Buffer.from(compact, 'base64').toString('utf8');
    } catch {
      return rawBody;
    }
  }
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(rawBody);
  }
  return rawBody;
}

/**
 * Extracts and decodes the primary text part (`text/plain` preferred, fallback `text/html`)
 * from a single-part or multipart MIME body without loading any external resources (CR #28 / Qodo #16).
 */
export function extractDecodedMimeText(
  rawBody: string,
  contentType: string | null,
  transferEncoding: string | null,
  depth = 0,
): string {
  if (!rawBody) return '';
  if (depth > 4) return rawBody;

  const ct = (contentType ?? '').trim();
  const boundaryMatch = ct.match(/\bboundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i);
  if (/^multipart\//i.test(ct) && boundaryMatch) {
    const boundary = boundaryMatch[1] ?? boundaryMatch[2] ?? '';
    if (boundary) {
      const delimiter = `--${boundary}`;
      const segments = rawBody.split(delimiter);
      let plainCandidate: string | null = null;
      let htmlCandidate: string | null = null;

      for (const seg of segments.slice(1)) {
        const trimmed = seg.trimStart();
        if (!trimmed || trimmed.startsWith('--')) continue;
        const splitIdx = trimmed.search(/\r?\n\r?\n/);
        if (splitIdx < 0) continue;
        const partHeadersRaw = trimmed.slice(0, splitIdx).replace(/\r?\n[ \t]+/g, ' ');
        const partBody = trimmed.slice(splitIdx).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '');
        let partCt: string | null = null;
        let partCte: string | null = null;
        let partDisposition: string | null = null;
        for (const line of partHeadersRaw.split(/\r?\n/)) {
          const colon = line.indexOf(':');
          if (colon <= 0) continue;
          const k = line.slice(0, colon).trim().toLowerCase();
          const v = line.slice(colon + 1).trim();
          if (k === 'content-type') partCt = v;
          if (k === 'content-transfer-encoding') partCte = v;
          if (k === 'content-disposition') partDisposition = v;
        }
        if (partDisposition && /^attachment/i.test(partDisposition)) continue;
        const lowerCt = (partCt ?? 'text/plain').toLowerCase();
        if (lowerCt.startsWith('multipart/')) {
          const nested = extractDecodedMimeText(partBody, partCt, partCte, depth + 1);
          if (nested && !plainCandidate) plainCandidate = nested;
        } else if (lowerCt.startsWith('text/plain') && !plainCandidate) {
          plainCandidate = decodeBodyTransferEncoding(partBody, partCte);
        } else if (lowerCt.startsWith('text/html') && !htmlCandidate) {
          htmlCandidate = decodeBodyTransferEncoding(partBody, partCte);
        }
      }
      if (plainCandidate !== null) return plainCandidate;
      if (htmlCandidate !== null) return htmlCandidate;
    }
  }

  return decodeBodyTransferEncoding(rawBody, transferEncoding);
}

/**
 * Strips all remote images, tracking pixels, CSS external URLs, and HTML tags so that
 * `[Gmail]/Spam` inspection NEVER triggers remote image/pixel loads.
 */
export function stripRemoteImagesAndPixels(raw: string): {
  safe_snippet: string;
  blocked_remote_urls_count: number;
} {
  if (!raw) return { safe_snippet: '', blocked_remote_urls_count: 0 };

  let blocked = 0;
  let text = raw;

  text = text.replace(IMG_TAG_RE, () => {
    blocked += 1;
    return ' ';
  });
  text = text.replace(CSS_IMPORT_RE, () => {
    blocked += 1;
    return ' ';
  });
  text = text.replace(STYLE_URL_RE, () => {
    blocked += 1;
    return ' ';
  });
  text = text.replace(EXTERNAL_SRC_ATTR_RE, () => {
    blocked += 1;
    return ' ';
  });
  text = text.replace(TRACKING_PIXEL_URL_RE, () => {
    blocked += 1;
    return '[blocked-tracker]';
  });

  // Strip remaining HTML tags and collapse whitespace to a clean plain-text preview.
  text = text
    .replace(HTML_TAG_RE, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    safe_snippet: text.slice(0, 240),
    blocked_remote_urls_count: blocked,
  };
}

function parseVerdict(raw: string | undefined): AuthVerdict {
  const v = (raw ?? '').trim().toLowerCase();
  if (
    v === 'pass'
    || v === 'fail'
    || v === 'softfail'
    || v === 'neutral'
    || v === 'none'
    || v === 'temperror'
    || v === 'permerror'
  ) {
    return v;
  }
  return 'none';
}

function isOrganizationalDomain(domain: string): boolean {
  const cleaned = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!cleaned || !cleaned.includes('.')) return false;
  if (PUBLIC_SUFFIX_BLOCKLIST.has(cleaned)) return false;
  const labels = cleaned.split('.').filter(Boolean);
  return labels.length >= 2;
}

/**
 * Computes the Organizational Domain (RFC 7489 relaxed alignment) for a hostname.
 * Rejects bare TLDs and multi-label public suffixes (`example.test`, `co.in`, etc.).
 */
export function organizationalDomain(domain: string): string | null {
  const cleaned = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!isOrganizationalDomain(cleaned)) return null;
  const labels = cleaned.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (PUBLIC_SUFFIX_BLOCKLIST.has(lastTwo)) {
    if (labels.length < 3) return null;
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

/**
 * Relaxed DMARC domain alignment check (fails CLOSED on null/empty, bare TLDs, or public suffixes).
 * Supports sibling subdomains sharing the same Organizational Domain (CR #25), e.g.
 * `notify.hdfcbank.com` aligns with `bounce.hdfcbank.com` and `mail.hdfcbank.com`.
 */
export function domainsAligned(fromDomain: string, authDomain: string | null): boolean {
  if (!fromDomain || !authDomain) return false;
  const orgA = organizationalDomain(fromDomain);
  const orgB = organizationalDomain(authDomain);
  if (!orgA || !orgB) return false;
  return orgA === orgB;
}

/**
 * Strips RFC 5322 comments `( ... )` from an Authentication-Results header (Qodo #09) so
 * nested `arc=pass (i=1 spf=pass ... dkim=pass ... dmarc=pass ...)` comments NEVER shadow
 * the receiver's actual `spf=`, `dkim=`, and `dmarc=` results.
 */
function stripHeaderComments(header: string): string {
  let out = '';
  let depth = 0;
  let escaped = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i]!;
    if (depth > 0) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) out += ' ';
      }
    } else if (ch === '(') {
      depth = 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function extractAuthServId(header: string): string | null {
  const firstPart = header.split(';', 1)[0]?.trim() ?? '';
  const cleaned = stripHeaderComments(firstPart).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return cleaned || null;
}

function extractDomainFromHeaderI(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^["']|["']$/g, '');
  const at = trimmed.lastIndexOf('@');
  const dom = at >= 0 ? trimmed.slice(at + 1) : trimmed;
  return dom || null;
}

/**
 * Parses SPF, DKIM, and DMARC verdicts from the topmost trusted `Authentication-Results` header
 * (validating `authserv-id` against `trustedAuthServIds`, default `['mx.google.com']`),
 * stripping RFC 5322 comments before matching (Qodo #09), supporting Gmail's `header.i=@domain`,
 * and failing CLOSED on missing/unaligned domains.
 */
export function parseAuthenticationResults(input: {
  from: string;
  authentication_results?: string | readonly string[] | null;
  received_spf?: string | null;
  dkim_signature?: string | null;
  trustedAuthServIds?: readonly string[];
}): EmailAuthSummary {
  const parsedFrom = parseSenderHeader(input.from);
  const headerFromDomain = parsedFrom.domain;
  const allowlist = new Set(
    (input.trustedAuthServIds ?? DEFAULT_TRUSTED_AUTHSERV_IDS).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );

  const rawHeaders: string[] = Array.isArray(input.authentication_results)
    ? input.authentication_results.filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    : (typeof input.authentication_results === 'string' && input.authentication_results.trim().length > 0
      ? [input.authentication_results]
      : []);

  // Only inspect the topmost (receiver-prepended) Authentication-Results header: a sender
  // cannot forge a header above the receiving MTA's own header.
  const topmost = rawHeaders[0] ?? '';
  const authservId = topmost ? extractAuthServId(topmost) : null;
  const authservTrusted = Boolean(authservId && allowlist.has(authservId));

  // If no trusted receiver Authentication-Results header exists at the top, fail closed.
  if (!authservTrusted) {
    return {
      spf: 'none',
      dkim: 'none',
      dmarc: 'none',
      authserv_id: authservId,
      authserv_trusted: false,
      header_from_domain: headerFromDomain,
      dkim_domain: null,
      spf_domain: null,
      alignment_mismatch: false,
    };
  }

  // Qodo #09: Strip RFC 5322 comments (such as Gmail's `arc=pass (i=1 spf=pass ...)`) BEFORE matching!
  const uncommented = stripHeaderComments(topmost);
  const clauses = uncommented.split(';').slice(1).map((c) => c.trim());

  let spf: AuthVerdict = 'none';
  let dkim: AuthVerdict = 'none';
  let dmarc: AuthVerdict = 'none';
  let dkimDomain: string | null = null;
  let spfDomain: string | null = null;
  let dmarcHeaderFrom: string | null = null;

  for (const clause of clauses) {
    if (/^spf=/i.test(clause)) {
      const m = clause.match(/^spf=(pass|fail|softfail|neutral|none|temperror|permerror)\b/i);
      if (m) spf = parseVerdict(m[1]);
      const dom = clause.match(/\bsmtp\.mailfrom=[^;\s]*@([a-z0-9.-]+)/i)
        ?? clause.match(/\bsmtp\.mailfrom=([a-z0-9.-]+)/i);
      if (dom?.[1]) spfDomain = dom[1].toLowerCase();
    } else if (/^dkim=/i.test(clause)) {
      const m = clause.match(/^dkim=(pass|fail|none|temperror|permerror)\b/i);
      if (m) dkim = parseVerdict(m[1]);
      const dMatch = clause.match(/\bheader\.d=([a-z0-9.-]+)/i);
      const iMatch = clause.match(/\bheader\.i=([^\s;]+)/i);
      const extracted = dMatch?.[1]?.toLowerCase()
        ?? (iMatch?.[1] ? extractDomainFromHeaderI(iMatch[1]) : null);
      if (extracted) dkimDomain = extracted;
    } else if (/^dmarc=/i.test(clause)) {
      const m = clause.match(/^dmarc=(pass|fail|none|temperror|permerror)\b/i);
      if (m) dmarc = parseVerdict(m[1]);
      const hf = clause.match(/\bheader\.from=([a-z0-9.-]+)/i);
      if (hf?.[1]) dmarcHeaderFrom = hf[1].toLowerCase();
    }
  }

  const dkimAligned = dkim === 'pass' && domainsAligned(headerFromDomain, dkimDomain);
  const spfAligned = spf === 'pass' && domainsAligned(headerFromDomain, spfDomain);
  const dmarcFromMismatch = dmarc === 'pass' && dmarcHeaderFrom !== null && !domainsAligned(headerFromDomain, dmarcHeaderFrom);

  const dkimMisaligned = dkim === 'pass' && !dkimAligned;
  const spfMisaligned = spf === 'pass' && !spfAligned;
  const alignmentMismatch = dmarcFromMismatch || (dmarc !== 'pass' && (dkimMisaligned || spfMisaligned));

  return {
    spf,
    dkim,
    dmarc,
    authserv_id: authservId,
    authserv_trusted: true,
    header_from_domain: headerFromDomain,
    dkim_domain: dkimDomain,
    spf_domain: spfDomain,
    alignment_mismatch: alignmentMismatch,
  };
}

/**
 * Checks whether a display name impersonates a brand or email address that contradicts the
 * actual sender domain (CR #26: does NOT equate an absent trust-list entry with impersonation).
 */
function hasDisplayNameIdentityMismatch(
  decodedDisplayName: string,
  senderDomain: string,
  trusted: boolean,
): boolean {
  if (!decodedDisplayName) return false;
  const lowerDisplay = decodedDisplayName.toLowerCase();
  const lowerDomain = senderDomain.toLowerCase();

  // 1. Embedded email in display name whose domain does not align with the actual From domain.
  const embeddedEmails = lowerDisplay.match(/[a-z0-9._%+-]+@([a-z0-9.-]+\.[a-z]{2,})/g) ?? [];
  for (const em of embeddedEmails) {
    const at = em.lastIndexOf('@');
    const embeddedDomain = em.slice(at + 1);
    if (!domainsAligned(lowerDomain, embeddedDomain)) {
      return true;
    }
  }

  // 2. Display name claims a specific named institution/brand that does not match the exact
  //    organizational-domain SLD (CWE-290: blocks lookalikes like coastalbank-login.example.test
  //    while allowing exact organizational SLDs such as hdfcbank.com or coastalbank.example.test).
  if (!trusted) {
    const orgDomain = organizationalDomain(lowerDomain);
    const sld = orgDomain ? (orgDomain.split('.')[0] ?? '') : '';
    for (const brand of SPECIFIC_BRAND_TOKENS) {
      const sldMatchesBrand = sld === brand || sld === `${brand}bank`;
      if (new RegExp(`\\b${brand}\\b`, 'i').test(lowerDisplay) && !sldMatchesBrand) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Evaluates a single `[Gmail]/Spam` message for spoof risk and rescue eligibility.
 */
export function evaluateSpamCandidate(
  msg: RawSpamHeaderMessage,
  opts: { trustedSenders?: readonly string[]; trustedAuthServIds?: readonly string[] } = {},
): SpamRescueCandidate {
  // CR #27: Decode RFC 2047 encoded display names BEFORE impersonation checks while keeping raw addr-spec.
  const parsedFrom = parseSenderHeader(msg.from);
  const { email, domain, malformed } = parsedFrom;
  const decodedDisplayName = decodeRfc2047(parsedFrom.displayName);
  const decodedSubject = decodeRfc2047(msg.subject);

  const { safe_snippet, blocked_remote_urls_count } = stripRemoteImagesAndPixels(msg.raw_snippet ?? '');
  const auth = parseAuthenticationResults({
    from: msg.from,
    ...(msg.authentication_results !== undefined ? { authentication_results: msg.authentication_results } : {}),
    ...(msg.received_spf !== undefined ? { received_spf: msg.received_spf } : {}),
    ...(msg.dkim_signature !== undefined ? { dkim_signature: msg.dkim_signature } : {}),
    ...(opts.trustedAuthServIds ? { trustedAuthServIds: opts.trustedAuthServIds } : {}),
  });

  const trusted = !malformed && !msg.multiple_from_headers && isTrustedSender(msg.from, opts.trustedSenders);

  const claimsHighRiskBrand =
    HIGH_RISK_BANK_CLAIM_RE.test(decodedDisplayName)
    || HIGH_RISK_BANK_CLAIM_RE.test(decodedSubject)
    || trusted;

  const spfAlignedPass = auth.spf === 'pass' && domainsAligned(domain, auth.spf_domain);
  const dkimAlignedPass = auth.dkim === 'pass' && domainsAligned(domain, auth.dkim_domain);
  const dmarcVerifiedPass =
    auth.authserv_trusted
    && auth.dmarc === 'pass'
    && !auth.alignment_mismatch
    && (spfAlignedPass || dkimAlignedPass);

  const verifiedAuth =
    auth.authserv_trusted
    && !auth.alignment_mismatch
    && (dmarcVerifiedPass || (spfAlignedPass && dkimAlignedPass));

  const authFailed =
    auth.dmarc === 'fail'
    || auth.dkim === 'fail'
    || ((auth.spf === 'fail' || auth.spf === 'softfail') && !dkimAlignedPass)
    || auth.alignment_mismatch;

  const displayNameImpersonation = hasDisplayNameIdentityMismatch(decodedDisplayName, domain, trusted);
  const highRiskUnauthenticated = claimsHighRiskBrand && !verifiedAuth;

  let spoofStatus: SpoofStatus;
  let spoofReason: string | null = null;

  if (
    malformed
    || msg.multiple_from_headers
    || authFailed
    || displayNameImpersonation
    || highRiskUnauthenticated
  ) {
    spoofStatus = 'spoofed';
    const reasons: string[] = [];
    if (msg.multiple_from_headers) reasons.push('multiple From headers detected');
    if (malformed) reasons.push('malformed From header');
    if (!auth.authserv_trusted && msg.authentication_results) reasons.push('untrusted Authentication-Results receiver');
    if (auth.dmarc === 'fail') reasons.push('DMARC failed');
    if (auth.dkim === 'fail') reasons.push('DKIM failed');
    if (auth.spf === 'fail' || auth.spf === 'softfail') reasons.push(`SPF ${auth.spf}`);
    if (auth.alignment_mismatch) reasons.push('sender domain alignment mismatch');
    if (displayNameImpersonation) reasons.push('display name impersonates a trusted institution or email');
    if (reasons.length === 0 && highRiskUnauthenticated) {
      reasons.push('missing trusted SPF/DKIM/DMARC verification for a bank/trusted sender');
    }
    spoofReason = `Spoofed sender blocked (${reasons.join('; ')}). Do not rescue.`;
  } else if (verifiedAuth) {
    spoofStatus = 'verified';
  } else {
    spoofStatus = 'unverified';
  }

  const anchors = detectTransactionalAnchors({
    subject: decodedSubject,
    body_text: safe_snippet,
  });

  const rescueBlocked = spoofStatus === 'spoofed';
  const rescueRecommended =
    !rescueBlocked
    && spoofStatus === 'verified'
    && (trusted || anchors.length > 0);

  const rescueReason = rescueBlocked
    ? (spoofReason ?? 'Blocked due to authentication failure.')
    : rescueRecommended
      ? (trusted
        ? `Authenticated mail (SPF/DKIM/DMARC verified) from trusted sender ${domain}.`
        : `Authenticated mail containing transactional reference (${anchors.map((a) => a.label).join(', ')}).`)
      : 'No trusted or transactional rescue signal found.';

  return {
    id: msg.gmail_id ?? `spam-uid-${msg.uid}`,
    uid: msg.uid,
    gmail_id: msg.gmail_id,
    sender: email || msg.from,
    sender_domain: domain,
    subject: decodedSubject,
    received_at: msg.received_at,
    safe_snippet,
    remote_images_blocked: blocked_remote_urls_count,
    auth,
    spoof_status: spoofStatus,
    spoof_reason: spoofReason,
    rescue_recommended: rescueRecommended,
    rescue_blocked: rescueBlocked,
    rescue_reason: rescueReason,
    proposal_id: null,
    action_hash: null,
    dismissed: false,
  };
}

/**
 * Extracts raw RFC-2822 headers + decoded MIME text body from an IMAP message Buffer without
 * loading any external resources. Preserves multiple `Authentication-Results` headers in
 * top-down order, flags multiple `From:` headers, decodes RFC 2047 subjects, and decodes
 * MIME multipart / Base64 / Quoted-Printable text parts (CR #27, CR #28, Qodo #16).
 */
export function parseRawMimeHeadersAndText(rawSource: Buffer | string): {
  from: string;
  multiple_from_headers: boolean;
  subject: string;
  date: string;
  authentication_results: string[];
  received_spf: string | null;
  dkim_signature: string | null;
  body_text: string;
} {
  const raw = Buffer.isBuffer(rawSource) ? rawSource.toString('utf8') : rawSource;
  const splitIdx = raw.search(/\r?\n\r?\n/);
  const headerBlock = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const bodyBlock = splitIdx >= 0 ? raw.slice(splitIdx).replace(/^\r?\n\r?\n/, '') : '';

  // Unfold folded RFC-2822 header lines (CRLF + LWSP).
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers = new Map<string, string[]>();
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    const list = headers.get(key) ?? [];
    list.push(val);
    headers.set(key, list);
  }

  const fromList = headers.get('from') ?? [];
  const first = (name: string): string | null => headers.get(name)?.[0] ?? null;
  const contentType = first('content-type');
  const transferEncoding = first('content-transfer-encoding');
  const decodedBody = extractDecodedMimeText(bodyBlock, contentType, transferEncoding);

  return {
    from: fromList[0] ?? '',
    multiple_from_headers: fromList.length > 1,
    subject: decodeRfc2047(first('subject') ?? '(No subject)'),
    date: first('date') ?? new Date().toISOString(),
    authentication_results: headers.get('authentication-results') ?? [],
    received_spf: first('received-spf'),
    dkim_signature: first('dkim-signature'),
    body_text: decodedBody.slice(0, 4000),
  };
}

/**
 * Performs a strictly read-only IMAP `EXAMINE` scan of the account's Spam/Junk folder
 * (resolved via `\Junk` special-use or fallback `[Gmail]/Spam`, Qodo #11).
 * Uses bounded UID search (`uidsSince` / `uidsFrom`) instead of full-folder `observe()` (Qodo #08),
 * never marks messages read, never loads remote images/pixels, and never auto-unspams.
 */
export async function scanSpamFolderReadOnly(
  client: Pick<MailClient, 'openReadOnly' | 'resolveSpamFolder'>,
  opts: {
    trustedSenders?: readonly string[];
    trustedAuthServIds?: readonly string[];
    maxMessages?: number;
    lookbackDays?: number;
    now?: Date;
  } = {},
): Promise<SpamRescueScanResult> {
  const maxMessages = opts.maxMessages ?? 50;
  const lookbackDays = opts.lookbackDays ?? 30;
  const now = opts.now ?? new Date();
  const scannedAt = now.toISOString();
  const spamFolder = client.resolveSpamFolder
    ? await client.resolveSpamFolder()
    : SPAM_FOLDER_PATH;

  const folder = await client.openReadOnly(spamFolder);
  const candidates: SpamRescueCandidate[] = [];
  let totalBlockedImages = 0;
  let totalInspected = 0;

  try {
    // Qodo #08: Bound UID retrieval via IMAP SEARCH before fetching, avoiding full-folder observe().
    const sinceDate = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
    let recentUids = await folder.uidsSince(sinceDate);
    if (recentUids.length === 0 && folder.state.uidNext > 1) {
      const floorUid = Math.max(1, folder.state.uidNext - maxMessages);
      recentUids = await folder.uidsFrom(floorUid);
    }
    const uids = [...new Set(recentUids)]
      .sort((a, b) => b - a)
      .slice(0, maxMessages);

    if (uids.length > 0) {
      for await (const fetched of folder.fetch(uids)) {
        totalInspected += 1;
        const parsed = parseRawMimeHeadersAndText(fetched.source);
        const evaluated = evaluateSpamCandidate(
          {
            uid: fetched.uid,
            gmail_id: fetched.gmailId,
            from: parsed.from,
            multiple_from_headers: parsed.multiple_from_headers,
            subject: parsed.subject,
            received_at: Number.isFinite(Date.parse(parsed.date))
              ? new Date(parsed.date).toISOString()
              : scannedAt,
            authentication_results: parsed.authentication_results,
            received_spf: parsed.received_spf,
            dkim_signature: parsed.dkim_signature,
            raw_snippet: parsed.body_text,
          },
          {
            ...(opts.trustedSenders ? { trustedSenders: opts.trustedSenders } : {}),
            ...(opts.trustedAuthServIds ? { trustedAuthServIds: opts.trustedAuthServIds } : {}),
          },
        );
        totalBlockedImages += evaluated.remote_images_blocked;
        if (evaluated.rescue_recommended || evaluated.spoof_status === 'spoofed') {
          candidates.push(evaluated);
        }
      }
    }
  } finally {
    await folder.close();
  }

  return {
    scanned_at: scannedAt,
    folder: spamFolder,
    read_only_examine: true,
    remote_images_blocked: totalBlockedImages,
    total_inspected: totalInspected,
    rescue_count: candidates.filter((c) => c.rescue_recommended).length,
    spoofed_count: candidates.filter((c) => c.spoof_status === 'spoofed').length,
    candidates,
  };
}

/**
 * Creates a PENDING §11 `mail.unspam` action proposal in canonical `action_proposals` + `audit_events`.
 * - Requires a server-verified candidate (`spoof_status === 'verified' && rescue_recommended && !rescue_blocked`).
 * - Reuses an existing live pending proposal with the same `action_hash` to prevent duplicates (Qodo #15).
 * - Includes sanitized `sender` and `subject_preview` in `params` so Approvals displays the exact target email (CR #34).
 */
export async function createUnspamProposalInDb(
  sql: Sql,
  tenantId: string,
  candidate: SpamRescueCandidate,
  actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'owner' },
  opts: { now?: Date; ttlMs?: number } = {},
): Promise<UnspamProposalResult> {
  if (
    !candidate
    || typeof candidate !== 'object'
    || !candidate.auth
    || typeof candidate.auth !== 'object'
    || candidate.spoof_status !== 'verified'
    || candidate.rescue_blocked
    || !candidate.rescue_recommended
  ) {
    throw new SpoofedSenderBlockedError(
      candidate?.spoof_reason
        ?? 'Only verified, rescue-recommended Spam Watchdog candidates may be proposed for rescue',
    );
  }

  const gmailId = (candidate.gmail_id ?? candidate.id ?? '').trim();
  if (!gmailId) {
    throw new ApiError(422, 'invalid_params', 'Candidate is missing a Gmail message id');
  }

  const cleanedSubject = (candidate.subject ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 120);
  const safeSubject = cleanedSubject || '(No subject)';
  const safeSender = (candidate.sender || candidate.sender_domain)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 120);

  const params: { [key: string]: Json } = {
    gmail_id: gmailId,
    uid: candidate.uid,
    sender: safeSender,
    sender_domain: candidate.sender_domain,
    subject_preview: safeSubject,
    target_folder: 'INBOX',
    auth_spf: candidate.auth.spf,
    auth_dkim: candidate.auth.dkim,
    auth_dmarc: candidate.auth.dmarc,
  };
  const actionHashHex = sha256Canonical({ action_type: 'mail.unspam', params });
  const now = opts.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (opts.ttlMs ?? UNSPAM_PROPOSAL_TTL_MS));
  const rationale = `Spam Rescue Watchdog: move verified mail "${safeSubject}" from ${safeSender} out of Spam to Inbox`;

  return withTenant(sql, tenantId, async (tx) => {
    // Qodo #15: Reuse existing live pending proposal with identical action_hash if present.
    const [existing] = await tx<{
      id: string;
      action_hash: string;
      rationale: string;
      expires_at: Date | string;
      created_at: Date | string;
      params: Record<string, unknown>;
    }[]>`
      SELECT id, action_hash, rationale, expires_at, created_at, params
        FROM action_proposals
       WHERE action_type = 'mail.unspam'
         AND action_hash = ${actionHashHex}
         AND state = 'pending'
         AND expires_at > now()
       LIMIT 1`;

    if (existing) {
      return {
        id: existing.id,
        action_type: 'mail.unspam',
        action_hash: existing.action_hash,
        state: 'pending',
        rationale: existing.rationale,
        expires_at: existing.expires_at instanceof Date ? existing.expires_at.toISOString() : String(existing.expires_at),
        created_at: existing.created_at instanceof Date ? existing.created_at.toISOString() : String(existing.created_at),
        decided_at: null,
        params: existing.params,
      };
    }

    const id = uuidv7();
    await tx`
      INSERT INTO action_proposals (
        id, tenant_id, action_type, params, action_hash, state, origin,
        on_behalf_of, rationale, expires_at, about_record_id, created_at
      ) VALUES (
        ${id}, ${tenantId}, 'mail.unspam',
        ${JSON.stringify(params)}::text::jsonb,
        ${actionHashHex}, 'pending', 'rule',
        null, ${rationale}, ${expiresAt.toISOString()},
        null, ${now.toISOString()}
      )`;

    await appendAuditEvent(tx, tenantId, {
      actorId: actor.kind === 'system' ? null : (actor.id ?? tenantId),
      actorKind: actor.kind,
      action: 'mail.unspam_proposed',
      outcome: 'committed',
      contentHash: actionHashHex,
      detail: {
        action_proposal_id: id,
        sender_domain: candidate.sender_domain,
        spoof_status: candidate.spoof_status,
      },
    });

    return {
      id,
      action_type: 'mail.unspam',
      action_hash: actionHashHex,
      state: 'pending',
      rationale,
      expires_at: expiresAt.toISOString(),
      created_at: now.toISOString(),
      decided_at: null,
      params,
    };
  });
}

type ApproveTxResult =
  | { ok: true; proposal: UnspamProposalResult }
  | { ok: false; status: 404 | 409 | 422 | 423; code: ApiErrorCode; message: string };

/**
 * Approves a pending §11 `mail.unspam` action proposal after verifying UUID format, kill switch,
 * pending state, expiry, and exact `shown_action_hash` match.
 * - Locks `audit_heads FOR UPDATE` BEFORE `action_proposals FOR UPDATE` (canonical lock order).
 * - Commits refusal/expiry audit events and `state = 'expired', decided_at = now()` BEFORE
 *   throwing `ApiError`, so refusals are never rolled back.
 */
export async function approveUnspamProposalInDb(
  sql: Sql,
  tenantId: string,
  proposalId: string,
  shownActionHash: string,
  actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'owner' },
): Promise<UnspamProposalResult> {
  if (!UUID_RE.test(proposalId)) {
    throw new ApiError(404, 'not_found', 'No such Spam Rescue proposal');
  }
  const auditActorId = actor.kind === 'system' ? null : (actor.id ?? tenantId);

  const outcome = await withTenant<ApproveTxResult>(sql, tenantId, async (tx) => {
    // Canonical lock order: audit_heads -> action_proposals (matches ServerApi.ts & runner.ts).
    await tx`SELECT 1 FROM audit_heads WHERE tenant_id = ${tenantId} FOR UPDATE`;

    const [row] = await tx<{
      id: string;
      action_type: string;
      params: Record<string, unknown>;
      action_hash: string;
      state: string;
      rationale: string;
      expires_at: Date | string;
      created_at: Date | string;
    }[]>`
      SELECT id, action_type, params, action_hash, state, rationale, expires_at, created_at
        FROM action_proposals
       WHERE id = ${proposalId}
         AND action_type = 'mail.unspam'
       FOR UPDATE`;

    if (!row) {
      return { ok: false, status: 404, code: 'not_found', message: 'No such Spam Rescue proposal' };
    }

    const [ks] = await tx<{ is_on: boolean }[]>`
      SELECT is_on FROM kill_switches WHERE tenant_id = ${tenantId}`;
    if (ks?.is_on) {
      await appendAuditEvent(tx, tenantId, {
        actorId: auditActorId,
        actorKind: actor.kind,
        action: 'mail.unspam',
        outcome: 'refused',
        reason: 'kill_switch',
        detail: { action_proposal_id: proposalId },
      });
      return { ok: false, status: 423, code: 'kill_switch', message: 'The kill switch is on' };
    }

    if (row.state !== 'pending') {
      await appendAuditEvent(tx, tenantId, {
        actorId: auditActorId,
        actorKind: actor.kind,
        action: 'mail.unspam',
        outcome: 'conflicted',
        reason: 'proposal_not_pending',
        detail: { action_proposal_id: proposalId },
      });
      return {
        ok: false,
        status: 409,
        code: 'proposal_not_pending',
        message: 'This Spam Rescue proposal was already decided',
      };
    }

    const expiresMs = row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(String(row.expires_at));
    if (expiresMs <= Date.now()) {
      const expiredAt = new Date().toISOString();
      await tx`
        UPDATE action_proposals
           SET state = 'expired', decided_at = ${expiredAt}
         WHERE id = ${proposalId}`;
      await appendAuditEvent(tx, tenantId, {
        actorId: auditActorId,
        actorKind: actor.kind,
        action: 'mail.unspam',
        outcome: 'expired',
        reason: 'proposal_expired',
        detail: { action_proposal_id: proposalId },
      });
      return {
        ok: false,
        status: 409,
        code: 'proposal_expired',
        message: 'This Spam Rescue proposal has expired',
      };
    }

    if (shownActionHash !== row.action_hash) {
      await appendAuditEvent(tx, tenantId, {
        actorId: auditActorId,
        actorKind: actor.kind,
        action: 'mail.unspam',
        outcome: 'refused',
        reason: 'hash_mismatch',
        detail: { action_proposal_id: proposalId },
      });
      return {
        ok: false,
        status: 422,
        code: 'hash_mismatch',
        message: 'The shown action hash does not match the proposal',
      };
    }

    const decidedAt = new Date().toISOString();
    await tx`
      UPDATE action_proposals
         SET state = 'approved', decided_at = ${decidedAt}
       WHERE id = ${proposalId}`;

    await appendAuditEvent(tx, tenantId, {
      actorId: auditActorId,
      actorKind: actor.kind,
      action: 'mail.unspam',
      outcome: 'committed',
      contentHash: row.action_hash,
      detail: { action_proposal_id: proposalId },
    });

    return {
      ok: true,
      proposal: {
        id: row.id,
        action_type: 'mail.unspam',
        action_hash: row.action_hash,
        state: 'approved',
        rationale: row.rationale,
        expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
        created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        decided_at: decidedAt,
        params: row.params,
      },
    };
  });

  if (!outcome.ok) {
    throw new ApiError(outcome.status, outcome.code, outcome.message);
  }
  return outcome.proposal;
}

/**
 * Bounded, disposable server-side cache of the latest read-only `[Gmail]/Spam` scan (V2-25).
 * Tracks a monotonic `generation` counter (CR #29) so an in-flight scan started before
 * `clear()` (logout, 401, device revocation, shutdown) NEVER repopulates the cache.
 */
export class SpamRescueScanCache {
  private latest: SpamRescueScanResult | null = null;
  private expiresAtMs = 0;
  private generation = 0;
  private readonly ttlMs: number;
  private readonly dismissedIds = new Set<string>();

  constructor(ttlMs = SPAM_SCAN_MAX_INTERVAL_MS) {
    this.ttlMs = ttlMs;
  }

  captureGeneration(): number {
    return this.generation;
  }

  store(scan: SpamRescueScanResult, nowMs = Date.now()): SpamRescueScanResult {
    this.latest = {
      ...scan,
      candidates: scan.candidates.map((c) => ({
        ...c,
        dismissed: this.dismissedIds.has(c.id),
      })),
    };
    this.expiresAtMs = nowMs + this.ttlMs;
    return this.latest;
  }

  /**
   * Stores scan results ONLY if no `clear()` occurred since `capturedGeneration` (CR #29).
   * Returns the stored scan, or `null` if discarded as stale.
   */
  storeIfGeneration(
    scan: SpamRescueScanResult,
    capturedGeneration: number,
    nowMs = Date.now(),
  ): SpamRescueScanResult | null {
    if (capturedGeneration !== this.generation) {
      return null;
    }
    return this.store(scan, nowMs);
  }

  getLatest(nowMs = Date.now()): SpamRescueScanResult | null {
    if (!this.latest || nowMs >= this.expiresAtMs) {
      this.latest = null;
      this.expiresAtMs = 0;
      this.dismissedIds.clear();
      return null;
    }
    return this.latest;
  }

  findCandidate(candidateId: string, nowMs = Date.now()): SpamRescueCandidate | null {
    const scan = this.getLatest(nowMs);
    if (!scan) return null;
    return scan.candidates.find((c) => c.id === candidateId || c.gmail_id === candidateId) ?? null;
  }

  markProposed(candidateId: string, proposalId: string, actionHash: string): void {
    if (!this.latest) return;
    this.latest = {
      ...this.latest,
      candidates: this.latest.candidates.map((c) =>
        c.id === candidateId || c.gmail_id === candidateId
          ? { ...c, proposal_id: proposalId, action_hash: actionHash }
          : c,
      ),
    };
  }

  dismiss(candidateId: string, nowMs = Date.now()): void {
    if (!this.getLatest(nowMs)) return;
    this.dismissedIds.add(candidateId);
    if (!this.latest) return;
    this.latest = {
      ...this.latest,
      candidates: this.latest.candidates.map((c) =>
        c.id === candidateId || c.gmail_id === candidateId ? { ...c, dismissed: true } : c,
      ),
    };
  }

  clear(): void {
    this.generation += 1;
    this.latest = null;
    this.expiresAtMs = 0;
    this.dismissedIds.clear();
  }
}
