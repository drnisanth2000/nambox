// D4: Mac helper PDF filing.
// Saves approved PDFs under a configured root without ever overwriting an existing file
// (atomic O_EXCL creation with -2, -3 suffixes), guards against symlink escapes and TOCTOU
// swaps via realpath + segment lstat + O_NOFOLLOW inode verification, verifies the written
// file's SHA-256 hash from disk, and unlocks password PDFs locally using macOS Keychain
// passwords without ever uploading unlocked bytes or leaking secrets in errors.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/;
const INVISIBLE_FORMAT = /\p{Cf}/gu;
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)\.?$/i;
const MAX_COLLISION_ATTEMPTS = 9999;
const PDF_PASSWORD_PREFIX = 'pdf_password:';

/** @param {Uint8Array | Buffer} bytes */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Normalizes a relative filing folder and refuses unsafe paths, Downloads, or Desktop.
 * @param {string} folder
 * @returns {string}
 */
export function normalizeFilingFolder(folder) {
  if (typeof folder !== 'string' || CONTROL_OR_NULL.test(folder)) {
    throw new Error('Filing folder path is invalid');
  }
  const cleaned = folder.replace(INVISIBLE_FORMAT, '').normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (!cleaned) {
    throw new Error('Filing folder path is required');
  }
  const normalizedSlashes = cleaned.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const segments = normalizedSlashes.split('/').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Filing folder path is required');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg)) {
      throw new Error('Downloads, Desktop, and traversal segments are never allowed as filing folders');
    }
  }
  return segments.join('/');
}

/**
 * Validates a single file name (no directory separators, traversal, hidden leading dot,
 * control chars, or invisible/BiDi spoofing characters).
 * @param {string} fileName
 * @returns {string}
 */
export function assertSafeFileName(fileName) {
  if (typeof fileName !== 'string' || CONTROL_OR_NULL.test(fileName)) {
    throw new Error('Filing file name is invalid');
  }
  const cleaned = fileName.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim();
  if (
    !cleaned
    || CONTROL_OR_NULL.test(cleaned)
    || cleaned.startsWith('.')
    || cleaned.includes('/')
    || cleaned.includes('\\')
  ) {
    throw new Error('Filing file name must be a plain file name without path separators');
  }
  const withExt = cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
  const stem = withExt.slice(0, -4).trim();
  if (!stem || stem.startsWith('.')) {
    throw new Error('Filing file name must have a non-empty stem');
  }
  return withExt;
}

/**
 * Validates a PDF password Keychain account name so a job can never read helper auth
 * credentials (`device_token`, `cf_access_client_*`) or inject CLI flags.
 * @param {unknown} rawKey
 * @param {string} approvedFolder
 */
function resolvePdfPasswordAccount(rawKey, approvedFolder) {
  if (rawKey === undefined || rawKey === null || rawKey === '') {
    return `${PDF_PASSWORD_PREFIX}${approvedFolder}`;
  }
  if (typeof rawKey !== 'string' || CONTROL_OR_NULL.test(rawKey)) {
    throw new Error('Invalid PDF password Keychain key');
  }
  const trimmed = rawKey.trim();
  if (!trimmed.startsWith(PDF_PASSWORD_PREFIX) || trimmed.length <= PDF_PASSWORD_PREFIX.length) {
    throw new Error('PDF password Keychain key must start with "pdf_password:"');
  }
  return trimmed;
}

/**
 * Splits `2026-11-30_invoice.pdf` into `{ stem: '2026-11-30_invoice', ext: '.pdf' }`.
 * @param {string} fileName
 */
function splitPdfName(fileName) {
  const ext = path.extname(fileName) || '.pdf';
  const stem = fileName.slice(0, fileName.length - ext.length);
  return { stem, ext };
}

/**
 * Ensures each directory segment under `realRoot` exists and is NOT a symlink, then
 * confirms `realpath(targetDir)` stays inside `realRoot`.
 * @param {string} rootDir
 * @param {string} folder
 */
