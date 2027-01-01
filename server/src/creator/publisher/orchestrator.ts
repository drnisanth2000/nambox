// NamBox Creator Pack (Block 3) — End-to-End Multi-Platform Publish, Astro Syndication & Auto-Archive Orchestrator.
// - Fail-closed approval gate (action_hash, Kill Switch, ASCI/FTC, ASCI SGI, all 3 artifact SHA-256 hashes).
// - Zero TOCTOU: consumes `verified_social_posts_raw` & `verified_blog_post_mdx` returned by the gate.
// - Persists partial `publish_manifest.json` BEFORE throwing `423 kill_switch_on` mid-run (zero double-posting).
// - Prevents dry-run manifest poisoning when running live (`provider === 'dry_run'` ignored in live mode).
// - Reads all Block 2 `social_posts.json` shapes (`caption`, `description`, `body`, `thread`).
// - Auto-archives `02_active_episodes/EP###_<slug>/` -> `99_archive/<year>/EP###_<slug>/` ONLY when 100% succeed.
import type { ActionProposal } from '../../../../web/src/api/contract.js';
import type { TargetPlatform } from '../types.js';
import {
  loadExistingPublishManifest,
  persistManifestAndMaybeArchive,
  persistPartialManifest,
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
  readFileNoFollow,
  resolveSafeRealPath,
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
  /** Default false so dry-run validation runs never move active episodes into 99_archive/. */
  allowDryRunArchive?: boolean;
  scheduledAt?: string;
  verifyArtifactsOnDisk?: boolean;
  now?: () => Date;
  onSettled?: (receipt: {
    outcome: 'done' | 'partial';
    manifest: PublishManifest;
  }) => Promise<void>;
}

export interface RunEpisodePublishResult {
  manifest: PublishManifest;
  manifest_path: string;
  final_dir: string;
}

interface PlatformCopyEntry {
  title?: string;
  caption?: string;
  description?: string;
  body?: string;
  thread?: string[];
}

interface SocialPostsPayload {
  platforms?: Partial<Record<TargetPlatform, PlatformCopyEntry>>;
}

function extractPlatformCopy(
  entry: PlatformCopyEntry | undefined,
  fallback: string,
): { title?: string; text: string } {
  if (!entry) return { text: fallback };
  const threadText = Array.isArray(entry.thread)
    ? entry.thread.map((t) => String(t).trim()).filter(Boolean).join('\n\n')
    : '';
  const text =
    entry.caption?.trim()
    || entry.description?.trim()
    || entry.body?.trim()
    || threadText
    || fallback;
  return {
    ...(entry.title?.trim() ? { title: entry.title.trim() } : {}),
    text,
  };
}

function deriveSlugFromFolder(folderPath: string): string {
  const leaf = folderPath.split('/').pop() || 'episode';
  const stripped = leaf.replace(/^EP\d+_/i, '');
  return stripped.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'episode';
}

