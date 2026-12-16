'use strict';

// Static checks of the files Electron and electron-builder read. They need no
// display and no Electron binary.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const mainJs = read('main.js');
const preloadJs = read('preload.js');
const rendererHtml = read('renderer/index.html');
const builderYml = read('electron-builder.yml');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

function securePreferencesBody() {
  const start = mainJs.indexOf('function securePreferences(');
  assert.notEqual(start, -1, 'main.js defines securePreferences()');
  const end = mainJs.indexOf('\n}\n', start);
  return mainJs.slice(start, end);
}

test('Every window uses the locked-down webPreferences', () => {
  const body = securePreferencesBody();
  for (const [key, value] of [
    ['nodeIntegration', 'false'],
    ['nodeIntegrationInWorker', 'false'],
    ['nodeIntegrationInSubFrames', 'false'],
    ['contextIsolation', 'true'],
    ['sandbox', 'true'],
    ['webSecurity', 'true'],
    ['allowRunningInsecureContent', 'false'],
    ['experimentalFeatures', 'false'],
    ['webviewTag', 'false'],
  ]) {
    assert.match(body, new RegExp(`\\b${key}: ${value},`), `${key} must be ${value}`);
  }
  // Main window, every popup, and the silent receipt window all use securePreferences().
  assert.match(mainJs, /new BrowserWindow\(\{[\s\S]*?webPreferences: securePreferences\(/);
  assert.match(mainJs, /overrideBrowserWindowOptions: \{[\s\S]*?webPreferences: securePreferences\(\)/);
  assert.match(mainJs, /webPreferences: securePreferences\(\{ javascript: false \}\)/);
  // Every webPreferences object in main.js must flow through securePreferences().
  const wpSites = mainJs.match(/webPreferences:/g) || [];
  const secureWpSites = mainJs.match(/webPreferences: securePreferences\(/g) || [];
  assert.equal(wpSites.length, 3);
  assert.equal(secureWpSites.length, wpSites.length);
  assert.doesNotMatch(mainJs, /enableBlinkFeatures|enableRemoteModule|@electron\/remote|allowRunningInsecureContent: true/);
});

test('Navigation, popups, redirects and webviews are guarded for every webContents', () => {
  assert.match(mainJs, /app\.on\('web-contents-created'/);
  assert.match(mainJs, /contents\.on\('will-navigate', guard\)/);
  assert.match(mainJs, /contents\.on\('will-redirect'/);
  assert.match(mainJs, /contents\.setWindowOpenHandler\(/);
  assert.match(mainJs, /contents\.on\('will-attach-webview', \(event\) => event\.preventDefault\(\)\)/);
  // The spoofable substring checks are gone for good.
  assert.doesNotMatch(mainJs, /\.includes\('smarter\.poker'\)|\.includes\('vercel\.app'\)|\.includes\('supabase\.co'\)/);
  assert.doesNotMatch(mainJs, /vercel\.app/);
  // shell.openExternal only behind the policy.
  const calls = mainJs.match(/shell\.openExternal\(/g) || [];
  assert.equal(calls.length, 1, 'one guarded openExternal call site');
  assert.match(mainJs, /if \(policy\.classifyUrl\(url\) === 'external'\) shell\.openExternal\(url\)/);
});

test('Permissions are decided by the tested policy, deny by default', () => {
  assert.match(mainJs, /setPermissionRequestHandler\([\s\S]*?policy\.decidePermissionRequest\(/);
  assert.match(mainJs, /setPermissionCheckHandler\([\s\S]*?policy\.decidePermissionCheck\(/);
  assert.match(mainJs, /setDevicePermissionHandler\(\(\) => false\)/);
});

test('The sign-in survives restarts: default persistent session, no in-memory partition', () => {
  assert.doesNotMatch(mainJs, /partition:/);
  assert.doesNotMatch(mainJs, /fromPartition\(/);
  assert.doesNotMatch(mainJs, /clearStorageData|clearCache\(/);
  assert.match(mainJs, /cookies\.flushStore\(\)/);
  assert.match(mainJs, /requestSingleInstanceLock\(\)/);
});

test('Quitting from the tray or an update install is not swallowed by hide-to-tray, and tray persistence is wired across macOS, Windows, and Linux', () => {
  assert.match(mainJs, /tray && !isQuitting && !process\.env\.CLUB_COMMANDER_SMOKE_TEST/);
  assert.match(mainJs, /app\.on\('before-quit', \(\) => \{\s*isQuitting = true;/);
  assert.match(mainJs, /isQuitting = true;\s*autoUpdater\.quitAndInstall\(\)/);
  assert.match(mainJs, /nativeImage\.createFromPath\(ICON_PATH\)/);
  assert.match(mainJs, /process\.platform === 'darwin' \? 18 : 16/);
  assert.match(mainJs, /label: 'Open Club Commander'/);
  assert.match(mainJs, /label: 'Open Print Station'/);
  assert.match(mainJs, /localBridgeStatusLabel = `Print Bridge Active \(\$\{res\.host\}:\$\{res\.port\}\)`/);
  assert.match(mainJs, /updateTrayMenu\(\);/);
  assert.match(mainJs, /label: 'Quit Club Commander'/);
  assert.match(mainJs, /createWindow\(\);\s*createTray\(\);/);
  assert.match(mainJs, /app\.on\('activate',[\s\S]*?mainWindow\.show\(\)/);
  // Silent OS printing is serialized per printer and dialogs guard against destroyed mainWindow
  assert.match(mainJs, /lanPrinter\.enqueuePrinterTask\(queueKey,/);
  assert.match(mainJs, /function dialogParent\(\)/);
  assert.doesNotMatch(mainJs, /dialog\.showMessageBox\(mainWindow,/);
  // Brother QL IPC forwards mediaWidthMm and mediaType consistently with localPrintBridge
  assert.match(preloadJs, /mediaWidthMm: params\.mediaWidthMm/);
  assert.match(preloadJs, /mediaType: params\.mediaType/);
  assert.match(mainJs, /mediaWidthMm: safeParams\.mediaWidthMm/);
  assert.match(mainJs, /mediaType: safeParams\.mediaType/);
});

test('The site failing to load shows the offline page with Retry', () => {
  assert.match(mainJs, /'did-fail-load'/);
  assert.match(mainJs, /showLocalPage\(contents, 'offline'/);
  assert.match(mainJs, /'render-process-gone'/);
  assert.match(rendererHtml, /<button type="button" id="retry">Retry<\/button>/);
  assert.match(rendererHtml, /addEventListener\('online', go\)/);
});

test('The preload exposes facts and strictly allowlisted LAN printer IPC only: no Node, no shell, no arbitrary IPC', () => {
  const code = preloadJs.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /require\('(?:fs|child_process|path|os|net|http)'\)|shell|new Notification|ipcRenderer\.(?:send|sendSync|on|once|postMessage)\b/);
  assert.deepEqual([...code.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['electron']);
  const invokedChannels = [...code.matchAll(/ipcRenderer\.invoke\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(invokedChannels, [
    'commander:lan-printer:discover',
    'commander:lan-printer:probe',
    'commander:lan-printer:print-raw',
    'commander:lan-printer:print-raw-batch',
    'commander:lan-printer:list-system',
    'commander:lan-printer:print-silent',
    'commander:lan-printer:print-brother-ql',
    'commander:lan-printer:brother-roll-status',
    'commander:lan-printer:status',
    'commander:lan-printer:kick-drawer',
    'commander:lan-printer:spool-list',
    'commander:lan-printer:spool-retry',
    'commander:lan-printer:spool-dismiss',
    'commander:lan-printer:network-diagnostics',
    'commander:bluetooth-printer:discover',
    'commander:bluetooth-printer:probe',
    'commander:bluetooth-printer:status',
    'commander:bluetooth-printer:print-raw',
    'commander:bluetooth-printer:print-raw-batch',
    'commander:bluetooth-printer:kick-drawer',
  ]);
  // Every ipcRenderer.invoke call must use a static literal channel from the allowlist above.
  assert.equal((code.match(/ipcRenderer\.invoke\(/g) || []).length, invokedChannels.length);
  assert.match(preloadJs, /contextBridge\.exposeInMainWorld\('clubCommanderDesktop', desktop\)/);
  assert.match(preloadJs, /contextBridge\.exposeInMainWorld\('clubCommanderLanPrinter', lanPrinter\)/);
  assert.match(preloadJs, /Object\.freeze\(/);
  assert.doesNotMatch(preloadJs, /process\.versions\.electron/);

  // Main process must register those exact channels and gate every handler with policy.isAppUrl.
  const handledChannels = [...mainJs.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(handledChannels, invokedChannels);
  assert.match(mainJs, /function assertTrustedIpcSender\(event\)[\s\S]*?policy\.isAppUrl\(senderUrl\)/);
  const guardCalls = mainJs.match(/(?<!function\s)assertTrustedIpcSender\(event\);/g) || [];
  assert.equal(guardCalls.length, handledChannels.length);
  // Test-only loopback/port overrides must never be reachable from IPC handlers.
  assert.doesNotMatch(mainJs, /_allowLoopbackForTest|_allowAnyPortForTest|_httpBannerPortForTest|_httpStatusPortForTest|_skipHttpStatusForTest|_explicitHostsForTest|_udpPortForTest|_udpBroadcastTargetsForTest|_skipUdpForTest|_mdnsPortForTest|_mdnsTargetForTest|_skipMdnsForTest|_arpOutputForTest|_skipArpForTest|_ippPortForTest|_sendRawForTest|_platformForTest|_validateOptionsForTest|_execFileForTest|_spawnRawForTest|_discoverForTest/);
});

test('Localhost companion print bridge is loopback-only, origin-locked, DNS-rebinding-safe, and wired in main.js', () => {
  const bridgeJs = read('src/localPrintBridge.js');
  assert.match(bridgeJs, /LOCAL_BRIDGE_HOST\s*=\s*'127\.0\.0\.1'/);
  assert.match(bridgeJs, /server\.listen\(port,\s*LOCAL_BRIDGE_HOST\)/);
  assert.match(bridgeJs, /policy\.isAppUrl\(origin\)/);
  assert.match(bridgeJs, /isValidLoopbackHostHeader\(hostHeader,\s*activePort\)/);
  assert.match(bridgeJs, /Access-Control-Allow-Private-Network',\s*'true'/);
  assert.doesNotMatch(bridgeJs, /Access-Control-Allow-Origin['"],\s*['"]\*/);
  assert.doesNotMatch(bridgeJs, /0\.0\.0\.0/);
  assert.doesNotMatch(bridgeJs, /_allowLoopbackForTest|_allowAnyPortForTest|_httpBannerPortForTest|_httpStatusPortForTest|_skipHttpStatusForTest|_explicitHostsForTest|_mdnsPortForTest|_mdnsTargetForTest|_skipMdnsForTest|_arpOutputForTest|_skipArpForTest|_ippPortForTest|_sendRawForTest|_platformForTest|_validateOptionsForTest|_execFileForTest|_spawnRawForTest|_discoverForTest/);
  assert.match(mainJs, /installLocalPrintBridge\(\);/);
  assert.match(mainJs, /localBridge\.close\(\)/);
});

test('Login item auto-start is strictly gated behind policy.shouldConfigureLoginItem so tests and CI never mutate host login items', () => {
  assert.match(mainJs, /policy\.shouldConfigureLoginItem\(/);
  assert.match(mainJs, /policy\.buildLoginItemSettings\(enabled,\s*process\.platform\)/);
  assert.match(mainJs, /policy\.shouldStartHiddenAtLogin\(/);
  const loginCalls = mainJs.match(/app\.setLoginItemSettings\(/g) || [];
  assert.equal(loginCalls.length, 1, 'single guarded setLoginItemSettings call site');
  assert.match(mainJs, /function setAutoStartEnabled\(enabled\)\s*\{\s*if \(!canManageLoginItem\(\)\) return;/);
  // Launch At Login checkbox appears in both application menu and system tray context menu
  const loginLabels = mainJs.match(/label: 'Launch At Login'/g) || [];
  assert.equal(loginLabels.length, 2, 'Launch At Login checkbox in both app menu and tray menu');
});

test('Silent print window uses frameless content-sized BrowserWindow, base64 data URL, and crash/close fail-fast guards', () => {
  assert.match(mainJs, /frame: false,\s*useContentSize: true,/);
  assert.match(mainJs, /contents\.once\('render-process-gone'/);
  assert.match(mainJs, /printWin\.once\('closed'/);
  assert.match(mainJs, /data:text\/html;base64,\$\{Buffer\.from\(html,\s*'utf8'\)\.toString\('base64'\)\}/);
  assert.doesNotMatch(mainJs, /data:text\/html;charset=utf-8,\$\{encodeURIComponent/);
});

test('preload normalizes both 2-arg and 3-arg printSilent and both string and object getBrotherRollStatus', () => {
  const vm = require('node:vm');
  const invoked = [];
  const exposed = {};
  const fakeRequire = (mod) => {
    assert.equal(mod, 'electron');
    return {
      contextBridge: { exposeInMainWorld: (key, val) => { exposed[key] = val; } },
      ipcRenderer: { invoke: (channel, payload) => { invoked.push({ channel, payload }); return Promise.resolve({ ok: true }); } },
    };
  };
  const sandbox = {
    require: fakeRequire,
    process: { argv: ['--club-commander-version=1.1.7'], platform: 'darwin' },
    window: { addEventListener: () => {} },
    document: { body: null },
  };
  vm.runInNewContext(preloadJs, sandbox);
  const lp = exposed.clubCommanderLanPrinter;
  assert.ok(lp, 'clubCommanderLanPrinter exposed');

  // 2-arg object form for printSilent
  lp.printSilent('<p>Badge</p>', {
    deviceName: 'Brother_QL_820NWB',
    pageSizeMicrons: { width: 62000, height: 48000 },
    copies: 2,
    landscape: true,
  });
  // 3-arg form for printSilent
  lp.printSilent('<p>Receipt</p>', 'Star_TSP143III', {
    pageSizeMicrons: { width: 80000, height: 200000 },
    copies: 1,
    landscape: false,
  });
  // String and object forms for getBrotherRollStatus
  lp.getBrotherRollStatus('192.168.1.71');
  lp.getBrotherRollStatus({ host: '192.168.1.72' });

  assert.deepEqual(JSON.parse(JSON.stringify(invoked)), [
    {
      channel: 'commander:lan-printer:print-silent',
      payload: {
        html: '<p>Badge</p>',
        deviceName: 'Brother_QL_820NWB',
        pageSizeMicrons: { width: 62000, height: 48000 },
        copies: 2,
        landscape: true,
      },
    },
    {
      channel: 'commander:lan-printer:print-silent',
      payload: {
        html: '<p>Receipt</p>',
        deviceName: 'Star_TSP143III',
        pageSizeMicrons: { width: 80000, height: 200000 },
        copies: 1,
        landscape: false,
      },
    },
    {
      channel: 'commander:lan-printer:brother-roll-status',
      payload: { host: '192.168.1.71' },
    },
    {
      channel: 'commander:lan-printer:brother-roll-status',
      payload: { host: '192.168.1.72' },
    },
  ]);
});

test('The local page has a strict CSP whose script hash matches its one script', () => {
  const scripts = [...rendererHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(rendererHtml, /<script[^>]+src=/);
  const hash = crypto.createHash('sha256').update(scripts[0][1]).digest('base64');
  const csp = rendererHtml.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(csp, 'CSP meta present');
  assert.match(csp[1], /default-src 'none'/);
  assert.ok(csp[1].includes(`script-src 'sha256-${hash}'`), `CSP must carry sha256-${hash}`);
  assert.doesNotMatch(csp[1], /unsafe-eval|script-src[^;]*unsafe-inline/);
});

const BANNED = /(yellow|gold|amber|purple|violet|lavender|pink|magenta|fuchsia)/i;

function hueOf(hex) {
  const n = hex.length === 4 ? hex.slice(1).split('').map((c) => c + c).join('') : hex.slice(1, 7);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  return { h: (h + 360) % 360, s };
}

test('#SmarterDesign: the local page uses the palette and no banned hue', () => {
  for (const colour of ['#040D18', '#0A1829', '#F2F7FF', '#BDD0E2', '#86DAFF', '#0C55C0']) {
    assert.ok(rendererHtml.includes(colour), colour);
  }
  assert.doesNotMatch(rendererHtml, BANNED);
  for (const [hex] of rendererHtml.matchAll(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g)) {
    const { h, s } = hueOf(hex);
    if (s < 0.2) continue;
    assert.ok(!(h >= 30 && h <= 70), `${hex} is in the yellow/amber/gold band`);
    assert.ok(!(h >= 260 && h <= 345), `${hex} is in the purple/violet/pink/magenta band`);
  }
  assert.match(mainJs, /const INK = '#040D18'/);
});

function titleCase(label) {
  return label.split(/\s+/).every((word) => /^\(?[A-Z0-9]/.test(word));
}

test('Every visible label is Title Case', () => {
  const labels = [...mainJs.matchAll(/label: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(labels.length > 20);
  for (const label of labels) assert.ok(titleCase(label), `menu label "${label}"`);
  for (const m of mainJs.matchAll(/(?:title|message|detail): [`']([^`'$]+)[`']/g)) {
    assert.ok(titleCase(m[1].replace(/\\n/g, ' ')), `dialog text "${m[1]}"`);
  }
  const visibleText = rendererHtml
    .replace(/<style>[\s\S]*?<\/style>/, '')
    .replace(/<script>[\s\S]*?<\/script>/, '')
    .match(/>([^<>]*[A-Za-z][^<>]*)</g) || [];
  for (const chunk of visibleText) {
    const text = chunk.slice(1, -1).trim();
    if (text) assert.ok(titleCase(text), `page text "${text}"`);
  }
  for (const m of rendererHtml.matchAll(/textContent = '([^']+)'/g)) assert.ok(titleCase(m[1]), m[1]);
});

test('No emoji in source', () => {
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;
  for (const file of ['main.js', 'preload.js', 'src/policy.js', 'src/lanPrinter.js', 'src/bluetoothPrinter.js', 'src/brotherQlPrinter.js', 'src/localPrintBridge.js', 'src/printSpool.js', 'renderer/index.html', 'electron-builder.yml']) {
    assert.doesNotMatch(read(file), emoji, file);
  }
});

test('Dead help hosts are gone from the app', () => {
  for (const file of ['main.js', 'src/policy.js']) {
    assert.doesNotMatch(read(file), /docs\.smarter\.poker|support\.smarter\.poker/, file);
  }
});

test('One electron-builder configuration, and every file it names exists', () => {
  assert.equal(pkg.build, undefined, 'package.json "build" would silently override electron-builder.yml');
  for (const file of ['assets/icon.icns', 'assets/icon.ico', 'assets/icon.png', 'build/entitlements.mac.plist']) {
    assert.ok(builderYml.includes(file), `${file} referenced`);
    assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  }
  for (const [, file] of builderYml.matchAll(/^\s*(?:license|background):\s*(\S+)/gm)) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} exists`);
  }
  for (const entry of ['main.js', 'preload.js', 'src/**/*', 'renderer/**/*', 'assets/**/*']) {
    assert.ok(builderYml.includes(`  - ${entry}`), `${entry} packaged`);
  }
  assert.match(builderYml, /artifactName: Club-Commander-\$\{version\}-\$\{arch\}\.\$\{ext\}/);
  assert.doesNotMatch(builderYml, /^[^#]*\$\{productName\}/m, 'no spaces in artifact names');
  assert.match(builderYml, /runAsNode: false/);
  assert.doesNotMatch(builderYml, /arch:\s*\[[^\]]*\bia32\b/, 'Electron 45+ dropped win32 ia32 binaries');
  assert.match(builderYml, /NSCameraUsageDescription/);
  assert.match(builderYml, /NSLocalNetworkUsageDescription/);
  assert.match(builderYml, /NSBluetoothAlwaysUsageDescription/);
  const plist = read('build/entitlements.mac.plist');
  assert.match(plist, /com\.apple\.security\.device\.camera/);
  assert.match(plist, /com\.apple\.security\.device\.bluetooth/);
  assert.doesNotMatch(plist, /network\.server|device\.audio-input/);
});

test('Electron is a supported major and the lockfile agrees with package.json', () => {
  const installed = lock.packages['node_modules/electron'].version;
  const major = Number(installed.split('.')[0]);
  assert.ok(major >= 43, `Electron ${installed} is past end of support`);
  assert.equal(pkg.version, '1.1.9');
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});

test('Release workflow ships what the auto-updater reads', () => {
  const wf = read('.github/workflows/build-release.yml');
  assert.match(wf, /npm ci/);
  assert.match(wf, /npm test/);
  assert.match(wf, /dist\/latest\*\.yml/);
  assert.match(wf, /dist\/\*\.blockmap/);
  assert.match(wf, /package\.json version/i);
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /pull_request/);
  assert.match(ci, /npm test/);
});

// Signing turns on by itself when the certificate secrets exist, and an
// unsigned build (today) stays exactly as it was.
test('The base configuration is the unsigned default', () => {
  assert.match(builderYml, /^\s+hardenedRuntime: true$/m);
  assert.match(builderYml, /^\s+notarize: false$/m);
  assert.match(builderYml, /^\s+entitlements: build\/entitlements\.mac\.plist$/m);
  assert.match(builderYml, /^\s+resetAdHocDarwinSignature: true$/m);
  // These belong to the signing overlay only.
  assert.doesNotMatch(builderYml, /^\s*enableEmbeddedAsarIntegrityValidation:/m);
  assert.doesNotMatch(builderYml, /^\s*forceCodeSigning:/m);
  assert.doesNotMatch(builderYml, /^\s*(?:sign|enableCookieEncryption):/m);
  // A fixed publisherName would make an unsigned build refuse every update,
  // and must instead come from the certificate.
  assert.doesNotMatch(builderYml, /^\s*publisherName:/m);
  assert.doesNotMatch(builderYml, /^\s*(?:cscLink|cscKeyPassword|certificatePassword|certificateFile):/m);
});

test('The release workflow signs only when the secret exists and verifies what it signed', () => {
  const wf = read('.github/workflows/build-release.yml');
  const yaml = (name) => wf.slice(wf.indexOf(`- name: ${name}`), wf.indexOf('- name:', wf.indexOf(`- name: ${name}`) + 1));

  // Secrets go to the plan step, which decides from their presence.
  const plan = yaml('Signing Plan');
  for (const secret of ['CSC_LINK', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_ID',
    'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'WIN_CSC_LINK', 'AZURE_TENANT_ID', 'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET', 'AZURE_SIGNING_ENDPOINT', 'AZURE_SIGNING_ACCOUNT', 'AZURE_SIGNING_PROFILE',
    'AZURE_SIGNING_PUBLISHER_NAME']) {
    assert.ok(plan.includes(`${secret}: \${{ secrets.${secret} }}`), `plan receives ${secret}`);
  }
  assert.match(plan, /node scripts\/signing-plan\.cjs \$\{\{ matrix\.platform \}\}/);

  // The build gets a credential only when the plan chose the method using it,
  // unsets empty ones, and uses the overlay only when there is one.
  const build = yaml('Build Electron app');
  assert.match(build, /CSC_KEY_PASSWORD: \$\{\{ steps\.plan\.outputs\.method == 'developer-id' && secrets\.CSC_KEY_PASSWORD \|\| '' \}\}/);
  assert.match(build, /WIN_CSC_KEY_PASSWORD: \$\{\{ steps\.plan\.outputs\.method == 'authenticode-pfx' && secrets\.WIN_CSC_KEY_PASSWORD \|\| '' \}\}/);
  assert.match(build, /APPLE_API_KEY_ID: \$\{\{ steps\.plan\.outputs\.notarize_method == 'api-key'/);
  assert.match(build, /APPLE_ID: \$\{\{ steps\.plan\.outputs\.notarize_method == 'apple-id'/);
  assert.match(build, /CSC_IDENTITY_AUTO_DISCOVERY: \$\{\{ steps\.plan\.outputs\.signed == 'yes' && 'true' \|\| 'false' \}\}/);
  assert.match(build, /if \[ -z "\$\{!name\}" \]; then unset "\$name"; fi/);
  assert.match(build, /npm run build:\$\{\{ matrix\.platform \}\} -- --config "\$SIGNING_CONFIG"/);
  assert.match(build, /else\s+npm run build:\$\{\{ matrix\.platform \}\}\s+fi/);
  // Certificates are never passed to the build as raw secrets.
  assert.doesNotMatch(build, /secrets\.(?:CSC_LINK|WIN_CSC_LINK|APPLE_API_KEY) /);

  const staple = yaml('Notarize And Staple The DMGs');
  assert.match(staple, /if: matrix\.platform == 'mac' && steps\.plan\.outputs\.notarize == 'yes'/);
  assert.match(staple, /xcrun notarytool submit "\$dmg" "\$\{auth\[@\]\}" --wait/);
  assert.match(staple, /"\$status" != "Accepted"/);
  assert.match(staple, /xcrun stapler staple "\$dmg"/);
  assert.match(staple, /node scripts\/refresh-update-info\.cjs dist/);

  const mac = yaml('Verify macOS Signatures');
  assert.match(mac, /if: matrix\.platform == 'mac' && steps\.plan\.outputs\.signed == 'yes'/);
  assert.match(mac, /codesign --verify --deep --strict --verbose=2 "\$app"/);
  assert.match(mac, /Authority=Developer ID Application/);
  assert.match(mac, /\(runtime\)/);
  assert.match(mac, /spctl -a -t exec -vv "\$app"/);
  assert.match(mac, /xcrun stapler validate "\$app"/);
  assert.match(mac, /xcrun stapler validate "\$dmg"/);
  assert.match(mac, /ditto -x -k "\$zip"/);

  const win = yaml('Verify Windows Signatures');
  assert.match(win, /if: matrix\.platform == 'win' && steps\.plan\.outputs\.signed == 'yes'/);
  assert.match(win, /verify \/pa \/v/);
  assert.match(win, /\$LASTEXITCODE -ne 0/);

  const updater = yaml('Windows Update Signature Check Matches The Build');
  assert.match(updater, /if: matrix\.platform == 'win'\n/);
  assert.match(updater, /app-update\.yml/);
  assert.match(updater, /publisherName/);

  assert.match(yaml('Remove Signing Files'), /if: always\(\)[\s\S]*rm -rf "\$RUNNER_TEMP\/cc-signing"/);
  const summary = yaml('Signing Summary');
  assert.match(summary, /if: always\(\)/);
  assert.match(summary, /- Signed: \$\{\{ steps\.plan\.outputs\.signed \|\| 'no' \}\}/);
  assert.match(summary, /- Notarized:/);
  assert.match(summary, /GITHUB_STEP_SUMMARY/);

  // Order: plan, build, staple, verify, then upload.
  const order = ['Signing Plan', 'Build Electron app', 'Notarize And Staple The DMGs', 'Verify macOS Signatures',
    'Verify Windows Signatures', 'Windows Update Signature Check', 'Remove Signing Files', 'Signing Summary',
    'Upload build artifacts'].map((n) => wf.indexOf(`- name: ${n}`));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `step order ${order}`);

  // Never echo a secret.
  assert.doesNotMatch(wf, /echo[^\n]*\$\{\{ secrets\./);
  assert.doesNotMatch(wf, /echo[^\n]*\$(?:CSC_KEY_PASSWORD|WIN_CSC_KEY_PASSWORD|APPLE_APP_SPECIFIC_PASSWORD|AZURE_CLIENT_SECRET)/);
});

test('README lists every secret the plan reads', () => {
  const readme = read('README.md');
  assert.match(readme, /## Turn On Signing/);
  const { MAC_NOTARIZE_API, MAC_NOTARIZE_APPLE_ID, WIN_AZURE } = require('../scripts/signing-plan.cjs');
  for (const name of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD',
    ...MAC_NOTARIZE_API, ...MAC_NOTARIZE_APPLE_ID, ...WIN_AZURE]) {
    assert.ok(readme.includes(`\`${name}\``), `README names ${name}`);
  }
});

test('Repository enforces LF line endings so Windows builds match macOS and Linux', () => {
  const attrs = read('.gitattributes');
  assert.match(attrs, /^\* text=auto eol=lf$/m);
  // HTML parser normalizes CRLF to LF before CSP inline-script hashing; prove
  // the test reader also normalizes CRLF so Windows checkouts never false-fail.
  const scripts = [...rendererHtml.replace(/\n/g, '\r\n').replace(/\r\n/g, '\n').matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const hash = crypto.createHash('sha256').update(scripts[0][1]).digest('base64');
  assert.ok(rendererHtml.includes(`script-src 'sha256-${hash}'`));
});
