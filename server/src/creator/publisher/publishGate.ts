// NamBox Creator Pack (Block 3) — Fail-closed Multi-Platform Publish Approval Gate.
// Enforces EVERY §11 invariant BEFORE publishing to YouTube, LinkedIn, Facebook, X, Instagram, or Astro:
//   1. Kill Switch must be OFF (423)
//   2. Proposal must be `creator.publish_episode`, `state === 'approved'`, `outcome === null`
//   3. Cryptographic `actionHash('creator.publish_episode', proposal.params)` must match `proposal.action_hash`
//   4. Strict relative `folder_path` & `archive_path` (no path traversal)
//   5. ASCI/FTC paid-partnership disclosure (Decision 34) & India ASCI SGI synthetic-media flag (Dec 29, 2026)
//   6. Exact SHA-256 verification of `04_final_exports/youtube_16x9.mp4` on disk against approved params
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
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
 * SSRF & credential-exfiltration guard for outbound publish APIs (Postiz, official OAuth APIs, GitHub API).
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
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost'
    || host === '127.0.0.1'
    || host === '::1'
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    throw new PublishGateError(422, 'unsafe_endpoint_url', `Publish endpoint host "${host}" is forbidden`);
  }
  const allowed = allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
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

  const episodeDirAbs = resolveContainedPath(input.workspaceRoot, params.folder_path);
  const archiveDirAbs = resolveContainedPath(input.workspaceRoot, params.archive_path);

  if (input.verifyArtifactsOnDisk !== false) {
    const mp4Path = resolveContainedPath(episodeDirAbs, '04_final_exports/youtube_16x9.mp4');
    let mp4Bytes: Buffer;
    try {
      mp4Bytes = await readFile(mp4Path);
    } catch {
      throw new PublishGateError(
        412,
        'missing_video_artifact',
        `Approved video artifact not found at ${params.folder_path}/04_final_exports/youtube_16x9.mp4`,
      );
    }
    const actualSha = createHash('sha256').update(mp4Bytes).digest('hex');
    if (actualSha !== params.youtube_mp4_sha256) {
      throw new PublishGateError(
        412,
        'artifact_hash_mismatch',
        `Video artifact SHA-256 mismatch (approved=${params.youtube_mp4_sha256}, disk=${actualSha})`,
      );
    }
  }

  return {
    proposal_id: proposal.id,
    action_hash: proposal.action_hash,
    params,
    episode_dir_abs: episodeDirAbs,
    archive_dir_abs: archiveDirAbs,
  };
}
