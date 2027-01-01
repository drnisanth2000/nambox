// NamBox Creator Pack (Block 2) — Cloud Production Worker Orchestrator.
// Executes ONLY after Approval Gate #1 (`creator.approve_production`) passes cryptographic
// verification, credit cap reservation, ASCI/FTC + ASCI SGI checks, and Kill Switch OFF.
// Orchestrates:
//   1. HeyGen Avatar 6 Pro + PVC clips (strictly `uses_avatar === true` scenes)
//   2. Google AI Ultra: Nano Banana (3 A/B thumbnails + editorial cutouts) & Flow/Veo (B-roll)
//   3. HyperFrames (`hyperframes check` -> HTML/CSS/GSAP scenes + 7-slide 1080x1350 carousel)
//   4. FFmpeg 3-layer audio/video stitcher (-14 LUFS voice / -24 dB SFX / -30 dB ducked music)
//   5. Astro `blog_post.mdx` + `captions.srt` + `social_posts.json`
//   6. Emits Approval Gate #2 (`creator.publish_episode`) bound to exact export SHA-256 hashes!
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../../web/src/api/contract.js';
import { actionHash } from '../../../../web/src/api/hash.js';
import { uuidv7 } from '../../db/canonical.js';
import type { AvatarConfig, BrandGuide, StoryboardDocument } from '../types.js';
import { DryRunFfmpegExecutor, type FfmpegExecutor, type FfmpegStitchResult } from './ffmpeg.js';
import {
  type CreditLedger,
  type ProductionGateTicket,
  verifyAndReserveProductionGate,
} from './gate.js';
import {
  DryRunGoogleMediaClient,
  type GeneratedBrollAsset,
  type GeneratedImageAsset,
  type GoogleMediaClient,
} from './googleMedia.js';
import { DryRunHeyGenClient, type HeyGenClient, type HeyGenRenderResult } from './heygen.js';
import {
  buildCarouselSlidesHtml,
  buildHyperframesSceneHtml,
  DryRunHyperframesRenderer,
  resolveTemplateForScene,
  runHyperframesCheck,
  type HyperframesRenderer,
  type RenderedHyperframesScene,
} from './hyperframes.js';

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

export interface PublishProposalCreator {
  createPublishProposal(input: {
    params: ActionParamsByType['creator.publish_episode'];
    rationale: string;
    idempotency_key: string;
    now: Date;
  }): Promise<ActionProposal>;
}

export function createApiPublishProposalCreator(api: NamBoxApi): PublishProposalCreator {
  return {
    async createPublishProposal(input) {
      return api.createActionProposal(
        'creator.publish_episode',
        input.params,
        input.rationale,
        null,
        input.idempotency_key,
      );
    },
  };
}

