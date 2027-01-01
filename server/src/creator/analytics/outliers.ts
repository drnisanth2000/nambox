// NamBox Creator Pack (Block 4) — Free YouTube Data API v3 Outlier Engine (replaces paid VidIQ).
// Computes `outlier_ratio = views / channel_median_views` across competitor/niche channels
// within the free 10,000 units/day YouTube Data API v3 quota.
import type { CreatorPillar } from '../types.js';
import {
  CreatorAnalyticsError,
  OutlierCandidateSchema,
  type OutlierCandidate,
} from './types.js';

export interface RawChannelVideoStat {
  video_id: string;
  channel_id: string;
  channel_title: string;
  title: string;
  published_at: string;
  views: number;
}

export function computeMedian(values: readonly number[]): number {
  const clean = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) return clean[mid]!;
  return (clean[mid - 1]! + clean[mid]!) / 2;
}

export function classifyPillarFromTitle(title: string): CreatorPillar {
  const lower = title.toLowerCase();
  if (/\b(ai|llm|chatgpt|claude|automation|agent|scribe|prompt|emr)\b/.test(lower)) {
    return 'ai_in_healthcare';
  }
  if (/\b(tax|sip|mutual fund|index fund|invest|wealth|salary|nps|ppf|finance|money|retire)\b/.test(lower)) {
    return 'finance_for_doctors';
  }
  if (/\b(meditation|mindfulness|spirituality|breathwork|burnout|meaning|purpose|calm|gita)\b/.test(lower)) {
    return 'health_and_spirituality';
  }
  return 'wellness_healthcare';
}

export function scoreOutlierVideos(
  videos: readonly RawChannelVideoStat[],
  options: { minOutlierRatio?: number; minViews?: number; limit?: number } = {},
): OutlierCandidate[] {
  const minRatio = options.minOutlierRatio ?? 3.0;
  const minViews = options.minViews ?? 1000;
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));

  // Group by channel so each video is normalized against its own channel's baseline median
  const byChannel = new Map<string, RawChannelVideoStat[]>();
  for (const v of videos) {
    const list = byChannel.get(v.channel_id) ?? [];
    list.push(v);
    byChannel.set(v.channel_id, list);
  }

  const candidates: OutlierCandidate[] = [];
  for (const channelVideos of byChannel.values()) {
    const median = computeMedian(channelVideos.map((v) => v.views));
    if (median < 1) continue;

    for (const v of channelVideos) {
      if (v.views < minViews) continue;
      const ratio = Number((v.views / median).toFixed(2));
      if (ratio < minRatio) continue;
      const pillar = classifyPillarFromTitle(v.title);
      candidates.push(
        OutlierCandidateSchema.parse({
          video_id: v.video_id,
          channel_id: v.channel_id,
          channel_title: v.channel_title,
          title: v.title,
          published_at: v.published_at,
          views: v.views,
          channel_median_views: median,
          outlier_ratio: ratio,
          pillar,
          suggested_hook: `Evidence-backed breakdown for busy doctors: ${v.title.slice(0, 120)}`,
          video_url: `https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`,
        }),
      );
    }
  }

  return candidates.sort((a, b) => b.outlier_ratio - a.outlier_ratio || b.views - a.views).slice(0, limit);
}

