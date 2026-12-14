// What the app window may open. Pure functions, so they test without Electron.

/** Cloudflare's login pages sit in front of NamBox (decision: Cloudflare tunnel with Cloudflare login). */
const CLOUDFLARE_LOGIN = /\.cloudflareaccess\.com$/;

/**
 * Decides what happens when the page tries to go somewhere.
 * - `stay`: NamBox itself, or Cloudflare's login page in front of it, opens in the app window.
 * - `browser`: any other web page opens in the owner's own browser.
 * - `block`: everything else (files, scripts, unknown schemes) is refused.
 * @param {string} target
 * @param {URL} appUrl
 * @returns {'stay' | 'browser' | 'block'}
 */
export function decideNavigation(target, appUrl) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return 'block';
  }
  if (url.origin === appUrl.origin) return 'stay';
  if (url.protocol === 'https:' && CLOUDFLARE_LOGIN.test(url.hostname)) return 'stay';
  if (url.protocol === 'https:' || url.protocol === 'http:') return 'browser';
  return 'block';
}

/**
 * The app window's web settings: the page gets no Node.js access and runs sandboxed, like a browser tab.
 * The local helper (D2) talks to the page only through a narrow, checked channel, never through these.
 */
export const WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
});
