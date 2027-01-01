// NamBox Creator Pack (Block 5) — Comment-to-DM Lead Capture Engine.
// Matches keyword triggers ("AI", "GUIDE", "TAX", "BOOK", "#AI") via official webhooks/APIs,
// deduplicates events with rollback on transient failure, re-checks Kill Switch post-I/O,
// preserves existing CRM stages, and ALWAYS requires owner approval (AGENTS.md Rule 3).
import type { CreatorCrmStore } from './crmListmonk.js';
import {
  CreatorEngagementError,
  InboundCommentEventSchema,
  LeadMagnetRuleSchema,
  sanitizeSingleLine,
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
    // Unicode lookarounds allow keywords starting/ending with symbols like `#AI` or `C++`
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(rule.keyword)}(?![\\p{L}\\p{N}_])`, 'iu');
    if (re.test(commentText)) return rule;
  }
  return null;
}

export interface CommentToDmResult {
  matched: boolean;
  deduplicated: boolean;
  keyword: string | null;
  requires_owner_approval: true;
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
  now?: () => Date;
}

const MAX_SEEN_EVENTS = 5000;

export function createCommentToDmEngine(opts: CommentToDmEngineOptions) {
  const seenEvents = new Set<string>();
  const inFlightEvents = new Set<string>();
  const validatedRules = opts.rules.map((r) => LeadMagnetRuleSchema.parse(r));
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
      if (inFlightEvents.has(dedupKey) || seenEvents.has(dedupKey)) {
        return {
          matched: false,
          deduplicated: true,
          keyword: null,
          requires_owner_approval: true,
          dm_draft: null,
          crm_contact: null,
        };
      }
      inFlightEvents.add(dedupKey);

      try {
        const matchedRule = matchLeadMagnetKeyword(event.comment_text, validatedRules);
        if (!matchedRule) {
          seenEvents.add(dedupKey);
          while (seenEvents.size > MAX_SEEN_EVENTS) {
            const oldest = seenEvents.values().next().value;
            if (oldest !== undefined) seenEvents.delete(oldest);
          }
          return {
            matched: false,
            deduplicated: false,
            keyword: null,
            requires_owner_approval: true,
            dm_draft: null,
            crm_contact: null,
          };
        }

        const safeAuthorName = sanitizeSingleLine(event.author_name);
        const safeAuthorHandle = sanitizeSingleLine(event.author_handle);

        // Single-pass callback replacement prevents JS `$&` / chained `{{url}}` template injection
        const vars: Record<string, string> = {
          name: safeAuthorName,
          url: matchedRule.delivery_url,
          cal_url: matchedRule.cal_booking_url ?? '',
        };
        const renderedDm = matchedRule.dm_template.replace(
          /\{\{(name|url|cal_url)\}\}/g,
          (_full, k: string) => vars[k] ?? '',
        );

        // Omit `stage` so existing clients (`client_won`, `call_booked`) are never downgraded to `'lead'`.
        // Only pass `cal_booking_url` when the rule defines one.
        const contact = await opts.crmStore.upsertContact(
          {
            name: safeAuthorName,
            handle: safeAuthorHandle,
            platform: event.platform,
            lead_magnet_keyword: matchedRule.keyword,
            ...(matchedRule.cal_booking_url ? { cal_booking_url: matchedRule.cal_booking_url } : {}),
          },
          now(),
        );

        // Re-check Kill Switch immediately after async CRM I/O before emitting DM draft
        if (await opts.isKillSwitchOn()) {
          throw new CreatorEngagementError(
            423,
            'kill_switch_on',
            'Kill Switch turned ON during lead capture — DM draft suppressed',
          );
        }

        seenEvents.add(dedupKey);
        while (seenEvents.size > MAX_SEEN_EVENTS) {
          const oldest = seenEvents.values().next().value;
          if (oldest !== undefined) seenEvents.delete(oldest);
        }

        return {
          matched: true,
          deduplicated: false,
          keyword: matchedRule.keyword,
          requires_owner_approval: true,
          dm_draft: {
            recipient_handle: safeAuthorHandle,
            platform: event.platform,
            message_text: renderedDm.trim(),
            delivery_url: matchedRule.delivery_url,
            cal_booking_url: matchedRule.cal_booking_url ?? null,
          },
          crm_contact: contact,
        };
      } finally {
        inFlightEvents.delete(dedupKey);
      }
    },
  };
}
