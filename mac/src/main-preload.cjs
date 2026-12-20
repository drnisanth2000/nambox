// Sandboxed preload for NamBox.app mainWindow: exposes only the narrow desktop marker
// and native filing-folder picker IPC (no Node.js APIs, no tokens, no generic IPC).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('namboxDesktop', Object.freeze({
  isDesktop: true,
  pickFilingFolder: () => ipcRenderer.invoke('nambox:pick-filing-folder'),
}));
