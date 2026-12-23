// V2-31: Read-Only [Gmail]/Spam Rescue Watchdog.
// - Scans [Gmail]/Spam strictly read-only via MailClient.openReadOnly (IMAP EXAMINE).
// - Never loads remote tracking images/pixels (strips all <img>, external URLs, CSS url/@import).
// - Validates RFC-5322 From: headers (strips quoted display names, rejects multiple From headers
//   or multiple addr-specs) and Authentication-Results authserv-id against a trusted receiver
//   allowlist (default `mx.google.com`).
// - Parses SPF/DKIM/DMARC (including Gmail's `header.i=@domain` and `dmarc=temperror|permerror`),
//   failing CLOSED on missing or unaligned domains.
// - Flags spoofed bank/financial/trusted emails red and NEVER recommends or proposes rescue.
// - Builds owner-approved `mail.unspam` §11 action proposals (exact-byte action_hash binding,
//   kill-switch check, expiry check, canonical lock order, persisted refusal audit_events).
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
  folder: typeof SPAM_FOLDER_PATH;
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

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const STYLE_URL_RE = /url\(\s*['"]?\s*https?:\/\/[^)'"\s]+['"]?\s*\)/gi;
const CSS_IMPORT_RE = /@import\s+(?:url\()?['"]?https?:\/\/[^;)'"\s]+['"]?\)?;?/gi;
const EXTERNAL_SRC_ATTR_RE = /\b(?:src|background|poster|href)\s*=\s*['"]?\s*https?:\/\/[^'"\s>]+['"]?/gi;
const HTML_TAG_RE = /<[^>]+>/g;
const TRACKING_PIXEL_URL_RE = /https?:\/\/[^\s"'<>]+(?:pixel|track|open|beacon|1x1|spacer)[^\s"'<>]*/gi;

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
 * Strict domain alignment check (fails CLOSED on null/empty, bare TLDs, or public suffixes).
 */
export function domainsAligned(fromDomain: string, authDomain: string | null): boolean {
  if (!fromDomain || !authDomain) return false;
  const a = fromDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const b = authDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!isOrganizationalDomain(a) || !isOrganizationalDomain(b)) return false;
  if (a === b) return true;
  if (a.endsWith(`.${b}`)) return true;
  if (b.endsWith(`.${a}`)) return true;
  return false;
}

function extractAuthServId(header: string): string | null {
  const firstPart = header.split(';', 1)[0]?.trim() ?? '';
  // Strip RFC-5322 comments like "(...)" and version digits
  const cleaned = firstPart.replace(/\([^)]*\)/g, '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return cleaned || null;
}

