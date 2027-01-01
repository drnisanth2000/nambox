// NamBox Creator Pack (Block 2) — Cloud Production Worker Orchestrator.
// Hardened with:
//   - Containment-verified workspace path resolution (prevents CWE-22 path traversal)
//   - Kill-Switch re-check immediately before every external paid API call & proposal write
//   - Partial credit release on failure (retains already-spent HeyGen credits in monthly ledger)
//   - Gate #1 settlement callback (`on_production_settled`) to prevent duplicate paid runs
//   - Non-stuck Gate #2 idempotency key (hashes all exports + per-run nonce)
//   - Zero synthetic ASCII overwrite of live audio stems
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../../web/src/api/contract.js';
import { actionHash } from '../../../../web/src/api/hash.js';
import { uuidv7 } from '../../db/canonical.js';
import type { AvatarConfig, BrandGuide, StoryboardDocument } from '../types.js';
import { DryRunFfmpegExecutor, type FfmpegExecutor, type FfmpegStitchResult } from './ffmpeg.js';
import {
  type CreditLedger,
  ProductionGateError,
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
  on_production_settled?: (proposalId: string, receipt: Record<string, unknown>) => Promise<void>;
  sfx_audio_path?: string;
  music_bed_path?: string;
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

async function assertKillSwitchOff(isKillSwitchOn: () => Promise<boolean>): Promise<void> {
  if (await isKillSwitchOn()) {
    throw new ProductionGateError(423, 'kill_switch_on', 'Kill Switch turned ON — halting cloud production');
  }
}

export async function runCloudProductionJob(
  input: RunCloudProductionInput,
): Promise<CloudProductionResult> {
  const now = input.now ?? new Date();
  const { storyboard, brand_guide: brand, avatar_config: avatar } = input;

  // 1. Fail-closed Gate #1 verification & atomic HeyGen credit reservation
  const gateTicket = await verifyAndReserveProductionGate({
    proposal: input.proposal,
    storyboard,
    avatarConfig: avatar,
    creditLedger: input.credit_ledger,
    isKillSwitchOn: input.is_kill_switch_on,
    now,
  });

  // Strict containment check prevents CWE-22 path traversal outside workspace_root.
  const absRoot = resolve(input.workspace_root);
  const episodeDir = resolve(absRoot, storyboard.folder_path);
  if (!episodeDir.startsWith(`${absRoot}${sep}`)) {
    await input.credit_ledger.releaseReservation(
      gateTicket.year_month,
      storyboard.episode_code,
      gateTicket.reserved_credits,
    );
    throw new ProductionGateError(422, 'invalid_folder_path', 'Episode folder escapes workspace_root');
  }

  const imagesDir = join(episodeDir, '02_raw_assets', 'images');
  const videosDir = join(episodeDir, '02_raw_assets', 'videos');
  const audioDir = join(episodeDir, '02_raw_assets', 'audio');
  const scenesDir = join(episodeDir, '03_vox_scenes');
  const exportsDir = join(episodeDir, '04_final_exports');

  const heygen = input.heygen_client ?? new DryRunHeyGenClient();
  const googleMedia = input.google_media_client ?? new DryRunGoogleMediaClient();
  const hyperframes = input.hyperframes_renderer ?? new DryRunHyperframesRenderer();
  const ffmpeg = input.ffmpeg_executor ?? new DryRunFfmpegExecutor();

  let spentCredits = 0;

  try {
    for (const dir of [imagesDir, videosDir, audioDir, scenesDir, exportsDir]) {
      await mkdir(dir, { recursive: true });
    }

    // 2. Render HeyGen Avatar 6 clips strictly for `uses_avatar === true` scenes (~35–40%)
    const heygenRenders: HeyGenRenderResult[] = [];
    for (const scene of storyboard.scenes.filter((s) => s.uses_avatar)) {
      await assertKillSwitchOff(input.is_kill_switch_on);
      const sceneDurationSec = Math.max(0, scene.end_seconds - scene.start_seconds);
      const estimatedSceneCredits = Number(
        ((sceneDurationSec / 60) * avatar.credits_per_avatar_minute).toFixed(2),
      );
      // Account conservatively before provider call so a post-render download failure never falsely refunds spent credits
      spentCredits = Number((spentCredits + estimatedSceneCredits).toFixed(2));
      const rendered = await heygen.renderAvatarScene({
        episode_code: storyboard.episode_code,
        scene,
        avatar_config: avatar,
        output_dir: videosDir,
        alpha_matte: scene.visual_type === 'avatar_hook',
      });
      spentCredits = Number((spentCredits - estimatedSceneCredits + rendered.credits_charged).toFixed(2));
      heygenRenders.push(rendered);
    }

    // 3. Google AI Ultra — Nano Banana (3 A/B Thumbnails + Cutouts) & Flow/Veo (B-roll)
    const thumbnails: GeneratedImageAsset[] = [];
    for (const variant of storyboard.packaging_variants) {
      await assertKillSwitchOff(input.is_kill_switch_on);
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
        await assertKillSwitchOff(input.is_kill_switch_on);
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
        await assertKillSwitchOff(input.is_kill_switch_on);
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

    // 5. FFmpeg 3-layer audio/video stitcher (never overwrites real audio stems with ASCII placeholders)
    const voiceAudioPath = heygenRenders[0]?.audio_path ?? join(audioDir, 'voice_master.wav');
    const sfxAudioPath = input.sfx_audio_path ?? join(audioDir, 'sfx_track.wav');
    const musicBedPath = input.music_bed_path ?? join(audioDir, 'lyria_music_bed.wav');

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

    await assertKillSwitchOff(input.is_kill_switch_on);
    const runNonce = uuidv7(now.getTime()).slice(-12);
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
      idempotency_key: `creator-pub-${storyboard.episode_code}-${youtubeMp4Sha.slice(0, 8)}-${socialPostsSha.slice(0, 8)}-${runNonce}`,
      now,
    });

    if (input.on_production_settled) {
      await input.on_production_settled(input.proposal.id, {
        provider: 'creator_worker',
        episode_code: storyboard.episode_code,
        credits_spent: spentCredits,
        publish_proposal_id: publishProposal.id,
        youtube_mp4_sha256: youtubeMp4Sha,
        at: now.toISOString(),
      });
    }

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
    // Release ONLY unspent credits so already-burned HeyGen renders remain accounted for in the monthly cap.
    const unspent = Math.max(0, Number((gateTicket.reserved_credits - spentCredits).toFixed(2)));
    await input.credit_ledger.releaseReservation(
      gateTicket.year_month,
      storyboard.episode_code,
      unspent,
    );
    throw err;
  }
}
