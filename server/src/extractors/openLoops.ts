// GB8 (V2-19, V2-25): Domain-verified Action-Link Open Loops (`Open Link ↗`).
// Tracks Waiting for Receipt on canonical records and builds approval-gated §11 closure proposals
// when a matching receipt arrives (never auto-closes or archives without owner approval).
import type { ProposalIntent } from '../../../web/src/api/contract.js';
import {
  type CanonicalFieldsPatch,
  type ExtractableMessage,
  extractEmailDomain,
  parseInrAmount,
} from './types.js';

export interface VerifiedActionLink {
  url: string;
  domain: string;
  label: string;
  verified: true;
  verification_reason: 'exact_sender_domain' | 'sender_subdomain' | 'allowlisted_domain';
}

export interface OpenLoopExtraction {
  matched: true;
  waiting_on: 'Waiting for Receipt';
  loop_status: 'waiting_for_receipt';
  action_link: VerifiedActionLink;
  expected_merchant: string;
  expected_amount_inr: number | null;
  reference_id: string | null;
  workspace: string;
  canonical_fields: CanonicalFieldsPatch;
}

export interface OpenLoopRecordSnapshot {
  record_id: string;
  base_version_id: string;
  workspace: string;
  expected_merchant: string;
  action_link_domain: string;
  expected_amount_inr: number | null;
  reference_id: string | null;
}

export interface ReceiptClosureMatch {
  open_loop_record_id: string;
  receipt_record_id: string | null;
  confidence: 'exact_ref' | 'domain_and_amount' | 'domain_and_merchant';
  /** §11 proposal intent to close the open loop (never auto-executed). */
  closure_proposal: ProposalIntent;
  /** Optional §11 mail.archive action params (also approval-gated). */
  archive_action_proposal: {
    action_type: 'mail.archive';
    params: { mail_id: string };
    origin: 'rule';
    rationale: string;
    about_record_id: string;
  };
}

