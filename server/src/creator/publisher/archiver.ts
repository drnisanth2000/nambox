// NamBox Creator Pack (Block 3) — Atomic Publish Manifest & Auto-Archive (`99_archive/<year>/EP###_<slug>/`).
// - Atomic temp-file + rename writes (mode 0o600) with symlink-free realpath checks (CWE-59).
// - Writes `archived: false` BEFORE moving the directory; only marks `archived: true` AFTER move succeeds.
// - Rejects pre-existing archive destinations (`409 archive_destination_exists`) and handles cross-device `EXDEV`.
import { randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { TargetPlatform } from '../types.js';
import type { AstroSyndicationReceipt } from './astro.js';
import type { PlatformPublishReceipt } from './platforms.js';
import {
  PublishGateError,
  readFileNoFollow,
  resolveSafeRealPath,
} from './publishGate.js';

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

async function atomicWriteManifest(dirAbs: string, manifest: PublishManifest): Promise<string> {
  const manifestPath = await resolveSafeRealPath(dirAbs, 'publish_manifest.json', { mustExist: false });
  const tmpName = `.publish_manifest.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = join(dirAbs, tmpName);
  await writeFile(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmpPath, manifestPath);
  return manifestPath;
}

export async function loadExistingPublishManifest(episodeDirAbs: string): Promise<PublishManifest | null> {
  try {
    const manifestPath = await resolveSafeRealPath(episodeDirAbs, 'publish_manifest.json', {
      mustExist: true,
    });
    const raw = (await readFileNoFollow(manifestPath)).toString('utf8');
    try {
      return JSON.parse(raw) as PublishManifest;
    } catch {
      throw new PublishGateError(
        412,
        'corrupt_publish_manifest',
        'Existing publish_manifest.json is corrupted — refusing to retry to prevent double-posting',
      );
    }
  } catch (err) {
    if (err instanceof PublishGateError && err.code === 'missing_artifact') {
      return null;
    }
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function moveDirectorySafe(srcDir: string, destDir: string): Promise<void> {
  await mkdir(dirname(destDir), { recursive: true });
  try {
    await lstat(destDir);
    throw new PublishGateError(
      409,
      'archive_destination_exists',
      `Archive destination already exists: "${destDir}"`,
    );
  } catch (err) {
    if (err instanceof PublishGateError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  try {
    await rename(srcDir, destDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    const stagingDest = `${destDir}.tmp.${randomBytes(6).toString('hex')}`;
    await cp(srcDir, stagingDest, { recursive: true, verbatimSymlinks: true });
    await rename(stagingDest, destDir);
    await rm(srcDir, { recursive: true, force: true });
  }
}

export async function persistPartialManifest(
  episodeDirAbs: string,
  manifest: PublishManifest,
): Promise<string> {
  const safePartial: PublishManifest = {
    ...manifest,
    archived: false,
    archived_to: null,
  };
  return atomicWriteManifest(episodeDirAbs, safePartial);
}

export async function persistManifestAndMaybeArchive(input: {
  workspaceRoot: string;
  folderPath: string;
  archivePath: string;
  manifest: PublishManifest;
}): Promise<{ manifest: PublishManifest; manifest_path: string; final_dir: string }> {
  const episodeDirAbs = await resolveSafeRealPath(input.workspaceRoot, input.folderPath, {
    mustExist: true,
  });
  const archiveDirAbs = await resolveSafeRealPath(input.workspaceRoot, input.archivePath, {
    mustExist: false,
  });

  // Always write `archived: false` atomically BEFORE attempting move
  const preMoveManifest: PublishManifest = {
    ...input.manifest,
    archived: false,
    archived_from: input.folderPath,
    archived_to: null,
  };
  const activeManifestPath = await atomicWriteManifest(episodeDirAbs, preMoveManifest);

  if (!input.manifest.all_targets_succeeded) {
    return {
      manifest: preMoveManifest,
      manifest_path: activeManifestPath,
      final_dir: episodeDirAbs,
    };
  }

  await moveDirectorySafe(episodeDirAbs, archiveDirAbs);

  // Only AFTER move succeeds, atomically update manifest inside archiveDirAbs to `archived: true`
  const archivedManifest: PublishManifest = {
    ...input.manifest,
    archived: true,
    archived_from: input.folderPath,
    archived_to: input.archivePath,
  };
  const archivedManifestPath = await atomicWriteManifest(archiveDirAbs, archivedManifest);

  return {
    manifest: archivedManifest,
    manifest_path: archivedManifestPath,
    final_dir: archiveDirAbs,
  };
}
