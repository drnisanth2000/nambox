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
  // Only web pages go further: blob:, file:, javascript: and the like are refused before origins are
  // compared (a blob: address reports the origin of the page that made it).
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'block';
  if (url.origin === appUrl.origin) return 'stay';
  if (url.protocol === 'https:' && CLOUDFLARE_LOGIN.test(url.hostname)) return 'stay';
  if (url.protocol === 'https:' && inLogin(currentUrl, appUrl)) return 'stay';
  return 'browser';
}

/**
 * Decides a server redirect of the window's own page. A redirect chain that has passed through
 * Cloudflare's login keeps its https steps in the app (the sign-in provider and the way back), even
 * before any login page has shown. Any other redirect is judged like a link: a NamBox page that
 * redirects to an outside site sends it to the browser instead.
 * @param {string} target
 * @param {URL} appUrl
 * @param {string} currentUrl the page the window shows now
 * @param {boolean} chainInLogin whether this redirect chain has already passed through the login
 * @returns {'stay' | 'browser' | 'block'}
 */
export function decideRedirect(target, appUrl, currentUrl, chainInLogin) {
  const decision = decideNavigation(target, appUrl, currentUrl);
  if (decision === 'browser' && chainInLogin && new URL(target).protocol === 'https:') return 'stay';
  return decision;
}

/** True when the address is Cloudflare's login page. */
export function isLoginPage(target) {
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && CLOUDFLARE_LOGIN.test(url.hostname);
  } catch {
    return false;
  }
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