export interface YoutubeOutlierScannerOptions {
  dryRun?: boolean;
  apiKey?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const SYNTHETIC_CHANNEL_VIDEOS: RawChannelVideoStat[] = [
  {
    video_id: 'synVidAi001',
    channel_id: 'UC_SYN_HEALTH_AI',
    channel_title: 'Synthetic MedTech Weekly',
    title: 'How Busy Doctors Save 2 Hours a Day with Privacy-Safe AI Workflows',
    published_at: '2026-12-20T10:00:00Z',
    views: 92000,
  },
  {
    video_id: 'synVidAi002',
    channel_id: 'UC_SYN_HEALTH_AI',
    channel_title: 'Synthetic MedTech Weekly',
    title: 'Clinic Scheduling Software Overview',
    published_at: '2026-12-10T10:00:00Z',
    views: 18000,
  },
  {
    video_id: 'synVidAi003',
    channel_id: 'UC_SYN_HEALTH_AI',
    channel_title: 'Synthetic MedTech Weekly',
    title: 'Hospital Admin Checklist 2026',
    published_at: '2026-12-01T10:00:00Z',
    views: 16000,
  },
  {
    video_id: 'synVidFin001',
    channel_id: 'UC_SYN_DOC_FIN',
    channel_title: 'Synthetic Physician Wealth',
    title: 'Why 70% of Doctors Overpay Tax — Simple Index Fund & SIP Blueprint',
    published_at: '2026-12-22T10:00:00Z',
    views: 115000,
  },
  {
    video_id: 'synVidFin002',
    channel_id: 'UC_SYN_DOC_FIN',
    channel_title: 'Synthetic Physician Wealth',
    title: 'Quarterly Portfolio Rebalance Basics',
    published_at: '2026-12-12T10:00:00Z',
    views: 24000,
  },
  {
    video_id: 'synVidFin003',
    channel_id: 'UC_SYN_DOC_FIN',
    channel_title: 'Synthetic Physician Wealth',
    title: 'Clinic Lease Negotiation Notes',
    published_at: '2026-12-02T10:00:00Z',
    views: 22000,
  },
];

const SAFE_CHANNEL_ID_RE = /^[A-Za-z0-9_-]{6,60}$/;

export function createYoutubeOutlierScanner(opts: YoutubeOutlierScannerOptions = {}) {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return {
    async scanChannels(
      channelIds: readonly string[],
      scanOpts: { minOutlierRatio?: number; minViews?: number; limit?: number } = {},
    ): Promise<OutlierCandidate[]> {
      if (dryRun) {
        return scoreOutlierVideos(SYNTHETIC_CHANNEL_VIDEOS, scanOpts);
      }

      const apiKey = opts.apiKey?.trim();
      if (!apiKey) {
        throw new CreatorAnalyticsError(
          412,
          'youtube_api_key_missing',
          'Live YouTube Outlier Scanner requires a YouTube Data API v3 key',
        );
      }
      if (channelIds.length === 0 || channelIds.length > 25) {
        throw new CreatorAnalyticsError(422, 'invalid_channel_list', 'Provide between 1 and 25 channel IDs');
      }

      const allRaw: RawChannelVideoStat[] = [];

      for (const rawId of channelIds) {
        const channelId = rawId.trim();
        if (!SAFE_CHANNEL_ID_RE.test(channelId)) {
          throw new CreatorAnalyticsError(422, 'invalid_channel_id', `Invalid YouTube channel ID: "${channelId}"`);
        }

        const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
        searchUrl.searchParams.set('part', 'snippet');
        searchUrl.searchParams.set('channelId', channelId);
        searchUrl.searchParams.set('type', 'video');
        searchUrl.searchParams.set('order', 'date');
        searchUrl.searchParams.set('maxResults', '15');
        searchUrl.searchParams.set('key', apiKey);

        const searchRes = await fetchFn(searchUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!searchRes.ok) {
          throw new CreatorAnalyticsError(
            412,
            'youtube_api_failed',
            `YouTube search API failed for ${channelId} (HTTP ${searchRes.status})`,
          );
        }
        const searchJson = (await searchRes.json()) as {
          items?: Array<{
            id?: { videoId?: string };
            snippet?: { title?: string; channelTitle?: string; publishedAt?: string };
          }>;
        };
        const videoIds = (searchJson.items ?? [])
          .map((i) => i.id?.videoId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (videoIds.length === 0) continue;

        const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
        videosUrl.searchParams.set('part', 'snippet,statistics');
        videosUrl.searchParams.set('id', videoIds.join(','));
        videosUrl.searchParams.set('key', apiKey);

        const videosRes = await fetchFn(videosUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!videosRes.ok) {
          throw new CreatorAnalyticsError(
            412,
            'youtube_api_failed',
            `YouTube videos API failed for ${channelId} (HTTP ${videosRes.status})`,
          );
        }
        const videosJson = (await videosRes.json()) as {
          items?: Array<{
            id?: string;
            snippet?: { title?: string; channelTitle?: string; publishedAt?: string };
            statistics?: { viewCount?: string };
          }>;
        };
        for (const item of videosJson.items ?? []) {
          if (!item.id || !item.snippet?.title || !item.snippet.publishedAt) continue;
          allRaw.push({
            video_id: item.id,
            channel_id: channelId,
            channel_title: item.snippet.channelTitle || channelId,
            title: item.snippet.title,
            published_at: item.snippet.publishedAt,
            views: Number.parseInt(item.statistics?.viewCount ?? '0', 10) || 0,
          });
        }
      }

      return scoreOutlierVideos(allRaw, scanOpts);
    },
  };
}
