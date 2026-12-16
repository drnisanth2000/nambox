// D6: Weekly Downloads PDF counter.
// Counts new PDFs in the Mac's Downloads folder each week — COUNT ONLY.
// Never opens, reads, renames, copies, or moves any file in Downloads, and never leaks
// raw Downloads file names or OS paths in error messages.
import fs from 'node:fs/promises';
import path from 'node:path';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Counts regular `.pdf` files in `downloadsDir` modified at or after `since`.
 * Returns count-only metadata (never file names, never file contents).
 *
 * @param {{
 *   downloadsDir: string,
 *   since?: Date,
 *   now?: Date,
 *   fsImpl?: { readdir: typeof fs.readdir, lstat?: typeof fs.lstat, stat?: typeof fs.stat },
 * }} opts
 * @returns {Promise<{ count: number, since: string, counted_at: string }>}
 */
export async function countNewDownloadsPdfs(opts) {
  const now = opts.now ?? new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new RangeError('now must be a valid Date');
  }
  const since = opts.since ?? new Date(now.getTime() - SEVEN_DAYS_MS);
  if (!(since instanceof Date) || !Number.isFinite(since.getTime())) {
    throw new RangeError('since must be a valid Date');
  }

  const fsImpl = opts.fsImpl ?? fs;
  const statFn = fsImpl.lstat ?? fsImpl.stat;
  if (typeof statFn !== 'function') {
    throw new TypeError('fsImpl must provide lstat or stat');
  }
  const sinceMs = since.getTime();

  let entries;
  try {
    entries = await fsImpl.readdir(opts.downloadsDir, { withFileTypes: true });
  } catch {
    throw new Error('Could not inspect Downloads folder');
  }

  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.pdf')) continue;
    let stats;
    try {
      stats = await statFn(path.join(opts.downloadsDir, entry.name));
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : null;
      if (code === 'ENOENT' || code === 'EACCES') {
        continue;
      }
      throw new Error('Could not inspect Downloads folder');
    }
    if (!stats.isFile()) continue;
    if (stats.mtimeMs >= sinceMs) {
      count += 1;
    }
  }

  return {
    count,
    since: since.toISOString(),
    counted_at: now.toISOString(),
  };
}
