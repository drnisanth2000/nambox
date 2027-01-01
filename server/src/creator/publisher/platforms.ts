// NamBox Creator Pack (Block 3) — Multi-Platform Official OAuth / Postiz Publisher.
// Publishes to YouTube (16:9 + Shorts with `containsSyntheticMedia`), LinkedIn, Facebook, X,
// and Instagram Reels via official APIs or self-hosted Postiz (Decisions 42–44: zero browser bots).
import { createHash } from 'node:crypto';
import type { TargetPlatform } from '../types.js';
import { assertSafePublishEndpointUrl, PublishGateError } from './publishGate.js';

export interface PlatformPublishReceipt {
  platform: TargetPlatform;
  provider: 'postiz' | 'official_oauth' | 'dry_run';
  status: 'published' | 'scheduled';
  post_id: string;
  post_url: string;
  published_at: string;
  contains_synthetic_media: boolean;
  youtube_altered_content_flag: boolean;
  paid_partnership_disclosed: boolean;
}

export interface PlatformPublishRequest {
  episode_id: string;
  episode_code: string;
  title: string;
  platform: TargetPlatform;
  caption: string;
  media_path: string;
  verified_media_bytes?: Buffer | null;
  contains_synthetic_media: boolean;
  is_brand_deal: boolean;
  disclosure_attached: boolean;
  scheduled_at?: string;
}

export interface MultiPlatformPublisher {
  readonly isDryRun: boolean;
  publishToPlatform(req: PlatformPublishRequest): Promise<PlatformPublishReceipt>;
}