export function createInMemoryPublishProposalCreator(): PublishProposalCreator {
  return {
    async createPublishProposal(input) {
      const id = uuidv7(input.now.getTime());
      const paramsObj = input.params as unknown as Record<string, unknown>;
      return {
        id,
        action_type: 'creator.publish_episode',
        params: paramsObj,
        action_hash: await actionHash('creator.publish_episode', paramsObj),
        state: 'pending',
        origin: 'agent',
        on_behalf_of: null,
        rationale: input.rationale,
        expires_at: new Date(input.now.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
        about_record_id: null,
        created_at: input.now.toISOString(),
        decided_at: null,
        outcome: null,
        receipt: null,
        owner_note: null,
      };
    },
  };
}

export interface RunCloudProductionInput {
  workspace_root: string;
  proposal: ActionProposal;
  storyboard: StoryboardDocument;
  brand_guide: BrandGuide;
  avatar_config: AvatarConfig;
  credit_ledger: CreditLedger;
  is_kill_switch_on: () => Promise<boolean>;
  publish_proposal_creator: PublishProposalCreator;
  heygen_client?: HeyGenClient;
  google_media_client?: GoogleMediaClient;
  hyperframes_renderer?: HyperframesRenderer;
  ffmpeg_executor?: FfmpegExecutor;
  now?: Date;
}

export interface CloudProductionResult {
  gate_ticket: ProductionGateTicket;
  heygen_renders: HeyGenRenderResult[];
  thumbnails: GeneratedImageAsset[];
  cutouts: GeneratedImageAsset[];
  veo_broll: GeneratedBrollAsset[];
  hyperframes_scenes: RenderedHyperframesScene[];
  carousel_slide_paths: string[];
  stitch: FfmpegStitchResult;
  export_hashes: {
    youtube_mp4_sha256: string;
    social_posts_sha256: string;
    astro_mdx_sha256: string;
  };
  publish_proposal: ActionProposal;
}

export async function runCloudProductionJob(
  input: RunCloudProductionInput,
): Promise<CloudProductionResult> {
  const now = input.now ?? new Date();
  const { storyboard, brand_guide: brand, avatar_config: avatar } = input;

  // 1. Fail-closed Gate #1 verification & HeyGen credit reservation
  const gateTicket = await verifyAndReserveProductionGate({
    proposal: input.proposal,
    storyboard,
    avatarConfig: avatar,
    creditLedger: input.credit_ledger,
    isKillSwitchOn: input.is_kill_switch_on,
    now,
  });

  const episodeDir = join(input.workspace_root, storyboard.folder_path);
  const imagesDir = join(episodeDir, '02_raw_assets', 'images');
  const videosDir = join(episodeDir, '02_raw_assets', 'videos');
  const audioDir = join(episodeDir, '02_raw_assets', 'audio');
  const scenesDir = join(episodeDir, '03_vox_scenes');
  const exportsDir = join(episodeDir, '04_final_exports');

  for (const dir of [imagesDir, videosDir, audioDir, scenesDir, exportsDir]) {
    await mkdir(dir, { recursive: true });
  }

  const heygen = input.heygen_client ?? new DryRunHeyGenClient();
  const googleMedia = input.google_media_client ?? new DryRunGoogleMediaClient();
  const hyperframes = input.hyperframes_renderer ?? new DryRunHyperframesRenderer();
  const ffmpeg = input.ffmpeg_executor ?? new DryRunFfmpegExecutor();

  try {
    // 2. Render HeyGen Avatar 6 clips strictly for `uses_avatar === true` scenes (~35–40%)
    const heygenRenders: HeyGenRenderResult[] = [];
    for (const scene of storyboard.scenes.filter((s) => s.uses_avatar)) {
      const rendered = await heygen.renderAvatarScene({
        episode_code: storyboard.episode_code,
        scene,
        avatar_config: avatar,
        output_dir: videosDir,
        alpha_matte: scene.visual_type === 'avatar_hook',
      });
      heygenRenders.push(rendered);
    }

    // 3. Google AI Ultra — Nano Banana (3 A/B Thumbnails + Cutouts) & Flow/Veo (B-roll)
    const thumbnails: GeneratedImageAsset[] = [];
    for (const variant of storyboard.packaging_variants) {
      thumbnails.push(
        await googleMedia.generateThumbnailVariant({
          episode_code: storyboard.episode_code,
          variant,
          theme: storyboard.visual_theme,
          output_dir: exportsDir,
        }),
      );
    }

    const cutouts: GeneratedImageAsset[] = [];
    const veoBroll: GeneratedBrollAsset[] = [];
    for (const scene of storyboard.scenes) {
      if (scene.visual_type === 'cutout_board' || scene.asset_source === 'google_nano_banana') {
        cutouts.push(
          await googleMedia.generateEditorialCutout({
            episode_code: storyboard.episode_code,
            scene,
            theme: storyboard.visual_theme,
            output_dir: imagesDir,
          }),
        );
      }
      if (scene.asset_source === 'google_veo_flow' || scene.visual_type === 'broll_veo') {
        veoBroll.push(
          await googleMedia.generateVeoBroll({
            episode_code: storyboard.episode_code,
            scene,
            theme: storyboard.visual_theme,
            output_dir: videosDir,
          }),
        );
      }
    }

    // 4. HyperFrames modular HTML/CSS/GSAP scenes (`hyperframes check` enforced) + 7-slide 1080x1350 carousel
    const hyperframesScenes: RenderedHyperframesScene[] = [];
    for (const scene of storyboard.scenes) {
      const template = resolveTemplateForScene(scene);
      const html = buildHyperframesSceneHtml(storyboard, scene, brand);
      const rendered = await hyperframes.renderScene({
        scene_number: scene.scene_number,
        template,
        html,
        scenes_dir: scenesDir,
      });
      hyperframesScenes.push(rendered);
    }

    const carouselSlides = buildCarouselSlidesHtml(storyboard, brand);
    const carouselSlidePaths: string[] = [];
    for (const slide of carouselSlides) {
      const check = runHyperframesCheck(slide.html);
      if (!check.passed) {
        throw new Error(`Carousel slide ${slide.slide_number} failed hyperframes check: ${check.errors.join('; ')}`);
      }
      const slidePath = join(scenesDir, slide.file_name);
      await writeFile(slidePath, slide.html, 'utf8');
      carouselSlidePaths.push(slidePath);
    }

    // 5. FFmpeg 3-layer audio/video stitcher + captions.srt + social_posts.json + Astro blog_post.mdx
    const voiceAudioPath = heygenRenders[0]?.audio_path ?? join(audioDir, 'voice_master.wav');
    const sfxAudioPath = join(audioDir, 'sfx_track.wav');
    const musicBedPath = join(audioDir, 'lyria_music_bed.wav');
    await writeFile(sfxAudioPath, Buffer.from('SYNTHETIC_SFX_TRACK\n', 'utf8'));
    await writeFile(musicBedPath, Buffer.from('SYNTHETIC_LYRIA_ROYALTY_FREE_BED\n', 'utf8'));

    const sceneMp4Paths = storyboard.scenes.map((scene) => {
      if (scene.uses_avatar) {
        return heygenRenders.find((r) => r.scene_number === scene.scene_number)?.video_path ?? '';
      }
      if (scene.asset_source === 'google_veo_flow' || scene.visual_type === 'broll_veo') {
        return veoBroll.find((b) => b.scene_number === scene.scene_number)?.file_path ?? '';
      }
      return hyperframesScenes.find((h) => h.scene_number === scene.scene_number)?.mp4_path ?? '';
    }).filter(Boolean);

    const stitch = await ffmpeg.stitchEpisode({
      doc: storyboard,
      brand,
      sceneMp4Paths,
      voiceAudioPath,
      sfxAudioPath,
      musicBedPath,
      exportsDir,
    });

    // 6. Compute exact SHA-256 export hashes & emit Approval Gate #2 (`creator.publish_episode`)
    const youtubeMp4Sha = await sha256File(stitch.youtube_16x9_path);
    const socialPostsSha = await sha256File(stitch.social_posts_path);
    const astroMdxSha = await sha256File(stitch.astro_blog_mdx_path);

    const publishProposal = await input.publish_proposal_creator.createPublishProposal({
      params: {
        episode_id: storyboard.episode_id,
        episode_code: storyboard.episode_code,
        title: storyboard.title,
        folder_path: storyboard.folder_path,
        archive_path: storyboard.archive_path,
        youtube_mp4_sha256: youtubeMp4Sha,
        social_posts_sha256: socialPostsSha,
        astro_mdx_sha256: astroMdxSha,
        shorts_count: stitch.shorts_9x16_paths.length,
        carousel_slides_count: carouselSlidePaths.length,
        thumbnail_variants_count: thumbnails.length,
        contains_synthetic_media: storyboard.synthetic_media.contains_synthetic_media,
        sgi_disclosure_attached: storyboard.synthetic_media.sgi_disclosure_attached,
        is_brand_deal: storyboard.brand_deal.is_brand_deal,
        disclosure_attached: storyboard.brand_deal.disclosure_attached,
        target_platforms: storyboard.target_platforms,
      },
      rationale:
        `Approval Gate #2 for ${storyboard.episode_code} ("${storyboard.title}"): `
        + `16:9 Master + ${stitch.shorts_9x16_paths.length} Shorts + ${carouselSlidePaths.length} Carousel slides + `
        + `${thumbnails.length} A/B Thumbnails + Astro MDX ready to publish across ${storyboard.target_platforms.length} platforms.`,
      idempotency_key: `creator-pub-${storyboard.episode_code}-${youtubeMp4Sha.slice(0, 16)}`,
      now,
    });

    return {
      gate_ticket: gateTicket,
      heygen_renders: heygenRenders,
      thumbnails,
      cutouts,
      veo_broll: veoBroll,
      hyperframes_scenes: hyperframesScenes,
      carousel_slide_paths: carouselSlidePaths,
      stitch,
      export_hashes: {
        youtube_mp4_sha256: youtubeMp4Sha,
        social_posts_sha256: socialPostsSha,
        astro_mdx_sha256: astroMdxSha,
      },
      publish_proposal: publishProposal,
    };
  } catch (err) {
    // Deterministic cleanup: release HeyGen credit reservation if production fails before completion
    await input.credit_ledger.releaseReservation(
      gateTicket.year_month,
      storyboard.episode_code,
      gateTicket.reserved_credits,
    );
    throw err;
  }
}
