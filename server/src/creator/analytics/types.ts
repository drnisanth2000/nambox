// NamBox Creator Pack (Block 4) — Notion Kanban, Free YouTube Outlier Engine & Weekly Analytics Scorecard types.
import { z } from 'zod';
import { CREATOR_PILLARS, VISUAL_THEMES } from '../types.js';

export const NOTION_KANBAN_STAGES = [
  'Backlog',
  'Ready to Script',
  'Awaiting Approval',
  'Rendering',
  'Scheduled',
  'Published & Archived',
] as const;

export type NotionKanbanStage = (typeof NOTION_KANBAN_STAGES)[number];

export const TOPIC_PRIORITIES = ['high', 'medium', 'low'] as const;
export type TopicPriority = (typeof TOPIC_PRIORITIES)[number];

export const HOOK_ANGLES = ['practical_guide', 'curiosity_hook', 'contrarian_stat'] as const;
export type HookAngle = (typeof HOOK_ANGLES)[number];

export class CreatorAnalyticsError extends Error {
  constructor(
    readonly status: 400 | 404 | 412 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CreatorAnalyticsError';
  }
}

const SafeHttpsUrlSchema = z
  .string()
  .url()
  .refine((u) => {
    try {
      const p = new URL(u);
      return p.protocol === 'https:' && !p.username && !p.password;
    } catch {
      return false;
    }
  }, 'URL must use https: with no embedded credentials');

export const NotionTopicCardSchema = z.object({
  id: z.string().min(1).max(80),
  title: z.string().trim().min(3).max(160),
  pillar: z.enum(CREATOR_PILLARS),
  stage: z.enum(NOTION_KANBAN_STAGES),
  priority: z.enum(TOPIC_PRIORITIES),
  outlier_score: z.number().finite().min(0).nullable(),
  source_video_url: SafeHttpsUrlSchema.nullable(),
  episode_code: z.string().regex(/^EP\d{3,}$/).nullable(),
  playlist_id: z.string().min(1).max(80).nullable(),
  notes: z.string().max(2000),
  updated_at: z.string().datetime(),
});
export type NotionTopicCard = z.infer<typeof NotionTopicCardSchema>;

export const OutlierCandidateSchema = z.object({
  video_id: z.string().min(3).max(40),
  channel_id: z.string().min(3).max(60),
  channel_title: z.string().trim().min(1).max(120),
  title: z.string().trim().min(3).max(180),
  published_at: z.string().datetime(),
  views: z.number().int().min(0),
  channel_median_views: z.number().min(1),
  outlier_ratio: z.number().finite().min(0),
  pillar: z.enum(CREATOR_PILLARS),
  suggested_hook: z.string().min(5).max(200),
  video_url: SafeHttpsUrlSchema,
});
export type OutlierCandidate = z.infer<typeof OutlierCandidateSchema>;

export const EpisodeMetricsSnapshotSchema = z.object({
  episode_code: z.string().regex(/^EP\d{3,}$/),
  window: z.enum(['48h', '7d']),
  pillar: z.enum(CREATOR_PILLARS),
  visual_theme: z.enum(VISUAL_THEMES),
  hook_angle: z.enum(HOOK_ANGLES),
  youtube_views: z.number().int().min(0),
  youtube_ctr_pct: z.number().min(0).max(100),
  avg_view_duration_pct: z.number().min(0).max(100),
  shorts_views: z.number().int().min(0),
  linkedin_impressions: z.number().int().min(0),
  instagram_plays: z.number().int().min(0),
  astro_blog_visits: z.number().int().min(0),
  lead_magnet_optins: z.number().int().min(0),
  affiliate_clicks: z.number().int().min(0),
});
export type EpisodeMetricsSnapshot = z.infer<typeof EpisodeMetricsSnapshotSchema>;

export const WeeklyScorecardSchema = z.object({
  schema_version: z.literal('1.0'),
  generated_at: z.string().datetime(),
  window_days: z.number().int().min(1).max(90),
  episodes_analyzed: z.number().int().min(0),
  winning_pillar: z.enum(CREATOR_PILLARS).nullable(),
  winning_theme: z.enum(VISUAL_THEMES).nullable(),
  winning_hook_angle: z.enum(HOOK_ANGLES).nullable(),
  theme_weights: z.record(z.enum(VISUAL_THEMES), z.number().min(0).max(1)),
  top_outliers: z.array(OutlierCandidateSchema),
  recommended_actions: z.array(z.string().min(5)),
});
export type WeeklyScorecard = z.infer<typeof WeeklyScorecardSchema>;
