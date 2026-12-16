// D5: Mac helper executor for approved `file.cleanup` jobs.
// Deletes ONLY the exact files listed in the approved proposal (each carrying its
// `filed_by_action_id`) inside the approved folder beneath `rootDir`.
// Walks directory segments with lstat (blocking internal and external symlinks),
// checks exact on-disk casing via readdir (APFS safety), runs two-pass lstat before
// deleting any file, and never silently mutates filenames.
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

    // Validate EVERY entry upfront (and reject duplicates) before touching the filesystem.
    const seen = new Set();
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
      const exactName = assertExactApprovedFileName(entry.path);
      if (seen.has(exactName)) {
        throw new Error('Clean-up job contains duplicate file paths');
      }
      seen.add(exactName);
      validatedNames.push(exactName);
    }

    const rootReal = await fs.realpath(path.resolve(deps.rootDir));
    // Walk each directory segment with lstat so neither internal nor external symlinks are followed.
    let current = rootReal;
    for (const seg of safeFolder.split('/')) {
      current = path.join(current, seg);
      let segStat;
      try {
        segStat = await fs.lstat(current);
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
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        throw new Error('Clean-up folder contains a symlink or non-directory segment');
      }
    }

    const targetReal = await fs.realpath(current);
    if (!targetReal.startsWith(rootReal + path.sep)) {
      throw new Error('Clean-up folder must sit strictly inside the configured root');
    }

    // Exact on-disk filename set prevents case-insensitive APFS mismatch deletion.
    const exactDiskEntries = new Set(await fs.readdir(targetReal));

    // Pass 1: lstat EVERY target upfront so a symlink/non-file rejects before ANY file is deleted.
    /** @type {Array<{ safeName: string, fullPath: string }>} */
    const toRemove = [];
    const missing = [];

    for (const safeName of validatedNames) {
      if (!exactDiskEntries.has(safeName)) {
        missing.push(`${safeFolder}/${safeName}`);
        continue;
      }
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
      toRemove.push({ safeName, fullPath });
    }

    // Pass 2: remove only verified regular files, treating concurrent ENOENT as missing.
    // On a non-ENOENT error, return ok: false with the partial receipt so already-removed files are recorded.
    const removed = [];
    for (const { safeName, fullPath } of toRemove) {
      try {
        await removeFile(fullPath);
        removed.push(`${safeFolder}/${safeName}`);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
          missing.push(`${safeFolder}/${safeName}`);
        } else {
          return {
            ok: false,
            error: 'Clean-up failed before all files were removed',
            receipt: { folder: safeFolder, removed, missing },
          };
        }
      }
    }

    return { ok: true, receipt: { folder: safeFolder, removed, missing } };
  };
}
