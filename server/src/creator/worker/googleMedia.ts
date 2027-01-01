// NamBox Creator Pack (Block 2) — Google AI Ultra Media Client:
//   - Nano Banana / Whisk (Gemini Image API) -> 3 A/B Thumbnail base artworks + editorial cutouts
//   - Google Flow / Veo (Video API) -> 20–25% cinematic B-roll clips
// Official REST API via native `fetch()` (zero new runtime npm dependencies).
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PackagingVariant, StoryboardScene, VisualTheme } from '../types.js';

export interface GeneratedImageAsset {
  kind: 'thumbnail' | 'cutout';
  label: string;
  file_path: string;
  prompt: string;
  model: 'google_nano_banana' | 'google_whisk';
  dry_run: boolean;
}

export interface GeneratedBrollAsset {
  scene_number: number;
  file_path: string;
  prompt: string;
  duration_seconds: number;
  model: 'google_veo_flow';
  dry_run: boolean;
}

export interface GoogleMediaClient {
  generateThumbnailVariant(input: {
    episode_code: string;
    variant: PackagingVariant;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset>;

  generateEditorialCutout(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset>;

  generateVeoBroll(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedBrollAsset>;
}

/**
 * Deterministic dry-run client for synthetic CI & offline validation.
 */
export class DryRunGoogleMediaClient implements GoogleMediaClient {
  async generateThumbnailVariant(input: {
    episode_code: string;
    variant: PackagingVariant;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset> {
    const fileName = `thumbnail_${input.variant.variant.toLowerCase()}.png`;
    const filePath = join(input.output_dir, fileName);
    const prompt = `Editorial documentary thumbnail (${input.theme}) for "${input.variant.title}" with bold hook "${input.variant.thumbnail_hook}", paper grain texture, clean visual hierarchy, no cluttered text.`;
    await writeFile(filePath, Buffer.from(`DRYRUN_NANO_BANANA_THUMB:${input.episode_code}:${input.variant.variant}\n`, 'utf8'));
    return {
      kind: 'thumbnail',
      label: `thumbnail_${input.variant.variant.toLowerCase()}`,
      file_path: filePath,
      prompt,
      model: 'google_nano_banana',
      dry_run: true,
    };
  }

  async generateEditorialCutout(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset> {
    const pad = String(input.scene.scene_number).padStart(2, '0');
    const filePath = join(input.output_dir, `cutout_scene_${pad}.png`);
    const prompt = `Torn-paper editorial cutout illustration (${input.theme}) for ${input.scene.visual_what}: ${input.scene.exact_on_screen_how}`;
    await writeFile(filePath, Buffer.from(`DRYRUN_NANO_BANANA_CUTOUT:${input.episode_code}:S${pad}\n`, 'utf8'));
    return {
      kind: 'cutout',
      label: `cutout_scene_${pad}`,
      file_path: filePath,
      prompt,
      model: 'google_nano_banana',
      dry_run: true,
    };
  }

  async generateVeoBroll(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedBrollAsset> {
    const pad = String(input.scene.scene_number).padStart(2, '0');
    const filePath = join(input.output_dir, `veo_broll_scene_${pad}.mp4`);
    const duration = Math.min(8, Math.max(4, input.scene.end_seconds - input.scene.start_seconds));
    const prompt = `Cinematic 16:9 editorial documentary B-roll (${input.theme}), subtle 35mm film grain, no readable patient text: ${input.scene.exact_on_screen_how}`;
    await writeFile(filePath, Buffer.from(`DRYRUN_GOOGLE_VEO_FLOW:${input.episode_code}:S${pad}\n`, 'utf8'));
    return {
      scene_number: input.scene.scene_number,
      file_path: filePath,
      prompt,
      duration_seconds: duration,
      model: 'google_veo_flow',
      dry_run: true,
    };
  }
}

export interface HttpGoogleMediaClientOptions {
  apiKey: string;
  imageModel?: string;
  videoModel?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Live Gemini API client for Nano Banana (image generation) and Veo / Flow (B-roll video).
 */
export class HttpGoogleMediaClient implements GoogleMediaClient {
  private readonly apiKey: string;
  private readonly imageModel: string;
  private readonly videoModel: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: HttpGoogleMediaClientOptions) {
    if (!opts.apiKey.trim()) {
      throw new Error('Google Gemini API key is required');
    }
    this.apiKey = opts.apiKey.trim();
    this.imageModel = opts.imageModel ?? 'gemini-2.5-flash-image';
    this.videoModel = opts.videoModel ?? 'veo-3.0-generate-preview';
    this.baseUrl = (opts.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  private async generateImage(prompt: string, outPath: string): Promise<void> {
    const res = await this.fetchFn(
      `${this.baseUrl}/models/${encodeURIComponent(this.imageModel)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] },
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`Google Nano Banana image generation failed with HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
    };
    const b64 = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData?.data;
    if (!b64) {
      throw new Error('Google Nano Banana API returned no image payload');
    }
    await writeFile(outPath, Buffer.from(b64, 'base64'));
  }

  async generateThumbnailVariant(input: {
    episode_code: string;
    variant: PackagingVariant;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset> {
    const filePath = join(input.output_dir, `thumbnail_${input.variant.variant.toLowerCase()}.png`);
    const prompt = `16:9 editorial documentary YouTube thumbnail (${input.theme} palette) for "${input.variant.title}". Visual hook concept: ${input.variant.thumbnail_hook}. Warm paper grain, dramatic lighting, crisp focal subject, minimal words.`;
    await this.generateImage(prompt, filePath);
    return {
      kind: 'thumbnail',
      label: `thumbnail_${input.variant.variant.toLowerCase()}`,
      file_path: filePath,
      prompt,
      model: 'google_nano_banana',
      dry_run: false,
    };
  }

  async generateEditorialCutout(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedImageAsset> {
    const pad = String(input.scene.scene_number).padStart(2, '0');
    const filePath = join(input.output_dir, `cutout_scene_${pad}.png`);
    const prompt = `Editorial paper-cutout illustration (${input.theme}) on clean neutral paper for ${input.scene.visual_what}. ${input.scene.exact_on_screen_how}`;
    await this.generateImage(prompt, filePath);
    return {
      kind: 'cutout',
      label: `cutout_scene_${pad}`,
      file_path: filePath,
      prompt,
      model: 'google_nano_banana',
      dry_run: false,
    };
  }

  async generateVeoBroll(input: {
    episode_code: string;
    scene: StoryboardScene;
    theme: VisualTheme;
    output_dir: string;
  }): Promise<GeneratedBrollAsset> {
    const pad = String(input.scene.scene_number).padStart(2, '0');
    const filePath = join(input.output_dir, `veo_broll_scene_${pad}.mp4`);
    const duration = Math.min(8, Math.max(4, input.scene.end_seconds - input.scene.start_seconds));
    const prompt = `Cinematic 16:9 editorial documentary B-roll (${input.theme}), subtle 35mm grain, zero readable patient details: ${input.scene.exact_on_screen_how}`;

    const res = await this.fetchFn(
      `${this.baseUrl}/models/${encodeURIComponent(this.videoModel)}:predictLongRunning`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          instances: [{ prompt }],
          parameters: { aspectRatio: '16:9', durationSeconds: duration },
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`Google Veo/Flow B-roll request failed with HTTP ${res.status}`);
    }
    const opJson = (await res.json()) as { response?: { generatedVideos?: Array<{ video?: { uri?: string } }> } };
    const uri = opJson.response?.generatedVideos?.[0]?.video?.uri;
    if (uri) {
      const dl = await this.fetchFn(uri, { headers: { 'x-goog-api-key': this.apiKey } });
      if (!dl.ok) throw new Error(`Failed to download Veo clip (HTTP ${dl.status})`);
      await writeFile(filePath, Buffer.from(await dl.arrayBuffer()));
    } else {
      await writeFile(filePath, Buffer.from(JSON.stringify(opJson, null, 2), 'utf8'));
    }

    return {
      scene_number: input.scene.scene_number,
      file_path: filePath,
      prompt,
      duration_seconds: duration,
      model: 'google_veo_flow',
      dry_run: false,
    };
  }
}
