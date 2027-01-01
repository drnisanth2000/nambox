// NamBox Creator Pack (Block 2) — FFmpeg 3-Layer Audio/Video Stitcher & Multi-Format Packager.
// Enforces the exact audio-mix hierarchy from reference video R&D:
//   1. Voiceover (HeyGen PVC): -14 LUFS (loudnorm, always on top)
//   2. Micro SFX: -24 dB (subtle visual attention nudges)
//   3. Royalty-Free Music Bed (YouTube Audio Library / Google Lyria): -30 dB + sidechaincompress ducking
// Also produces `captions.srt`, `social_posts.json`, and Astro (`astro.build`) `blog_post.mdx`
// with `MedicalWebPage` / `FAQPage` JSON-LD E-E-A-T/AEO/GEO schema.
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { BrandGuide, StoryboardDocument } from '../types.js';

const execFileAsync = promisify(execFile);

export interface AudioMixSpec {
  voice_lufs: number;
  sfx_db: number;
  music_ducked_db: number;
  add_35mm_grain: boolean;
}

/**
 * Builds the exact FFmpeg complex filtergraph for our 3-layer audio hierarchy + optional 35mm film grain.
 */
export function buildFfmpeg3LayerFilterComplex(spec: AudioMixSpec): string {
  const voiceFilter = `[1:a]loudnorm=I=${spec.voice_lufs}:TP=-1.5:LRA=11[vo_main];[vo_main]asplit=2[vo_mix][vo_sc]`;
  const sfxFilter = `[2:a]volume=${spec.sfx_db}dB[sfx_lvl]`;
  const musicFilter = `[3:a]volume=${spec.music_ducked_db}dB[mus_lvl];[mus_lvl][vo_sc]sidechaincompress=threshold=0.02:ratio=6:attack=25:release=250[mus_duck]`;
  const audioMix = `[vo_mix][sfx_lvl][mus_duck]amix=inputs=3:duration=first:dropout_transition=2[aout]`;
  const videoFilter = spec.add_35mm_grain
    ? `[0:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,noise=alls=6:allf=t+u[vout]`
    : `[0:v]scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2[vout]`;
  return `${videoFilter};${voiceFilter};${sfxFilter};${musicFilter};${audioMix}`;
}

export function buildFfmpegMasterArgs(input: {
  concatListPath: string;
  voiceAudioPath: string;
  sfxAudioPath: string;
  musicBedPath: string;
  outputMp4Path: string;
  spec: AudioMixSpec;
}): string[] {
  return [
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', input.concatListPath,
    '-i', input.voiceAudioPath,
    '-i', input.sfxAudioPath,
    '-i', input.musicBedPath,
    '-filter_complex', buildFfmpeg3LayerFilterComplex(input.spec),
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'medium',
    '-crf', '20',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    input.outputMp4Path,
  ];
}

export function buildFfmpegShort9x16Args(input: {
  masterMp4Path: string;
  startSeconds: number;
  durationSeconds: number;
  outputMp4Path: string;
}): string[] {
  return [
    '-y',
    '-ss', String(input.startSeconds),
    '-t', String(input.durationSeconds),
    '-i', input.masterMp4Path,
    '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '160k',
    '-movflags', '+faststart',
    input.outputMp4Path,
  ];
}

