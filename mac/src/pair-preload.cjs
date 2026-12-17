// Locked-down CommonJS preload exclusively for the local Mac pairing modal (pair.html).
// The main NamBox web window never loads a preload and stays 100% sandboxed.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('namboxPairing', Object.freeze({
  getStatus: () => ipcRenderer.invoke('nambox:pair-status'),
  pair: (input) => ipcRenderer.invoke('nambox:pair-submit', input),
}));
