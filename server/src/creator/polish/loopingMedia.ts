// NamBox Creator Pack (Block 7A) — Looping Motion-Graphics GIF/MP4, 9:16 Safe-Zone QA,
// Carousel Micro-Hooks, Auto `alt_text`, and LinkedIn Multi-Page 1080x1350 PDF Manifest.
// Costs $0 extra AI credits — reuses rendered HyperFrames Scene 2 (paper_highlight) / Scene 3 (animated_chart).
import { CreatorPolishError, sanitizeSingleLine } from './types.js';

export type LoopingGifPreset = 'x_feed' | 'email_blog';

export interface LoopingMediaPlan {
  gif_preset: LoopingGifPreset;
  duration_seconds: number;
  max_bytes: number;
  width_px: number;
  fps: number;
  ffmpeg_gif_args: string[];
  ffmpeg_mp4_4x5_args: string[];
  alt_text: string;
}

const SAFE_MEDIA_FILENAME_RE = /^[A-Za-z0-9_./-]{1,240}$/;

function assertSafeLocalFilePath(p: string, label: string): string {
  const trimmed = p.trim();
  if (
    !SAFE_MEDIA_FILENAME_RE.test(trimmed)
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.includes('//')
  ) {
    throw new CreatorPolishError(422, 'invalid_media_path', `Unsafe ${label} path: "${p}"`);
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith('-')) {
      throw new CreatorPolishError(422, 'invalid_media_path', `Unsafe ${label} path segment: "${p}"`);
    }
  }
  return trimmed;
}

/**
 * Builds deterministic 2-pass FFmpeg palettegen/paletteuse args for a 5–6s looping motion-graphics GIF
 * (X feed `< 8 MB` at 1200px wide, or Listmonk email / Astro blog `< 2 MB` at 800px wide)
 * AND a crisp 1080x1350 (4:5) muted H.264 looping MP4 for LinkedIn, Instagram, and Facebook.
 */
export function buildLoopingMotionCardPlan(input: {
  source_scene_mp4: string;
  output_gif_path: string;
  output_mp4_4x5_path: string;
  preset: LoopingGifPreset;
  headline: string;
  duration_seconds?: number;
}): LoopingMediaPlan {
  const src = assertSafeLocalFilePath(input.source_scene_mp4, 'source_scene_mp4');
  const outGif = assertSafeLocalFilePath(input.output_gif_path, 'output_gif_path');
  const outMp4 = assertSafeLocalFilePath(input.output_mp4_4x5_path, 'output_mp4_4x5_path');
  const rawDur = input.duration_seconds ?? 5;
  const duration =
    typeof rawDur === 'number' && Number.isFinite(rawDur)
      ? Math.max(3, Math.min(8, Math.round(rawDur)))
      : 5;

  const isEmail = input.preset === 'email_blog';
  const widthPx = isEmail ? 800 : 1200;
  const fps = isEmail ? 12 : 15;
  const maxBytes = isEmail ? 2 * 1024 * 1024 : 8 * 1024 * 1024;
  const cleanHeadline = sanitizeSingleLine(input.headline).slice(0, 140);

  const gifFilter =
    `fps=${fps},scale=${widthPx}:-1:flags=lanczos,split[s0][s1];`
    + `[s0]palettegen=max_colors=128:stats_mode=diff[p];`
    + `[s1][p]paletteuse=dither=bayer:bayer_scale=3`;

  const ffmpegGifArgs = [
    '-y',
    '-t',
    String(duration),
    '-i',
    src,
    '-vf',
    gifFilter,
    '-loop',
    '0',
    outGif,
  ];

  // 1080x1350 (4:5 portrait) muted looping H.264 MP4 for LinkedIn, Instagram & Facebook
  const mp4Filter =
    'scale=1080:1350:force_original_aspect_ratio=decrease,pad=1080:1350:(ow-iw)/2:(oh-ih)/2:color=#FAF9F6,fps=30';

  const ffmpegMp4Args = [
    '-y',
    '-t',
    String(duration),
    '-i',
    src,
    '-an',
    '-vf',
    mp4Filter,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outMp4,
  ];

  return {
    gif_preset: input.preset,
    duration_seconds: duration,
    max_bytes: maxBytes,
    width_px: widthPx,
    fps,
    ffmpeg_gif_args: ffmpegGifArgs,
    ffmpeg_mp4_4x5_args: ffmpegMp4Args,
    alt_text: `Animated editorial motion graphic (${duration}s loop): ${cleanHeadline}`,
  };
}