function formatSrtTimestamp(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = Math.floor(totalSeconds % 60);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},000`;
}

/**
 * Deterministically builds `captions.srt` from storyboard scene timecodes & spoken lines.
 */
export function buildCaptionsSrt(doc: StoryboardDocument): string {
  return doc.scenes
    .map((scene, idx) => {
      const clean = scene.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim();
      return `${idx + 1}\n${formatSrtTimestamp(scene.start_seconds)} --> ${formatSrtTimestamp(scene.end_seconds)}\n${clean}\n`;
    })
    .join('\n');
}

/**
 * Builds `social_posts.json` with platform-tailored copy, affiliate links, and mandatory ASCI/FTC & SGI disclosures.
 */
export function buildSocialPostsPayload(doc: StoryboardDocument): Record<string, unknown> {
  const affBlock = doc.affiliate_placements.length > 0
    ? `\n\nResources & Tools Mentioned:\n${doc.affiliate_placements.map((a) => `- ${a.product_name}: ${a.affiliate_url}`).join('\n')}`
    : '';
  const leadCta = doc.course_or_book_module
    ? `\n\nComment "${doc.course_or_book_module.lead_magnet_keyword}" to get the free checklist from ${doc.course_or_book_module.course_or_book_title}.`
    : '';
  const sourcesBlock = doc.sources.length > 0
    ? `\n\nVerified Sources:\n${doc.sources.map((s) => `- ${s.title} (${s.publication}, ${s.year}, ${s.locator}): ${s.url_or_doi}`).join('\n')}`
    : '';

  return {
    episode_code: doc.episode_code,
    title: doc.title,
    contains_synthetic_media: doc.synthetic_media.contains_synthetic_media,
    youtube_altered_content_flag: doc.synthetic_media.youtube_altered_content_flag,
    is_brand_deal: doc.brand_deal.is_brand_deal,
    packaging_variants: doc.packaging_variants,
    platforms: {
      youtube_16x9: {
        title: doc.packaging_variants[0]?.title ?? doc.title,
        description: `${doc.title}${leadCta}${affBlock}${sourcesBlock}\n\n${doc.disclaimer}`,
        containsSyntheticMedia: doc.synthetic_media.youtube_altered_content_flag,
      },
      youtube_shorts: {
        title: `${doc.packaging_variants[0]?.thumbnail_hook ?? doc.title} #shorts`.slice(0, 100),
        description: `${doc.title}${leadCta}\n\n${doc.disclaimer}`,
        containsSyntheticMedia: doc.synthetic_media.youtube_altered_content_flag,
      },
      linkedin: {
        body: `${doc.title}\n\nKey takeaway: ${doc.scenes[4]?.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim() ?? ''}${leadCta}${affBlock}\n\n${doc.disclaimer}`,
      },
      facebook: {
        body: `${doc.title}${leadCta}${affBlock}\n\n${doc.disclaimer}`,
      },
      x: {
        thread: [
          `1/ ${doc.title} — an evidence-backed breakdown.`,
          `2/ ${doc.scenes[1]?.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim().slice(0, 240) ?? ''}`,
          `3/ ${doc.scenes[4]?.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim().slice(0, 240) ?? ''}`,
          `4/ Full sources & breakdown${leadCta ? ` — ${leadCta.trim()}` : '.'}`,
          `5/ ${doc.disclaimer.slice(0, 260)}`,
        ],
      },
      instagram_reels: {
        caption: `${doc.title}${leadCta}\n\n${doc.disclaimer}`,
      },
    },
  };
}

function safeHttpLink(label: string, rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return `[${label}](${parsed.toString()})`;
    }
  } catch {
    // Fall through to plain text
  }
  return `${label}: \`${rawUrl.replace(/`/g, '')}\``;
}

function escapeMdxBodyText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

