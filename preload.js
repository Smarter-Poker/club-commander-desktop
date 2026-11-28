'use strict';

// Sandboxed preload. It exposes three read-only facts and nothing that can
// reach the operating system: no IPC channel, no Node API, no shell.
// The earlier preload sent five IPC messages (minimize, maximize, close,
// check-for-updates, print) that main.js never handled, and labelled the
// Electron runtime version as the app version.
const { contextBridge } = require('electron');

const VERSION_FLAG = '--club-commander-version=';

function appVersion() {
  const argv = Array.isArray(process.argv) ? process.argv : [];
  const arg = argv.find((value) => typeof value === 'string' && value.startsWith(VERSION_FLAG));
  const version = arg ? arg.slice(VERSION_FLAG.length) : '';
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version : '';
}

const desktop = Object.freeze({
  isDesktopApp: true,
  platform: String(process.platform),
  appVersion: appVersion(),
});

contextBridge.exposeInMainWorld('clubCommanderDesktop', desktop);

// Kept for pages written against the first wrapper: the same facts under the
// old name, without the dead methods.
contextBridge.exposeInMainWorld('electronAPI', Object.freeze({
  isElectron: true,
  getPlatform: () => desktop.platform,
  getVersion: () => desktop.appVersion,
}));

window.addEventListener('DOMContentLoaded', () => {
  if (document.body) document.body.classList.add('electron-app');
});
