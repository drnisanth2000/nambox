// NamBox for Mac (D1): an unsigned Electron shell that loads the NamBox web client.
// The local helper (PDF filing, Keychain, pairing) comes in D2–D6.
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from 'electron';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCloudflareHeaderInjector } from './cfHeaders.js';
import { CONFIG_FILE_NAME, resolveAddress } from './config.js';
import { isMainWindowSender, pickSafeFilingFolder } from './folderPicker.js';
import {
  MacKeychain,
  assertSafeRootDir,
  createAttachmentFetcher,
  createHelperRuntime,
  loadHelperCredentials,
} from './helper/index.js';
import { WEB_PREFERENCES, decideNavigation, decideRedirect, isLoginPage } from './policy.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pairHtmlPath = path.join(here, 'pair.html');
const pairHtmlUrl = pathToFileURL(pairHtmlPath).href;
/** @type {import('./helper/client.js').HelperClient | null} */
let helperRuntime = null;
/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {BrowserWindow | null} */
let pairingWindow = null;
/** @type {URL | null} */
let activeAppUrl = null;
/** @type {{ serverOrigin: string | null, cfClientId: string | null, cfClientSecret: string | null } | null} */
let cachedCfCredentials = null;
/** @type {boolean} */
let cfHeaderHookInstalled = false;

async function refreshCfCredentials() {
  const keychain = helperRuntime?.keychain ?? new MacKeychain();
  try {
    const creds = await loadHelperCredentials(keychain);
    cachedCfCredentials = {
      serverOrigin: creds.serverOrigin,
      cfClientId: creds.cfClientId,
      cfClientSecret: creds.cfClientSecret,
    };
  } catch {
    cachedCfCredentials = null;
  }
}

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
    cachedCfCredentials = null;
  }
  try {
    const rawRoot = process.env.NAMBOX_FILING_ROOT?.trim() || path.join(app.getPath('documents'), 'NamBox');
    const rootDir = assertSafeRootDir(rawRoot);
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const verifiedRoot = assertSafeRootDir(realpathSync(rootDir));
    const keychain = new MacKeychain();
    helperRuntime = createHelperRuntime({
      serverUrl: appUrl.origin,
      rootDir: verifiedRoot,
      keychain,
      fetchAttachment: createAttachmentFetcher({ serverUrl: appUrl.origin, keychain }),
    });
    helperRuntime.start();
  } catch (err) {
    // Keep the web window usable even if the local filing root is misconfigured.
    helperRuntime = null;
    console.error('NamBox helper failed to start:', err instanceof Error ? err.message : String(err));
  }
}

function refreshHelperFromConfig() {
  const address = resolveAddress({ env: process.env, fileText: readSettings() });
  if (address.ok) {
    ensureHelperStarted(address.url);
  }
  return address;
}

function isPairingSender(event) {
  return Boolean(
    pairingWindow
    && !pairingWindow.isDestroyed()
    && event?.sender === pairingWindow.webContents
    && event?.senderFrame === pairingWindow.webContents.mainFrame
    && event.senderFrame.url === pairHtmlUrl,
  );
}