async function ensureSafeDirectoryUnderRoot(rootDir, folder) {
  const safeRel = normalizeFilingFolder(folder);
  const realRoot = await fs.realpath(path.resolve(rootDir));
  const rootSegs = realRoot.split(path.sep).map((s) => s.toLowerCase());
  if (rootSegs.includes('downloads') || rootSegs.includes('desktop')) {
    throw new Error('Filing root must not be inside Downloads or Desktop');
  }
  let current = realRoot;

  for (const seg of safeRel.split('/')) {
    current = path.join(current, seg);
    try {
      const st = await fs.lstat(current);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('Filing folder contains a symlink or non-directory segment');
      }
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        try {
          await fs.mkdir(current, { mode: 0o700 });
        } catch (mkErr) {
          if (mkErr && typeof mkErr === 'object' && 'code' in mkErr && mkErr.code === 'EEXIST') {
            const st2 = await fs.lstat(current);
            if (st2.isSymbolicLink() || !st2.isDirectory()) {
              throw new Error('Filing folder contains a symlink or non-directory segment');
            }
          } else {
            throw mkErr;
          }
        }
      } else {
        throw err;
      }
    }
  }

  const realTarget = await fs.realpath(current);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error('Filing folder escapes the configured filing root');
  }
  return { safeRel, targetDir: realTarget };
}

/**
 * Writes `bytes` into `targetDir` with `preferredName` using atomic exclusive creation (`wx`).
 * Never overwrites an existing file; appends `-2`, `-3`, ... on collision.
 * @param {string} targetDir
 * @param {string} preferredName
 * @param {Buffer} bytes
 * @returns {Promise<{ finalPath: string, finalFileName: string, ino: number, dev: number }>}
 */
