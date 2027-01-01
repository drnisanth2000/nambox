// NamBox Creator Pack (Block 4) — 48h/7d Weekly Analytics Scorecard & Notion Topic Promotion Loop.
import { VISUAL_THEMES, type CreatorPillar, type VisualTheme } from '../types.js';
import type { NotionKanbanAdapter } from './notion.js';
import {
  CreatorAnalyticsError,
  EpisodeMetricsSnapshotSchema,
  OutlierCandidateSchema,
  WeeklyScorecardSchema,
  type EpisodeMetricsSnapshot,
  type HookAngle,
  type NotionTopicCard,
  type OutlierCandidate,
  type WeeklyScorecard,
} from './types.js';

function episodeCompositeScore(s: EpisodeMetricsSnapshot): number {
  return (
    s.youtube_views * 0.01
    + s.youtube_ctr_pct * 12
    + s.avg_view_duration_pct * 10
    + s.shorts_views * 0.002
    + s.linkedin_impressions * 0.005
    + s.instagram_plays * 0.003
    + s.astro_blog_visits * 0.15
    + s.lead_magnet_optins * 25
    + s.affiliate_clicks * 15
  );
}

function pickTopKey<T extends string>(totals: Map<T, number>): T | null {
  let bestKey: T | null = null;
  let bestVal = -Infinity;
  for (const [k, v] of totals.entries()) {
    if (v > bestVal) {
      bestVal = v;
      bestKey = k;
    }
  }
  return bestKey;
}

export function buildWeeklyAnalyticsScorecard(
  rawSnapshots: readonly EpisodeMetricsSnapshot[],
  rawOutliers: readonly OutlierCandidate[],
  options: { windowDays?: number; now?: Date } = {},
): WeeklyScorecard {
  const now = options.now ?? new Date();
  if (Number.isNaN(now.getTime())) {
    throw new CreatorAnalyticsError(422, 'invalid_date', 'Invalid scorecard timestamp');
  }
  const parsedSnapshots = rawSnapshots.map((s) => EpisodeMetricsSnapshotSchema.parse(s));
  // Deduplicate by episode_code (preferring 7d over 48h) so episodes_analyzed counts distinct episodes
  const byEpisode = new Map<string, EpisodeMetricsSnapshot>();
  for (const s of parsedSnapshots) {
    const existing = byEpisode.get(s.episode_code);
    if (!existing || (existing.window === '48h' && s.window === '7d')) {
      byEpisode.set(s.episode_code, s);
    }
  }
  const snapshots = [...byEpisode.values()];
  const outliers = rawOutliers
    .map((o) => OutlierCandidateSchema.parse(o))
    .sort((a, b) => b.outlier_ratio - a.outlier_ratio || b.views - a.views);

  const pillarScores = new Map<CreatorPillar, number>();
  const themeScores = new Map<VisualTheme, number>();
  const hookScores = new Map<HookAngle, number>();

  for (const s of snapshots) {
    const score = episodeCompositeScore(s);
    pillarScores.set(s.pillar, (pillarScores.get(s.pillar) ?? 0) + score);
    themeScores.set(s.visual_theme, (themeScores.get(s.visual_theme) ?? 0) + score);
    hookScores.set(s.hook_angle, (hookScores.get(s.hook_angle) ?? 0) + score);
  }

  const winningPillar = pickTopKey(pillarScores);
  const winningTheme = pickTopKey(themeScores);
  const winningHook = pickTopKey(hookScores);

  const rawThemeTotal = VISUAL_THEMES.reduce((sum, t) => sum + (themeScores.get(t) ?? 0), 0);
  const themeWeights = {} as Record<VisualTheme, number>;
  if (rawThemeTotal <= 0) {
    const equal = Number((1 / VISUAL_THEMES.length).toFixed(4));
    for (const t of VISUAL_THEMES) themeWeights[t] = equal;
  } else {
    const smoothing = rawThemeTotal * 0.15;
    const denom = rawThemeTotal + smoothing * VISUAL_THEMES.length;
    for (const t of VISUAL_THEMES) {
      themeWeights[t] = Number((((themeScores.get(t) ?? 0) + smoothing) / denom).toFixed(4));
    }
  }

  const recommendations: string[] = [];
  if (winningPillar) {
    recommendations.push(`Prioritize "${winningPillar}" episodes next week — highest composite retention + lead conversion.`);
  }
  if (winningTheme) {
    recommendations.push(`Default next storyboard visual_theme to "${winningTheme}" (weight ${Math.round((themeWeights[winningTheme] ?? 0) * 100)}%).`);
  }
  if (winningHook) {
    recommendations.push(`Lead Variant A packaging with "${winningHook}" hook angle in YouTube Test & Compare.`);
  }
  if (outliers.length > 0) {
    const top = outliers[0]!;
    recommendations.push(
      `Script top ${top.outlier_ratio}x outlier ("${top.title.slice(0, 70)}") into Backlog with high priority.`,
    );
  }
  if (recommendations.length === 0) {
    recommendations.push('Collect at least one 48h/7d episode metrics snapshot to calibrate next week weights.');
  }

  return WeeklyScorecardSchema.parse({
    schema_version: '1.0',
    generated_at: now.toISOString(),
    window_days: options.windowDays ?? 7,
    episodes_analyzed: snapshots.length,
    winning_pillar: winningPillar,
    winning_theme: winningTheme,
    winning_hook_angle: winningHook,
    theme_weights: themeWeights,
    top_outliers: outliers.slice(0, 10),
    recommended_actions: recommendations,
  });
}

/**
 * Promotes top outlier topics into the Notion Kanban `Backlog` idempotently (deduplicated by `source_video_url`).
 */
export async function syncOutliersToNotionBacklog(
  adapter: NotionKanbanAdapter,
  outliers: readonly OutlierCandidate[],
  options: { maxToPromote?: number } = {},
): Promise<{ promoted: NotionTopicCard[]; skipped_existing: number }> {
  const rawMax =
    typeof options.maxToPromote === 'number' && Number.isFinite(options.maxToPromote)
      ? Math.trunc(options.maxToPromote)
      : 5;
  const maxPromote = Math.max(1, Math.min(rawMax, 20));
  const promoted: NotionTopicCard[] = [];
  let skippedExisting = 0;

  for (const outlier of outliers.slice(0, maxPromote)) {
    const existing = await adapter.findBySourceUrl(outlier.video_url);
    if (existing) {
      skippedExisting += 1;
      continue;
    }
    const card = await adapter.upsertTopic({
      title: outlier.title.trim().slice(0, 160),
      pillar: outlier.pillar,
      stage: 'Backlog',
      priority: outlier.outlier_ratio >= 4.0 ? 'high' : 'medium',
      outlier_score: outlier.outlier_ratio,
      source_video_url: outlier.video_url,
      notes: `Auto-promoted ${outlier.outlier_ratio}x outlier from ${outlier.channel_title} (${outlier.views} views vs median ${outlier.channel_median_views}). Suggested hook: ${outlier.suggested_hook}`,
    });
    promoted.push(card);
  }

  return { promoted, skipped_existing: skippedExisting };
}