function registerPairingIpc() {
  ipcMain.handle('nambox:pair-status', async (event) => {
    if (!isPairingSender(event)) throw new Error('Unauthorized pairing IPC sender');
    refreshHelperFromConfig();
    if (!helperRuntime) {
      return { serverOrigin: null, paired: false };
    }
    const creds = await loadHelperCredentials(helperRuntime.keychain);
    const paired = Boolean(creds.deviceToken && creds.serverOrigin === helperRuntime.baseUrl);
    return { serverOrigin: helperRuntime.baseUrl, paired };
  });

  ipcMain.handle('nambox:pair-submit', async (event, rawInput) => {
    if (!isPairingSender(event)) throw new Error('Unauthorized pairing IPC sender');
    const address = refreshHelperFromConfig();
    if (!address.ok) {
      throw new Error('NamBox server address is not configured yet');
    }
    if (!helperRuntime) {
      throw new Error('NamBox helper could not start; check NAMBOX_FILING_ROOT');
    }
    const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const pairingCode = typeof input.pairingCode === 'string' ? input.pairingCode.trim() : '';
    if (!pairingCode) {
      throw new Error('Pairing code is required');
    }
    const deviceName = typeof input.deviceName === 'string' && input.deviceName.trim().length > 0
      ? input.deviceName.trim()
      : os.hostname();
    const cfClientId = typeof input.cfClientId === 'string' && input.cfClientId.trim().length > 0
      ? input.cfClientId.trim()
      : null;
    const cfClientSecret = typeof input.cfClientSecret === 'string' && input.cfClientSecret.trim().length > 0
      ? input.cfClientSecret.trim()
      : null;
    if (Boolean(cfClientId) !== Boolean(cfClientSecret)) {
      throw new Error('Cloudflare Access Client ID and Secret must be provided together');
    }

    const { device } = await helperRuntime.pair({
      pairingCode,
      deviceName,
      cfClientId,
      cfClientSecret,
    });
    await refreshCfCredentials();
    if (!helperRuntime.running) helperRuntime.start();
    return { deviceName: device?.name ?? deviceName };
  });

  ipcMain.handle('nambox:pick-filing-folder', async (event) => {
    return pickSafeFilingFolder({
      isValidSender: () => isMainWindowSender(event, mainWindow, activeAppUrl),
      openDialog: (opts) => (mainWindow && !mainWindow.isDestroyed()
        ? dialog.showOpenDialog(mainWindow, opts)
        : dialog.showOpenDialog(opts)),
    });
  });
}

function openPairingWindow() {
  refreshHelperFromConfig();
  if (pairingWindow && !pairingWindow.isDestroyed()) {
    pairingWindow.focus();
    return;
  }
  pairingWindow = new BrowserWindow({
    width: 460,
    height: 440,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'Pair This Mac — NamBox',
    webPreferences: {
      ...WEB_PREFERENCES,
      preload: path.join(here, 'pair-preload.cjs'),
    },
  });
  pairingWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  pairingWindow.webContents.on('will-redirect', (event) => event.preventDefault());
  pairingWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  pairingWindow.on('closed', () => { pairingWindow = null; });
  pairingWindow.loadFile(pairHtmlPath);
}

function installAppMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { label: 'Pair This Mac…', click: () => openPairingWindow() },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function openWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    title: 'NamBox',
    webPreferences: {
      ...WEB_PREFERENCES,
      preload: path.join(here, 'main-preload.cjs'),
    },
  });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      activeAppUrl = null;
      cachedCfCredentials = null;
    }
  });

  const address = resolveAddress({ env: process.env, fileText: readSettings() });
  if (!address.ok) {
    activeAppUrl = null;
    cachedCfCredentials = null;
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
  activeAppUrl = appUrl;
  ensureHelperStarted(appUrl);
  await refreshCfCredentials();
  if (win.isDestroyed() || !mainWindow || mainWindow.isDestroyed() || !activeAppUrl) {
    return;
  }
  if (!cfHeaderHookInstalled) {
    cfHeaderHookInstalled = true;
    session.defaultSession.webRequest.onBeforeSendHeaders(
      buildCloudflareHeaderInjector({
        getAppOrigin: () => activeAppUrl?.origin ?? null,
        getMainWebContentsId: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.id : null),
        getCredentials: () => cachedCfCredentials,
      }),
    );
  }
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
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getAllWindows()[0];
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
    registerPairingIpc();
    installAppMenu();
    void openWindow();
    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed()) void openWindow();
    });
  });

  app.on('before-quit', () => {
    cachedCfCredentials = null;
    activeAppUrl = null;
    helperRuntime?.stop();
    helperRuntime = null;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
