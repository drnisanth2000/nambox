// D6: Weekly Downloads PDF counter.
// Counts new PDFs in the Mac's Downloads folder each week — COUNT ONLY.
// Never opens, reads, renames, copies, or moves any file in Downloads.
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
 *   fsImpl?: { readdir: typeof fs.readdir, stat: typeof fs.stat },
 * }} opts
 * @returns {Promise<{ count: number, since: string, counted_at: string }>}
 */
export async function countNewDownloadsPdfs(opts) {
  const now = opts.now ?? new Date();
  const since = opts.since ?? new Date(now.getTime() - SEVEN_DAYS_MS);
  const fsImpl = opts.fsImpl ?? fs;
  const sinceMs = since.getTime();

  const entries = await fsImpl.readdir(opts.downloadsDir, { withFileTypes: true });
  let count = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.pdf')) continue;
    const stats = await fsImpl.stat(path.join(opts.downloadsDir, entry.name));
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