export interface PostizPublisherOptions {
  dryRun?: boolean;
  postizBaseUrl?: string;
  postizApiKey?: string;
  allowedPostizHosts?: readonly string[];
  integrationIds?: Partial<Record<TargetPlatform, string>>;
  /** Optional media uploader returning a Postiz media `{ id, path }` reference for video platforms. */
  uploadMedia?: (
    mediaPath: string,
    platform: TargetPlatform,
    verifiedBytes?: Buffer | null,
  ) => Promise<{ id: string; path: string }>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_PLATFORM_URLS: Record<TargetPlatform, (id: string) => string> = {
  youtube_16x9: (id) => `https://youtube.com/watch?v=${id}`,
  youtube_shorts: (id) => `https://youtube.com/shorts/${id}`,
  linkedin: (id) => `https://www.linkedin.com/feed/update/urn:li:share:${id}`,
  facebook: (id) => `https://www.facebook.com/posts/${id}`,
  x: (id) => `https://x.com/i/web/status/${id}`,
  instagram_reels: (id) => `https://www.instagram.com/reel/${id}/`,
};

const PLATFORM_ALLOWED_URL_HOSTS: Record<TargetPlatform, readonly string[]> = {
  youtube_16x9: ['youtube.com', 'youtu.be'],
  youtube_shorts: ['youtube.com', 'youtu.be'],
  linkedin: ['linkedin.com'],
  facebook: ['facebook.com', 'fb.watch'],
  x: ['x.com', 'twitter.com'],
  instagram_reels: ['instagram.com'],
};

const VIDEO_REQUIRED_PLATFORMS = new Set<TargetPlatform>([
  'youtube_16x9',
  'youtube_shorts',
  'instagram_reels',
]);

const DISCLOSURE_FOOTER_SGI =
  'Disclosure: Includes AI-generated / synthetically altered media (India ASCI SGI & MeitY compliant).';
const DISCLOSURE_FOOTER_BRAND = 'Paid Partnership / Sponsored Content (ASCI & FTC disclosed).';

export function buildCompliantCaption(req: PlatformPublishRequest): string {
  const parts = [req.caption.trim()];
  if (req.is_brand_deal && req.disclosure_attached && !/paid partnership|sponsored/i.test(req.caption)) {
    parts.push(DISCLOSURE_FOOTER_BRAND);
  }
  if (req.contains_synthetic_media && !/ASCI SGI|synthetically altered|AI-generated/i.test(req.caption)) {
    parts.push(DISCLOSURE_FOOTER_SGI);
  }
  return parts.filter(Boolean).join('\n\n');
}

function sanitizeReturnedPostUrl(rawUrl: string | undefined, platform: TargetPlatform, fallbackId: string): string {
  if (rawUrl) {
    try {
      const checked = assertSafePublishEndpointUrl(rawUrl, PLATFORM_ALLOWED_URL_HOSTS[platform]);
      if (!/[\s()<>]/.test(checked.toString())) {
        return checked.toString();
      }
    } catch {
      // Fall through to deterministic canonical platform URL if provider returns a hostile or malformed URL
    }
  }
  return DEFAULT_PLATFORM_URLS[platform](fallbackId);
}

export function createMultiPlatformPublisher(opts: PostizPublisherOptions = {}): MultiPlatformPublisher {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const now = opts.now ?? (() => new Date());

  return {
    isDryRun: dryRun,
    async publishToPlatform(req) {
      const caption = buildCompliantCaption(req);
      const isYoutube = req.platform === 'youtube_16x9' || req.platform === 'youtube_shorts';
      const ts = now().toISOString();

      if (dryRun) {
        const digest = createHash('sha256')
          .update(`${req.episode_code}:${req.platform}:${req.title}`)
          .digest('hex')
          .slice(0, 12);
        const postId = `dry_${req.platform}_${digest}`;
        return {
          platform: req.platform,
          provider: 'dry_run',
          status: req.scheduled_at ? 'scheduled' : 'published',
          post_id: postId,
          post_url: DEFAULT_PLATFORM_URLS[req.platform](postId),
          published_at: ts,
          contains_synthetic_media: req.contains_synthetic_media,
          youtube_altered_content_flag: isYoutube && req.contains_synthetic_media,
          paid_partnership_disclosed: req.is_brand_deal ? req.disclosure_attached : false,
        };
      }

      if (!opts.postizBaseUrl || !opts.postizApiKey) {
        throw new PublishGateError(
          412,
          'publisher_not_configured',
          'Live publishing requires Postiz base URL and API key (or official OAuth adapter)',
        );
      }

      const allowedHosts = opts.allowedPostizHosts?.length
        ? opts.allowedPostizHosts
        : ['api.postiz.com'];
      const baseParsed = assertSafePublishEndpointUrl(opts.postizBaseUrl, allowedHosts);
      if (baseParsed.search || baseParsed.hash) {
        throw new PublishGateError(
          422,
          'unsafe_endpoint_url',
          'Postiz base URL must not contain query parameters or fragments',
        );
      }
      const endpoint = new URL('/public/v1/posts', baseParsed.origin);

      const integrationId = opts.integrationIds?.[req.platform];
      if (!integrationId) {
        throw new PublishGateError(
          412,
          'missing_platform_integration',
          `No connected Postiz/OAuth integration ID configured for platform "${req.platform}"`,
        );
      }

      let mediaAttachments: Array<{ id: string; path: string }> = [];
      if (VIDEO_REQUIRED_PLATFORMS.has(req.platform)) {
        if (!opts.uploadMedia) {
          throw new PublishGateError(
            412,
            'media_upload_not_configured',
            `Live video publish for "${req.platform}" requires uploadMedia handler to attach ${req.media_path}`,
          );
        }
        const uploaded = await opts.uploadMedia(req.media_path, req.platform, req.verified_media_bytes);
        mediaAttachments = [uploaded];
      }

const POSTIZ_PROVIDER_TYPE: Record<TargetPlatform, string> = {
  youtube_16x9: 'youtube',
  youtube_shorts: 'youtube',
  linkedin: 'linkedin',
  facebook: 'facebook',
  x: 'x',
  instagram_reels: 'instagram',
};

      const payload = {
        type: req.scheduled_at ? 'schedule' : 'now',
        ...(req.scheduled_at ? { date: req.scheduled_at } : {}),
        shortLink: false,
        tags: [],
        posts: [
          {
            integration: { id: integrationId },
            value: [
              {
                content: caption,
                ...(mediaAttachments.length > 0 ? { image: mediaAttachments } : {}),
              },
            ],
            settings: {
              __type: POSTIZ_PROVIDER_TYPE[req.platform],
              ...(isYoutube
                ? {
                    title: req.title.slice(0, 100),
                    type: 'public',
                    selfDeclaredMadeForKids: false,
                    containsSyntheticMedia: req.contains_synthetic_media,
                  }
                : {}),
              ...(req.is_brand_deal ? { paidPartnership: true } : {}),
            },
          },
        ],
      };

      const res = await fetchFn(endpoint.toString(), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'content-type': 'application/json',
          authorization: opts.postizApiKey,
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        throw new PublishGateError(
          412,
          'platform_publish_failed',
          `Postiz publish failed for ${req.platform} (HTTP ${res.status})`,
        );
      }

      type PostizPostItem = {
        id?: string;
        postId?: string;
        releaseURL?: string;
        url?: string;
      };
      const rawBody = (await res.json()) as PostizPostItem | PostizPostItem[];
      const item: PostizPostItem = Array.isArray(rawBody) ? (rawBody[0] ?? {}) : rawBody;
      const postId = item.postId || item.id;
      if (!postId) {
        throw new PublishGateError(
          412,
          'platform_publish_failed',
          `Postiz publish response for ${req.platform} missing postId`,
        );
      }
      const hasLiveUrl = Boolean(item.releaseURL || item.url);
      const postUrl = sanitizeReturnedPostUrl(item.releaseURL || item.url, req.platform, postId);

      return {
        platform: req.platform,
        provider: 'postiz',
        status: req.scheduled_at || !hasLiveUrl ? 'scheduled' : 'published',
        post_id: postId,
        post_url: postUrl,
        published_at: ts,
        contains_synthetic_media: req.contains_synthetic_media,
        youtube_altered_content_flag: isYoutube && req.contains_synthetic_media,
        paid_partnership_disclosed: req.is_brand_deal ? req.disclosure_attached : false,
      };
    },
  };
}
