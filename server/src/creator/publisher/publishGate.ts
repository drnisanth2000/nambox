// NamBox Creator Pack (Block 3) — Fail-closed Multi-Platform Publish Approval Gate.
// Enforces EVERY §11 invariant BEFORE publishing to YouTube, LinkedIn, Facebook, X, Instagram, or Astro:
//   1. Kill Switch must be OFF (423)
//   2. Proposal must be `creator.publish_episode`, `state === 'approved'`, `outcome === null`
//   3. Cryptographic `actionHash('creator.publish_episode', proposal.params)` must match `proposal.action_hash`
//   4. Strict relative `folder_path` & `archive_path` + symlink-free realpath containment (CWE-22 / CWE-59)
//   5. ASCI/FTC paid-partnership disclosure (Decision 34) & India ASCI SGI synthetic-media flag (Dec 29, 2026)
//   6. Exact SHA-256 verification of ALL 3 approved exports (`youtube_16x9.mp4`, `social_posts.json`, `blog_post.mdx`)
//      returned directly to the orchestrator to eliminate TOCTOU re-reads
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { ActionParamsByType, ActionProposal } from '../../../../web/src/api/contract.js';
import { actionHash } from '../../../../web/src/api/hash.js';
import { assertSafeEpisodeFolderPaths } from '../worker/gate.js';

export class PublishGateError extends Error {
  constructor(
    readonly status: 403 | 409 | 412 | 422 | 423,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PublishGateError';
  }
}

export function resolveContainedPath(rootDir: string, relPath: string): string {
  const absRoot = resolve(rootDir);
  const target = resolve(absRoot, relPath);
  const rel = relative(absRoot, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new PublishGateError(422, 'path_escape', `Path "${relPath}" escapes workspace root`);
  }
  return target;
}

/**
 * Symlink-safe containment check (CWE-59 / CWE-22):
 * Rejects symlinks on every existing segment under `rootDir` and verifies `realpath` stays inside `realRoot`.
 */
export async function resolveSafeRealPath(
  rootDir: string,
  relPath: string,
  options: { mustExist?: boolean } = {},
): Promise<string> {
  const realRoot = await realpath(resolve(rootDir));
  const target = resolveContainedPath(realRoot, relPath);
  const relFromRoot = relative(realRoot, target);
  const segments = relFromRoot.split(sep).filter(Boolean);

  let current = realRoot;
  for (const seg of segments) {
    current = resolve(current, seg);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new PublishGateError(422, 'path_escape', `Symlink forbidden in creator workspace: "${relPath}"`);
      }
    } catch (err) {
      if (err instanceof PublishGateError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (options.mustExist) {
          throw new PublishGateError(412, 'missing_artifact', `Required file not found: "${relPath}"`);
        }
        break;
      }
      throw err;
    }
  }

  if (options.mustExist) {
    const resolvedReal = await realpath(target);
    const relCheck = relative(realRoot, resolvedReal);
    if (relCheck === '' || relCheck.startsWith('..') || isAbsolute(relCheck)) {
      throw new PublishGateError(422, 'path_escape', `Resolved realpath escapes workspace root: "${relPath}"`);
    }
    return resolvedReal;
  }

  return target;
}

