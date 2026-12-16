'use strict';

const { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, session, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const fs = require('fs');
const path = require('path');
const policy = require('./src/policy');
const lanPrinter = require('./src/lanPrinter');
const bluetoothPrinter = require('./src/bluetoothPrinter');
const brotherQlPrinter = require('./src/brotherQlPrinter');
const localPrintBridge = require('./src/localPrintBridge');
const printSpoolMod = require('./src/printSpool');

// One running copy. Two instances would fight over the same profile directory
// (and its stored sign-in); a second launch focuses the first instead.
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

let mainWindow = null;
let tray = null;
let localBridge = null;
let printSpool = null;
let localBridgeStatusLabel = 'Print Bridge Starting (127.0.0.1:18100)';
let lastPrinterState = null;
let updateStatusState = 'idle';
let isQuitting = false;
let manualUpdateCheck = false;
// Set while a local page (splash, offline, crashed) is showing, so the next
// Commander page can drop it from history: Back must never land on it.
let dropLocalPageFromHistory = false;

const RENDERER_PAGE = path.join(__dirname, 'renderer', 'index.html');
const ICON_PATH = path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

// #SmarterDesign ink: the colour behind the window before the first paint.
const INK = '#040D18';

// Every window this app opens uses these preferences. Popups (receipt
// printing, TV displays) get the same locks and no preload.
function securePreferences(extra) {
  return Object.assign(
    {
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: true,
      devTools: !app.isPackaged,
    },
    extra || {}
  );
}

function showLocalPage(contents, mode, details) {
  dropLocalPageFromHistory = true;
  const query = { mode };
  if (details && details.retry) query.retry = policy.retryTarget(details.retry);
  if (details && details.reason) query.reason = String(details.reason).slice(0, 120);
  contents.loadFile(RENDERER_PAGE, { query }).catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'Club Commander',
    icon: ICON_PATH,
    show: false,
    backgroundColor: INK,
    webPreferences: securePreferences({
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--club-commander-version=${app.getVersion()}`],
    }),
  });

  const contents = mainWindow.webContents;

  // Splash first (renderer/index.html), then Commander. The splash stays on
  // screen until the first Commander page commits, so a slow network shows
  // "Connecting" instead of an empty window. When launched hidden at login
  // (packaged macOS/Windows auto-start for the local print bridge), keep the
  // window hidden until the user opens it from Dock or Tray.
  const startedHiddenAtLogin = isLaunchedHiddenAtLogin();
  mainWindow.once('ready-to-show', () => {
    if (!startedHiddenAtLogin) {
      mainWindow.show();
    }
    contents.loadURL(policy.COMMANDER_START_URL).catch(() => {});
    if (app.isPackaged) {
      autoUpdater.checkForUpdates().catch((err) => console.error('Update check failed:', err && err.message));
    }
  });
  showLocalPage(contents, 'splash');

  // Back must never land on the local splash or offline page.
  contents.on('did-navigate', (_event, url) => {
    if (!dropLocalPageFromHistory || policy.classifyUrl(url) === 'block') return;
    dropLocalPageFromHistory = false;
    contents.navigationHistory.clear();
  });

  // The site could not load: show the offline page with a Retry button
  // instead of a blank window.
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED: a redirect or a new navigation */) return;
    if (typeof validatedURL === 'string' && validatedURL.startsWith('file:')) return;
    showLocalPage(contents, 'offline', { retry: validatedURL, reason: errorDescription });
  });

  contents.on('render-process-gone', (_event, details) => {
    if (details && details.reason === 'clean-exit') return;
    showLocalPage(contents, 'crashed', { retry: contents.getURL(), reason: details && details.reason });
  });

  // Keep the localhost companion print bridge (127.0.0.1:18100) running in the
  // menu bar / system tray when the window is closed on macOS, Windows, and
  // Linux; a real quit (menu, tray, update install) sets isQuitting first.
  mainWindow.on('close', (event) => {
    if (tray && !isQuitting && !process.env.CLUB_COMMANDER_SMOKE_TEST) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function focusedContents() {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  return win ? win.webContents : null;
}

function openInApp(url) {
  if (!mainWindow) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.loadURL(url).catch(() => {});
}

function openExternal(url) {
  if (policy.classifyUrl(url) === 'external') shell.openExternal(url).catch(() => {});
}

function dialogParent() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function checkForUpdatesManually() {
  if (!app.isPackaged) {
    dialog.showMessageBox(dialogParent(), {
      type: 'info',
      title: 'Check For Updates',
      message: 'Updates Are Checked In Installed Builds Only',
    });
    return;
  }
  manualUpdateCheck = true;
  autoUpdater.checkForUpdates().catch((err) => {
    manualUpdateCheck = false;
    dialog.showMessageBox(dialogParent(), {
      type: 'warning',
      title: 'Check For Updates',
      message: 'The Update Check Could Not Be Completed',
      detail: String((err && err.message) || err),
    });
  });
}

function canManageLoginItem() {
  return policy.shouldConfigureLoginItem({
    isPackaged: app.isPackaged,
    platform: process.platform,
    env: process.env,
  });
}

function loginItemStatePath() {
  return path.join(app.getPath('userData'), 'login-item-state.json');
}

function getCurrentLoginItemSettings() {
  return app.getLoginItemSettings(
    process.platform === 'win32' ? { args: [policy.LAUNCH_HIDDEN_ARG] } : undefined
  );
}

function isAutoStartEnabled() {
  if (!canManageLoginItem()) return false;
  try {
    return Boolean(getCurrentLoginItemSettings().openAtLogin);
  } catch {
    return false;
  }
}

function isLaunchedHiddenAtLogin() {
  if (!canManageLoginItem()) return false;
  try {
    const loginSettings = getCurrentLoginItemSettings();
    return policy.shouldStartHiddenAtLogin({
      platform: process.platform,
      loginItemSettings: loginSettings,
      argv: process.argv,
    });
  } catch {
    return policy.shouldStartHiddenAtLogin({
      platform: process.platform,
      loginItemSettings: null,
      argv: process.argv,
    });
  }
}

function setAutoStartEnabled(enabled) {
  if (!canManageLoginItem()) return;
  try {
    app.setLoginItemSettings(policy.buildLoginItemSettings(enabled, process.platform));
    fs.writeFileSync(
      loginItemStatePath(),
      JSON.stringify({ initialized: true, openAtLogin: Boolean(enabled) }),
      'utf8'
    );
    if (Menu.getApplicationMenu()) createMenu();
    updateTrayMenu();
  } catch (err) {
    console.warn('Could not update login item settings:', err && err.message);
  }
}

function configureLoginItem() {
  if (!canManageLoginItem()) return;
  try {
    if (fs.existsSync(loginItemStatePath())) return;
    setAutoStartEnabled(true);
  } catch (err) {
    console.warn('Could not initialize login item settings:', err && err.message);
  }
}

function createMenu() {
  const isMac = process.platform === 'darwin';
  const showLoginToggle = canManageLoginItem();
  const loginToggleItem = {
    label: 'Launch At Login',
    type: 'checkbox',
    checked: isAutoStartEnabled(),
    click: (item) => {
      setAutoStartEnabled(Boolean(item.checked));
    },
  };
  const template = [];

  if (isMac) {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about', label: 'About Club Commander' },
        { label: 'Check For Updates', click: checkForUpdatesManually },
        ...(showLoginToggle ? [{ type: 'separator' }, loginToggleItem] : []),
        { type: 'separator' },
        { role: 'services', label: 'Services' },
        { type: 'separator' },
        { role: 'hide', label: 'Hide Club Commander' },
        { role: 'hideOthers', label: 'Hide Others' },
        { role: 'unhide', label: 'Show All' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit Club Commander' },
      ],
    });
  }

  template.push(
    {
      label: 'File',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => { const c = focusedContents(); if (c) c.reload(); } },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => { const c = focusedContents(); if (c) c.reloadIgnoringCache(); } },
        { type: 'separator' },
        { label: 'Print', accelerator: 'CmdOrCtrl+P', click: () => { const c = focusedContents(); if (c) c.print(); } },
        ...(!isMac && showLoginToggle ? [{ type: 'separator' }, loginToggleItem] : []),
        ...(isMac ? [{ type: 'separator' }, { role: 'close', label: 'Close Window' }] : [{ type: 'separator' }, { label: 'Quit', accelerator: 'Ctrl+Q', click: () => app.quit() }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', label: 'Undo' },
        { role: 'redo', label: 'Redo' },
        { type: 'separator' },
        { role: 'cut', label: 'Cut' },
        { role: 'copy', label: 'Copy' },
        { role: 'paste', label: 'Paste' },
        { role: 'selectAll', label: 'Select All' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Back', accelerator: isMac ? 'Cmd+[' : 'Alt+Left', click: () => { const c = focusedContents(); if (c && c.navigationHistory.canGoBack()) c.navigationHistory.goBack(); } },
        { label: 'Forward', accelerator: isMac ? 'Cmd+]' : 'Alt+Right', click: () => { const c = focusedContents(); if (c && c.navigationHistory.canGoForward()) c.navigationHistory.goForward(); } },
        { label: 'Go To Commander Home', click: () => openInApp(policy.COMMANDER_START_URL) },
        { label: 'Open Print Station', accelerator: 'CmdOrCtrl+Shift+P', click: () => openInApp(policy.COMMANDER_PRINT_STATION_URL) },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Actual Size' },
        { role: 'zoomIn', label: 'Zoom In' },
        { role: 'zoomOut', label: 'Zoom Out' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Toggle Full Screen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'toggleDevTools', label: 'Toggle Developer Tools' }]),
      ],
    }
  );

  if (isMac) {
    template.push({ role: 'windowMenu', label: 'Window' });
  }

  template.push({
    label: 'Help',
    submenu: [
      { label: 'Commander Documentation', click: () => openInApp(policy.COMMANDER_DOCS_URL) },
      { label: 'Smarter.Poker Help Center', click: () => openExternal(policy.HELP_CENTER_URL) },
      { label: 'Email Support', click: () => openExternal(policy.SUPPORT_EMAIL_URL) },
      ...(isMac
        ? []
        : [
            { type: 'separator' },
            { label: 'Check For Updates', click: checkForUpdatesManually },
            { type: 'separator' },
            {
              label: 'About Club Commander',
              click: () => {
                dialog.showMessageBox(dialogParent(), {
                  type: 'info',
                  title: 'About Club Commander',
                  message: 'Club Commander',
                  detail: `Version ${app.getVersion()}\n\nPoker Room Management Software\n\nCopyright 2026 Smarter.Poker`,
                });
              },
            },
          ]),
    ],
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function getPrinterTrayStatusLine() {
  if (!lastPrinterState || (!lastPrinterState.host && !lastPrinterState.queueName)) {
    return 'Star Printer: Not Checked Yet';
  }
  const target = lastPrinterState.transport === 'bluetooth'
    ? `Bluetooth: ${lastPrinterState.queueName || lastPrinterState.name || 'Star TSP100III'}`
    : lastPrinterState.host;
  if (lastPrinterState.coverOpen) return `Star Printer Alert: Cover Open (${target})`;
  if (lastPrinterState.paperOut) return `Star Printer Alert: Paper Out (${target})`;
  if (lastPrinterState.cutterError) return `Star Printer Alert: Cutter Error (${target})`;
  if (lastPrinterState.offline || lastPrinterState.online === false) return `Star Printer: Offline (${target})`;
  if (lastPrinterState.paperLow) return `Star Printer Warning: Paper Low (${target})`;
  return `Star Printer: Online (${target})`;
}

function recordPrinterActivity(info) {
  if (!info || typeof info !== 'object') return;
  if (info.transport === 'bluetooth' && info.queueName) {
    const prev = lastPrinterState && lastPrinterState.transport === 'bluetooth' && lastPrinterState.queueName === info.queueName
      ? lastPrinterState
      : {};
    lastPrinterState = {
      transport: 'bluetooth',
      queueName: info.queueName,
      address: info.address || prev.address || '',
      host: '',
      port: 0,
      name: info.name || prev.name || 'Star TSP100III Bluetooth',
      online: typeof info.online === 'boolean' ? info.online : prev.online !== false,
      offline: typeof info.offline === 'boolean' ? info.offline : info.online === false,
      coverOpen: Boolean(info.coverOpen),
      paperOut: Boolean(info.paperOut),
      paperLow: Boolean(info.paperLow),
      cutterError: Boolean(info.cutterError),
      statusSupported: typeof info.statusSupported === 'boolean' ? info.statusSupported : Boolean(prev.statusSupported),
      statusSource: info.statusSource || prev.statusSource || 'cups-starbluetooth',
      checkedAt: new Date().toISOString(),
    };
  } else if (info.host) {
    const prev = lastPrinterState && lastPrinterState.host === info.host ? lastPrinterState : {};
    lastPrinterState = {
      transport: 'lan',
      host: info.host,
      port: info.port || prev.port || 9100,
      queueName: '',
      address: '',
      name: info.name || prev.name || 'Star TSP100III',
      online: typeof info.online === 'boolean' ? info.online : prev.online !== false,
      offline: typeof info.offline === 'boolean' ? info.offline : info.online === false,
      coverOpen: Boolean(info.coverOpen),
      paperOut: Boolean(info.paperOut),
      paperLow: Boolean(info.paperLow),
      cutterError: Boolean(info.cutterError),
      statusSupported: typeof info.statusSupported === 'boolean' ? info.statusSupported : Boolean(prev.statusSupported),
      statusSource: info.statusSource || prev.statusSource || null,
      checkedAt: new Date().toISOString(),
    };
  }
  updateTrayMenu();
}

function scanPreferredStarPrinterForTray() {
  return bluetoothPrinter.discoverBluetoothPrinters().then((btRes) => {
    const btStar = btRes && Array.isArray(btRes.printers)
      ? (btRes.printers.find((p) => p && p.online && p.isStarTsp100)
        || btRes.printers.find((p) => p && p.isStarTsp100)
        || btRes.printers.find((p) => p && p.isThermalReceiptPrinter))
      : null;
    if (btStar) {
      recordPrinterActivity({
        transport: 'bluetooth',
        queueName: btStar.queueName,
        address: btStar.address || '',
        name: btStar.name,
        online: Boolean(btStar.online),
        offline: Boolean(btStar.offline),
        coverOpen: Boolean(btStar.coverOpen),
        paperOut: Boolean(btStar.paperOut),
        paperLow: Boolean(btStar.paperLow),
        cutterError: Boolean(btStar.cutterError),
        statusSupported: Boolean(btStar.statusSupported),
        statusSource: btStar.statusSource || 'cups-starbluetooth',
      });
      return;
    }
    return lanPrinter.discoverLanPrinters({ fastStarOnly: true }).then((res) => {
      const star = res && Array.isArray(res.printers)
        ? (res.printers.find((p) => p && p.isStarTsp100) || res.printers.find((p) => p && p.isThermalReceiptPrinter))
        : null;
      if (star) {
        recordPrinterActivity({ host: star.host, port: star.port, name: star.name, online: true });
        lanPrinter.queryStarPrinterStatus({ host: star.host, port: star.port }).then((st) => {
          if (st) recordPrinterActivity(Object.assign({ host: star.host, port: star.port, name: star.name }, st));
        }).catch(() => {});
      }
    });
  }).catch(() => {});
}

function updateTrayMenu() {
  if (!tray) return;
  const showLoginToggle = canManageLoginItem();
  const spoolCount = printSpool ? printSpool.count() : 0;
  const printerLine = getPrinterTrayStatusLine();
  const hasActivePrinter = Boolean(lastPrinterState && (lastPrinterState.host || lastPrinterState.queueName));
  const tooltipParts = ['Club Commander', printerLine];
  if (spoolCount > 0) tooltipParts.push(`Spooled Jobs: ${spoolCount}`);
  try {
    tray.setToolTip(tooltipParts.join(' | '));
  } catch { /* ignore */ }

  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: 'Open Club Commander',
        click: () => {
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          } else {
            createWindow();
          }
        },
      },
      {
        label: 'Open Print Station',
        click: () => openInApp(policy.COMMANDER_PRINT_STATION_URL),
      },
      { type: 'separator' },
      {
        label: localBridgeStatusLabel,
        enabled: false,
      },
      {
        label: printerLine,
        enabled: false,
      },
      {
        label: spoolCount > 0 ? `Spooled Print Jobs: ${spoolCount}` : 'Print Spool: Empty',
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Rescan Star Printers',
        click: () => {
          scanPreferredStarPrinterForTray();
        },
      },
      {
        label: 'Kick Cash Drawer',
        enabled: hasActivePrinter,
        click: () => {
          if (!lastPrinterState) return;
          if (lastPrinterState.transport === 'bluetooth' && lastPrinterState.queueName) {
            bluetoothPrinter.kickBluetoothCashDrawer({ queueName: lastPrinterState.queueName }).catch(() => {});
            return;
          }
          if (!lastPrinterState.host) return;
          lanPrinter.kickCashDrawer({ host: lastPrinterState.host, port: lastPrinterState.port || 9100 }).catch(() => {});
        },
      },
      {
        label: spoolCount > 0 ? `Retry Spooled Jobs (${spoolCount})` : 'Retry Spooled Jobs',
        enabled: spoolCount > 0,
        click: () => {
          if (!printSpool) return;
          printSpool.retry().then(() => updateTrayMenu()).catch(() => {});
        },
      },
      {
        label: 'Check For Updates',
        click: checkForUpdatesManually,
      },
      ...(showLoginToggle
        ? [
            { type: 'separator' },
            {
              label: 'Launch At Login',
              type: 'checkbox',
              checked: isAutoStartEnabled(),
              click: (item) => {
                setAutoStartEnabled(Boolean(item.checked));
              },
            },
          ]
        : []),
      { type: 'separator' },
      {
        label: 'Quit Club Commander',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
}

function createTray() {
  try {
    const iconSize = process.platform === 'darwin' ? 18 : 16;
    let trayIcon = nativeImage.createFromPath(ICON_PATH);
    if (trayIcon && !trayIcon.isEmpty()) {
      trayIcon = trayIcon.resize({ width: iconSize, height: iconSize });
    } else {
      trayIcon = ICON_PATH;
    }
    tray = new Tray(trayIcon);
    tray.setToolTip('Club Commander');
    updateTrayMenu();
    if (process.platform !== 'darwin') {
      tray.on('click', () => {
        if (!mainWindow) return createWindow();
        if (mainWindow.isVisible()) mainWindow.hide();
        else {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
    }
  } catch (err) {
    tray = null;
    console.warn('System tray unavailable:', err && err.message);
  }
}

// --- Security: every webContents this app ever creates --------------------

app.on('web-contents-created', (_event, contents) => {
  // Top-level navigation: Commander, the hub and sign-in hops stay in the
  // window; any other web link opens in the default browser; anything else
  // (file:, javascript:, custom schemes) is refused.
  // Electron passes the URL on the event object (the positional argument is
  // the deprecated form); read both so a future removal cannot open the gate.
  const guard = (event, url) => {
    const target = typeof event.url === 'string' ? event.url : url;
    const decision = policy.decideNavigation(target);
    if (decision.allow) return;
    event.preventDefault();
    if (decision.openExternally) openExternal(target);
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    const mainFrame = typeof event.isMainFrame === 'boolean' ? event.isMainFrame : isMainFrame;
    if (mainFrame) guard(event, url);
  });

  // New windows: receipt printing (about:blank) and Commander displays open
  // in-app with the same locked preferences; everything else is external or
  // refused.
  contents.setWindowOpenHandler(({ url }) => {
    const decision = policy.decideWindowOpen(url);
    if (decision.openExternally) openExternal(url);
    if (decision.action !== 'allow') return { action: 'deny' };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        backgroundColor: INK,
        autoHideMenuBar: true,
        icon: ICON_PATH,
        webPreferences: securePreferences(),
      },
    };
  });

  // Commander never embeds a <webview>.
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

function installSessionPolicy() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(policy.decidePermissionRequest(permission, details));
  });
  ses.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
    policy.decidePermissionCheck(permission, requestingOrigin, details)
  );
  // No USB, HID, serial or Bluetooth devices.
  ses.setDevicePermissionHandler(() => false);
}

// --- LAN / Router Receipt Printer IPC (origin-gated, private RFC1918 only) --

function assertTrustedIpcSender(event) {
  const senderUrl = event && event.senderFrame && typeof event.senderFrame.url === 'string'
    ? event.senderFrame.url
    : '';
  if (!policy.isAppUrl(senderUrl)) {
    throw new Error('Unauthorized Sender Origin');
  }
}

function printReceiptHtmlSilently(html, deviceName, options) {
  const queueKey = `silent:${String(deviceName || 'default').trim().toLowerCase()}`;
  return lanPrinter.enqueuePrinterTask(queueKey, () => new Promise((resolve) => {
    let settled = false;
    let printWin = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (printWin && !printWin.isDestroyed()) {
        try { printWin.destroy(); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const hardTimer = setTimeout(() => {
      finish({ ok: false, printed: false, error: 'Silent Print Timed Out.' });
    }, 15000);

    try {
      const printOpts = lanPrinter.buildSilentPrintOptions(deviceName, options);
      const pageMicrons = printOpts.pageSize || null;
      const winWidth = pageMicrons
        ? Math.max(120, Math.min(1600, Math.round((pageMicrons.width / 25400) * 96)))
        : 320;
      const winHeight = pageMicrons
        ? Math.max(120, Math.min(1600, Math.round((pageMicrons.height / 25400) * 96)))
        : 640;

      printWin = new BrowserWindow({
        show: false,
        frame: false,
        useContentSize: true,
        width: winWidth,
        height: winHeight,
        skipTaskbar: true,
        autoHideMenuBar: true,
        webPreferences: securePreferences({ javascript: false }),
      });

      const contents = printWin.webContents;
      contents.once('render-process-gone', (_event, details) => {
        finish({
          ok: false,
          printed: false,
          error: `Silent Print Renderer Crashed: ${(details && details.reason) || 'Unknown'}`,
        });
      });
      printWin.once('closed', () => {
        finish({ ok: false, printed: false, error: 'Silent Print Window Closed Unexpectedly.' });
      });
      contents.once('did-fail-load', (_event, _code, desc) => {
        finish({ ok: false, printed: false, error: `Silent Print Load Failed: ${desc || 'Error'}` });
      });

      contents.once('did-finish-load', () => {
        contents.print(printOpts, (success, failureReason) => {
          if (success) {
            finish({ ok: true, printed: true, deviceName: deviceName || '', copies: printOpts.copies });
          } else {
            finish({
              ok: false,
              printed: false,
              error: `Silent Print Failed: ${failureReason || 'Printer Unavailable'}`,
            });
          }
        });
      });

      const dataUrl = `data:text/html;base64,${Buffer.from(html, 'utf8').toString('base64')}`;
      contents.loadURL(dataUrl).catch((err) => {
        finish({ ok: false, printed: false, error: (err && err.message) || 'Silent Print Load Error' });
      });
    } catch (err) {
      finish({ ok: false, printed: false, error: (err && err.message) || 'Silent Print Error' });
    }
  }));
}

function installLanPrinterIpc() {
  ipcMain.handle('commander:lan-printer:discover', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const extraSubnets = Array.isArray(safeParams.extraSubnets)
      ? safeParams.extraSubnets.slice(0, 4).filter((s) => typeof s === 'string')
      : undefined;
    const savedHosts = Array.isArray(safeParams.savedHosts)
      ? safeParams.savedHosts.slice(0, lanPrinter.MAX_SAVED_VLAN_HOSTS).filter((s) => typeof s === 'string')
      : undefined;
    const fastStarOnly = safeParams.fastStarOnly === true;
    const discoverOpts = (extraSubnets || savedHosts || fastStarOnly)
      ? {
          ...(extraSubnets ? { extraSubnets } : {}),
          ...(savedHosts ? { savedHosts } : {}),
          ...(fastStarOnly ? { fastStarOnly: true } : {}),
        }
      : undefined;
    const result = await lanPrinter.discoverLanPrinters(discoverOpts);
    if (result && Array.isArray(result.printers)) {
      const star = result.printers.find((p) => p && p.isStarTsp100) || result.printers.find((p) => p && p.isThermalReceiptPrinter);
      if (star) recordPrinterActivity({ host: star.host, port: star.port, name: star.name, online: true });
    }
    return result;
  });

  ipcMain.handle('commander:lan-printer:probe', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await lanPrinter.probeLanPrinter({
      host: safeParams.host,
      port: safeParams.port,
    });
    if (result && result.reachable && result.printer) {
      recordPrinterActivity({ host: result.printer.host, port: result.printer.port, name: result.printer.name, online: true });
    }
    return result;
  });

  ipcMain.handle('commander:lan-printer:print-raw', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await lanPrinter.sendRawToLanPrinter({
      host: safeParams.host,
      port: safeParams.port,
      bytes: safeParams.bytes,
      openDrawer: safeParams.openDrawer === true,
      buzzer: safeParams.buzzer === true,
    });
    if (result && result.ok && result.printed) {
      recordPrinterActivity({ host: result.host || safeParams.host, port: result.port || safeParams.port || 9100, online: true });
      return result;
    }
    if (printSpool && safeParams.spoolOnFailure === true) {
      const spooled = printSpool.enqueue({
        host: safeParams.host,
        port: safeParams.port,
        bytes: safeParams.bytes,
        title: safeParams.title,
        openDrawer: safeParams.openDrawer === true,
        buzzer: safeParams.buzzer === true,
        error: (result && result.error) || 'LAN Print Failed',
      });
      if (spooled && spooled.ok) {
        recordPrinterActivity({ host: safeParams.host, port: safeParams.port || 9100, online: false });
        return Object.assign({}, result, { spooled: true, spoolId: spooled.entry.id, spoolCount: spooled.count });
      }
    }
    return result;
  });

  ipcMain.handle('commander:lan-printer:print-raw-batch', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await lanPrinter.sendRawBatchToLanPrinter({
      host: safeParams.host,
      port: safeParams.port,
      payloads: safeParams.payloads,
      openDrawerOnLast: safeParams.openDrawerOnLast === true,
      buzzer: safeParams.buzzer === true,
    });
    if (result && result.ok && result.printed) {
      recordPrinterActivity({ host: result.host || safeParams.host, port: result.port || safeParams.port || 9100, online: true });
      return result;
    }
    if (printSpool && safeParams.spoolOnFailure === true && Array.isArray(safeParams.payloads)) {
      const bufs = safeParams.payloads.map((p) => lanPrinter.normalizePayloadBytes(p)).filter(Boolean);
      if (bufs.length === safeParams.payloads.length && bufs.length > 0) {
        const spooled = printSpool.enqueue({
          host: safeParams.host,
          port: safeParams.port,
          bytes: Buffer.concat(bufs),
          title: safeParams.title || `Batch (${bufs.length} Slips)`,
          openDrawer: safeParams.openDrawerOnLast === true,
          buzzer: safeParams.buzzer === true,
          error: (result && result.error) || 'Batch LAN Print Failed',
        });
        if (spooled && spooled.ok) {
          recordPrinterActivity({ host: safeParams.host, port: safeParams.port || 9100, online: false });
          return Object.assign({}, result, { spooled: true, spoolId: spooled.entry.id, spoolCount: spooled.count });
        }
      }
    }
    return result;
  });

  ipcMain.handle('commander:lan-printer:list-system', async (event) => {
    assertTrustedIpcSender(event);
    try {
      const raw = await event.sender.getPrintersAsync();
      return { ok: true, printers: lanPrinter.sanitizeSystemPrinterList(raw) };
    } catch (err) {
      return { ok: false, printers: [], error: (err && err.message) || 'Could Not List System Printers.' };
    }
  });

  ipcMain.handle('commander:lan-printer:print-silent', async (event, params) => {
    assertTrustedIpcSender(event);
    const checked = lanPrinter.validateSilentPrintPayload(params);
    if (!checked.ok) {
      return { ok: false, printed: false, error: checked.error };
    }
    return printReceiptHtmlSilently(checked.html, checked.deviceName, {
      pageSizeMicrons: checked.pageSizeMicrons,
      copies: checked.copies,
      ...(typeof checked.landscape === 'boolean' ? { landscape: checked.landscape } : {}),
    });
  });

  ipcMain.handle('commander:lan-printer:print-brother-ql', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    return brotherQlPrinter.printBrotherQl({
      host: safeParams.host,
      port: safeParams.port,
      copies: safeParams.copies,
      marginDots: safeParams.marginDots,
      mediaWidthMm: safeParams.mediaWidthMm,
      mediaType: safeParams.mediaType,
      mirrorX: safeParams.mirrorX,
      widthDots: safeParams.widthDots,
      heightDots: safeParams.heightDots,
      bitmapBase64: safeParams.bitmapBase64,
      bitmapBytes: safeParams.bitmapBytes,
      sticker: safeParams.sticker,
      memberName: safeParams.memberName,
      clubName: safeParams.clubName,
      tier: safeParams.tier,
      memberNumber: safeParams.memberNumber,
      qrCode: safeParams.qrCode,
      theme: safeParams.theme,
      density: safeParams.density,
    });
  });

  ipcMain.handle('commander:lan-printer:brother-roll-status', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    return brotherQlPrinter.probeBrotherRollStatus({ host: safeParams.host });
  });

  ipcMain.handle('commander:lan-printer:status', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await lanPrinter.queryStarPrinterStatus({
      host: safeParams.host,
      port: safeParams.port,
    });
    if (result && safeParams.host) {
      recordPrinterActivity(Object.assign({ host: safeParams.host, port: safeParams.port || 9100 }, result));
    }
    return result;
  });

  ipcMain.handle('commander:lan-printer:kick-drawer', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    return lanPrinter.kickCashDrawer({
      host: safeParams.host,
      port: safeParams.port,
    });
  });

  ipcMain.handle('commander:lan-printer:spool-list', async (event) => {
    assertTrustedIpcSender(event);
    const items = printSpool ? printSpool.list() : [];
    return { ok: true, count: items.length, items };
  });

  ipcMain.handle('commander:lan-printer:spool-retry', async (event, params) => {
    assertTrustedIpcSender(event);
    if (!printSpool) return { ok: true, retried: 0, succeeded: 0, failed: 0, remaining: 0, results: [] };
    const safeParams = params && typeof params === 'object' ? params : {};
    const res = await printSpool.retry(safeParams.id);
    updateTrayMenu();
    return res;
  });

  ipcMain.handle('commander:lan-printer:spool-dismiss', async (event, params) => {
    assertTrustedIpcSender(event);
    if (!printSpool) return { ok: true, removed: 0, remaining: 0 };
    const safeParams = params && typeof params === 'object' ? params : {};
    const res = printSpool.dismiss(safeParams.id);
    updateTrayMenu();
    return res;
  });

  ipcMain.handle('commander:lan-printer:network-diagnostics', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    return lanPrinter.runLanNetworkDiagnostics({
      host: safeParams.host,
      port: safeParams.port,
    });
  });

  ipcMain.handle('commander:bluetooth-printer:discover', async (event) => {
    assertTrustedIpcSender(event);
    const result = await bluetoothPrinter.discoverBluetoothPrinters();
    if (result && Array.isArray(result.printers)) {
      const star = result.printers.find((p) => p && p.online && p.isStarTsp100)
        || result.printers.find((p) => p && p.isStarTsp100)
        || result.printers.find((p) => p && p.isThermalReceiptPrinter);
      if (star) {
        recordPrinterActivity({
          transport: 'bluetooth',
          queueName: star.queueName,
          address: star.address || '',
          name: star.name,
          online: Boolean(star.online),
          offline: Boolean(star.offline),
          coverOpen: Boolean(star.coverOpen),
          paperOut: Boolean(star.paperOut),
          paperLow: Boolean(star.paperLow),
          cutterError: Boolean(star.cutterError),
          statusSupported: Boolean(star.statusSupported),
          statusSource: star.statusSource || 'cups-starbluetooth',
        });
      }
    }
    return result;
  });

  ipcMain.handle('commander:bluetooth-printer:probe', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await bluetoothPrinter.probeBluetoothPrinter({
      queueName: typeof safeParams.queueName === 'string' ? safeParams.queueName : undefined,
    });
    if (result && result.printer) {
      recordPrinterActivity(Object.assign({
        transport: 'bluetooth',
        queueName: result.printer.queueName,
        address: result.printer.address || '',
        name: result.printer.name,
        online: Boolean(result.reachable),
      }, result.status || {}));
    }
    return result;
  });

  ipcMain.handle('commander:bluetooth-printer:status', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await bluetoothPrinter.queryBluetoothPrinterStatus({
      queueName: typeof safeParams.queueName === 'string' ? safeParams.queueName : undefined,
    });
    if (result && result.queueName) {
      recordPrinterActivity(Object.assign({
        transport: 'bluetooth',
        queueName: result.queueName,
        address: result.address || '',
        name: result.name || result.queueName,
      }, result));
    }
    return result;
  });

  ipcMain.handle('commander:bluetooth-printer:print-raw', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await bluetoothPrinter.sendRawToBluetoothPrinter({
      queueName: typeof safeParams.queueName === 'string' ? safeParams.queueName : undefined,
      bytes: safeParams.bytes,
      title: typeof safeParams.title === 'string' ? safeParams.title : undefined,
      openDrawer: safeParams.openDrawer === true,
      buzzer: safeParams.buzzer === true,
    });
    if (result && result.ok && result.printed) {
      recordPrinterActivity({
        transport: 'bluetooth',
        queueName: result.queueName || safeParams.queueName,
        address: result.address || '',
        name: result.name || result.queueName || 'Star TSP100III Bluetooth',
        online: true,
      });
      return result;
    }
    if (printSpool && safeParams.spoolOnFailure === true && (result?.queueName || safeParams.queueName)) {
      const targetQueue = result?.queueName || safeParams.queueName;
      const spooled = printSpool.enqueue({
        transport: 'bluetooth',
        queueName: targetQueue,
        bytes: safeParams.bytes,
        title: safeParams.title,
        openDrawer: safeParams.openDrawer === true,
        buzzer: safeParams.buzzer === true,
        error: (result && result.error) || 'Bluetooth Print Failed',
      });
      if (spooled && spooled.ok) {
        recordPrinterActivity({ transport: 'bluetooth', queueName: targetQueue, online: false });
        return Object.assign({}, result, { spooled: true, spoolId: spooled.entry.id, spoolCount: spooled.count });
      }
    }
    return result;
  });

  ipcMain.handle('commander:bluetooth-printer:print-raw-batch', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    const result = await bluetoothPrinter.sendRawBatchToBluetoothPrinter({
      queueName: typeof safeParams.queueName === 'string' ? safeParams.queueName : undefined,
      payloads: safeParams.payloads,
      title: typeof safeParams.title === 'string' ? safeParams.title : undefined,
      openDrawerOnLast: safeParams.openDrawerOnLast === true,
      buzzer: safeParams.buzzer === true,
    });
    if (result && result.ok && result.printed) {
      recordPrinterActivity({
        transport: 'bluetooth',
        queueName: result.queueName || safeParams.queueName,
        address: result.address || '',
        name: result.name || result.queueName || 'Star TSP100III Bluetooth',
        online: true,
      });
      return result;
    }
    if (printSpool && safeParams.spoolOnFailure === true && Array.isArray(safeParams.payloads) && (result?.queueName || safeParams.queueName)) {
      const bufs = safeParams.payloads.map((p) => lanPrinter.normalizePayloadBytes(p)).filter(Boolean);
      if (bufs.length === safeParams.payloads.length && bufs.length > 0) {
        const targetQueue = result?.queueName || safeParams.queueName;
        const spooled = printSpool.enqueue({
          transport: 'bluetooth',
          queueName: targetQueue,
          bytes: Buffer.concat(bufs),
          title: safeParams.title || `Batch (${bufs.length} Slips)`,
          openDrawer: safeParams.openDrawerOnLast === true,
          buzzer: safeParams.buzzer === true,
          error: (result && result.error) || 'Batch Bluetooth Print Failed',
        });
        if (spooled && spooled.ok) {
          recordPrinterActivity({ transport: 'bluetooth', queueName: targetQueue, online: false });
          return Object.assign({}, result, { spooled: true, spoolId: spooled.entry.id, spoolCount: spooled.count });
        }
      }
    }
    return result;
  });

  ipcMain.handle('commander:bluetooth-printer:kick-drawer', async (event, params) => {
    assertTrustedIpcSender(event);
    const safeParams = params && typeof params === 'object' ? params : {};
    return bluetoothPrinter.kickBluetoothCashDrawer({
      queueName: typeof safeParams.queueName === 'string' ? safeParams.queueName : undefined,
    });
  });
}

function installLocalPrintBridge() {
  printSpool = printSpoolMod.createPrintSpool({
    filePath: path.join(app.getPath('userData'), 'print-spool.json'),
    sendRaw: (params) => lanPrinter.sendRawToLanPrinter(params),
    sendRawBluetooth: (params) => bluetoothPrinter.sendRawToBluetoothPrinter(params),
  });
  localBridge = localPrintBridge.createLocalPrintBridge({
    version: app.getVersion(),
    spool: printSpool,
    getLastPrinter: () => lastPrinterState,
    getUpdateStatus: () => updateStatusState,
    onPrinterActivity: (info) => recordPrinterActivity(info),
    listSystemPrinters: async () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { ok: true, printers: [] };
      }
      try {
        const raw = await mainWindow.webContents.getPrintersAsync();
        return { ok: true, printers: lanPrinter.sanitizeSystemPrinterList(raw) };
      } catch (err) {
        return { ok: false, printers: [], error: (err && err.message) || 'Could Not List System Printers.' };
      }
    },
    printSilent: (html, deviceName, options) => printReceiptHtmlSilently(html, deviceName, options),
  });
  localBridge.start().then((res) => {
    if (res && res.ok) {
      localBridgeStatusLabel = `Print Bridge Active (${res.host}:${res.port})`;
    } else {
      localBridgeStatusLabel = `Print Bridge Unavailable (${(res && res.error) || 'Port Conflict'})`;
      console.warn('Local print bridge did not start:', res && res.error);
    }
    updateTrayMenu();
    if (!process.env.CLUB_COMMANDER_SMOKE_TEST) {
      scanPreferredStarPrinterForTray();
    }
  });
}

// --- Auto-update ----------------------------------------------------------

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

autoUpdater.on('update-not-available', () => {
  updateStatusState = 'up-to-date';
  if (!manualUpdateCheck) return;
  manualUpdateCheck = false;
  dialog.showMessageBox(dialogParent(), {
    type: 'info',
    title: 'Check For Updates',
    message: 'Club Commander Is Up To Date',
    detail: `Version ${app.getVersion()}`,
  });
});

autoUpdater.on('update-available', (info) => {
  updateStatusState = `downloading:${info.version}`;
  if (!manualUpdateCheck) return;
  manualUpdateCheck = false;
  dialog.showMessageBox(dialogParent(), {
    type: 'info',
    title: 'Update Available',
    message: `Version ${info.version} Is Downloading`,
    detail: 'You Will Be Asked To Restart When It Is Ready.',
  });
});

autoUpdater.on('error', (err) => {
  updateStatusState = 'error';
  console.error('Auto-update error:', err && err.message);
});

autoUpdater.on('update-downloaded', (info) => {
  updateStatusState = `ready:${info.version}`;
  dialog
    .showMessageBox(dialogParent(), {
      type: 'info',
      title: 'Update Ready',
      message: `Version ${info.version} Is Ready`,
      detail: 'Restart Club Commander To Finish Updating.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    .then((result) => {
      if (result.response === 0) {
        isQuitting = true;
        autoUpdater.quitAndInstall();
      }
    });
});

// --- App lifecycle --------------------------------------------------------

app.on('second-instance', () => {
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

app.whenReady().then(() => {
  app.userAgentFallback = policy.sanitizeUserAgent(app.userAgentFallback);
  configureLoginItem();
  installSessionPolicy();
  installLanPrinterIpc();
  installLocalPrintBridge();
  createMenu();
  createWindow();
  createTray();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (localBridge) {
    localBridge.close().catch(() => {});
  }
  // The sign-in lives in the default (persistent) session; make sure its
  // cookies reach disk before the process exits.
  session.defaultSession.cookies.flushStore().catch(() => {});
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (!tray || isQuitting)) app.quit();
});