function extractDomainFromHeaderI(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^["']|["']$/g, '');
  const at = trimmed.lastIndexOf('@');
  const dom = at >= 0 ? trimmed.slice(at + 1) : trimmed;
  return dom || null;
}

/**
 * Parses SPF, DKIM, and DMARC verdicts from trusted `Authentication-Results` headers
 * (filtering by `trustedAuthServIds`, default `['mx.google.com']`), supporting Gmail's
 * `header.i=@domain` alongside `header.d=`, and failing CLOSED on missing/unaligned domains.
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

  // Select the first (topmost, added by our receiving MTA) Authentication-Results header
  // whose authserv-id is in the trusted receiver allowlist.
  let chosenHeader = '';
  let authservId: string | null = null;
  let authservTrusted = false;

  for (const h of rawHeaders) {
    const id = extractAuthServId(h);
    if (id && allowlist.has(id)) {
      chosenHeader = h;
      authservId = id;
      authservTrusted = true;
      break;
    }
    if (authservId === null) {
      authservId = id;
    }
  }

  // If no trusted Authentication-Results header exists, fail closed to 'none' verdicts.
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

  const spfMatch = chosenHeader.match(/\bspf=(pass|fail|softfail|neutral|none|temperror|permerror)\b/i);
  const dkimMatch = chosenHeader.match(/\bdkim=(pass|fail|none|temperror|permerror)\b/i);
  const dmarcMatch = chosenHeader.match(/\bdmarc=(pass|fail|none|temperror|permerror)\b/i);

  const dkimDMatch = chosenHeader.match(/\bheader\.d=([a-z0-9.-]+)/i);
  const dkimIMatch = chosenHeader.match(/\bheader\.i=([^\s;]+)/i);
  const spfDomainMatch = chosenHeader.match(/\bsmtp\.mailfrom=[^;\s]*@([a-z0-9.-]+)/i)
    ?? chosenHeader.match(/\bsmtp\.mailfrom=([a-z0-9.-]+)/i);
  const dmarcHeaderFromMatch = chosenHeader.match(/\bheader\.from=([a-z0-9.-]+)/i);

  const spf = parseVerdict(spfMatch?.[1]);
  const dkim = parseVerdict(dkimMatch?.[1]);
  const dmarc = parseVerdict(dmarcMatch?.[1]);

  const dkimDomain = dkimDMatch?.[1]?.toLowerCase()
    ?? (dkimIMatch?.[1] ? extractDomainFromHeaderI(dkimIMatch[1]) : null);
  const spfDomain = spfDomainMatch?.[1]?.toLowerCase() ?? null;
  const dmarcHeaderFrom = dmarcHeaderFromMatch?.[1]?.toLowerCase() ?? null;

  // Fail CLOSED on domain alignment:
  // - If dkim=pass, dkimDomain MUST be present and aligned with headerFromDomain.
  // - If spf=pass, spfDomain MUST be present and aligned with headerFromDomain.
  // - If dmarc=pass and header.from is reported, it MUST align with headerFromDomain.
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
 * Evaluates a single `[Gmail]/Spam` message for spoof risk and rescue eligibility.
 */
export function evaluateSpamCandidate(
  msg: RawSpamHeaderMessage,
  opts: { trustedSenders?: readonly string[]; trustedAuthServIds?: readonly string[] } = {},
): SpamRescueCandidate {
  const parsedFrom = parseSenderHeader(msg.from);
  const { email, domain, displayName, malformed } = parsedFrom;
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
    HIGH_RISK_BANK_CLAIM_RE.test(displayName)
    || HIGH_RISK_BANK_CLAIM_RE.test(msg.subject)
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

  // Catch display-name impersonation, including `"CoastalBank <alerts@coastalbank.example.test>" <phish@evil.example.test>`
  const displayNameHasEmbeddedEmail = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(displayName);
  const displayNameImpersonation =
    (HIGH_RISK_BANK_CLAIM_RE.test(displayName) || displayNameHasEmbeddedEmail)
    && !trusted;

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
    subject: msg.subject,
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
    subject: msg.subject,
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
 * Extracts raw RFC-2822 headers + body text from an IMAP message Buffer without loading any
 * external resources. Preserves multiple `Authentication-Results` headers in top-down order
 * and flags multiple `From:` headers.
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
  const bodyBlock = splitIdx >= 0 ? raw.slice(splitIdx).trim() : '';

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

  return {
    from: fromList[0] ?? '',
    multiple_from_headers: fromList.length > 1,
    subject: first('subject') ?? '(No subject)',
    date: first('date') ?? new Date().toISOString(),
    authentication_results: headers.get('authentication-results') ?? [],
    received_spf: first('received-spf'),
    dkim_signature: first('dkim-signature'),
    body_text: bodyBlock.slice(0, 4000),
  };
}

/**
 * Performs a strictly read-only IMAP `EXAMINE` scan of `[Gmail]/Spam` via `MailClient.openReadOnly`.
 * Never marks messages read, never loads remote images/pixels, and never auto-unspams.
 */
export async function scanSpamFolderReadOnly(
  client: Pick<MailClient, 'openReadOnly'>,
  opts: {
    trustedSenders?: readonly string[];
    trustedAuthServIds?: readonly string[];
    maxMessages?: number;
    now?: Date;
  } = {},
): Promise<SpamRescueScanResult> {
  const maxMessages = opts.maxMessages ?? 50;
  const scannedAt = (opts.now ?? new Date()).toISOString();
  const folder = await client.openReadOnly(SPAM_FOLDER_PATH);
  const candidates: SpamRescueCandidate[] = [];
  let totalBlockedImages = 0;
  let totalInspected = 0;

  try {
    const observed = await folder.observe();
    const uids = observed
      .map((m) => m.uid)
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
    folder: SPAM_FOLDER_PATH,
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
 * Requires a server-verified candidate (`spoof_status === 'verified' && rescue_recommended && !rescue_blocked`
 * with valid `auth`); refuses spoofed, unverified, or malformed candidates with 422.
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

  const params: { [key: string]: Json } = {
    gmail_id: gmailId,
    uid: candidate.uid,
    sender_domain: candidate.sender_domain,
    target_folder: 'INBOX',
    auth_spf: candidate.auth.spf,
    auth_dkim: candidate.auth.dkim,
    auth_dmarc: candidate.auth.dmarc,
  };
  const actionHashHex = sha256Canonical({ action_type: 'mail.unspam', params });
  const id = uuidv7();
  const now = opts.now ?? new Date();
  const expiresAt = new Date(now.getTime() + (opts.ttlMs ?? UNSPAM_PROPOSAL_TTL_MS));
  const rationale = `Spam Rescue Watchdog: move verified mail from ${candidate.sender_domain} out of [Gmail]/Spam to Inbox`;

  return withTenant(sql, tenantId, async (tx) => {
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
 * Ensures `/guards/spam-rescue/propose-unspam` NEVER trusts client-supplied `spoof_status`
 * or `rescue_recommended` flags: it looks up the server-evaluated candidate by `id`.
 */
export class SpamRescueScanCache {
  private latest: SpamRescueScanResult | null = null;
  private expiresAtMs = 0;
  private readonly ttlMs: number;
  private readonly dismissedIds = new Set<string>();

  constructor(ttlMs = SPAM_SCAN_MAX_INTERVAL_MS) {
    this.ttlMs = ttlMs;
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

  getLatest(nowMs = Date.now()): SpamRescueScanResult | null {
    if (!this.latest || nowMs >= this.expiresAtMs) {
      this.clear();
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
    this.latest = null;
    this.expiresAtMs = 0;
    this.dismissedIds.clear();
  }
}