async function writeExclusiveNoOverwrite(targetDir, preferredName, bytes) {
  const { stem, ext } = splitPdfName(preferredName);

  for (let attempt = 1; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const candidateName = attempt === 1 ? `${stem}${ext}` : `${stem}-${attempt}${ext}`;
    const candidatePath = path.join(targetDir, candidateName);
    let handle;
    try {
      handle = await fs.open(candidatePath, 'wx', 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      const st = await handle.stat();
      await handle.close();
      return { finalPath: candidatePath, finalFileName: candidateName, ino: st.ino, dev: st.dev };
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => {});
        await fs.unlink(candidatePath).catch(() => {});
      }
      if (err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }
  throw new Error('Could not find an unused file name in the filing folder');
}

/**
 * Reads back a written file with `O_NOFOLLOW` and checks that its inode/dev still match
 * the file we just created.
 */
async function defaultSafeReadBack(filePath, expectedIno, expectedDev) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.ino !== expectedIno || st.dev !== expectedDev) {
      throw new Error('Written file changed on disk during hash verification');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Executes an approved `pdf.file` job locally on the Mac.
 *
 * Returns `{ ok: true, receipt }` only after the written file's SHA-256 hash is verified
 * from disk. Never uploads unlocked PDF bytes or leaks passwords/PHI in error messages.
 *
 * @param {{
 *   rootDir: string,
 *   keychain: import('./keychain.js').MacKeychain | import('./keychain.js').InMemoryKeychain,
 *   fetchAttachment: (params: Record<string, unknown>) => Promise<Buffer | Uint8Array>,
 *   unlockPdf?: (encryptedBytes: Buffer, password: string) => Promise<Buffer | Uint8Array>,
 *   resolveAfterUnlock?: (unlockedBytes: Buffer, params: Record<string, unknown>) => Promise<{ folder: string, fileName: string }>,
 *   readBackFile?: (filePath: string) => Promise<Buffer>,
 * }} deps
 */
export function createPdfFilingHandler(deps) {
  /**
   * @param {{ id: string, action_type: string, params: Record<string, any> }} job
   * @returns {Promise<{ ok: boolean, receipt: Record<string, unknown>, error?: string }>}
   */
  return async function handlePdfFileJob(job) {
    if (job.action_type !== 'pdf.file') {
      throw new Error(`Unsupported action type for PDF filing handler: ${job.action_type}`);
    }
    const params = job.params ?? {};
    const approvedFolder = normalizeFilingFolder(params.folder);
    const expectedSourceHash = typeof params.attachment_hash === 'string'
      ? params.attachment_hash.trim().toLowerCase()
      : '';
    if (!expectedSourceHash) {
      return {
        ok: false,
        error: 'Approved filing job is missing attachment_hash',
        receipt: { saved: false, reason: 'missing_hash' },
      };
    }

    const rawBytes = Buffer.from(await deps.fetchAttachment(params, job));
    const fetchedHash = sha256Hex(rawBytes);
    if (fetchedHash !== expectedSourceHash) {
      return {
        ok: false,
        error: 'Downloaded attachment hash does not match the approved hash',
        receipt: { saved: false, hash_mismatch: true, stage: 'download' },
      };
    }

    let bytesToSave = rawBytes;
    let targetFileName;
    let unlocked = false;

    if (params.password_protected === true) {
      if (!deps.unlockPdf || !deps.resolveAfterUnlock) {
        return {
          ok: false,
          error: 'Password PDF unlocking is not configured on this helper',
          receipt: { saved: false, reason: 'unlock_not_configured' },
        };
      }
      const passwordAccount = resolvePdfPasswordAccount(params.password_key, approvedFolder);
      let password;
      try {
        password = await deps.keychain.get(passwordAccount);
      } catch {
        return {
          ok: false,
          error: 'Could not read PDF password from macOS Keychain',
          receipt: { saved: false, password_missing: true },
        };
      }
      if (!password) {
        return {
          ok: false,
          error: 'PDF password was not found in macOS Keychain',
          receipt: { saved: false, password_missing: true },
        };
      }

      let resolved;
      try {
        bytesToSave = Buffer.from(await deps.unlockPdf(rawBytes, password));
        unlocked = true;
        resolved = await deps.resolveAfterUnlock(bytesToSave, params);
      } catch {
        // Never propagate raw unlock/parse error text (may contain passwords or PDF contents).
        return {
          ok: false,
          error: 'Could not unlock password-protected PDF',
          receipt: { saved: false, unlock_failed: true },
        };
      }

      const actualFolder = normalizeFilingFolder(resolved.folder);
      const suggestedFileName = assertSafeFileName(resolved.fileName);

      // If the unlocked PDF belongs in a different folder than approved, save NOTHING
      // and return a folder_mismatch receipt so the server creates a new proposal.
      if (actualFolder !== approvedFolder) {
        return {
          ok: false,
          error: 'Unlocked PDF points to a different folder than approved',
          receipt: {
            saved: false,
            folder_mismatch: true,
            approved_folder: approvedFolder,
            actual_folder: actualFolder,
            suggested_file_name: suggestedFileName,
          },
        };
      }
      targetFileName = suggestedFileName;
    } else {
      targetFileName = assertSafeFileName(params.file_name);
    }

    const { safeRel, targetDir } = await ensureSafeDirectoryUnderRoot(deps.rootDir, approvedFolder);
    const { finalPath, finalFileName, ino, dev } = await writeExclusiveNoOverwrite(
      targetDir,
      targetFileName,
      bytesToSave,
    );

    // Read back the written file from disk and verify its SHA-256 hash.
    const expectedDiskHash = sha256Hex(bytesToSave);
    const cleanupUnverified = async () => {
      const currentStat = await fs.lstat(finalPath).catch(() => null);
      if (!currentStat) return true;
      if (currentStat.ino !== ino || currentStat.dev !== dev) return true;
      return fs.unlink(finalPath).then(() => true, () => false);
    };
    let diskBytes;
    try {
      diskBytes = deps.readBackFile
        ? await deps.readBackFile(finalPath)
        : await defaultSafeReadBack(finalPath, ino, dev);
    } catch {
      const removed = await cleanupUnverified();
      return {
        ok: false,
        error: removed
          ? 'Could not verify written PDF on disk; partial file removed'
          : 'Could not verify written PDF on disk; could not remove unverified file',
        receipt: { saved: false, stage: 'disk_verify', ...(removed ? {} : { cleanup_failed: true }) },
      };
    }
    const actualDiskHash = sha256Hex(diskBytes);
    if (actualDiskHash !== expectedDiskHash) {
      const removed = await cleanupUnverified();
      return {
        ok: false,
        error: removed
          ? 'Written file hash mismatch; partial file removed'
          : 'Written file hash mismatch; could not remove unverified file',
        receipt: { saved: false, hash_mismatch: true, stage: 'disk_verify', ...(removed ? {} : { cleanup_failed: true }) },
      };
    }

    // Re-verify that finalPath still points to the same verified inode (not moved/replaced during read-back).
    const postStat = await fs.lstat(finalPath).catch(() => null);
    if (!postStat || postStat.ino !== ino || postStat.dev !== dev) {
      return {
        ok: false,
        error: 'Written PDF moved or replaced during verification',
        receipt: { saved: false, stage: 'disk_verify' },
      };
    }

    const relativeSavedPath = `${safeRel}/${finalFileName}`;
    return {
      ok: true,
      receipt: {
        saved: true,
        path: relativeSavedPath,
        file_name: finalFileName,
        sha256: actualDiskHash,
        size_bytes: diskBytes.length,
        unlocked,
      },
    };
  };
}
