// NamBox Creator Pack (Block 7A) — Full Content + Audience + AI-Learning Analytics Engine.
// Tracks likes, shares, saves, 3-second hold rate, swipe-through, follower growth, engagement rate,
// posting hour (IST), format winners, DMs, enquiries, 24h response-time SLA, sentiment,
// and recurring FAQ clusters -> auto-proposed follow-up Carousels/Reels for Notion Backlog.
import { z } from 'zod';
import { CREATOR_PILLARS, type CreatorPillar } from '../types.js';
import {
  CONTENT_FORMATS,
  CreatorPolishError,
  sanitizeSingleLine,
  type ContentFormat,
} from './types.js';

export const FullPostMetricsSchema = z.object({
  episode_code: z.string().regex(/^EP\d{3,}$/),
  pillar: z.enum(CREATOR_PILLARS),
  format: z.enum(CONTENT_FORMATS),
  hook_angle: z.enum(['practical_guide', 'curiosity_hook', 'contrarian_stat']),
  posting_hour_ist: z.number().int().min(0).max(23),
  // Content performance
  reach: z.number().int().min(0),
  impressions: z.number().int().min(0),
  views: z.number().int().min(0),
  three_sec_hold_pct: z.number().min(0).max(100),
  avg_watch_time_sec: z.number().min(0),
  likes: z.number().int().min(0),
  shares: z.number().int().min(0),
  saves: z.number().int().min(0),
  carousel_swipe_through_pct: z.number().min(0).max(100).optional(),
  comments_count: z.number().int().min(0),
  ctr_pct: z.number().min(0).max(100),
  follower_growth: z.number().int(),
  // Audience performance
  dms_received: z.number().int().min(0),
  enquiries_generated: z.number().int().min(0),
  responses_sent: z.number().int().min(0).optional(),
  avg_response_time_minutes: z.number().min(0),
  unanswered_messages: z.number().int().min(0),
  positive_sentiment_pct: z.number().min(0).max(100),
  negative_sentiment_pct: z.number().min(0).max(100),
}).refine(
  (d) => d.positive_sentiment_pct + d.negative_sentiment_pct <= 100,
  { message: 'positive_sentiment_pct + negative_sentiment_pct must be <= 100' },
);
export type FullPostMetrics = z.infer<typeof FullPostMetricsSchema>;

export interface FaqClusterSuggestion {
  topic_key: string;
  sample_question: string;
  question_count: number;
  suggested_format: 'carousel_4x5' | 'short_9x16';
  suggested_title: string;
}

export interface FullAiLearningReport {
  schema_version: '1.0';
  generated_at: string;
  posts_analyzed: number;
  avg_engagement_rate_pct: number;
  total_follower_growth: number;
  total_dms_received: number;
  total_enquiries_generated: number;
  avg_response_time_minutes: number;
  response_sla_24h_met: boolean;
  total_unanswered_messages: number;
  avg_positive_sentiment_pct: number;
  // 6 AI Learning answers
  best_pillar: CreatorPillar | null;
  best_hook_angle: FullPostMetrics['hook_angle'] | null;
  most_shared_and_saved_format: ContentFormat | null;
  best_posting_hour_ist: number | null;
  faq_followup_suggestions: FaqClusterSuggestion[];
  actionable_insights: string[];
}

const FAQ_STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'how', 'what', 'can', 'do', 'does', 'for', 'to', 'of', 'in', 'on', 'with',
  'about', 'my', 'me', 'you', 'your', 'please', 'tell', 'explain', 'best', 'way', 'before', 'without', 'which',
]);

function extractFaqTokens(question: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of sanitizeSingleLine(question)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]+/gu, ' ')
    .split(/\s+/)) {
    if (tok.length >= 3 && !FAQ_STOP_WORDS.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

function tokenJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let overlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) overlap += 1;
  }
  const union = setA.size + setB.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

