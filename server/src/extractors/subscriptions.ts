// GB8 (V2-21, V2-25): Plain-code (<2ms, $0 AI) Subscriptions parser
// extracting Active | Trial | Cancelled status, Next Renewal, and safe HTTPS Manage Link.
import {
  type CanonicalFieldsPatch,
  type ExtractableMessage,
  parseIndianDateToIso,
  parseInrAmount,
} from './types.js';

export type SubscriptionStatus = 'Active' | 'Trial' | 'Cancelled';
export type BillingCadence = 'monthly' | 'yearly' | 'quarterly' | 'weekly' | 'unknown';

export interface SubscriptionExtraction {
  matched: true;
  service_name: string;
  status: SubscriptionStatus;
  amount: number | null;
  currency: 'INR' | 'USD' | 'EUR' | 'GBP';
  cadence: BillingCadence;
  next_renewal_date: string | null;
  manage_link: string | null;
  workspace: string;
  canonical_fields: CanonicalFieldsPatch;
}

const SUBSCRIPTION_SIGNAL_RE = /\b(?:subscription|auto-?renew(?:al)?|renewal\s+(?:date|reminder|notice)|free\s+trial|trial\s+(?:ends|expir|started)|membership\s+(?:renew|cancel)|plan\s+(?:renew|cancel|active)|billing\s+cycle)\b/i;
const CANCELLED_RE = /\b(?:(?:subscription|membership|plan)\s+(?:(?:has\s+been|was|is)\s+)?cancel(?:led|ed)|we(?:'ve|\s+have)\s+cancel(?:led|ed)|you(?:'ve|\s+have)\s+cancel(?:led|ed)|cancellation\s+confirmed|will\s+not\s+renew|auto-?renew(?:al)?\s+(?:is\s+|has\s+been\s+)?(?:off|disabled|turned\s+off)|ended\s+your\s+subscription)\b/i;
const TRIAL_RE = /\b(?:free\s+trial|trial\s+(?:period|ends|expiring|started|active)|in\s+trial)\b/i;
const RENEWAL_DATE_RE = /(?:next\s+(?:renewal|billing|charge)(?:\s+date)?|renews?\s+on|trial\s+ends\s+on|valid\s+until|expires?\s+on)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i;
const AMOUNT_CURRENCY_RE = /(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*([\d,]+(?:\.\d{1,2})?)/i;
const HTTPS_URL_RE = /https:\/\/[^\s<>"')]+/gi;
const MANAGE_URL_HINT_RE = /(?:manage|billing|subscription|account|settings|cancel|plan)/i;
const SENDER_NAME_RE = /^([^<@]+?)\s*</;

function detectCurrency(symbol: string): 'INR' | 'USD' | 'EUR' | 'GBP' {
  const s = symbol.toLowerCase();
  if (s === '$' || s === 'usd') return 'USD';
  if (s === '€' || s === 'eur') return 'EUR';
  if (s === '£' || s === 'gbp') return 'GBP';
  return 'INR';
}

function detectCadence(text: string): BillingCadence {
  if (/\b(?:annual|yearly|per\s+year|\/yr|\/year)\b/i.test(text)) return 'yearly';
  if (/\b(?:quarterly|every\s+3\s+months|per\s+quarter)\b/i.test(text)) return 'quarterly';
  if (/\b(?:monthly|per\s+month|\/mo|\/month)\b/i.test(text)) return 'monthly';
  if (/\b(?:weekly|per\s+week|\/wk)\b/i.test(text)) return 'weekly';
  return 'unknown';
}

function extractSafeManageLink(body: string): string | null {
  const matches = body.match(HTTPS_URL_RE) ?? [];
  let fallback: string | null = null;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)]+$/, '');
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    if (parsed.username || parsed.password) continue;
    if (MANAGE_URL_HINT_RE.test(parsed.pathname) || MANAGE_URL_HINT_RE.test(parsed.hostname)) {
      return parsed.toString();
    }
    if (!fallback) fallback = parsed.toString();
  }
  return fallback;
}

function inferServiceName(msg: ExtractableMessage): string {
  const fromName = SENDER_NAME_RE.exec(msg.sender.trim())?.[1]?.replace(/["']/g, '').trim();
  if (fromName && fromName.length >= 2) {
    return fromName.replace(/\s+(?:Billing|Support|Subscriptions|Team)$/i, '').trim() || fromName;
  }
  const subjMatch = /\b(?:your|for)\s+([A-Z][A-Za-z0-9 &.-]{1,32}?)\s+(?:subscription|trial|membership|plan)\b/i.exec(msg.subject);
  if (subjMatch?.[1]) return subjMatch[1].trim();
  const domainPart = msg.sender.split('@')[1]?.split('.')[0];
  if (domainPart) {
    return domainPart.charAt(0).toUpperCase() + domainPart.slice(1);
  }
  return 'Subscription';
}

export function parseSubscription(msg: ExtractableMessage): SubscriptionExtraction | null {
  const combined = `${msg.subject}\n${msg.body}`;
  if (!SUBSCRIPTION_SIGNAL_RE.test(combined)) return null;

  const status: SubscriptionStatus = CANCELLED_RE.test(combined)
    ? 'Cancelled'
    : TRIAL_RE.test(combined)
      ? 'Trial'
      : 'Active';

  const amountMatch = AMOUNT_CURRENCY_RE.exec(combined);
  const currency = amountMatch?.[1] ? detectCurrency(amountMatch[1]) : 'INR';
  const amount = amountMatch?.[2] ? parseInrAmount(amountMatch[2]) : null;
  const cadence = detectCadence(combined);

  const renewalRaw = RENEWAL_DATE_RE.exec(combined)?.[1];
  const nextRenewalDate = renewalRaw ? parseIndianDateToIso(renewalRaw) : null;
  const manageLink = extractSafeManageLink(msg.body);
  const serviceName = inferServiceName(msg);
  const workspace = msg.workspace?.trim() || 'Personal';

  const canonicalFields: CanonicalFieldsPatch = {
    record_kind: 'subscription',
    source_channel: 'email',
    workspaces: [workspace],
    tags: ['Subscriptions', status],
    subscription_service: serviceName,
    subscription_status: status,
    subscription_amount: amount,
    subscription_currency: currency,
    subscription_cadence: cadence,
    next_renewal_date: nextRenewalDate,
    manage_link: manageLink,
    ...(nextRenewalDate && status !== 'Cancelled' ? { due_at: `${nextRenewalDate}T09:00:00.000Z` } : {}),
    ...(status === 'Cancelled' && msg.received_at ? { completed_at: msg.received_at } : {}),
  };

  return {
    matched: true,
    service_name: serviceName,
    status,
    amount,
    currency,
    cadence,
    next_renewal_date: nextRenewalDate,
    manage_link: manageLink,
    workspace,
    canonical_fields: canonicalFields,
  };
}