export async function readFileNoFollow(filePath: string): Promise<Buffer> {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * SSRF & credential-exfiltration guard for outbound publish APIs (Postiz, official OAuth APIs, GitHub API).
 * Rejects non-HTTPS, embedded credentials, non-443 ports, IPv4/IPv6 literals, localhost/.local/.internal,
 * and unallowlisted hosts.
 */
export function assertSafePublishEndpointUrl(
  rawUrl: string,
  allowedHostSuffixes: readonly string[],
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PublishGateError(422, 'unsafe_endpoint_url', 'Publish endpoint URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new PublishGateError(
      422,
      'unsafe_endpoint_url',
      `Publish endpoint URL must use https: (got ${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new PublishGateError(422, 'unsafe_endpoint_url', 'Publish endpoint URL must not embed credentials');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new PublishGateError(
      422,
      'unsafe_endpoint_url',
      `Publish endpoint URL must use standard HTTPS port 443 (got ${parsed.port})`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bareHost) !== 0) {
    throw new PublishGateError(422, 'unsafe_endpoint_url', `IP literal host "${host}" is forbidden`);
  }
  if (
    bareHost === 'localhost'
    || bareHost.endsWith('.local')
    || bareHost.endsWith('.internal')
    || bareHost.endsWith('.localhost')
  ) {
    throw new PublishGateError(422, 'unsafe_endpoint_url', `Publish endpoint host "${host}" is forbidden`);
  }
  const normalizedSuffixes = allowedHostSuffixes
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && isIP(s) === 0);
  const allowed = normalizedSuffixes.some((suffix) => bareHost === suffix || bareHost.endsWith(`.${suffix}`));
  if (!allowed) {
    throw new PublishGateError(422, 'unsafe_endpoint_url', `Publish endpoint host "${host}" is not allowlisted`);
  }
  return parsed;
}

export interface VerifyPublishGateInput {
  proposal: ActionProposal;
  isKillSwitchOn: () => Promise<boolean>;
  workspaceRoot: string;
  verifyArtifactsOnDisk?: boolean;
}

export interface VerifiedPublishApproval {
  proposal_id: string;
  action_hash: string;
  params: ActionParamsByType['creator.publish_episode'];
  episode_dir_abs: string;
  archive_dir_abs: string;
  verified_youtube_mp4_bytes: Buffer | null;
  verified_social_posts_raw: string | null;
  verified_blog_post_mdx: string | null;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export async function verifyPublishApprovalGate(
  input: VerifyPublishGateInput,
): Promise<VerifiedPublishApproval> {
  if (await input.isKillSwitchOn()) {
    throw new PublishGateError(423, 'kill_switch_on', 'Kill Switch is ON — outbound publishing is paused');
  }

  const { proposal } = input;
  if (proposal.action_type !== 'creator.publish_episode') {
    throw new PublishGateError(
      403,
      'wrong_action_type',
      `Expected creator.publish_episode proposal, got "${proposal.action_type}"`,
    );
  }
  if (proposal.state !== 'approved') {
    throw new PublishGateError(
      403,
      'proposal_not_approved',
      `Publish proposal ${proposal.id} is "${proposal.state}", not "approved"`,
    );
  }
  if (proposal.outcome !== null) {
    throw new PublishGateError(
      409,
      'proposal_already_executed',
      `Publish proposal ${proposal.id} already has outcome "${proposal.outcome}"`,
    );
  }

  const expectedHash = await actionHash('creator.publish_episode', proposal.params);
  if (expectedHash !== proposal.action_hash) {
    throw new PublishGateError(
      403,
      'action_hash_mismatch',
      'Publish proposal params do not match approved action_hash',
    );
  }

  const params = proposal.params as unknown as ActionParamsByType['creator.publish_episode'];
  try {
    assertSafeEpisodeFolderPaths(params.folder_path, params.archive_path);
  } catch (err) {
    throw new PublishGateError(
      422,
      'invalid_folder_path',
      err instanceof Error ? err.message : 'Invalid episode folder or archive path',
    );
  }

  if (params.is_brand_deal && !params.disclosure_attached) {
    throw new PublishGateError(
      403,
      'missing_brand_deal_disclosure',
      'Brand-deal publish blocked: ASCI (India) / FTC (US) paid-partnership disclosure required (Decision 34)',
    );
  }
  if (params.contains_synthetic_media && !params.sgi_disclosure_attached) {
    throw new PublishGateError(
      403,
      'missing_sgi_disclosure',
      'Synthetic-media publish blocked: India ASCI SGI / MeitY AI-labelling disclosure required (eff. Dec 29, 2026)',
    );
  }

  const episodeDirAbs = await resolveSafeRealPath(input.workspaceRoot, params.folder_path, {
    mustExist: input.verifyArtifactsOnDisk !== false,
  });
  const archiveDirAbs = await resolveSafeRealPath(input.workspaceRoot, params.archive_path, {
    mustExist: false,
  });

  let verifiedYoutubeMp4Bytes: Buffer | null = null;
  let verifiedSocialPostsRaw: string | null = null;
  let verifiedBlogPostMdx: string | null = null;

  if (input.verifyArtifactsOnDisk !== false) {
    // 1. Verify youtube_16x9.mp4
    const mp4Path = await resolveSafeRealPath(episodeDirAbs, '04_final_exports/youtube_16x9.mp4', {
      mustExist: true,
    });
    const mp4Bytes = await readFileNoFollow(mp4Path);
    const mp4Sha = sha256Hex(mp4Bytes);
    if (mp4Sha !== params.youtube_mp4_sha256.toLowerCase()) {
      throw new PublishGateError(
        412,
        'artifact_hash_mismatch',
        `Video artifact SHA-256 mismatch (approved=${params.youtube_mp4_sha256}, disk=${mp4Sha})`,
      );
    }
    verifiedYoutubeMp4Bytes = mp4Bytes;

    // 2. Verify social_posts.json
    const socialPath = await resolveSafeRealPath(episodeDirAbs, '04_final_exports/social_posts.json', {
      mustExist: true,
    });
    const socialBytes = await readFileNoFollow(socialPath);
    const socialSha = sha256Hex(socialBytes);
    if (socialSha !== params.social_posts_sha256.toLowerCase()) {
      throw new PublishGateError(
        412,
        'artifact_hash_mismatch',
        `Social posts artifact SHA-256 mismatch (approved=${params.social_posts_sha256}, disk=${socialSha})`,
      );
    }
    verifiedSocialPostsRaw = socialBytes.toString('utf8');

    // 3. Verify blog_post.mdx
    const mdxPath = await resolveSafeRealPath(episodeDirAbs, '04_final_exports/blog_post.mdx', {
      mustExist: true,
    });
    const mdxBytes = await readFileNoFollow(mdxPath);
    const mdxSha = sha256Hex(mdxBytes);
    if (mdxSha !== params.astro_mdx_sha256.toLowerCase()) {
      throw new PublishGateError(
        412,
        'artifact_hash_mismatch',
        `Astro MDX artifact SHA-256 mismatch (approved=${params.astro_mdx_sha256}, disk=${mdxSha})`,
      );
    }
    verifiedBlogPostMdx = mdxBytes.toString('utf8');
  }

  return {
    proposal_id: proposal.id,
    action_hash: proposal.action_hash,
    params,
    episode_dir_abs: episodeDirAbs,
    archive_dir_abs: archiveDirAbs,
    verified_youtube_mp4_bytes: verifiedYoutubeMp4Bytes,
    verified_social_posts_raw: verifiedSocialPostsRaw,
    verified_blog_post_mdx: verifiedBlogPostMdx,
  };
}