export function clusterRecurringAudienceQuestions(
  questions: readonly string[],
  options: { minClusterSize?: number; similarityThreshold?: number } = {},
): FaqClusterSuggestion[] {
  const rawMin = options.minClusterSize ?? 3;
  const minCluster =
    typeof rawMin === 'number' && Number.isFinite(rawMin)
      ? Math.max(2, Math.trunc(rawMin))
      : 3;
  const threshold =
    typeof options.similarityThreshold === 'number' && Number.isFinite(options.similarityThreshold)
      ? Math.min(0.95, Math.max(0.2, options.similarityThreshold))
      : 0.35;

  const clusters: Array<{
    sample: string;
    tokens: string[];
    tokenCounts: Map<string, number>;
    count: number;
  }> = [];

  for (const raw of questions) {
    const clean = sanitizeSingleLine(raw);
    if (clean.length < 5) continue;
    const tokens = extractFaqTokens(clean);
    if (tokens.length === 0) continue;

    let bestCluster: (typeof clusters)[number] | null = null;
    let bestScore = 0;
    for (const cluster of clusters) {
      const score = tokenJaccard(tokens, cluster.tokens);
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        bestCluster = cluster;
      }
    }

    if (bestCluster) {
      bestCluster.count += 1;
      for (const tok of tokens) {
        bestCluster.tokenCounts.set(tok, (bestCluster.tokenCounts.get(tok) ?? 0) + 1);
      }
    } else {
      const counts = new Map<string, number>();
      for (const tok of tokens) counts.set(tok, 1);
      clusters.push({
        sample: clean.slice(0, 140),
        tokens,
        tokenCounts: counts,
        count: 1,
      });
    }
  }

  const suggestions: FaqClusterSuggestion[] = [];
  for (const cluster of clusters) {
    if (cluster.count < minCluster) continue;
    const topTokens = [...cluster.tokenCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([tok]) => tok);
    const key = topTokens.join('_') || 'general_faq';
    const suggestedFormat: 'carousel_4x5' | 'short_9x16' = cluster.count >= 10 ? 'carousel_4x5' : 'short_9x16';
    const topicLabel = key.replace(/_/g, ' ');
    suggestions.push({
      topic_key: key,
      sample_question: cluster.sample,
      question_count: cluster.count,
      suggested_format: suggestedFormat,
      suggested_title: `Audience FAQ (${cluster.count} asked): ${topicLabel}`,
    });
  }

  return suggestions.sort((a, b) => b.question_count - a.question_count).slice(0, 10);
}

interface BucketAggregate {
  sum: number;
  count: number;
}

function addBucket<K>(map: Map<K, BucketAggregate>, key: K, value: number): void {
  const existing = map.get(key);
  if (existing) {
    existing.sum += value;
    existing.count += 1;
  } else {
    map.set(key, { sum: value, count: 1 });
  }
}

function pickBestAverage<K>(map: Map<K, BucketAggregate>): K | null {
  let bestKey: K | null = null;
  let bestAvg = -Infinity;
  for (const [k, agg] of map.entries()) {
    const avg = agg.count > 0 ? agg.sum / agg.count : -Infinity;
    if (avg > bestAvg) {
      bestAvg = avg;
      bestKey = k;
    }
  }
  return bestKey;
}

