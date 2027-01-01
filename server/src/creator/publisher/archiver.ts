// NamBox Creator Pack (Block 3) — Publish Manifest & Auto-Archive (`99_archive/<year>/EP###_<slug>/`).
// Writes `publish_manifest.json` after every publish attempt (enabling idempotent resume on partial failure)
// and moves the episode folder to `99_archive/` ONLY when 100% of required targets confirm receipts.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TargetPlatform } from '../types.js';
import type { AstroSyndicationReceipt } from './astro.js';
import type { PlatformPublishReceipt } from './platforms.js';
import { resolveContainedPath } from './publishGate.js';

export interface PublishManifest {
  schema_version: '1.0';
  episode_id: string;
  episode_code: string;
  title: string;
  proposal_id: string;
  action_hash: string;
  updated_at: string;
  platforms: PlatformPublishReceipt[];
  failed_platforms: Array<{ platform: TargetPlatform; error: string }>;
  astro_blog: AstroSyndicationReceipt | null;
  astro_error: string | null;
  all_targets_succeeded: boolean;
  archived: boolean;
  archived_from: string;
  archived_to: string | null;
}

export async function loadExistingPublishManifest(episodeDirAbs: string): Promise<PublishManifest | null> {
  const manifestPath = join(episodeDirAbs, 'publish_manifest.json');
  try {
    const raw = await readFile(manifestPath, 'utf8');
    return JSON.parse(raw) as PublishManifest;
  } catch {
    return null;
  }
}

export async function persistManifestAndMaybeArchive(input: {
  workspaceRoot: string;
  folderPath: string;
  archivePath: string;
  manifest: PublishManifest;
}): Promise<{ manifest: PublishManifest; manifest_path: string; final_dir: string }> {
  const episodeDirAbs = resolveContainedPath(input.workspaceRoot, input.folderPath);
  const archiveDirAbs = resolveContainedPath(input.workspaceRoot, input.archivePath);

  const finalManifest: PublishManifest = {
    ...input.manifest,
    archived: input.manifest.all_targets_succeeded,
    archived_from: input.folderPath,
    archived_to: input.manifest.all_targets_succeeded ? input.archivePath : null,
  };

  const activeManifestPath = join(episodeDirAbs, 'publish_manifest.json');
  await writeFile(activeManifestPath, `${JSON.stringify(finalManifest, null, 2)}\n`, 'utf8');

  if (!finalManifest.all_targets_succeeded) {
    return {
      manifest: finalManifest,
      manifest_path: activeManifestPath,
      final_dir: episodeDirAbs,
    };
  }

  await mkdir(dirname(archiveDirAbs), { recursive: true });
  await rename(episodeDirAbs, archiveDirAbs);

  return {
    manifest: finalManifest,
    manifest_path: join(archiveDirAbs, 'publish_manifest.json'),
    final_dir: archiveDirAbs,
  };
}
