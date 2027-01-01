// NamBox Creator Pack (Block 5) — Comment-to-DM Lead Capture Engine.
// Matches keyword triggers ("AI", "GUIDE", "TAX", "BOOK") via official webhooks/APIs,
// deduplicates events, respects Kill Switch, captures leads into NamBox CRM, and prepares
// approval-gated or rule-authorized DM replies with Cal.com & lead-magnet links.
import type { CreatorCrmStore } from './crmListmonk.js';
import {
  CreatorEngagementError,
  InboundCommentEventSchema,
  LeadMagnetRuleSchema,
  type CrmContactRecord,
  type InboundCommentEvent,
  type LeadMagnetRule,
} from './types.js';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchLeadMagnetKeyword(
  commentText: string,
  rules: readonly LeadMagnetRule[],
): LeadMagnetRule | null {
  for (const rawRule of rules) {
    const rule = LeadMagnetRuleSchema.parse(rawRule);
    const re = new RegExp(`\\b${escapeRegex(rule.keyword)}\\b`, 'i');
    if (re.test(commentText)) return rule;
  }
  return null;
}

export interface CommentToDmResult {
  matched: boolean;
  deduplicated: boolean;
  keyword: string | null;
  requires_owner_approval: boolean;
  dm_draft: {
    recipient_handle: string;
    platform: InboundCommentEvent['platform'];
    message_text: string;
    delivery_url: string;
    cal_booking_url: string | null;
  } | null;
  crm_contact: CrmContactRecord | null;
}

export interface CommentToDmEngineOptions {
  crmStore: CreatorCrmStore;
  rules: readonly LeadMagnetRule[];
  isKillSwitchOn: () => Promise<boolean>;
  requireApprovalForDm?: boolean;
  now?: () => Date;
}

const MAX_SEEN_EVENTS = 5000;

export function createCommentToDmEngine(opts: CommentToDmEngineOptions) {
  const seenEvents = new Set<string>();
  const validatedRules = opts.rules.map((r) => LeadMagnetRuleSchema.parse(r));
  const requireApproval = opts.requireApprovalForDm ?? true;
  const now = opts.now ?? (() => new Date());

  return {
    async processComment(rawEvent: unknown): Promise<CommentToDmResult> {
      if (await opts.isKillSwitchOn()) {
        throw new CreatorEngagementError(
          423,
          'kill_switch_on',
          'Kill Switch is ON — Comment-to-DM engagement automation is paused',
        );
      }

      const parsed = InboundCommentEventSchema.safeParse(rawEvent);
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'event'}: ${i.message}`).join('; ');
        throw new CreatorEngagementError(422, 'invalid_comment_event', msg);
      }
      const event = parsed.data;

      const dedupKey = `${event.platform}:${event.event_id}`;
      if (seenEvents.has(dedupKey)) {
        return {
          matched: false,
          deduplicated: true,
          keyword: null,
          requires_owner_approval: requireApproval,
          dm_draft: null,
          crm_contact: null,
        };
      }
      seenEvents.add(dedupKey);
      while (seenEvents.size > MAX_SEEN_EVENTS) {
        const oldest = seenEvents.values().next().value;
        if (oldest !== undefined) seenEvents.delete(oldest);
      }

      const matchedRule = matchLeadMagnetKeyword(event.comment_text, validatedRules);
      if (!matchedRule) {
        return {
          matched: false,
          deduplicated: false,
          keyword: null,
          requires_owner_approval: requireApproval,
          dm_draft: null,
          crm_contact: null,
        };
      }

      const renderedDm = matchedRule.dm_template
        .replace(/\{\{name\}\}/g, event.author_name)
        .replace(/\{\{url\}\}/g, matchedRule.delivery_url)
        .replace(/\{\{cal_url\}\}/g, matchedRule.cal_booking_url ?? '');

      const contact = await opts.crmStore.upsertContact(
        {
          name: event.author_name,
          handle: event.author_handle,
          platform: event.platform,
          stage: 'lead',
          lead_magnet_keyword: matchedRule.keyword,
          cal_booking_url: matchedRule.cal_booking_url ?? null,
        },
        now(),
      );

      return {
        matched: true,
        deduplicated: false,
        keyword: matchedRule.keyword,
        requires_owner_approval: requireApproval,
        dm_draft: {
          recipient_handle: event.author_handle,
          platform: event.platform,
          message_text: renderedDm.trim(),
          delivery_url: matchedRule.delivery_url,
          cal_booking_url: matchedRule.cal_booking_url ?? null,
        },
        crm_contact: contact,
      };
    },
  };
}