function serializeSafeJsonLd(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Builds an Astro (`astro.build`) Content Collection `.mdx` blog post with
 * `MedicalWebPage` / `FAQPage` JSON-LD E-E-A-T/AEO/GEO schema, verified citations,
 * embedded YouTube slot, and ASCI/FTC disclosed affiliate box.
 */
export function buildAstroBlogMdx(doc: StoryboardDocument, brand: BrandGuide): string {
  const schemaType = doc.pillar === 'finance_for_doctors' ? 'Article' : 'MedicalWebPage';
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': schemaType,
    headline: doc.title,
    datePublished: doc.created_at,
    inLanguage: 'en',
    author: {
      '@type': 'Person',
      name: brand.channel_name,
    },
    citation: doc.sources.map((s) => `${s.authors} (${s.year}). ${s.title}. ${s.publication}, ${s.locator}. ${s.url_or_doi}`),
  };

  const sections = doc.scenes
    .map(
      (s) =>
        `## ${escapeMdxBodyText(s.visual_what)}\n\n${escapeMdxBodyText(s.spoken_line.replace(/\[CITE:[A-Za-z0-9_-]+\]/g, '').trim())}\n`,
    )
    .join('\n');

  const citationsMd = doc.sources
    .map(
      (s) =>
        `- **${escapeMdxBodyText(s.title)}** — ${escapeMdxBodyText(s.authors)} (*${escapeMdxBodyText(s.publication)}*, ${s.year}, ${escapeMdxBodyText(s.locator)}). ${safeHttpLink('Source', s.url_or_doi)}`,
    )
    .join('\n');

  const affiliatesMd = doc.affiliate_placements.length > 0
    ? `\n## Tools & Resources Mentioned\n\n*${escapeMdxBodyText(brand.disclaimers.affiliate_asci_ftc)}*\n\n`
      + doc.affiliate_placements.map((a) => `- ${safeHttpLink(escapeMdxBodyText(a.product_name), a.affiliate_url)}`).join('\n')
      + '\n'
    : '';

  return `---
title: ${JSON.stringify(doc.title)}
episodeCode: ${JSON.stringify(doc.episode_code)}
slug: ${JSON.stringify(doc.slug)}
pillar: ${JSON.stringify(doc.pillar)}
publishedAt: ${JSON.stringify(doc.created_at)}
containsSyntheticMedia: ${doc.synthetic_media.contains_synthetic_media}
---

<script type="application/ld+json" is:inline set:html={${JSON.stringify(serializeSafeJsonLd(jsonLd))}} />

> **Disclaimer:** ${escapeMdxBodyText(doc.disclaimer)}

${sections}
${affiliatesMd}
## Verified References

${citationsMd}
`;
}

export interface FfmpegStitchResult {
  youtube_16x9_path: string;
  shorts_9x16_paths: string[];
  captions_srt_path: string;
  social_posts_path: string;
  astro_blog_mdx_path: string;
  filter_complex: string;
  dry_run: boolean;
}

export interface FfmpegExecutor {
  stitchEpisode(input: {
    doc: StoryboardDocument;
    brand: BrandGuide;
    sceneMp4Paths: string[];
    voiceAudioPath: string;
    sfxAudioPath: string;
    musicBedPath: string;
    exportsDir: string;
  }): Promise<FfmpegStitchResult>;
}

export class DryRunFfmpegExecutor implements FfmpegExecutor {
  async stitchEpisode(input: {
    doc: StoryboardDocument;
    brand: BrandGuide;
    sceneMp4Paths: string[];
    voiceAudioPath: string;
    sfxAudioPath: string;
    musicBedPath: string;
    exportsDir: string;
  }): Promise<FfmpegStitchResult> {
    const spec: AudioMixSpec = {
      voice_lufs: input.brand.audio_policy.voice_lufs,
      sfx_db: input.brand.audio_policy.sfx_db,
      music_ducked_db: input.brand.audio_policy.music_ducked_db,
      add_35mm_grain: true,
    };
    const filterComplex = buildFfmpeg3LayerFilterComplex(spec);

    const youtubePath = join(input.exportsDir, 'youtube_16x9.mp4');
    const short1Path = join(input.exportsDir, 'shorts_9x16_01.mp4');
    const short2Path = join(input.exportsDir, 'shorts_9x16_02.mp4');
    const srtPath = join(input.exportsDir, 'captions.srt');
    const socialPath = join(input.exportsDir, 'social_posts.json');
    const astroPath = join(input.exportsDir, 'blog_post.mdx');

    await writeFile(youtubePath, Buffer.from(`DRYRUN_YOUTUBE_16X9:${input.doc.episode_code}:scenes=${input.sceneMp4Paths.length}\n`, 'utf8'));
    await writeFile(short1Path, Buffer.from(`DRYRUN_SHORT_9X16_01:${input.doc.episode_code}\n`, 'utf8'));
    await writeFile(short2Path, Buffer.from(`DRYRUN_SHORT_9X16_02:${input.doc.episode_code}\n`, 'utf8'));
    await writeFile(srtPath, buildCaptionsSrt(input.doc), 'utf8');
    await writeFile(socialPath, `${JSON.stringify(buildSocialPostsPayload(input.doc), null, 2)}\n`, 'utf8');
    await writeFile(astroPath, buildAstroBlogMdx(input.doc, input.brand), 'utf8');

    return {
      youtube_16x9_path: youtubePath,
      shorts_9x16_paths: [short1Path, short2Path],
      captions_srt_path: srtPath,
      social_posts_path: socialPath,
      astro_blog_mdx_path: astroPath,
      filter_complex: filterComplex,
      dry_run: true,
    };
  }
}

