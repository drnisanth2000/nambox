// NamBox Creator Pack (Block 4) — Free YouTube Data API v3 Outlier Engine (replaces paid VidIQ).
// Computes `outlier_ratio = views / channel_median_views` across competitor/niche channels
// within the free 10,000 units/day YouTube Data API v3 quota.
// Passes YouTube API key via `X-Goog-Api-Key` header (never query string — AGENTS.md Rule 2).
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

const SAFE_CHANNEL_ID_RE = /^[A-Za-z0-9_-]{6,60}$/;
const SAFE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;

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
  const minRatio =
    typeof options.minOutlierRatio === 'number' && Number.isFinite(options.minOutlierRatio) && options.minOutlierRatio >= 0
      ? options.minOutlierRatio
      : 3.0;
  const minViews =
    typeof options.minViews === 'number' && Number.isFinite(options.minViews) && options.minViews >= 0
      ? Math.trunc(options.minViews)
      : 1000;
  const rawLimit =
    typeof options.limit === 'number' && Number.isFinite(options.limit)
      ? Math.trunc(options.limit)
      : 20;
  const limit = Math.max(1, Math.min(rawLimit, 100));

  // Deduplicate by video_id and filter invalid view counts
  const seenVideoIds = new Set<string>();
  const byChannel = new Map<string, RawChannelVideoStat[]>();
  for (const v of videos) {
    if (!SAFE_VIDEO_ID_RE.test(v.video_id) || seenVideoIds.has(v.video_id)) continue;
    if (!Number.isFinite(v.views) || v.views < 0) continue;
    seenVideoIds.add(v.video_id);
    const list = byChannel.get(v.channel_id) ?? [];
    list.push({ ...v, views: Math.trunc(v.views) });
    byChannel.set(v.channel_id, list);
  }

  const candidates: OutlierCandidate[] = [];
  for (const channelVideos of byChannel.values()) {
    const median = computeMedian(channelVideos.map((v) => v.views));
    if (median < 1) continue;

    for (const v of channelVideos) {
      if (v.views < minViews) continue;
      const rawRatio = v.views / median;
      if (!Number.isFinite(rawRatio) || rawRatio < minRatio) continue;
      const ratio = Number(rawRatio.toFixed(2));
      const cleanTitle = v.title.trim().slice(0, 180);
      const cleanChannelTitle = (v.channel_title.trim() || v.channel_id).slice(0, 120);
      const pillar = classifyPillarFromTitle(cleanTitle);
      const parsed = OutlierCandidateSchema.safeParse({
        video_id: v.video_id,
        channel_id: v.channel_id,
        channel_title: cleanChannelTitle,
        title: cleanTitle,
        published_at: v.published_at,
        views: v.views,
        channel_median_views: median,
        outlier_ratio: ratio,
        pillar,
        suggested_hook: `Evidence-backed breakdown for busy doctors: ${cleanTitle.slice(0, 120)}`,
        video_url: `https://www.youtube.com/watch?v=${encodeURIComponent(v.video_id)}`,
      });
      if (parsed.success) {
        candidates.push(parsed.data);
      }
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

export function createYoutubeOutlierScanner(opts: YoutubeOutlierScannerOptions = {}) {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return {
    async scanChannels(
      channelIds: readonly string[],
      scanOpts: { minOutlierRatio?: number; minViews?: number; limit?: number } = {},
    ): Promise<OutlierCandidate[]> {
      const uniqueChannels = [...new Set(channelIds.map((c) => c.trim()).filter(Boolean))];
      if (dryRun) {
        const subset =
          uniqueChannels.length > 0
            ? SYNTHETIC_CHANNEL_VIDEOS.filter((v) => uniqueChannels.includes(v.channel_id))
            : SYNTHETIC_CHANNEL_VIDEOS;
        return scoreOutlierVideos(subset, scanOpts);
      }

      const apiKey = opts.apiKey?.trim();
      if (!apiKey) {
        throw new CreatorAnalyticsError(
          412,
          'youtube_api_key_missing',
          'Live YouTube Outlier Scanner requires a YouTube Data API v3 key',
        );
      }

      if (uniqueChannels.length === 0 || uniqueChannels.length > 25) {
        throw new CreatorAnalyticsError(422, 'invalid_channel_list', 'Provide between 1 and 25 unique channel IDs');
      }

      const apiHeaders = { 'X-Goog-Api-Key': apiKey };
      const allRaw: RawChannelVideoStat[] = [];

      for (const channelId of uniqueChannels) {
        if (!SAFE_CHANNEL_ID_RE.test(channelId)) {
          throw new CreatorAnalyticsError(422, 'invalid_channel_id', `Invalid YouTube channel ID: "${channelId}"`);
        }

        const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
        searchUrl.searchParams.set('part', 'snippet');
        searchUrl.searchParams.set('channelId', channelId);
        searchUrl.searchParams.set('type', 'video');
        searchUrl.searchParams.set('order', 'date');
        searchUrl.searchParams.set('maxResults', '15');

        const searchRes = await fetchFn(searchUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: apiHeaders,
        });
        if (!searchRes.ok) {
          throw new CreatorAnalyticsError(
            412,
            'youtube_api_failed',
            `YouTube search API failed for ${channelId} (HTTP ${searchRes.status})`,
          );
        }
        const searchJson = (await searchRes.json()) as {
          items?: Array<{ id?: { videoId?: string } }>;
        };
        const videoIds = [
          ...new Set(
            (searchJson.items ?? [])
              .map((i) => i.id?.videoId)
              .filter((id): id is string => typeof id === 'string' && SAFE_VIDEO_ID_RE.test(id)),
          ),
        ].slice(0, 50);
        if (videoIds.length === 0) continue;

        const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
        videosUrl.searchParams.set('part', 'snippet,statistics');
        videosUrl.searchParams.set('id', videoIds.join(','));

        const videosRes = await fetchFn(videosUrl.toString(), {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: apiHeaders,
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
          if (!item.id || !SAFE_VIDEO_ID_RE.test(item.id) || !item.snippet?.title || !item.snippet.publishedAt) {
            continue;
          }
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
