// D5: Mac helper executor for approved `file.cleanup` jobs.
// Deletes ONLY the exact files listed in the approved proposal (each carrying its
// `filed_by_action_id`) inside the approved folder beneath `rootDir`.
// Validates all entries upfront, resolves symlinks via realpath + lstat, and never
// silently mutates filenames.
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeFilingFolder } from './filing.js';

const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;

/**
 * Validates an exact plain file name without trimming or silently appending `.pdf`,
 * so clean-up can never delete a different path than literally approved.
 * @param {unknown} name
 * @returns {string}
 */
function assertExactApprovedFileName(name) {
  if (typeof name !== 'string' || name.length === 0 || CONTROL_OR_NULL.test(name)) {
    throw new Error('Approved clean-up file name is invalid');
  }
  if (
    name !== name.trim()
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
  ) {
    throw new Error('Approved clean-up file name must be an exact plain file name');
  }
  return name;
}

/**
 * Creates a handler for approved `file.cleanup` jobs.
 * Never scans or deletes unlisted files; refuses symlinks, path traversal, Downloads, and Desktop.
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

    if (!Array.isArray(params.files) || params.files.length === 0) {
      throw new Error('Clean-up job must list at least one approved file');
    }

    // Validate EVERY entry upfront before touching the filesystem.
    const validatedNames = [];
    for (const entry of params.files) {
      if (
        !entry
        || typeof entry !== 'object'
        || typeof entry.filed_by_action_id !== 'string'
        || entry.filed_by_action_id.trim().length === 0
      ) {
        throw new Error('Every clean-up entry must name the NamBox filing action that created it');
      }
      validatedNames.push(assertExactApprovedFileName(entry.path));
    }

    const rootReal = await fs.realpath(path.resolve(deps.rootDir));
    const targetLexical = path.resolve(rootReal, safeFolder);
    if (targetLexical !== rootReal && !targetLexical.startsWith(rootReal + path.sep)) {
      throw new Error('Clean-up folder escapes the configured root');
    }

    let targetReal;
    try {
      targetReal = await fs.realpath(targetLexical);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return {
          ok: true,
          receipt: {
            folder: safeFolder,
            removed: [],
            missing: validatedNames.map((n) => `${safeFolder}/${n}`),
          },
        };
      }
      throw err;
    }

    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
      throw new Error('Clean-up folder symlink escapes the configured root');
    }

    const removed = [];
    const missing = [];

    for (const safeName of validatedNames) {
      const fullPath = path.resolve(targetReal, safeName);
      if (!fullPath.startsWith(targetReal + path.sep)) {
        throw new Error('Clean-up file path escapes the approved folder');
      }
      let st;
      try {
        st = await fs.lstat(fullPath);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
          missing.push(`${safeFolder}/${safeName}`);
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('Clean-up target is not a regular file');
      }
      await removeFile(fullPath);
      removed.push(`${safeFolder}/${safeName}`);
    }

    return { ok: true, receipt: { folder: safeFolder, removed, missing } };
  };
}
