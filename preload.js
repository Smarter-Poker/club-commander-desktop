'use strict';

// Sandboxed preload. Exposes read-only desktop facts (plain structured-clone
// safe values) plus the strictly allowlisted LAN/router thermal receipt printer
// bridge (three fixed IPC invoke channels gated by policy.isAppUrl in main.js).
// No Node APIs, no shell, no arbitrary IPC channels.
const { contextBridge, ipcRenderer } = require('electron');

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
  lanPrinterSupported: true,
  silentPrintSupported: true,
});

const lanPrinter = Object.freeze({
  discover: (options) => ipcRenderer.invoke(
    'commander:lan-printer:discover',
    options && Array.isArray(options.extraSubnets) ? { extraSubnets: options.extraSubnets } : undefined
  ),
  probe: (host, port) => ipcRenderer.invoke('commander:lan-printer:probe', { host, port }),
  printRaw: (host, port, bytes) => ipcRenderer.invoke('commander:lan-printer:print-raw', { host, port, bytes }),
  listSystemPrinters: () => ipcRenderer.invoke('commander:lan-printer:list-system'),
  printSilent: (html, deviceName) => ipcRenderer.invoke('commander:lan-printer:print-silent', { html, deviceName }),
});

contextBridge.exposeInMainWorld('clubCommanderDesktop', desktop);
contextBridge.exposeInMainWorld('clubCommanderLanPrinter', lanPrinter);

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
