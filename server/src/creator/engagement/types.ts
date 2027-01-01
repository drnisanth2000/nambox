// NamBox Creator Pack (Block 5) — Engagement, Comment-to-DM, NamBox+Listmonk CRM & Brand-Deal types.
import { isIP } from 'node:net';
import { z } from 'zod';

export const ENGAGEMENT_PLATFORMS = ['youtube', 'instagram', 'linkedin', 'facebook', 'x'] as const;
export type EngagementPlatform = (typeof ENGAGEMENT_PLATFORMS)[number];

export const CRM_STAGES = [
  'lead',
  'qualified',
  'call_booked',
  'proposal_sent',
  'client_won',
  'archived',
] as const;
export type CrmStage = (typeof CRM_STAGES)[number];

export const BRAND_DEAL_DELIVERABLES = [
  'dedicated_youtube_video',
  'youtube_60s_integration',
  'short_or_reel',
  'newsletter_spotlight',
] as const;
export type BrandDealDeliverable = (typeof BRAND_DEAL_DELIVERABLES)[number];

export class CreatorEngagementError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 412 | 422 | 423,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CreatorEngagementError';
  }
}

/**
 * Strips CR/LF, ASCII control chars, and Unicode bidirectional override chars (prevents CRLF/header injection).
 */
export function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\r\n\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FORBIDDEN_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
];

export function assertSafeHttpsUrl(rawUrl: string, allowedHostSuffixes?: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CreatorEngagementError(422, 'unsafe_url', 'URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new CreatorEngagementError(422, 'unsafe_url', `URL must use https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new CreatorEngagementError(422, 'unsafe_url', 'URL must not contain embedded credentials');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new CreatorEngagementError(422, 'unsafe_url', `URL must use standard HTTPS port 443 (got ${parsed.port})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith('.')) {
    throw new CreatorEngagementError(422, 'unsafe_url', `FQDN trailing-dot host "${host}" is forbidden`);
  }
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bareHost) !== 0) {
    throw new CreatorEngagementError(422, 'unsafe_url', `IP literal host "${host}" is forbidden`);
  }
  if (!bareHost.includes('.')) {
    throw new CreatorEngagementError(422, 'unsafe_url', `Single-label internal host "${host}" is forbidden`);
  }
  if (bareHost === 'localhost' || FORBIDDEN_HOST_SUFFIXES.some((s) => bareHost.endsWith(s))) {
    throw new CreatorEngagementError(422, 'unsafe_url', `Host "${host}" is forbidden`);
  }
  if (allowedHostSuffixes && allowedHostSuffixes.length > 0) {
    const normalized = allowedHostSuffixes
      .map((s) => s.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
      .filter((s) => s.length > 0 && s.includes('.') && isIP(s) === 0);
    const ok = normalized.some((s) => bareHost === s || bareHost.endsWith(`.${s}`));
    if (!ok) {
      throw new CreatorEngagementError(422, 'unsafe_url', `Host "${host}" is not allowlisted`);
    }
  }
  return parsed;
}

const SafeHttpsUrlSchema = z.string().url().refine((u) => {
  try {
    assertSafeHttpsUrl(u);
    return true;
  } catch {
    return false;
  }
}, 'URL must be a safe public https: URL');

export const InboundCommentEventSchema = z.object({
  event_id: z.string().trim().min(2).max(120),
  platform: z.enum(ENGAGEMENT_PLATFORMS),
  post_id: z.string().trim().min(1).max(120),
  author_handle: z.string().trim().min(1).max(100),
  author_name: z.string().trim().min(1).max(120),
  comment_text: z.string().trim().min(1).max(2000),
  received_at: z.string().datetime(),
});
export type InboundCommentEvent = z.infer<typeof InboundCommentEventSchema>;

export const LeadMagnetRuleSchema = z.object({
  keyword: z.string().trim().min(2).max(30),
  title: z.string().trim().min(3).max(140),
  delivery_url: SafeHttpsUrlSchema,
  listmonk_list_id: z.number().int().min(1),
  cal_booking_url: SafeHttpsUrlSchema.optional(),
  dm_template: z.string().trim().min(10).max(1000),
});
export type LeadMagnetRule = z.infer<typeof LeadMagnetRuleSchema>;

export const CrmContactRecordSchema = z.object({
  contact_id: z.string().min(4).max(80),
  record_kind: z.literal('creator_crm_contact'),
  name: z.string().trim().min(1).max(120),
  handle: z.string().trim().min(1).max(100),
  platform: z.enum(ENGAGEMENT_PLATFORMS),
  email: z.string().email().nullable(),
  dpdp_consent_recorded: z.boolean(),
  stage: z.enum(CRM_STAGES),
  lead_magnet_keyword: z.string().nullable(),
  listmonk_subscriber_id: z.number().int().positive().nullable(),
  cal_booking_url: SafeHttpsUrlSchema.nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});
export type CrmContactRecord = z.infer<typeof CrmContactRecordSchema>;

export const BrandDealProposalInputSchema = z.object({
  sponsor_name: z.string().trim().min(2).max(140),
  contact_email: z.string().email(),
  deliverable: z.enum(BRAND_DEAL_DELIVERABLES),
  offered_fee_paise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  exclusivity_days: z.number().int().min(0).max(3650).default(0),
  contract_excerpt: z.string().trim().min(10).max(10000),
  allows_asci_ftc_disclosure: z.boolean(),
});
export type BrandDealProposalInput = z.infer<typeof BrandDealProposalInputSchema>;

export const BrandDealRedFlagSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor']),
  code: z.string().min(2),
  message: z.string().min(5),
});
export type BrandDealRedFlag = z.infer<typeof BrandDealRedFlagSchema>;

export const BrandDealAnalysisSchema = z.object({
  sponsor_name: z.string(),
  deliverable: z.enum(BRAND_DEAL_DELIVERABLES),
  offered_fee_paise: z.number().int().min(0),
  rate_card_floor_paise: z.number().int().min(0),
  recommended_counter_paise: z.number().int().min(0),
  verdict: z.enum(['approve_or_counter', 'review_red_flags', 'reject_unsafe']),
  red_flags: z.array(BrandDealRedFlagSchema),
  requires_owner_approval: z.literal(true),
  draft_reply_subject: z.string().min(3),
  draft_reply_body: z.string().min(20),
});
export type BrandDealAnalysis = z.infer<typeof BrandDealAnalysisSchema>;
