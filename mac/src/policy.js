// What the app window may open. Pure functions, so they test without Electron.

/** Cloudflare's login pages sit in front of NamBox (decision: Cloudflare tunnel with Cloudflare login). */
const CLOUDFLARE_LOGIN = /\.cloudflareaccess\.com$/;

/**
 * Decides what happens when the page tries to go somewhere.
 * - `stay`: NamBox itself, or Cloudflare's login page in front of it, opens in the app window.
 *   While the window is on a login page (not NamBox), https steps of that login also stay, so a login
 *   through Google or another sign-in provider can finish and come back to NamBox.
 * - `browser`: any other web page, followed from a NamBox page, opens in the owner's own browser.
 * - `block`: everything else (files, scripts, unknown schemes) is refused.
 * @param {string} target
 * @param {URL} appUrl
 * @param {string} [currentUrl] the page the window shows now; empty before the first load
 * @returns {'stay' | 'browser' | 'block'}
 */
export function decideNavigation(target, appUrl, currentUrl = '') {
  let url;
  try {
    url = new URL(target);
  } catch {
    return 'block';
  }
  if (url.origin === appUrl.origin) return 'stay';
  if (url.protocol === 'https:' && CLOUDFLARE_LOGIN.test(url.hostname)) return 'stay';
  if (url.protocol === 'https:' && inLogin(currentUrl, appUrl)) return 'stay';
  if (url.protocol === 'https:' || url.protocol === 'http:') return 'browser';
  return 'block';
}

/** True when the window shows an https page that is not NamBox: it is part of the way in. */
function inLogin(currentUrl, appUrl) {
  try {
    const current = new URL(currentUrl);
    return current.protocol === 'https:' && current.origin !== appUrl.origin;
  } catch {
    return false;
  }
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
