// NamBox Creator Pack (Block 7A) — Pre-Draft Dedup, First Comment, Staggered Per-Platform Schedule,
// Explicit Account/Tags/Location, Manual-Publish Fallback, Pre-Publish DM-Armed Gate & Golden-Hour Ping.
import {
  assertSafePublicHttpsUrl,
  CreatorPolishError,
  sanitizeSingleLine,
  type FunnelIntent,
} from './types.js';

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'for', 'to', 'of', 'in', 'on', 'with', 'and', 'or', 'how', 'why', 'what', 'your', 'you', 'can', 'is', 'are',
]);

function tokenizeTitle(title: string): Set<string> {
  return new Set(
    sanitizeSingleLine(title)
      .normalize('NFC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !STOP_WORDS.has(t)),
  );
}

export function normalizeLeadMagnetKeyword(raw: string): string {
  return sanitizeSingleLine(raw).replace(/["']/g, '').toUpperCase().slice(0, 30);
}

export interface DuplicateIdeaCheckResult {
  is_duplicate: boolean;
  highest_similarity: number;
  matched_title: string | null;
}

/**
 * Checks a candidate episode idea against existing titles using Jaccard token similarity
 * so busy creators never accidentally script the same topic twice.
 */
export function detectDuplicateIdea(
  candidateTitle: string,
  existingTitles: readonly string[],
  threshold = 0.65,
): DuplicateIdeaCheckResult {
  const safeThreshold = Number.isFinite(threshold) ? Math.max(0.2, Math.min(0.95, threshold)) : 0.65;
  const candTokens = tokenizeTitle(candidateTitle);
  if (candTokens.size === 0) {
    return { is_duplicate: false, highest_similarity: 0, matched_title: null };
  }

  let bestScore = 0;
  let bestTitle: string | null = null;

  for (const existing of existingTitles) {
    const exTokens = tokenizeTitle(existing);
    if (exTokens.size === 0) continue;
    let intersection = 0;
    for (const t of candTokens) {
      if (exTokens.has(t)) intersection += 1;
    }
    const union = candTokens.size + exTokens.size - intersection;
    const score = union > 0 ? Number((intersection / union).toFixed(3)) : 0;
    if (score > bestScore) {
      bestScore = score;
      bestTitle = existing;
    }
  }

  return {
    is_duplicate: bestScore >= safeThreshold,
    highest_similarity: bestScore,
    matched_title: bestScore >= safeThreshold ? bestTitle : null,
  };
}

/**
 * Generates platform-safe `first_comment` copy so external Astro blog / affiliate / lead-magnet links
 * sit in the first comment instead of hurting main post algorithmic reach on LinkedIn & Instagram.
 */
export function buildFirstComment(input: {
  episode_code: string;
  astro_blog_url?: string;
  lead_magnet_keyword?: string;
  affiliate_disclosure?: string;
  verified_source_count: number;
}): string {
  if (!Number.isInteger(input.verified_source_count) || input.verified_source_count < 0) {
    throw new CreatorPolishError(
      422,
      'invalid_source_count',
      'verified_source_count must be a non-negative integer',
    );
  }
  const parts: string[] = [];
  if (input.astro_blog_url) {
    const safeUrl = assertSafePublicHttpsUrl(input.astro_blog_url).toString();
    parts.push(`Full evidence-backed breakdown + ${input.verified_source_count} verified sources: ${safeUrl}`);
  }
  if (input.lead_magnet_keyword) {
    const cleanKw = normalizeLeadMagnetKeyword(input.lead_magnet_keyword);
    if (cleanKw.length > 0) {
      parts.push(`Comment "${cleanKw}" below and we'll send the free checklist directly.`);
    }
  }
  if (input.affiliate_disclosure) {
    const cleanDisclosure = sanitizeSingleLine(input.affiliate_disclosure);
    if (cleanDisclosure.length > 0) {
      parts.push(cleanDisclosure);
    }
  }
  return parts.join('\n\n') || `Episode ${sanitizeSingleLine(input.episode_code)} — all verified sources included.`;
}

export type PublishChannelTarget =
  | 'youtube_16x9'
  | 'youtube_shorts'
  | 'linkedin_pdf_carousel'
  | 'instagram_reel'
  | 'instagram_carousel'
  | 'facebook_reel'
  | 'x_loop_gif'
  | 'astro_blog'
  | 'whatsapp_channel'
  | 'linkedin_poll';

const MANUAL_ONLY_TARGETS = new Set<PublishChannelTarget>(['whatsapp_channel', 'linkedin_poll']);

export interface StaggeredPublishSlot {
  target: PublishChannelTarget;
  account_id: string;
  scheduled_at: string;
  delivery_mode: 'direct_api' | 'manual_publish_ready';
  funnel_intent: FunnelIntent;
  tags: string[];
  collaborators: string[];
  location: string | null;
}

export interface StaggeredSchedulePlan {
  episode_code: string;
  slots: StaggeredPublishSlot[];
  reserved_reactive_slots: string[];
}

const DEFAULT_DAY_OFFSETS: Record<PublishChannelTarget, number> = {
  youtube_16x9: 0,
  astro_blog: 0,
  linkedin_pdf_carousel: 1,
  instagram_reel: 2,
  youtube_shorts: 2,
  instagram_carousel: 3,
  facebook_reel: 3,
  x_loop_gif: 4,
  whatsapp_channel: 1,
  linkedin_poll: 4,
};

/**
 * Plans per-platform staggered publish dates with explicit `account_id` (agency isolation),
 * tags/collaborators/location, `manual_publish_ready` fallback for API-restricted formats,
 * and 1–2 reserved weekly reactive slots.
 */
export function buildStaggeredPublishSchedule(input: {
  episode_code: string;
  account_id: string;
  base_publish_at: Date;
  funnel_intent: FunnelIntent;
  targets: readonly PublishChannelTarget[];
  tags?: readonly string[];
  collaborators?: readonly string[];
  location?: string | null;
  reactive_slot_count?: 1 | 2;
}): StaggeredSchedulePlan {
  const cleanAccount = sanitizeSingleLine(input.account_id);
  if (cleanAccount.length < 2) {
    throw new CreatorPolishError(422, 'missing_account_id', 'Explicit account_id is required for agency isolation');
  }
  if (Number.isNaN(input.base_publish_at.getTime())) {
    throw new CreatorPolishError(422, 'invalid_date', 'base_publish_at must be a valid Date');
  }
  const rawReactive = input.reactive_slot_count ?? 1;
  if (rawReactive !== 1 && rawReactive !== 2) {
    throw new CreatorPolishError(422, 'invalid_reactive_slots', 'reactive_slot_count must be 1 or 2');
  }

  const tags = [...new Set((input.tags ?? []).map((t) => sanitizeSingleLine(t)).filter(Boolean))].slice(0, 15);
  const collaborators = [...new Set((input.collaborators ?? []).map((c) => sanitizeSingleLine(c)).filter(Boolean))].slice(0, 5);
  const location = input.location ? sanitizeSingleLine(input.location).slice(0, 100) : null;

  const uniqueTargets = [...new Set(input.targets)];
  const slots: StaggeredPublishSlot[] = uniqueTargets.map((target) => {
    if (!Object.hasOwn(DEFAULT_DAY_OFFSETS, target)) {
      throw new CreatorPolishError(422, 'invalid_target', `Unsupported publish target: "${String(target)}"`);
    }
    const dayOffset = DEFAULT_DAY_OFFSETS[target];
    const scheduled = new Date(input.base_publish_at.getTime() + dayOffset * 24 * 3600 * 1000);
    return {
      target,
      account_id: cleanAccount,
      scheduled_at: scheduled.toISOString(),
      delivery_mode: MANUAL_ONLY_TARGETS.has(target) ? 'manual_publish_ready' : 'direct_api',
      funnel_intent: input.funnel_intent,
      tags,
      collaborators,
      location,
    };
  });

  const reactiveSlots: string[] = [];
  for (let i = 0; i < rawReactive; i += 1) {
    const day = 5 + i;
    reactiveSlots.push(new Date(input.base_publish_at.getTime() + day * 24 * 3600 * 1000).toISOString());
  }

  return {
    episode_code: sanitizeSingleLine(input.episode_code),
    slots,
    reserved_reactive_slots: reactiveSlots,
  };
}

/**
 * Fail-closed Pre-Publish "Arm Comment-to-DM Trigger" Gate:
 * If the episode CTA asks viewers to comment a keyword (e.g. "AIGUIDE"), blocks publishing until
 * that keyword rule is confirmed armed & active in Block 5.
 */
export function assertDmTriggerArmedBeforePublish(
  leadMagnetKeyword: string | null | undefined,
  armedKeywords: readonly string[],
): { required: boolean; armed: boolean; keyword: string | null } {
  const cleanKw = leadMagnetKeyword ? normalizeLeadMagnetKeyword(leadMagnetKeyword) : '';
  if (!cleanKw) {
    return { required: false, armed: true, keyword: null };
  }
  const armedSet = new Set(armedKeywords.map((k) => normalizeLeadMagnetKeyword(k)).filter(Boolean));
  if (!armedSet.has(cleanKw)) {
    throw new CreatorPolishError(
      412,
      'dm_trigger_not_armed',
      `Publish blocked: CTA keyword "${cleanKw}" is not armed in Comment-to-DM rules — arm trigger before publishing`,
    );
  }
  return { required: true, armed: true, keyword: cleanKw };
}

export interface GoldenHourNotification {
  episode_code: string;
  platform: string;
  live_url: string;
  window_minutes: 45;
  message: string;
  deep_link_path: string;
}

export function buildGoldenHourPing(input: {
  episode_code: string;
  platform: string;
  live_url: string;
}): GoldenHourNotification {
  const safeUrl = assertSafePublicHttpsUrl(input.live_url).toString();
  const ep = sanitizeSingleLine(input.episode_code);
  const plat = sanitizeSingleLine(input.platform);
  return {
    episode_code: ep,
    platform: plat,
    live_url: safeUrl,
    window_minutes: 45,
    message: `${ep} is LIVE on ${plat} — Golden Hour (45 min): reply to early comments & pin your first comment.`,
    deep_link_path: `/creator?tab=engagement&episode=${encodeURIComponent(ep)}`,
  };
}
