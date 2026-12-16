'use strict';

// Sandboxed preload. Exposes read-only desktop facts plus the strictly
// allowlisted LAN/router thermal receipt printer bridge (fixed IPC invoke
// channels gated by policy.isAppUrl in main.js). No Node APIs, no shell,
// no arbitrary IPC channels.
const { contextBridge, ipcRenderer } = require('electron');

const VERSION_FLAG = '--club-commander-version=';

function appVersion() {
  const argv = Array.isArray(process.argv) ? process.argv : [];
  const arg = argv.find((value) => typeof value === 'string' && value.startsWith(VERSION_FLAG));
  const version = arg ? arg.slice(VERSION_FLAG.length) : '';
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version : '';
}

const lanPrinter = Object.freeze({
  discover: (options) => {
    const payload = {};
    if (options && Array.isArray(options.extraSubnets)) payload.extraSubnets = options.extraSubnets;
    if (options && Array.isArray(options.savedHosts)) payload.savedHosts = options.savedHosts;
    if (options && options.fastStarOnly === true) payload.fastStarOnly = true;
    return ipcRenderer.invoke(
      'commander:lan-printer:discover',
      Object.keys(payload).length > 0 ? payload : undefined
    );
  },
  probe: (host, port) => ipcRenderer.invoke('commander:lan-printer:probe', { host, port }),
  printRaw: (host, port, bytes, options) => ipcRenderer.invoke(
    'commander:lan-printer:print-raw',
    {
      host,
      port,
      bytes,
      ...(options && typeof options === 'object' && options.openDrawer === true ? { openDrawer: true } : {}),
      ...(options && typeof options === 'object' && options.buzzer === true ? { buzzer: true } : {}),
      ...(options && typeof options === 'object' && options.spoolOnFailure === true ? { spoolOnFailure: true } : {}),
      ...(options && typeof options === 'object' && typeof options.title === 'string' ? { title: options.title } : {}),
    }
  ),
  printRawBatch: (host, port, payloads, options) => ipcRenderer.invoke(
    'commander:lan-printer:print-raw-batch',
    {
      host,
      port,
      payloads,
      ...(options && typeof options === 'object' && options.openDrawerOnLast === true ? { openDrawerOnLast: true } : {}),
      ...(options && typeof options === 'object' && options.buzzer === true ? { buzzer: true } : {}),
      ...(options && typeof options === 'object' && options.spoolOnFailure === true ? { spoolOnFailure: true } : {}),
      ...(options && typeof options === 'object' && typeof options.title === 'string' ? { title: options.title } : {}),
    }
  ),
  listSystemPrinters: () => ipcRenderer.invoke('commander:lan-printer:list-system'),
  printSilent: (html, deviceNameOrOptions, maybeOptions) => {
    const isOptionsObj = deviceNameOrOptions !== null && typeof deviceNameOrOptions === 'object';
    const deviceName = isOptionsObj ? deviceNameOrOptions.deviceName : deviceNameOrOptions;
    const opts = isOptionsObj ? deviceNameOrOptions : maybeOptions;
    return ipcRenderer.invoke(
      'commander:lan-printer:print-silent',
      {
        html,
        deviceName,
        ...(opts && typeof opts === 'object'
          ? {
              pageSizeMicrons: opts.pageSizeMicrons,
              copies: opts.copies,
              ...(typeof opts.landscape === 'boolean' ? { landscape: opts.landscape } : {}),
            }
          : {}),
      }
    );
  },
  printBrotherQl: (params) => ipcRenderer.invoke(
    'commander:lan-printer:print-brother-ql',
    params && typeof params === 'object'
      ? {
          host: params.host,
          port: params.port,
          copies: params.copies,
          marginDots: params.marginDots,
          mediaWidthMm: params.mediaWidthMm,
          mediaType: params.mediaType,
          mirrorX: params.mirrorX,
          widthDots: params.widthDots,
          heightDots: params.heightDots,
          bitmapBase64: params.bitmapBase64,
          bitmapBytes: params.bitmapBytes,
          sticker: params.sticker,
          memberName: params.memberName,
          clubName: params.clubName,
          tier: params.tier,
          memberNumber: params.memberNumber,
          qrCode: params.qrCode,
          theme: params.theme,
          density: params.density,
        }
      : undefined
  ),
  getBrotherRollStatus: (hostOrParams) => ipcRenderer.invoke(
    'commander:lan-printer:brother-roll-status',
    hostOrParams && typeof hostOrParams === 'object' ? { host: hostOrParams.host } : { host: hostOrParams }
  ),
  status: (host, port) => ipcRenderer.invoke(
    'commander:lan-printer:status',
    host && typeof host === 'object' ? { host: host.host, port: host.port } : { host, port }
  ),
  kickDrawer: (host, port) => ipcRenderer.invoke(
    'commander:lan-printer:kick-drawer',
    host && typeof host === 'object' ? { host: host.host, port: host.port } : { host, port }
  ),
  listSpool: () => ipcRenderer.invoke('commander:lan-printer:spool-list'),
  retrySpool: (id) => ipcRenderer.invoke('commander:lan-printer:spool-retry', id ? { id } : undefined),
  dismissSpool: (id) => ipcRenderer.invoke('commander:lan-printer:spool-dismiss', { id }),
  networkDiagnostics: (host, port) => ipcRenderer.invoke(
    'commander:lan-printer:network-diagnostics',
    host && typeof host === 'object' ? { host: host.host, port: host.port } : { host, port }
  ),
  discoverBluetooth: () => ipcRenderer.invoke('commander:bluetooth-printer:discover'),
  probeBluetooth: (queueNameOrParams) => ipcRenderer.invoke(
    'commander:bluetooth-printer:probe',
    queueNameOrParams && typeof queueNameOrParams === 'object'
      ? { queueName: queueNameOrParams.queueName }
      : (typeof queueNameOrParams === 'string' ? { queueName: queueNameOrParams } : undefined)
  ),
  statusBluetooth: (queueNameOrParams) => ipcRenderer.invoke(
    'commander:bluetooth-printer:status',
    queueNameOrParams && typeof queueNameOrParams === 'object'
      ? { queueName: queueNameOrParams.queueName }
      : (typeof queueNameOrParams === 'string' ? { queueName: queueNameOrParams } : undefined)
  ),
  printRawBluetooth: (queueName, bytes, options) => ipcRenderer.invoke(
    'commander:bluetooth-printer:print-raw',
    {
      queueName,
      bytes,
      ...(options && typeof options === 'object' && options.openDrawer === true ? { openDrawer: true } : {}),
      ...(options && typeof options === 'object' && options.buzzer === true ? { buzzer: true } : {}),
      ...(options && typeof options === 'object' && options.spoolOnFailure === true ? { spoolOnFailure: true } : {}),
      ...(options && typeof options === 'object' && typeof options.title === 'string' ? { title: options.title } : {}),
    }
  ),
  printRawBatchBluetooth: (queueName, payloads, options) => ipcRenderer.invoke(
    'commander:bluetooth-printer:print-raw-batch',
    {
      queueName,
      payloads,
      ...(options && typeof options === 'object' && options.openDrawerOnLast === true ? { openDrawerOnLast: true } : {}),
      ...(options && typeof options === 'object' && options.buzzer === true ? { buzzer: true } : {}),
      ...(options && typeof options === 'object' && options.spoolOnFailure === true ? { spoolOnFailure: true } : {}),
      ...(options && typeof options === 'object' && typeof options.title === 'string' ? { title: options.title } : {}),
    }
  ),
  kickDrawerBluetooth: (queueNameOrParams) => ipcRenderer.invoke(
    'commander:bluetooth-printer:kick-drawer',
    queueNameOrParams && typeof queueNameOrParams === 'object'
      ? { queueName: queueNameOrParams.queueName }
      : (typeof queueNameOrParams === 'string' ? { queueName: queueNameOrParams } : undefined)
  ),
});

const desktop = Object.freeze({
  isDesktopApp: true,
  platform: String(process.platform),
  appVersion: appVersion(),
  lanPrinterSupported: true,
  bluetoothStarSupported: true,
  batchPrintSupported: true,
  silentPrintSupported: true,
  brotherQlSupported: true,
  starStatusSupported: true,
  httpStarStatusSupported: true,
  cashDrawerKickSupported: true,
  buzzerSupported: true,
  diskSpoolSupported: true,
  mdnsDiscoverySupported: true,
  networkDiagnosticsSupported: true,
  lanPrinter,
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
