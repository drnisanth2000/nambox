// V2-31: Read-Only [Gmail]/Spam Rescue Watchdog.
// - Scans [Gmail]/Spam strictly read-only via MailClient.openReadOnly (IMAP EXAMINE).
// - Never loads remote tracking images/pixels (strips all <img>, external URLs, CSS url/@import).
// - Parses SPF/DKIM/DMARC Authentication-Results headers; flags spoofed bank/financial/trusted
//   emails red and NEVER recommends or proposes rescue for spoofed messages.
// - Builds owner-approved `mail.unspam` §11 action proposals (exact-byte action_hash binding,
//   kill-switch check, expiry check, audit_events). Never auto-unspams without approval.
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { appendAuditEvent, type ActorKind } from '../db/audit.js';
import { type Json, sha256Canonical, uuidv7 } from '../db/canonical.js';
import { withTenant } from '../db/tenant.js';
import type { MailClient } from '../mail/in/client.js';
import { detectTransactionalAnchors, isTrustedSender } from './mixedSender.js';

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

export type AuthVerdict = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror';
export type SpoofStatus = 'verified' | 'unverified' | 'spoofed';

export interface EmailAuthSummary {
  spf: AuthVerdict;
  dkim: AuthVerdict;
  dmarc: AuthVerdict;
  header_from_domain: string;
  dkim_domain: string | null;
  spf_domain: string | null;
  alignment_mismatch: boolean;
}

