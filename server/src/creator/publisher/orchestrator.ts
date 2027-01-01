// NamBox Creator Pack (Block 3) — End-to-End Multi-Platform Publish, Astro Syndication & Auto-Archive Orchestrator.
// - Fail-closed approval gate (action_hash, Kill Switch, ASCI/FTC, ASCI SGI, artifact SHA-256).
// - Re-checks Kill Switch before every outbound platform publish and Astro GitHub commit.
// - Idempotent resume: loads existing `publish_manifest.json` and skips platforms/blog already published.
// - Auto-archives `02_active_episodes/EP###_<slug>/` -> `99_archive/<year>/EP###_<slug>/` ONLY when 100% succeed.
import { readFile } from 'node:fs/promises';
import type { ActionProposal } from '../../../../web/src/api/contract.js';
import type { TargetPlatform } from '../types.js';
import {
  loadExistingPublishManifest,
  persistManifestAndMaybeArchive,
  type PublishManifest,
} from './archiver.js';
import { createAstroSyndicator, type AstroPublisherOptions } from './astro.js';
import {
  createMultiPlatformPublisher,
  type MultiPlatformPublisher,
  type PlatformPublishReceipt,
  type PostizPublisherOptions,
} from './platforms.js';
import {
  PublishGateError,
  resolveContainedPath,
  verifyPublishApprovalGate,
} from './publishGate.js';

export interface RunEpisodePublishInput {
  proposal: ActionProposal;
  workspaceRoot: string;
  isKillSwitchOn: () => Promise<boolean>;
  publisher?: MultiPlatformPublisher;
  postizOptions?: PostizPublisherOptions;
  astroOptions?: AstroPublisherOptions;
  syndicateAstro?: boolean;
  scheduledAt?: string;
  verifyArtifactsOnDisk?: boolean;
  now?: () => Date;
  onSettled?: (receipt: {
    outcome: 'done' | 'failed';
    manifest: PublishManifest;
  }) => Promise<void>;
}

export interface RunEpisodePublishResult {
  manifest: PublishManifest;
  manifest_path: string;
  final_dir: string;
}

interface SocialPostsPayload {
  platforms?: Partial<Record<TargetPlatform, { caption?: string; title?: string }>>;
}

function deriveSlugFromFolder(folderPath: string): string {
  const leaf = folderPath.split('/').pop() || 'episode';
  const stripped = leaf.replace(/^EP\d+_/i, '');
  return stripped.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'episode';
}

function selectMediaPathForPlatform(platform: TargetPlatform, folderPath: string): string {
  if (platform === 'youtube_shorts' || platform === 'instagram_reels') {
    return `${folderPath}/04_final_exports/shorts_9x16_clip1.mp4`;
  }
  return `${folderPath}/04_final_exports/youtube_16x9.mp4`;
}

