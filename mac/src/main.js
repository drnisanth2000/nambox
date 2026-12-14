// NamBox for Mac (D1): an unsigned Electron shell that loads the NamBox web client.
// The local helper (PDF filing, Keychain, pairing) comes in D2–D6.
import { app, BrowserWindow, session, shell } from 'electron';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE_NAME, resolveAddress } from './config.js';
import { WEB_PREFERENCES, decideNavigation } from './policy.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function readSettings() {
  try {
    return readFileSync(path.join(app.getPath('userData'), CONFIG_FILE_NAME), 'utf8');
  } catch {
    return null;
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
      query: { reason: address.reason, file: path.join(app.getPath('userData'), CONFIG_FILE_NAME) },
    });
    // The help page has no links to follow.
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    return;
  }

  const appUrl = address.url;
  const route = (target) => {
    const decision = decideNavigation(target, appUrl, win.webContents.getURL());
    if (decision === 'browser') shell.openExternal(target);
    return decision;
  };
  win.webContents.on('will-navigate', (event, target) => {
    if (route(target) !== 'stay') event.preventDefault();
  });
  // A server redirect (Cloudflare's login sends the window to a sign-in provider and back) may leave
  // NamBox over https; anything that is not a web page is still refused.
  win.webContents.on('will-redirect', (event, target) => {
    if (decideNavigation(target, appUrl, win.webContents.getURL()) === 'block') event.preventDefault();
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
    openWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
