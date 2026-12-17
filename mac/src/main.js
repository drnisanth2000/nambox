// NamBox for Mac (D1): an unsigned Electron shell that loads the NamBox web client.
// The local helper (PDF filing, Keychain, pairing) comes in D2–D6.
import { app, BrowserWindow, session, shell } from 'electron';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE_NAME, resolveAddress } from './config.js';
import { MacKeychain, assertSafeRootDir, createHelperRuntime } from './helper/index.js';
import { WEB_PREFERENCES, decideNavigation, decideRedirect, isLoginPage } from './policy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
/** @type {import('./helper/client.js').HelperClient | null} */
let helperRuntime = null;

function readSettings() {
  try {
    return readFileSync(path.join(app.getPath('userData'), CONFIG_FILE_NAME), 'utf8');
  } catch {
    return null;
  }
}

function ensureHelperStarted(appUrl) {
  if (helperRuntime) {
    if (helperRuntime.baseUrl === appUrl.origin) {
      if (!helperRuntime.running) helperRuntime.start();
      return;
    }
    helperRuntime.stop();
    helperRuntime = null;
  }
  try {
    const rawRoot = process.env.NAMBOX_FILING_ROOT?.trim() || path.join(app.getPath('documents'), 'NamBox');
    const rootDir = assertSafeRootDir(rawRoot);
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const verifiedRoot = assertSafeRootDir(realpathSync(rootDir));
    helperRuntime = createHelperRuntime({
      serverUrl: appUrl.origin,
      rootDir: verifiedRoot,
      keychain: new MacKeychain(),
    });
    helperRuntime.start();
  } catch (err) {
    // Keep the web window usable even if the local filing root is misconfigured.
    helperRuntime = null;
    console.error('NamBox helper failed to start:', err instanceof Error ? err.message : String(err));
  }
}

function openWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: 'NamBox',
    webPreferences: { ...WEB_PREFERENCES },
  });

  const address = resolveAddress({ env: process.env, fileText: readSettings() });
  if (!address.ok) {
    win.loadFile(path.join(here, 'not-set.html'), {
      query: {
        reason: address.reason,
        file: path.join(app.getPath('userData'), CONFIG_FILE_NAME),
        // When the address came from NAMBOX_URL, fixing the file does not help: the page says so.
        ...(process.env.NAMBOX_URL ? { source: 'env' } : {}),
      },
    });
    // The help page has no links to follow.
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    return;
  }

  const appUrl = address.url;
  ensureHelperStarted(appUrl);
  const route = (target) => {
    const decision = decideNavigation(target, appUrl, win.webContents.getURL());
    if (decision === 'browser') shell.openExternal(target);
    return decision;
  };
  win.webContents.on('will-navigate', (event, target) => {
    if (route(target) !== 'stay') event.preventDefault();
  });
  // A server redirect: the chain that goes through Cloudflare's login keeps its https steps in the
  // window (sign-in provider and back); a NamBox page redirecting elsewhere goes to the browser.
  let chainInLogin = false;
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) chainInLogin = isLoginPage(details.url);
  });
  win.webContents.on('will-redirect', (event) => {
    const target = event.url;
    if (!event.isMainFrame) {
      if (decideNavigation(target, appUrl, win.webContents.getURL()) === 'block') event.preventDefault();
      return;
    }
    if (isLoginPage(target)) chainInLogin = true;
    const decision = decideRedirect(target, appUrl, win.webContents.getURL(), chainInLogin);
    if (decision === 'stay') return;
    event.preventDefault();
    if (decision === 'browser') shell.openExternal(target);
  });
  // New windows never open inside the app; web links go to the owner's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (decideNavigation(url, appUrl) !== 'block') shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadURL(appUrl.href);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    // Camera, microphone, location and the like are refused; NamBox asks for none of them.
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    // Permission checks are refused too, so a page cannot read device names (such as the microphone's).
    session.defaultSession.setPermissionCheckHandler(() => false);
    openWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openWindow();
    });
  });

  app.on('before-quit', () => {
    helperRuntime?.stop();
    helperRuntime = null;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