export interface VerticalOverlayBox {
  id: string;
  x_pct: number; // 0..100 from left
  y_pct: number; // 0..100 from top
  width_pct: number;
  height_pct: number;
}

export interface SafeZoneCheckResult {
  passed: boolean;
  violations: Array<{ overlay_id: string; zone: 'top_status_bar' | 'bottom_caption_ui' | 'right_action_rail'; message: string }>;
}

/**
 * 9:16 Vertical Safe-Zone QA check for Instagram Reels & YouTube Shorts:
 * - Top 14% reserved for status bar / back arrow
 * - Bottom 20% reserved for username, caption & audio ticker
 * - Right 15% (between y=35% and y=80%) reserved for Like / Comment / Share icon rail
 */
export function checkVerticalSafeZones(overlays: readonly VerticalOverlayBox[]): SafeZoneCheckResult {
  const violations: SafeZoneCheckResult['violations'] = [];

  for (const box of overlays) {
    if (
      !Number.isFinite(box.x_pct)
      || !Number.isFinite(box.y_pct)
      || !Number.isFinite(box.width_pct)
      || !Number.isFinite(box.height_pct)
      || box.x_pct < 0
      || box.x_pct > 100
      || box.y_pct < 0
      || box.y_pct > 100
      || box.width_pct <= 0
      || box.height_pct <= 0
      || box.x_pct + box.width_pct > 100
      || box.y_pct + box.height_pct > 100
    ) {
      throw new CreatorPolishError(
        422,
        'invalid_overlay_box',
        `Overlay "${box.id}" has out-of-bounds or non-positive coordinates`,
      );
    }
    const top = box.y_pct;
    const bottom = box.y_pct + box.height_pct;
    const right = box.x_pct + box.width_pct;

    if (top < 14) {
      violations.push({
        overlay_id: box.id,
        zone: 'top_status_bar',
        message: `Overlay "${box.id}" starts at y=${top}% (must be >= 14% to clear Reels/Shorts top UI)`,
      });
    }
    if (bottom > 80) {
      violations.push({
        overlay_id: box.id,
        zone: 'bottom_caption_ui',
        message: `Overlay "${box.id}" extends to y=${bottom}% (must be <= 80% to clear bottom caption bar)`,
      });
    }
    if (right > 85 && bottom > 35 && top < 80) {
      violations.push({
        overlay_id: box.id,
        zone: 'right_action_rail',
        message: `Overlay "${box.id}" extends to x=${right}% in the right action rail (must be <= 85%)`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

export interface CarouselSlideMetadata {
  slide_number: number;
  width_px: 1080;
  height_px: 1350;
  headline: string;
  micro_hook: string | null;
  alt_text: string;
}

export interface CarouselExportBundle {
  format: '1080x1350_4x5';
  instagram_png_files: string[];
  linkedin_pdf_file: string;
  slides: CarouselSlideMetadata[];
}

export function buildCarouselExportBundle(
  episodeCode: string,
  slideHeadlines: readonly string[],
): CarouselExportBundle {
  if (slideHeadlines.length < 3 || slideHeadlines.length > 20) {
    throw new CreatorPolishError(422, 'invalid_carousel_count', 'Carousel must have between 3 and 20 slides');
  }
  const cleanCode = sanitizeSingleLine(episodeCode).replace(/[^A-Za-z0-9_-]/g, '') || 'EP001';
  const slides: CarouselSlideMetadata[] = slideHeadlines.map((raw, idx) => {
    const headline = sanitizeSingleLine(raw).slice(0, 120);
    const isLast = idx === slideHeadlines.length - 1;
    const nextHeadline = !isLast ? sanitizeSingleLine(slideHeadlines[idx + 1] ?? '').slice(0, 50) : '';
    return {
      slide_number: idx + 1,
      width_px: 1080,
      height_px: 1350,
      headline,
      micro_hook: isLast ? null : `Next: ${nextHeadline || 'See next slide'} →`,
      alt_text: `Slide ${idx + 1} of ${slideHeadlines.length} (${cleanCode}): ${headline}`,
    };
  });

  return {
    format: '1080x1350_4x5',
    instagram_png_files: slides.map((s) => `carousel_1080x1350_slide_${String(s.slide_number).padStart(2, '0')}.png`),
    linkedin_pdf_file: `${cleanCode.toLowerCase()}_carousel_1080x1350.pdf`,
    slides,
  };
}
