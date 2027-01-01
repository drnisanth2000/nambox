// NamBox Creator Pack (Block 2) — HeyGen Pro Avatar 6 + Professional Voice Clone Client.
// Official REST API v2 via native Node 22 `fetch()` (zero new runtime npm dependencies).
// Enforces HTTPS allowlisted CDN downloads, `redirect: 'error'`, and bounded download size.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AvatarConfig, StoryboardScene } from '../types.js';
import { assertSafeMediaDownloadUrl, downloadBoundedMediaBytes } from './gate.js';

const HEYGEN_ALLOWED_DOWNLOAD_HOSTS = [
  'heygen.com',
  'heygen.ai',
  'cloudfront.net',
  'amazonaws.com',
] as const;

export interface HeyGenRenderRequest {
  episode_code: string;
  scene: StoryboardScene;
  avatar_config: AvatarConfig;
  output_dir: string;
  alpha_matte?: boolean;
}

export interface HeyGenRenderResult {
  scene_number: number;
  provider_job_id: string;
  video_path: string;
  audio_path: string;
  duration_seconds: number;
  credits_charged: number;
  alpha_matte: boolean;
  dry_run: boolean;
}

export interface HeyGenClient {
  renderAvatarScene(req: HeyGenRenderRequest): Promise<HeyGenRenderResult>;
}

/**
 * Deterministic dry-run client for synthetic CI tests and zero-credit preview validation.
 */
export class DryRunHeyGenClient implements HeyGenClient {
  async renderAvatarScene(req: HeyGenRenderRequest): Promise<HeyGenRenderResult> {
    const pad = String(req.scene.scene_number).padStart(2, '0');
    const videoPath = join(req.output_dir, `heygen_scene_${pad}.mp4`);
    const audioPath = join(req.output_dir, `heygen_scene_${pad}.wav`);
    const duration = Math.max(1, req.scene.end_seconds - req.scene.start_seconds);
    const credits = Number(((duration / 60) * req.avatar_config.credits_per_avatar_minute).toFixed(2));

    await writeFile(
      videoPath,
      Buffer.from(`DRYRUN_HEYGEN_AVATAR6:${req.episode_code}:S${pad}:alpha=${Boolean(req.alpha_matte)}\n`, 'utf8'),
    );
    await writeFile(
      audioPath,
      Buffer.from(`DRYRUN_HEYGEN_PVC_AUDIO:${req.episode_code}:S${pad}\n`, 'utf8'),
    );

    return {
      scene_number: req.scene.scene_number,
      provider_job_id: `dryrun-hg-${req.episode_code.toLowerCase()}-s${pad}`,
      video_path: videoPath,
      audio_path: audioPath,
      duration_seconds: duration,
      credits_charged: credits,
      alpha_matte: Boolean(req.alpha_matte),
      dry_run: true,
    };
  }
}

export interface HttpHeyGenClientOptions {
  apiKey: string;
  baseUrl?: string;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Production HeyGen Pro v2 API client (Avatar 6 Pro + Professional Voice Clone).
 */
export class HttpHeyGenClient implements HeyGenClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts: number;
  private readonly fetchFn: typeof fetch;

  constructor(opts: HttpHeyGenClientOptions) {
    if (!opts.apiKey.trim()) {
      throw new Error('HeyGen API key is required');
    }
    this.apiKey = opts.apiKey.trim();
    this.baseUrl = (opts.baseUrl ?? 'https://api.heygen.com').replace(/\/+$/, '');
    this.pollIntervalMs = opts.pollIntervalMs ?? 5000;
    this.maxPollAttempts = opts.maxPollAttempts ?? 120;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  async renderAvatarScene(req: HeyGenRenderRequest): Promise<HeyGenRenderResult> {
    const pad = String(req.scene.scene_number).padStart(2, '0');
    const duration = Math.max(1, req.scene.end_seconds - req.scene.start_seconds);
    const credits = Number(((duration / 60) * req.avatar_config.credits_per_avatar_minute).toFixed(2));

    const payload = {
      video_inputs: [
        {
          character: {
            type: 'avatar',
            avatar_id: req.avatar_config.avatar_id,
            avatar_style: 'normal',
          },
          voice: {
            type: 'text',
            input_text: req.scene.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim(),
            voice_id: req.avatar_config.voice_id,
          },
          background: req.alpha_matte
            ? { type: 'color', value: '#00FF00' }
            : { type: 'color', value: '#F6F1E7' },
        },
      ],
      dimension: { width: 1920, height: 1080 },
      title: `${req.episode_code}_scene_${pad}`,
    };

    const createRes = await this.fetchFn(`${this.baseUrl}/v2/video/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': this.apiKey,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify(payload),
    });

    if (!createRes.ok) {
      throw new Error(`HeyGen video generate failed with HTTP ${createRes.status}`);
    }

    const createJson = (await createRes.json()) as { data?: { video_id?: string } };
    const videoId = createJson.data?.video_id;
    if (!videoId) {
      throw new Error('HeyGen API did not return a video_id');
    }

    let videoUrl: string | null = null;
    for (let attempt = 0; attempt < this.maxPollAttempts; attempt += 1) {
      const statusRes = await this.fetchFn(
        `${this.baseUrl}/v1/video_status.get?video_id=${encodeURIComponent(videoId)}`,
        {
          headers: { 'X-Api-Key': this.apiKey },
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        },
      );
      if (!statusRes.ok) {
        throw new Error(`HeyGen status poll failed with HTTP ${statusRes.status}`);
      }
      const statusJson = (await statusRes.json()) as {
        data?: { status?: string; video_url?: string; error?: string };
      };
      const st = statusJson.data?.status;
      if (st === 'completed' && statusJson.data?.video_url) {
        videoUrl = statusJson.data.video_url;
        break;
      }
      if (st === 'failed') {
        throw new Error(`HeyGen render failed: ${statusJson.data?.error ?? 'unknown error'}`);
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }

    if (!videoUrl) {
      throw new Error(`HeyGen render timed out for video_id ${videoId}`);
    }

    const safeUrl = assertSafeMediaDownloadUrl(videoUrl, HEYGEN_ALLOWED_DOWNLOAD_HOSTS);
    const bytes = await downloadBoundedMediaBytes(this.fetchFn, safeUrl);
    const videoPath = join(req.output_dir, `heygen_scene_${pad}.mp4`);
    await writeFile(videoPath, bytes);

    return {
      scene_number: req.scene.scene_number,
      provider_job_id: videoId,
      video_path: videoPath,
      // Live FFmpeg reads the audio stream directly from the HeyGen MP4 (no 0-byte placeholder WAV).
      audio_path: videoPath,
      duration_seconds: duration,
      credits_charged: credits,
      alpha_matte: Boolean(req.alpha_matte),
      dry_run: false,
    };
  }
}