export async function runEpisodePublishPipeline(
  input: RunEpisodePublishInput,
): Promise<RunEpisodePublishResult> {
  const now = input.now ?? (() => new Date());
  const verified = await verifyPublishApprovalGate({
    proposal: input.proposal,
    isKillSwitchOn: input.isKillSwitchOn,
    workspaceRoot: input.workspaceRoot,
    ...(input.verifyArtifactsOnDisk !== undefined
      ? { verifyArtifactsOnDisk: input.verifyArtifactsOnDisk }
      : {}),
  });

  const { params, episode_dir_abs: episodeDirAbs } = verified;
  const existing = await loadExistingPublishManifest(episodeDirAbs);

  // Load tailored social captions generated in Block 2 if available
  let socialPosts: SocialPostsPayload = {};
  try {
    const rawSocial = await readFile(
      resolveContainedPath(episodeDirAbs, '04_final_exports/social_posts.json'),
      'utf8',
    );
    socialPosts = JSON.parse(rawSocial) as SocialPostsPayload;
  } catch {
    socialPosts = {};
  }

  const publisher = input.publisher ?? createMultiPlatformPublisher({
    ...input.postizOptions,
    now,
  });
  const astro = createAstroSyndicator({
    ...input.astroOptions,
    now,
  });

  const completedByPlatform = new Map<TargetPlatform, PlatformPublishReceipt>();
  for (const r of existing?.platforms ?? []) {
    completedByPlatform.set(r.platform, r);
  }
  const failedPlatforms: Array<{ platform: TargetPlatform; error: string }> = [];

  for (const platform of params.target_platforms as TargetPlatform[]) {
    if (completedByPlatform.has(platform)) continue;
    if (await input.isKillSwitchOn()) {
      throw new PublishGateError(
        423,
        'kill_switch_on',
        `Kill Switch engaged mid-publish before "${platform}" — remaining platforms halted`,
      );
    }
    const platformCopy = socialPosts.platforms?.[platform];
    const caption = platformCopy?.caption?.trim()
      || `${params.episode_code}: ${params.title}`;
    try {
      const receipt = await publisher.publishToPlatform({
        episode_id: params.episode_id,
        episode_code: params.episode_code,
        title: platformCopy?.title?.trim() || params.title,
        platform,
        caption,
        media_path: selectMediaPathForPlatform(platform, params.folder_path),
        contains_synthetic_media: params.contains_synthetic_media,
        is_brand_deal: params.is_brand_deal,
        disclosure_attached: params.disclosure_attached,
        ...(input.scheduledAt ? { scheduled_at: input.scheduledAt } : {}),
      });
      completedByPlatform.set(platform, receipt);
    } catch (err) {
      failedPlatforms.push({
        platform,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let astroReceipt = existing?.astro_blog ?? null;
  let astroError: string | null = null;
  const shouldSyndicateAstro = input.syndicateAstro !== false;

  if (shouldSyndicateAstro && !astroReceipt) {
    if (await input.isKillSwitchOn()) {
      throw new PublishGateError(
        423,
        'kill_switch_on',
        'Kill Switch engaged mid-publish before Astro MDX syndication',
      );
    }
    try {
      const mdxPath = resolveContainedPath(episodeDirAbs, '04_final_exports/blog_post.mdx');
      const mdxContent = await readFile(mdxPath, 'utf8');
      const ytUrl = completedByPlatform.get('youtube_16x9')?.post_url;
      astroReceipt = await astro.syndicateMdx({
        episode_code: params.episode_code,
        slug: deriveSlugFromFolder(params.folder_path),
        title: params.title,
        mdx_content: mdxContent,
        ...(ytUrl ? { youtube_url: ytUrl } : {}),
      });
    } catch (err) {
      astroError = err instanceof Error ? err.message : String(err);
    }
  }

  const allPlatformsSucceeded =
    failedPlatforms.length === 0
    && (params.target_platforms as TargetPlatform[]).every((p) => completedByPlatform.has(p));
  const astroSucceeded = !shouldSyndicateAstro || (astroReceipt !== null && astroError === null);
  const allTargetsSucceeded = allPlatformsSucceeded && astroSucceeded;

  const manifest: PublishManifest = {
    schema_version: '1.0',
    episode_id: params.episode_id,
    episode_code: params.episode_code,
    title: params.title,
    proposal_id: verified.proposal_id,
    action_hash: verified.action_hash,
    updated_at: now().toISOString(),
    platforms: [...completedByPlatform.values()],
    failed_platforms: failedPlatforms,
    astro_blog: astroReceipt,
    astro_error: astroError,
    all_targets_succeeded: allTargetsSucceeded,
    archived: false,
    archived_from: params.folder_path,
    archived_to: null,
  };

  const persisted = await persistManifestAndMaybeArchive({
    workspaceRoot: input.workspaceRoot,
    folderPath: params.folder_path,
    archivePath: params.archive_path,
    manifest,
  });

  if (input.onSettled) {
    await input.onSettled({
      outcome: persisted.manifest.all_targets_succeeded ? 'done' : 'failed',
      manifest: persisted.manifest,
    });
  }

  return persisted;
}