export class CliFfmpegExecutor implements FfmpegExecutor {
  async stitchEpisode(input: {
    doc: StoryboardDocument;
    brand: BrandGuide;
    sceneMp4Paths: string[];
    voiceAudioPath: string;
    sfxAudioPath: string;
    musicBedPath: string;
    exportsDir: string;
  }): Promise<FfmpegStitchResult> {
    const spec: AudioMixSpec = {
      voice_lufs: input.brand.audio_policy.voice_lufs,
      sfx_db: input.brand.audio_policy.sfx_db,
      music_ducked_db: input.brand.audio_policy.music_ducked_db,
      add_35mm_grain: true,
    };
    const filterComplex = buildFfmpeg3LayerFilterComplex(spec);

    const concatListPath = join(input.exportsDir, 'concat_scenes.txt');
    const concatLines = input.sceneMp4Paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
    await writeFile(concatListPath, `${concatLines}\n`, 'utf8');

    const youtubePath = join(input.exportsDir, 'youtube_16x9.mp4');
    const masterArgs = buildFfmpegMasterArgs({
      concatListPath,
      voiceAudioPath: input.voiceAudioPath,
      sfxAudioPath: input.sfxAudioPath,
      musicBedPath: input.musicBedPath,
      outputMp4Path: youtubePath,
      spec,
    });
    await execFileAsync('ffmpeg', masterArgs);

    const short1Path = join(input.exportsDir, 'shorts_9x16_01.mp4');
    const short2Path = join(input.exportsDir, 'shorts_9x16_02.mp4');
    await execFileAsync('ffmpeg', buildFfmpegShort9x16Args({
      masterMp4Path: youtubePath,
      startSeconds: 0,
      durationSeconds: 45,
      outputMp4Path: short1Path,
    }));
    await execFileAsync('ffmpeg', buildFfmpegShort9x16Args({
      masterMp4Path: youtubePath,
      startSeconds: Math.max(45, Math.floor(input.doc.metrics.total_duration_seconds * 0.45)),
      durationSeconds: 45,
      outputMp4Path: short2Path,
    }));

    const srtPath = join(input.exportsDir, 'captions.srt');
    const socialPath = join(input.exportsDir, 'social_posts.json');
    const astroPath = join(input.exportsDir, 'blog_post.mdx');
    await writeFile(srtPath, buildCaptionsSrt(input.doc), 'utf8');
    await writeFile(socialPath, `${JSON.stringify(buildSocialPostsPayload(input.doc), null, 2)}\n`, 'utf8');
    await writeFile(astroPath, buildAstroBlogMdx(input.doc, input.brand), 'utf8');

    return {
      youtube_16x9_path: youtubePath,
      shorts_9x16_paths: [short1Path, short2Path],
      captions_srt_path: srtPath,
      social_posts_path: socialPath,
      astro_blog_mdx_path: astroPath,
      filter_complex: filterComplex,
      dry_run: false,
    };
  }
}