export interface RawSpamHeaderMessage {
  uid: number;
  gmail_id: string | null;
  from: string;
  subject: string;
  received_at: string;
  authentication_results?: string | null;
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

function extractAddressAndDomain(raw: string): { email: string; domain: string; displayName: string } {
  const angle = raw.match(/^(.*?)<([^<>]+)>/);
  const displayName = (angle ? angle[1]! : '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
  const email = (angle ? angle[2]! : raw).trim().toLowerCase();
  const at = email.lastIndexOf('@');
  const domain = at >= 0 ? email.slice(at + 1).trim() : email;
  return { email, domain, displayName };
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

function domainsAligned(fromDomain: string, authDomain: string | null): boolean {
  if (!fromDomain || !authDomain) return true;
  const a = fromDomain.toLowerCase();
  const b = authDomain.toLowerCase();
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * Parses SPF, DKIM, and DMARC verdicts from `Authentication-Results` (plus `Received-SPF` /
 * `DKIM-Signature` fallbacks) and checks domain alignment against the `From:` header domain.
 */
export function parseAuthenticationResults(input: {
  from: string;
  authentication_results?: string | null;
  received_spf?: string | null;
  dkim_signature?: string | null;
}): EmailAuthSummary {
  const { domain: headerFromDomain } = extractAddressAndDomain(input.from);
  const authHeader = input.authentication_results ?? '';

  const spfMatch = authHeader.match(/\bspf=(pass|fail|softfail|neutral|none|temperror|permerror)\b/i)
    ?? (input.received_spf ?? '').match(/^\s*(pass|fail|softfail|neutral|none|temperror|permerror)\b/i);
  const dkimMatch = authHeader.match(/\bdkim=(pass|fail|none|temperror|permerror)\b/i);
  const dmarcMatch = authHeader.match(/\bdmarc=(pass|fail|none)\b/i);

  const dkimDomainMatch = authHeader.match(/\bheader\.d=([a-z0-9.-]+)/i)
    ?? (input.dkim_signature ?? '').match(/\bd=([a-z0-9.-]+)/i);
  const spfDomainMatch = authHeader.match(/\bsmtp\.mailfrom=[^;\s]*@([a-z0-9.-]+)/i)
    ?? authHeader.match(/\bsmtp\.mailfrom=([a-z0-9.-]+)/i);

  const spf = parseVerdict(spfMatch?.[1]);
  const dkim = parseVerdict(dkimMatch?.[1]);
  const dmarc = parseVerdict(dmarcMatch?.[1]);
  const dkimDomain = dkimDomainMatch?.[1]?.toLowerCase() ?? null;
  const spfDomain = spfDomainMatch?.[1]?.toLowerCase() ?? null;

  const dkimMisaligned = dkim === 'pass' && dkimDomain !== null && !domainsAligned(headerFromDomain, dkimDomain);
  const spfMisaligned = spf === 'pass' && spfDomain !== null && !domainsAligned(headerFromDomain, spfDomain);
  const alignmentMismatch = dmarc !== 'pass' && (dkimMisaligned || spfMisaligned);

  return {
    spf,
    dkim,
    dmarc,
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
  opts: { trustedSenders?: readonly string[] } = {},
): SpamRescueCandidate {
  const { email, domain, displayName } = extractAddressAndDomain(msg.from);
  const { safe_snippet, blocked_remote_urls_count } = stripRemoteImagesAndPixels(msg.raw_snippet ?? '');
  const auth = parseAuthenticationResults({
    from: msg.from,
    ...(msg.authentication_results !== undefined ? { authentication_results: msg.authentication_results } : {}),
    ...(msg.received_spf !== undefined ? { received_spf: msg.received_spf } : {}),
    ...(msg.dkim_signature !== undefined ? { dkim_signature: msg.dkim_signature } : {}),
  });

  const claimsHighRiskBrand =
    HIGH_RISK_BANK_CLAIM_RE.test(displayName)
    || HIGH_RISK_BANK_CLAIM_RE.test(msg.subject)
    || isTrustedSender(msg.from, opts.trustedSenders);

  const authFailed =
    auth.dmarc === 'fail'
    || auth.dkim === 'fail'
    || ((auth.spf === 'fail' || auth.spf === 'softfail') && auth.dkim !== 'pass')
    || auth.alignment_mismatch;

  const displayNameImpersonation =
    HIGH_RISK_BANK_CLAIM_RE.test(displayName)
    && !isTrustedSender(msg.from, opts.trustedSenders);

  const highRiskUnauthenticated =
    claimsHighRiskBrand && auth.dmarc !== 'pass' && !(auth.spf === 'pass' && auth.dkim === 'pass');

  let spoofStatus: SpoofStatus;
  let spoofReason: string | null = null;

  if (authFailed || displayNameImpersonation || highRiskUnauthenticated) {
    spoofStatus = 'spoofed';
    const reasons: string[] = [];
    if (auth.dmarc === 'fail') reasons.push('DMARC failed');
    if (auth.dkim === 'fail') reasons.push('DKIM failed');
    if (auth.spf === 'fail' || auth.spf === 'softfail') reasons.push(`SPF ${auth.spf}`);
    if (auth.alignment_mismatch) reasons.push('sender domain alignment mismatch');
    if (displayNameImpersonation) reasons.push('display name impersonates a trusted institution');
    if (reasons.length === 0 && highRiskUnauthenticated) {
      reasons.push('missing SPF/DKIM/DMARC verification for a bank/trusted sender');
    }
    spoofReason = `Spoofed sender blocked (${reasons.join('; ')}). Do not rescue.`;
  } else if (auth.dmarc === 'pass' || (auth.spf === 'pass' && auth.dkim === 'pass')) {
    spoofStatus = 'verified';
  } else {
    spoofStatus = 'unverified';
  }

  const anchors = detectTransactionalAnchors({
    subject: msg.subject,
    body_text: safe_snippet,
  });
  const trusted = isTrustedSender(msg.from, opts.trustedSenders);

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
 * external resources.
 */
export function parseRawMimeHeadersAndText(rawSource: Buffer | string): {
  from: string;
  subject: string;
  date: string;
  authentication_results: string | null;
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

  const first = (name: string): string | null => headers.get(name)?.[0] ?? null;

  return {
    from: first('from') ?? '',
    subject: first('subject') ?? '(No subject)',
    date: first('date') ?? new Date().toISOString(),
    authentication_results: first('authentication-results'),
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
            subject: parsed.subject,
            received_at: Number.isFinite(Date.parse(parsed.date))
              ? new Date(parsed.date).toISOString()
              : scannedAt,
            authentication_results: parsed.authentication_results,
            received_spf: parsed.received_spf,
            dkim_signature: parsed.dkim_signature,
            raw_snippet: parsed.body_text,
          },
          opts.trustedSenders ? { trustedSenders: opts.trustedSenders } : {},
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
 * Refuses with 422 if the candidate is spoofed (spoofed bank/trusted mails may NEVER be proposed for rescue).
 */
export async function createUnspamProposalInDb(
  sql: Sql,
  tenantId: string,
  candidate: SpamRescueCandidate,
  actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'owner' },
): Promise<UnspamProposalResult> {
  if (candidate.spoof_status === 'spoofed' || candidate.rescue_blocked) {
    throw new SpoofedSenderBlockedError(
      candidate.spoof_reason ?? 'Spoofed sender cannot be proposed for Spam Rescue',
    );
  }

  const params: { [key: string]: Json } = {
    gmail_id: candidate.gmail_id ?? candidate.id,
    uid: candidate.uid,
    sender_domain: candidate.sender_domain,
    target_folder: 'INBOX',
    auth_spf: candidate.auth.spf,
    auth_dkim: candidate.auth.dkim,
    auth_dmarc: candidate.auth.dmarc,
  };
  const actionHashHex = sha256Canonical({ action_type: 'mail.unspam', params });
  const id = uuidv7();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + UNSPAM_PROPOSAL_TTL_MS);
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

/**
 * Approves a pending §11 `mail.unspam` action proposal after verifying kill switch, pending state,
 * expiry, and exact `shown_action_hash` match.
 */
export async function approveUnspamProposalInDb(
  sql: Sql,
  tenantId: string,
  proposalId: string,
  shownActionHash: string,
  actor: { id: string | null; kind: ActorKind } = { id: null, kind: 'owner' },
): Promise<UnspamProposalResult> {
  const auditActorId = actor.kind === 'system' ? null : (actor.id ?? tenantId);
  return withTenant(sql, tenantId, async (tx) => {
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
      throw new ApiError(423, 'kill_switch', 'The kill switch is on');
    }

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
      throw new ApiError(404, 'not_found', 'No such Spam Rescue proposal');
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
      throw new ApiError(409, 'proposal_not_pending', 'This Spam Rescue proposal was already decided');
    }
    const expiresMs = row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(String(row.expires_at));
    if (expiresMs <= Date.now()) {
      await tx`UPDATE action_proposals SET state = 'expired' WHERE id = ${proposalId}`;
      await appendAuditEvent(tx, tenantId, {
        actorId: auditActorId,
        actorKind: actor.kind,
        action: 'mail.unspam',
        outcome: 'expired',
        reason: 'proposal_expired',
        detail: { action_proposal_id: proposalId },
      });
      throw new ApiError(409, 'proposal_expired', 'This Spam Rescue proposal has expired');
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
      throw new ApiError(422, 'hash_mismatch', 'The shown action hash does not match the proposal');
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
      id: row.id,
      action_type: 'mail.unspam',
      action_hash: row.action_hash,
      state: 'approved',
      rationale: row.rationale,
      expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      decided_at: decidedAt,
      params: row.params,
    };
  });
}