export function buildFullAiLearningReport(
  rawPosts: readonly FullPostMetrics[],
  audienceQuestions: readonly string[] = [],
  options: { minFaqClusterSize?: number; now?: Date } = {},
): FullAiLearningReport {
  const now = options.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new CreatorPolishError(422, 'invalid_date', 'Invalid report timestamp');
  }
  const posts = rawPosts.map((p, idx) => {
    const parsed = FullPostMetricsSchema.safeParse(p);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || `post[${idx}]`}: ${i.message}`).join('; ');
      throw new CreatorPolishError(422, 'invalid_post_metrics', msg);
    }
    return parsed.data;
  });

  const pillarTotals = new Map<CreatorPillar, BucketAggregate>();
  const hookTotals = new Map<FullPostMetrics['hook_angle'], BucketAggregate>();
  const formatShareSaveTotals = new Map<ContentFormat, BucketAggregate>();
  const hourScoreTotals = new Map<number, BucketAggregate>();

  let engRateSum = 0;
  let followerGrowth = 0;
  let totalDms = 0;
  let totalEnquiries = 0;
  let weightedResponseMinSum = 0;
  let responseWeightSum = 0;
  let totalUnanswered = 0;
  let posSentSum = 0;

  for (const p of posts) {
    const interactions = p.likes + p.comments_count + p.shares + p.saves;
    const engRate = p.reach > 0 ? (interactions / p.reach) * 100 : 0;
    engRateSum += engRate;
    followerGrowth += p.follower_growth;
    totalDms += p.dms_received;
    totalEnquiries += p.enquiries_generated;
    const weight = p.responses_sent !== undefined ? p.responses_sent : 1;
    weightedResponseMinSum += p.avg_response_time_minutes * weight;
    responseWeightSum += weight;
    totalUnanswered += p.unanswered_messages;
    posSentSum += p.positive_sentiment_pct;

    const composite =
      engRate * 20
      + p.three_sec_hold_pct * 2
      + p.ctr_pct * 10
      + p.shares * 3
      + p.saves * 4
      + p.enquiries_generated * 25
      + p.follower_growth * 2;

    addBucket(pillarTotals, p.pillar, composite);
    addBucket(hookTotals, p.hook_angle, p.ctr_pct + p.three_sec_hold_pct);
    addBucket(formatShareSaveTotals, p.format, p.shares + p.saves);
    addBucket(hourScoreTotals, p.posting_hour_ist, composite);
  }

  const n = posts.length;
  const avgEngRate = n > 0 ? Number((engRateSum / n).toFixed(2)) : 0;
  const rawAvgResponseMin = responseWeightSum > 0 ? weightedResponseMinSum / responseWeightSum : 0;
  const avgResponseMin = Number(rawAvgResponseMin.toFixed(1));
  const avgPosSent = n > 0 ? Number((posSentSum / n).toFixed(1)) : 0;

  const bestPillar = pickBestAverage(pillarTotals);
  const bestHook = pickBestAverage(hookTotals);
  const bestFormat = pickBestAverage(formatShareSaveTotals);
  const bestHour = pickBestAverage(hourScoreTotals);
  const faqSuggestions = clusterRecurringAudienceQuestions(audienceQuestions, {
    ...(options.minFaqClusterSize !== undefined ? { minClusterSize: options.minFaqClusterSize } : {}),
  });

  const insights: string[] = [];
  if (bestPillar) insights.push(`Top performing pillar: "${bestPillar}" (highest engagement + enquiries).`);
  if (bestHook) insights.push(`Best attention hook: "${bestHook}" (highest CTR + 3-second hold).`);
  if (bestFormat) insights.push(`Most shared & saved format: "${bestFormat}".`);
  if (bestHour !== null) insights.push(`Best posting window: ${String(bestHour).padStart(2, '0')}:00 IST.`);
  if (rawAvgResponseMin > 1440 || totalUnanswered > 0) {
    insights.push(
      `Engagement SLA alert: ${totalUnanswered} unanswered messages (avg response ${avgResponseMin} min; target <= 1440 min / 24h).`,
    );
  }
  for (const faq of faqSuggestions.slice(0, 2)) {
    insights.push(
      `${faq.question_count} viewers asked about "${faq.topic_key.replace(/_/g, ' ')}" — auto-suggested a follow-up ${faq.suggested_format}.`,
    );
  }

  return {
    schema_version: '1.0',
    generated_at: now.toISOString(),
    posts_analyzed: n,
    avg_engagement_rate_pct: avgEngRate,
    total_follower_growth: followerGrowth,
    total_dms_received: totalDms,
    total_enquiries_generated: totalEnquiries,
    avg_response_time_minutes: avgResponseMin,
    response_sla_24h_met: rawAvgResponseMin <= 1440 && totalUnanswered === 0,
    total_unanswered_messages: totalUnanswered,
    avg_positive_sentiment_pct: avgPosSent,
    best_pillar: bestPillar,
    best_hook_angle: bestHook,
    most_shared_and_saved_format: bestFormat,
    best_posting_hour_ist: bestHour,
    faq_followup_suggestions: faqSuggestions,
    actionable_insights: insights,
  };
}
