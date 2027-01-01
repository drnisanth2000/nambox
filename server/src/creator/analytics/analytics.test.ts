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
    const outliers = await scanner.scanChannels(['UC_SYN_HEALTH_AI', 'UC_SYN_DOC_FIN']);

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

  it('passes adversarial regressions: live restart dedup via DB query, X-Goog-Api-Key header, NaN/bad-title resilience, and >1000x outlier promotion', async () => {
    // 1. Live Notion restart dedup: fresh adapter queries /databases/:id/query and skips existing URL with ZERO POST /v1/pages
    const notionCalls: string[] = [];
    const restartedNotion = createNotionKanbanAdapter({
      dryRun: false,
      notionToken: 'synthetic_notion_token',
      databaseId: '01234567-89ab-cdef-0123-456789abcdef',
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        notionCalls.push(url);
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                last_edited_time: FIXED_NOW.toISOString(),
                properties: {
                  Title: { title: [{ plain_text: 'Existing Viral Outlier' }] },
                  Pillar: { select: { name: 'ai_in_healthcare' } },
                  Stage: { select: { name: 'Backlog' } },
                  Priority: { select: { name: 'high' } },
                  OutlierScore: { number: 1500 },
                  SourceURL: { url: 'https://www.youtube.com/watch?v=viral1500x' },
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
      now: () => FIXED_NOW,
    });

    const viralOutlier = {
      video_id: 'viral1500x',
      channel_id: 'UC_SYN_VIRAL',
      channel_title: 'Synthetic Channel',
      title: 'Existing Viral Outlier',
      published_at: FIXED_NOW.toISOString(),
      views: 1500000,
      channel_median_views: 1000,
      outlier_ratio: 1500,
      pillar: 'ai_in_healthcare' as const,
      suggested_hook: 'Evidence-backed breakdown: Existing Viral Outlier',
      video_url: 'https://www.youtube.com/watch?v=viral1500x',
    };
    const dedupRes = await syncOutliersToNotionBacklog(restartedNotion, [viralOutlier], {
      maxToPromote: Number.NaN,
    });
    expect(dedupRes.promoted).toHaveLength(0);
    expect(dedupRes.skipped_existing).toBe(1);
    expect(notionCalls).toHaveLength(1);
    expect(notionCalls[0]).toContain('/databases/');

    // 2. Live YouTube API sends key ONLY via X-Goog-Api-Key header (never in URL query string)
    const ytRequests: Array<{ url: string; headerKey: string | null }> = [];
    const liveYt = createYoutubeOutlierScanner({
      dryRun: false,
      apiKey: 'synthetic_yt_key_never_in_url',
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        ytRequests.push({ url, headerKey: headers.get('X-Goog-Api-Key') });
        if (url.includes('/search')) {
          return new Response(
            JSON.stringify({
              items: [{ id: { videoId: 'vidOk001' } }, { id: { videoId: 'vidBase1' } }, { id: { videoId: 'vidBad2' } }],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'vidOk001',
                snippet: { title: 'AI Workflow for Busy Doctors', channelTitle: 'SynCh', publishedAt: FIXED_NOW.toISOString() },
                statistics: { viewCount: '50000' },
              },
              {
                id: 'vidBase1',
                snippet: { title: 'Clinic Notes Overview', channelTitle: 'SynCh', publishedAt: FIXED_NOW.toISOString() },
                statistics: { viewCount: '10000' },
              },
              {
                id: 'vidBad2',
                snippet: { title: 'AI', channelTitle: 'SynCh', publishedAt: FIXED_NOW.toISOString() }, // <3 chars: safely skipped!
                statistics: { viewCount: '1000' },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    const scanned = await liveYt.scanChannels(['UC_SYN_DUP_1', 'UC_SYN_DUP_1'], {
      minOutlierRatio: Number.NaN,
      minViews: Number.NaN,
      limit: Number.NaN,
    });
    expect(ytRequests).toHaveLength(2); // Deduplicated duplicate channelId!
    for (const r of ytRequests) {
      expect(r.url).not.toContain('synthetic_yt_key_never_in_url');
      expect(r.url).not.toContain('key=');
      expect(r.headerKey).toBe('synthetic_yt_key_never_in_url');
    }
    expect(scanned).toHaveLength(1);
    expect(scanned[0]?.video_id).toBe('vidOk001');
    expect(scanned[0]?.outlier_ratio).toBe(5);

    // 3. >1000x outlier promotes cleanly into dry-run Notion adapter without ZodError
    const dryAdapter = createNotionKanbanAdapter({ dryRun: true, now: () => FIXED_NOW });
    const highRatioRes = await syncOutliersToNotionBacklog(dryAdapter, [viralOutlier], {
      maxToPromote: Number.NaN,
    });
    expect(highRatioRes.promoted).toHaveLength(1);
    expect(highRatioRes.promoted[0]?.outlier_score).toBe(1500);
  });
});