function selectMediaPathForPlatform(platform: TargetPlatform, folderPath: string): string {
  if (platform === 'youtube_shorts' || platform === 'instagram_reels') {
    return `${folderPath}/04_final_exports/shorts_9x16_01.mp4`;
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

  const publisher = input.publisher ?? createMultiPlatformPublisher({
    ...input.postizOptions,
    now,
  });
  const astro = createAstroSyndicator({
    ...input.astroOptions,
    now,
  });

  const existing = await loadExistingPublishManifest(episodeDirAbs);
  const existingMatches =
    existing !== null
    && existing.episode_id === params.episode_id
    && existing.action_hash === verified.action_hash;

  // Parse verified `social_posts.json` directly from the gate (zero TOCTOU re-read)
  let socialPosts: SocialPostsPayload = {};
  if (verified.verified_social_posts_raw !== null) {
    try {
      socialPosts = JSON.parse(verified.verified_social_posts_raw) as SocialPostsPayload;
    } catch {
      throw new PublishGateError(422, 'invalid_social_posts', 'Approved social_posts.json is not valid JSON');
    }
  }

  // Only reuse receipts matching this exact approved proposal, and never reuse `dry_run` receipts in live mode
  const completedByPlatform = new Map<TargetPlatform, PlatformPublishReceipt>();
  if (existingMatches && existing) {
    for (const r of existing.platforms) {
      if (!publisher.isDryRun && r.provider === 'dry_run') continue;
      completedByPlatform.set(r.platform, r);
    }
  }
  const failedPlatforms: Array<{ platform: TargetPlatform; error: string }> = [];

  let astroReceipt =
    existingMatches && existing?.astro_blog && (astro.isDryRun || existing.astro_blog.provider !== 'dry_run')
      ? existing.astro_blog
      : null;
  let astroError: string | null = null;

  const buildSnapshot = (allSucceeded: boolean): PublishManifest => ({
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
    all_targets_succeeded: allSucceeded,
    archived: false,
    archived_from: params.folder_path,
    archived_to: null,
  });

  for (const platform of params.target_platforms as TargetPlatform[]) {
    if (completedByPlatform.has(platform)) continue;
    if (await input.isKillSwitchOn()) {
      await persistPartialManifest(episodeDirAbs, buildSnapshot(false));
      throw new PublishGateError(
        423,
        'kill_switch_on',
        `Kill Switch engaged mid-publish before "${platform}" — partial manifest saved, remaining platforms halted`,
      );
    }
    const copy = extractPlatformCopy(
      socialPosts.platforms?.[platform],
      `${params.episode_code}: ${params.title}`,
    );
    try {
      const receipt = await publisher.publishToPlatform({
        episode_id: params.episode_id,
        episode_code: params.episode_code,
        title: copy.title || params.title,
        platform,
        caption: copy.text,
        media_path: selectMediaPathForPlatform(platform, params.folder_path),
        verified_media_bytes: platform === 'youtube_16x9' ? verified.verified_youtube_mp4_bytes : null,
        contains_synthetic_media: params.contains_synthetic_media,
        is_brand_deal: params.is_brand_deal,
        disclosure_attached: params.disclosure_attached,
        ...(input.scheduledAt ? { scheduled_at: input.scheduledAt } : {}),
      });
      completedByPlatform.set(platform, receipt);
      // Persist checkpoint immediately after each committed receipt so crashes never double-post
      await persistPartialManifest(episodeDirAbs, buildSnapshot(false));
    } catch (err) {
      failedPlatforms.push({
        platform,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const shouldSyndicateAstro = input.syndicateAstro !== false;
  if (shouldSyndicateAstro && !astroReceipt) {
    if (await input.isKillSwitchOn()) {
      await persistPartialManifest(episodeDirAbs, buildSnapshot(false));
      throw new PublishGateError(
        423,
        'kill_switch_on',
        'Kill Switch engaged mid-publish before Astro MDX syndication — partial manifest saved',
      );
    }
    try {
      const mdxContent =
        verified.verified_blog_post_mdx
        ?? (
          await readFileNoFollow(
            await resolveSafeRealPath(episodeDirAbs, '04_final_exports/blog_post.mdx', { mustExist: true }),
          )
        ).toString('utf8');
      const ytUrl = completedByPlatform.get('youtube_16x9')?.post_url;
      astroReceipt = await astro.syndicateMdx({
        episode_code: params.episode_code,
        slug: deriveSlugFromFolder(params.folder_path),
        title: params.title,
        mdx_content: mdxContent,
        ...(ytUrl ? { youtube_url: ytUrl } : {}),
      });
      await persistPartialManifest(episodeDirAbs, buildSnapshot(false));
    } catch (err) {
      astroError = err instanceof Error ? err.message : String(err);
    }
  }

  const allPlatformsSucceeded =
    failedPlatforms.length === 0
    && (params.target_platforms as TargetPlatform[]).every((p) => completedByPlatform.has(p));
  const astroSucceeded = !shouldSyndicateAstro || (astroReceipt !== null && astroError === null);
  const containsDryRunReceipts =
    [...completedByPlatform.values()].some((r) => r.provider === 'dry_run')
    || astroReceipt?.provider === 'dry_run';
  const eligibleForArchive =
    allPlatformsSucceeded
    && astroSucceeded
    && (!containsDryRunReceipts || input.allowDryRunArchive === true);

  const persisted = await persistManifestAndMaybeArchive({
    workspaceRoot: input.workspaceRoot,
    folderPath: params.folder_path,
    archivePath: params.archive_path,
    manifest: buildSnapshot(eligibleForArchive),
  });

  if (input.onSettled) {
    await input.onSettled({
      outcome: persisted.manifest.all_targets_succeeded ? 'done' : 'partial',
      manifest: persisted.manifest,
    });
  }

  return persisted;
}