const ACTION_SIGNAL_RE = /\b(?:pay\s+now|pay\s+bill|pay\s+online|view\s+invoice|complete\s+(?:payment|form|registration|kyc)|download\s+(?:bill|invoice|receipt)|confirm\s+(?:order|booking)|action\s+required)\b/i;
const RECEIPT_SIGNAL_RE = /\b(?:payment\s+receipt|receipt\s+(?:for|no|#)|payment\s+(?:successful|confirmed|received)|thank\s+you\s+for\s+your\s+payment|paid\s+successfully)\b/i;
const HTTPS_URL_RE = /https:\/\/[^\s<>"')]+/gi;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const AMOUNT_RE = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/i;
const REF_RE = /\b(?:ref(?:erence)?|bill|invoice|order|txn)\s*(?:no\.?|id|#)?\s*[:#\-]?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{4,24})\b/i;
const SENDER_NAME_RE = /^([^<@]+?)\s*</;

function isSameOrSubdomain(host: string, baseDomain: string): boolean {
  const h = host.toLowerCase();
  const b = baseDomain.toLowerCase();
  return h === b || h.endsWith(`.${b}`);
}

/**
 * Verifies an action link URL against the sender's domain (and optional trusted allowlist).
 * Rejects non-HTTPS, credentials-in-URL, IP literals, punycode (`xn--`), and cross-domain/sibling links.
 */
export function verifyActionLinkUrl(
  rawUrl: string,
  senderDomain: string | null,
  trustedDomains: readonly string[] = [],
): VerifiedActionLink | null {
  const cleaned = rawUrl.replace(/[.,;:!?)]+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || IPV4_RE.test(host) || host.includes(':') || host.includes('xn--')) {
    return null;
  }

  const normalizedAllowlist = new Set(trustedDomains.map((d) => d.trim().toLowerCase()));
  if (senderDomain) {
    const sender = senderDomain.toLowerCase();
    if (host === sender) {
      return { url: parsed.toString(), domain: host, label: 'Open Link ↗', verified: true, verification_reason: 'exact_sender_domain' };
    }
    if (host.endsWith(`.${sender}`)) {
      return { url: parsed.toString(), domain: host, label: 'Open Link ↗', verified: true, verification_reason: 'sender_subdomain' };
    }
  }
  if (normalizedAllowlist.has(host)) {
    return { url: parsed.toString(), domain: host, label: 'Open Link ↗', verified: true, verification_reason: 'allowlisted_domain' };
  }
  return null;
}

function inferMerchant(msg: ExtractableMessage, domain: string): string {
  const senderName = SENDER_NAME_RE.exec(msg.sender.trim())?.[1]?.replace(/["']/g, '').trim();
  if (senderName && senderName.length >= 2) return senderName;
  const firstLabel = domain.split('.')[0] ?? 'Merchant';
  return firstLabel.charAt(0).toUpperCase() + firstLabel.slice(1);
}

/**
 * Extracts a domain-verified Action-Link Open Loop (`Waiting for Receipt`) in <2ms.
 * Returns null if no action-link signal is present or no link passes domain verification.
 */
export function parseActionLinkOpenLoop(
  msg: ExtractableMessage,
  opts: { trustedDomains?: readonly string[] } = {},
): OpenLoopExtraction | null {
  const combined = `${msg.subject}\n${msg.body}`;
  if (!ACTION_SIGNAL_RE.test(combined)) return null;

  const senderDomain = extractEmailDomain(msg.sender);
  const urls = msg.body.match(HTTPS_URL_RE) ?? [];
  let verified: VerifiedActionLink | null = null;
  for (const candidate of urls) {
    const checked = verifyActionLinkUrl(candidate, senderDomain, opts.trustedDomains);
    if (checked) {
      verified = checked;
      break;
    }
  }
  if (!verified) return null;

  const amountRaw = AMOUNT_RE.exec(combined)?.[1];
  const expectedAmount = amountRaw ? parseInrAmount(amountRaw) : null;
  const referenceId = REF_RE.exec(combined)?.[1] ?? null;
  const expectedMerchant = inferMerchant(msg, verified.domain);
  const workspace = msg.workspace?.trim() || 'Personal';

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'open_loop',
    source_channel: 'email',
    workspaces: [workspace],
    tags: ['Open Loops', 'Waiting for Receipt'],
    waiting_on: 'Waiting for Receipt',
    loop_status: 'waiting_for_receipt',
    action_link_url: verified.url,
    action_link_domain: verified.domain,
    action_link_verified: true,
    expected_merchant: expectedMerchant,
    expected_amount_inr: expectedAmount,
    reference_id: referenceId,
  };

  return {
    matched: true,
    waiting_on: 'Waiting for Receipt',
    loop_status: 'waiting_for_receipt',
    action_link: verified,
    expected_merchant: expectedMerchant,
    expected_amount_inr: expectedAmount,
    reference_id: referenceId,
    workspace,
    canonical_fields: canonicalFields,
  };
}

/**
 * Matches an incoming receipt email against active Open Loops and builds an approval-gated
 * §11 closure proposal (never auto-closes or archives without owner approval).
 */
export function matchReceiptAndBuildClosureProposal(
  receipt: ExtractableMessage,
  openLoops: readonly OpenLoopRecordSnapshot[],
  nowIso: string = new Date().toISOString(),
): ReceiptClosureMatch | null {
  const combined = `${receipt.subject}\n${receipt.body}`;
  if (!RECEIPT_SIGNAL_RE.test(combined)) return null;

  const receiptDomain = extractEmailDomain(receipt.sender);
  const receiptAmountRaw = AMOUNT_RE.exec(combined)?.[1];
  const receiptAmount = receiptAmountRaw ? parseInrAmount(receiptAmountRaw) : null;
  const receiptRef = REF_RE.exec(combined)?.[1]?.toLowerCase() ?? null;
  const receiptWorkspace = receipt.workspace?.trim().toLowerCase() ?? null;

  for (const loop of openLoops) {
    if (receiptWorkspace && loop.workspace.trim().toLowerCase() !== receiptWorkspace) {
      continue;
    }

    const domainMatch = Boolean(
      receiptDomain
      && (isSameOrSubdomain(loop.action_link_domain, receiptDomain)
        || isSameOrSubdomain(receiptDomain, loop.action_link_domain)),
    );
    const refMatch = Boolean(
      receiptRef
      && loop.reference_id
      && receiptRef === loop.reference_id.toLowerCase(),
    );
    const amountMatch = Boolean(
      receiptAmount !== null
      && loop.expected_amount_inr !== null
      && Math.abs(receiptAmount - loop.expected_amount_inr) < 0.01,
    );
    const merchantMatch = combined.toLowerCase().includes(loop.expected_merchant.toLowerCase());

    let confidence: ReceiptClosureMatch['confidence'] | null = null;
    if (refMatch && (domainMatch || merchantMatch)) {
      confidence = 'exact_ref';
    } else if (domainMatch && amountMatch) {
      confidence = 'domain_and_amount';
    } else if (domainMatch && merchantMatch) {
      confidence = 'domain_and_merchant';
    }

    if (!confidence) continue;

    const closureProposal: ProposalIntent = {
      origin: 'rule',
      rationale: `Receipt arrived for "${loop.expected_merchant}" (${confidence}); propose closing Open Loop.`,
      items: [
        {
          record_id: loop.record_id,
          base_version_id: loop.base_version_id,
          set: {
            loop_status: 'closed',
            waiting_on: null,
            completed_at: nowIso,
            closed_by_receipt_id: receipt.record_id ?? null,
          },
        },
      ],
    };

    return {
      open_loop_record_id: loop.record_id,
      receipt_record_id: receipt.record_id ?? null,
      confidence,
      closure_proposal: closureProposal,
      archive_action_proposal: {
        action_type: 'mail.archive',
        params: { mail_id: loop.record_id },
        origin: 'rule',
        rationale: `Archive closed Open Loop "${loop.expected_merchant}" after receipt arrival (requires owner approval).`,
        about_record_id: loop.record_id,
      },
    };
  }

  return null;
}
