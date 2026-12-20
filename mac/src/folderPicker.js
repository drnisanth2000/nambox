// V2-10: Safe native OS folder picker helper for Electron mainWindow IPC.
// Validates sender authorization, blocks Downloads/Desktop (including via symlinks), and resolves realpath.
import { realpathSync } from 'node:fs';
import { assertSafeRootDir } from './helper/runtime.js';

/**
 * Checks whether an IPC event came from the trusted top-level frame of `mainWindow`
 * currently displaying `appUrl.origin`.
 *
 * @param {any} event
 * @param {any} mainWindow
 * @param {URL | null} appUrl
 * @returns {boolean}
 */
export function isMainWindowSender(event, mainWindow, appUrl) {
  if (!appUrl || !mainWindow || mainWindow.isDestroyed?.()) return false;
  if (event?.sender !== mainWindow.webContents) return false;
  if (event?.senderFrame !== mainWindow.webContents.mainFrame) return false;
  const frameUrl = event?.senderFrame?.url;
  if (typeof frameUrl !== 'string' || frameUrl.length === 0) return false;
  try {
    return new URL(frameUrl).origin === appUrl.origin;
  } catch {
    return false;
  }
}

/**
 * Opens a native folder picker and validates the chosen path against the Downloads/Desktop
 * blocklist (including symlink resolution). Returns `{ canceled: true, folder: null }` on cancel.
 *
 * @param {{
 *   isValidSender: () => boolean,
 *   openDialog: (opts: { properties: string[], title: string }) => Promise<{ canceled: boolean, filePaths: string[] }>,
 *   realpath?: (p: string) => string,
 * }} opts
 * @returns {Promise<{ canceled: boolean, folder: string | null }>}
 */
export async function pickSafeFilingFolder(opts) {
  if (!opts.isValidSender()) {
    throw new Error('Unauthorized folder picker request');
  }
  const result = await opts.openDialog({
    title: 'Choose a NamBox filing folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
    return { canceled: true, folder: null };
  }
  const chosen = result.filePaths[0];
  if (typeof chosen !== 'string' || chosen.trim().length === 0) {
    return { canceled: true, folder: null };
  }
  const resolveReal = opts.realpath ?? realpathSync;
  // First check the lexical path, then resolve symlinks and re-check against Downloads/Desktop.
  assertSafeRootDir(chosen);
  let resolved = chosen;
  try {
    resolved = resolveReal(chosen);
  } catch (err) {
    // Allow a not-yet-created directory if assertSafeRootDir already validated its deepest existing ancestor.
    if (!err || typeof err !== 'object' || !('code' in err) || err.code !== 'ENOENT') {
      throw new Error('Could not verify the selected folder path');
    }
  }
  const safePath = assertSafeRootDir(resolved);
  return { canceled: false, folder: safePath };
}
