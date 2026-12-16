// D5: Mac helper executor for approved `file.cleanup` jobs.
// Deletes ONLY the exact files listed in the approved proposal (each carrying its
// `filed_by_action_id`) inside the approved folder beneath `rootDir`.
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeFileName, normalizeFilingFolder } from './filing.js';

/**
 * Creates a handler for approved `file.cleanup` jobs.
 * Never scans or deletes unlisted files; refuses path traversal, Downloads, and Desktop.
 *
 * @param {{
 *   rootDir: string,
 *   removeFile?: (absolutePath: string) => Promise<void>,
 * }} deps
 */
export function createFolderCleanupHandler(deps) {
  const removeFile = deps.removeFile ?? ((p) => fs.unlink(p));

  /**
   * @param {{ id: string, action_type: string, params: { folder?: string, files?: Array<{ path: string, filed_by_action_id: string }> } }} job
   */
  return async function handleFolderCleanupJob(job) {
    if (job.action_type !== 'file.cleanup') {
      throw new Error(`Unsupported action type for folder cleanup handler: ${job.action_type}`);
    }
    const params = job.params ?? {};
    const safeFolder = normalizeFilingFolder(params.folder);
    const rootResolved = path.resolve(deps.rootDir);
    const targetDir = path.resolve(rootResolved, safeFolder);
    if (targetDir !== rootResolved && !targetDir.startsWith(rootResolved + path.sep)) {
      throw new Error('Clean-up folder escapes the configured root');
    }

    const files = Array.isArray(params.files) ? params.files : [];
    const removed = [];
    const missing = [];

    for (const entry of files) {
      if (
        !entry
        || typeof entry !== 'object'
        || typeof entry.filed_by_action_id !== 'string'
        || entry.filed_by_action_id.trim().length === 0
      ) {
        throw new Error('Every clean-up entry must name the NamBox filing action that created it');
      }
      const safeName = assertSafeFileName(entry.path);
      const fullPath = path.resolve(targetDir, safeName);
      if (!fullPath.startsWith(targetDir + path.sep)) {
        throw new Error('Clean-up file path escapes the approved folder');
      }
      try {
        await removeFile(fullPath);
        removed.push(`${safeFolder}/${safeName}`);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
          missing.push(`${safeFolder}/${safeName}`);
        } else {
          throw err;
        }
      }
    }

    return { ok: true, receipt: { folder: safeFolder, removed, missing } };
  };
}
