// D5: Mac helper executor for approved `file.cleanup` jobs.
// Deletes ONLY the exact files listed in the approved proposal (each carrying its
// `filed_by_action_id`) inside the approved folder beneath `rootDir`.
// Walks directory segments with lstat (blocking internal and external symlinks),
// checks exact on-disk casing via readdir (APFS safety), runs two-pass lstat before
// deleting any file, and never silently mutates filenames.
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeFilingFolder } from './filing.js';

const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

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
 * Walks every directory segment of `safeFolder` under `rootReal` with `lstat` and confirms
 * the resolved directory sits strictly inside `rootReal`. Returns `null` if any segment is ENOENT.
 * @param {string} rootReal
 * @param {string} safeFolder
 * @returns {Promise<string | null>}
 */
async function resolveVerifiedFolder(rootReal, safeFolder) {
  let current = rootReal;
  for (const seg of safeFolder.split('/')) {
    current = path.join(current, seg);
    let segStat;
    try {
      segStat = await fs.lstat(current);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return null;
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
  return targetReal;
}

/**
 * Opens `fullPath` without following symlinks, verifies it is a regular file (and matches
 * `expectedSha256` when provided), and returns its `(dev, ino)` identity. Returns `null` on ENOENT.
 * @param {string} fullPath
 * @param {string | null} expectedSha256
 * @returns {Promise<{ dev: number | bigint, ino: number | bigint } | null>}
 */
async function verifyFiledIdentity(fullPath, expectedSha256) {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await fs.open(fullPath, openFlags);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return null;
    }
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ELOOP') {
      throw new Error('Clean-up target is not a regular file');
    }
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error('Clean-up target is not a regular file');
    }
    if (expectedSha256 !== null) {
      const bytes = await handle.readFile();
      const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      if (actualSha256 !== expectedSha256) {
        throw new Error('Clean-up target content does not match the NamBox filing receipt');
      }
    }
    return { dev: st.dev, ino: st.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Creates a handler for approved `file.cleanup` jobs.
 * Never scans or deletes unlisted files; refuses symlinks, path traversal, Downloads, Desktop,
 * and any file whose content SHA-256 does not match the verified NamBox filing receipt.
 *
 * @param {{
 *   rootDir: string,
 *   removeFile?: (absolutePath: string) => Promise<void>,
 * }} deps
 */
export function createFolderCleanupHandler(deps) {
  const removeFile = deps.removeFile ?? ((p) => fs.unlink(p));

  /**
   * @param {{ id: string, action_type: string, params: { folder?: string, files?: Array<{ path: string, filed_by_action_id: string, sha256?: string }> } }} job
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

    // Validate EVERY entry upfront (including 64-hex SHA-256 when provided, and no duplicates) before touching disk.
    const seen = new Set();
    /** @type {Array<{ safeName: string, sha256: string | null }>} */
    const validatedEntries = [];
    for (const entry of params.files) {
      if (
        !entry
        || typeof entry !== 'object'
        || typeof entry.filed_by_action_id !== 'string'
        || entry.filed_by_action_id.trim().length === 0
      ) {
        throw new Error('Every clean-up entry must name the NamBox filing action that created it');
      }
      let expectedSha256 = null;
      if (entry.sha256 !== undefined) {
        if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256.toLowerCase())) {
          throw new Error('Clean-up entry sha256 must be a 64-hex SHA-256 digest');
        }
        expectedSha256 = entry.sha256.toLowerCase();
      }
      const exactName = assertExactApprovedFileName(entry.path);
      if (seen.has(exactName)) {
        throw new Error('Clean-up job contains duplicate file paths');
      }
      seen.add(exactName);
      validatedEntries.push({ safeName: exactName, sha256: expectedSha256 });
    }

    const rootReal = await fs.realpath(path.resolve(deps.rootDir));
    const targetReal = await resolveVerifiedFolder(rootReal, safeFolder);
    if (targetReal === null) {
      return {
        ok: true,
        receipt: {
          folder: safeFolder,
          removed: [],
          missing: validatedEntries.map((e) => `${safeFolder}/${e.safeName}`),
        },
      };
    }

    // Exact on-disk filename set prevents case-insensitive APFS mismatch deletion.
    const exactDiskEntries = new Set(await fs.readdir(targetReal));

    // Pass 1: verify EVERY target upfront (lstat + O_NOFOLLOW + SHA-256) before ANY file is deleted.
    /** @type {Array<{ safeName: string, fullPath: string, sha256: string, dev: number | bigint, ino: number | bigint }>} */
    const toRemove = [];
    const missing = [];

    for (const { safeName, sha256 } of validatedEntries) {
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
      const verified = await verifyFiledIdentity(fullPath, sha256);
      if (verified === null) {
        missing.push(`${safeFolder}/${safeName}`);
        continue;
      }
      if (verified.dev !== st.dev || verified.ino !== st.ino) {
        throw new Error('Clean-up target changed while verifying filing identity');
      }
      toRemove.push({ safeName, fullPath, sha256, dev: verified.dev, ino: verified.ino });
    }

    // Pass 2: re-verify directory segments and file inode immediately before each unlink.
    // On a non-ENOENT error, return ok: false with the partial receipt so already-removed files are recorded.
    const removed = [];
    for (const { safeName, fullPath, dev, ino } of toRemove) {
      try {
        const recheckedDir = await resolveVerifiedFolder(rootReal, safeFolder);
        if (recheckedDir === null) {
          missing.push(`${safeFolder}/${safeName}`);
          continue;
        }
        if (recheckedDir !== targetReal) {
          throw new Error('Clean-up folder changed during execution');
        }
        const preUnlink = await fs.lstat(fullPath);
        if (preUnlink.isSymbolicLink() || !preUnlink.isFile() || preUnlink.dev !== dev || preUnlink.ino !== ino) {
          throw new Error('Clean-up target changed before removal');
        }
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
