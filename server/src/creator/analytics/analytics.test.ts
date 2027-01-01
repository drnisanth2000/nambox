// End-to-end test suite for NamBox Creator Pack (Block 4 — Notion Kanban, YouTube Outlier Engine & Weekly Scorecard).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { describe, expect, it } from 'vitest';
import {
  buildWeeklyAnalyticsScorecard,
  computeMedian,
  createNotionKanbanAdapter,
  createYoutubeOutlierScanner,
  scoreOutlierVideos,
  syncOutliersToNotionBacklog,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

describe('Creator Pack Block 4 — Notion Kanban, YouTube Outlier Engine & Weekly Scorecard', () => {
  it('computes channel-median outlier ratios (>=3x) and classifies pillars cleanly', async () => {
    expect(computeMedian([])).toBe(0);
    expect(computeMedian([100, 300, 200])).toBe(200);
    expect(computeMedian([100, 200, 300, 400])).toBe(250);

    const scanner = createYoutubeOutlierScanner({ dryRun: true });
    const outliers = await scanner.scanChannels(['UC_SYN_HEALTH_AI', 'UC_SYN_DOC_FIN'], {
      minOutlierRatio: 3.0,
    });

    expect(outliers).toHaveLength(2);
    expect(outliers[0]?.outlier_ratio).toBeGreaterThanOrEqual(4.5);
    expect(outliers.some((o) => o.pillar === 'ai_in_healthcare')).toBe(true);
    expect(outliers.some((o) => o.pillar === 'finance_for_doctors')).toBe(true);

    // Zero-median channel safely skipped without NaN/Infinity
    const zeroSafe = scoreOutlierVideos([
      {
        video_id: 'zero1',
        channel_id: 'UC_ZERO',
        channel_title: 'Zero Channel',
        title: 'AI Test Video',
        published_at: FIXED_NOW.toISOString(),
        views: 0,
      },
    ]);
    expect(zeroSafe).toEqual([]);
  });

  it('runs the full 6-stage Notion Kanban lifecycle and promotes outliers idempotently without duplicates', async () => {
    const adapter = createNotionKanbanAdapter({ dryRun: true, now: () => FIXED_NOW });
    const scanner = createYoutubeOutlierScanner({ dryRun: true });
    const outliers = await scanner.scanChannels(['UC_SYN_HEALTH_AI']);

    const firstSync = await syncOutliersToNotionBacklog(adapter, outliers);
    expect(firstSync.promoted).toHaveLength(2);
    expect(firstSync.skipped_existing).toBe(0);

    // Running weekly cron again creates ZERO duplicate Notion cards
    const secondSync = await syncOutliersToNotionBacklog(adapter, outliers);
    expect(secondSync.promoted).toHaveLength(0);
    expect(secondSync.skipped_existing).toBe(2);

    const card = firstSync.promoted[0]!;
    expect(card.stage).toBe('Backlog');
    expect(card.priority).toBe('high');

    const ready = await adapter.transitionStage(card.id, 'ready_to_script');
    expect(ready.stage).toBe('Ready to Script');
    const awaiting = await adapter.transitionStage(card.id, 'draft_created', 'EP002');
    expect(awaiting.stage).toBe('Awaiting Approval');
    expect(awaiting.episode_code).toBe('EP002');
    const rendering = await adapter.transitionStage(card.id, 'production_approved');
    expect(rendering.stage).toBe('Rendering');
    const scheduled = await adapter.transitionStage(card.id, 'publish_scheduled');
    expect(scheduled.stage).toBe('Scheduled');
    const archived = await adapter.transitionStage(card.id, 'archived');
    expect(archived.stage).toBe('Published & Archived');
  });

  it('builds 48h/7d Weekly Analytics Scorecard with normalized theme weights and winning pillar/hook', async () => {
    const scanner = createYoutubeOutlierScanner({ dryRun: true });
    const outliers = await scanner.scanChannels(['UC_SYN_HEALTH_AI']);

    const scorecard = buildWeeklyAnalyticsScorecard(
      [
        {
          episode_code: 'EP001',
          window: '7d',
          pillar: 'ai_in_healthcare',
          visual_theme: 'vox_paper',
          hook_angle: 'practical_guide',
          youtube_views: 18500,
          youtube_ctr_pct: 7.4,
          avg_view_duration_pct: 58.2,
          shorts_views: 42000,
          linkedin_impressions: 12000,
          instagram_plays: 19000,
          astro_blog_visits: 1400,
          lead_magnet_optins: 86,
          affiliate_clicks: 34,
        },
        {
          episode_code: 'EP002',
          window: '7d',
          pillar: 'finance_for_doctors',
          visual_theme: 'magnates_dark',
          hook_angle: 'contrarian_stat',
          youtube_views: 9200,
          youtube_ctr_pct: 5.1,
          avg_view_duration_pct: 49.0,
          shorts_views: 15000,
          linkedin_impressions: 4200,
          instagram_plays: 7800,
          astro_blog_visits: 520,
          lead_magnet_optins: 22,
          affiliate_clicks: 11,
        },
      ],
      outliers,
      { now: FIXED_NOW },
    );

    expect(scorecard.episodes_analyzed).toBe(2);
    expect(scorecard.winning_pillar).toBe('ai_in_healthcare');
    expect(scorecard.winning_theme).toBe('vox_paper');
    expect(scorecard.winning_hook_angle).toBe('practical_guide');
    expect(scorecard.theme_weights.vox_paper).toBeGreaterThan(scorecard.theme_weights.magnates_dark);
    expect(scorecard.recommended_actions.length).toBeGreaterThanOrEqual(3);
  });

  it('fails closed in live mode when Notion or YouTube API credentials are missing and works with mocked live fetch', async () => {
    const bareNotion = createNotionKanbanAdapter({ dryRun: false });
    await expect(
      bareNotion.upsertTopic({
        title: 'Live Test Topic',
        pillar: 'ai_in_healthcare',
        stage: 'Backlog',
        priority: 'high',
      }),
    ).rejects.toMatchObject({ status: 412, code: 'notion_not_configured' });

    const bareYt = createYoutubeOutlierScanner({ dryRun: false });
    await expect(bareYt.scanChannels(['UC_SYN_TEST_01'])).rejects.toMatchObject({
      status: 412,
      code: 'youtube_api_key_missing',
    });

    // Mocked live Notion POST
    let calledUrl = '';
    const liveNotion = createNotionKanbanAdapter({
      dryRun: false,
      notionToken: 'synthetic_notion_token',
      databaseId: '01234567-89ab-cdef-0123-456789abcdef',
      fetchFn: async (input) => {
        calledUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return new Response(JSON.stringify({ id: 'fedcba98-7654-3210-fedc-ba9876543210' }), { status: 200 });
      },
      now: () => FIXED_NOW,
    });
    const created = await liveNotion.upsertTopic({
      title: 'Doctor Tax Checklist 2027',
      pillar: 'finance_for_doctors',
      stage: 'Backlog',
      priority: 'high',
    });
    expect(calledUrl).toBe('https://api.notion.com/v1/pages');
    expect(created.id).toBe('fedcba98-7654-3210-fedc-ba9876543210');
  });
});
