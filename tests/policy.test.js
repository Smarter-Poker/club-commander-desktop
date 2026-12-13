'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../src/policy');

test('Commander and hub pages stay in the app window', () => {
  for (const url of [
    'https://smarter.poker/commander/login',
    'https://smarter.poker/commander/login?bridge=1',
    'https://commander.smarter.poker/commander/login',
    'https://commander.smarter.poker/commander/dashboard?card=reports',
    'https://www.smarter.poker/commander/login',
    'https://smarter.poker/hub/help',
  ]) {
    assert.equal(policy.classifyUrl(url), 'app', url);
    assert.deepEqual(policy.decideNavigation(url), { allow: true, openExternally: false }, url);
  }
});

test('Sign-in hops stay in the app window and never open the external browser', () => {
  for (const url of [
    'https://kuklfnapbkmacvwxktbh.supabase.co/auth/v1/authorize?provider=google',
    'https://kuklfnapbkmacvwxktbh.supabase.co/auth/v1/callback?code=x',
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=x',
    'https://www.facebook.com/v18.0/dialog/oauth?client_id=x',
    'https://m.facebook.com/login.php',
  ]) {
    assert.equal(policy.classifyUrl(url), 'auth', url);
    assert.deepEqual(policy.decideNavigation(url), { allow: true, openExternally: false }, url);
  }
});

test('Look-alike hosts are not trusted (the old substring checks were spoofable)', () => {
  for (const url of [
    'https://smarter.poker.evil.example/commander/login',
    'https://evil-smarter.poker.example/',
    'https://notsmarter.poker/',
    'https://evilsmarter.poker/',
    'https://smarter-poker-commander.vercel.app/commander/login',
    'https://anything.vercel.app/',
    'https://attacker.supabase.co/auth/v1/authorize',
    'https://evil.example/?next=smarter.poker',
    'https://evil.example/smarter.poker',
    'https://accounts.google.com.evil.example/',
  ]) {
    const kind = policy.classifyUrl(url);
    assert.notEqual(kind, 'app', url);
    assert.notEqual(kind, 'auth', url);
    assert.equal(policy.decideNavigation(url).allow, false, url);
  }
});

test('Credentials, ports and plain HTTP never count as Commander', () => {
  for (const url of [
    'https://user:pass@smarter.poker/commander/login',
    'https://smarter.poker:8443/commander/login',
    'http://smarter.poker/commander/login',
    'http://commander.smarter.poker/',
  ]) {
    assert.equal(policy.isAppUrl(url), false, url);
    assert.equal(policy.decideNavigation(url).allow, false, url);
  }
});

test('Other web links leave the app for the default browser', () => {
  for (const url of ['https://example.com/', 'https://github.com/Smarter-Poker', 'mailto:support@smarter.poker', 'tel:+15555550100']) {
    assert.equal(policy.classifyUrl(url), 'external', url);
    assert.deepEqual(policy.decideNavigation(url), { allow: false, openExternally: true }, url);
  }
});

test('Dangerous schemes are refused outright, never handed to the OS', () => {
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'smb://host/share',
    'ms-msdt:/id',
    'vbscript:msgbox',
    'about:blank',
    '',
    'not a url',
    null,
    undefined,
  ]) {
    assert.equal(policy.classifyUrl(url), 'block', String(url));
    assert.deepEqual(policy.decideNavigation(url), { allow: false, openExternally: false }, String(url));
  }
});

test('window.open: receipt printing and Commander displays open in-app, others do not', () => {
  assert.deepEqual(policy.decideWindowOpen('about:blank'), { action: 'allow', openExternally: false });
  assert.deepEqual(policy.decideWindowOpen(''), { action: 'allow', openExternally: false });
  assert.deepEqual(
    policy.decideWindowOpen('https://smarter.poker/commander/displays/tables'),
    { action: 'allow', openExternally: false }
  );
  assert.deepEqual(
    policy.decideWindowOpen('https://commander.smarter.poker/commander/tournaments/1/clock-display'),
    { action: 'allow', openExternally: false }
  );
  assert.deepEqual(policy.decideWindowOpen('https://example.com/'), { action: 'deny', openExternally: true });
  assert.deepEqual(policy.decideWindowOpen('https://smarter.poker.evil.example/'), { action: 'deny', openExternally: true });
  assert.deepEqual(policy.decideWindowOpen('file:///C:/Windows/System32/calc.exe'), { action: 'deny', openExternally: false });
  assert.deepEqual(policy.decideWindowOpen('javascript:alert(1)'), { action: 'deny', openExternally: false });
});

const fromCommander = (extra) => Object.assign({ requestingUrl: 'https://commander.smarter.poker/commander/members' }, extra);

test('Permissions: deny by default', () => {
  for (const permission of [
    'geolocation', 'midi', 'midiSysex', 'pointerLock', 'keyboardLock', 'openExternal',
    'clipboard-read', 'display-capture', 'idle-detection', 'window-management', 'fileSystem',
    'mediaKeySystem', 'speaker-selection', 'storage-access', 'top-level-storage-access', 'unknown',
  ]) {
    assert.equal(policy.decidePermissionRequest(permission, fromCommander()), false, permission);
    assert.equal(policy.decidePermissionCheck(permission, 'https://commander.smarter.poker', {}), false, permission);
  }
});

test('Permissions: what Commander needs is granted to Commander pages only', () => {
  for (const permission of ['notifications', 'fullscreen', 'clipboard-sanitized-write', 'screen-wake-lock']) {
    assert.equal(policy.decidePermissionRequest(permission, fromCommander()), true, permission);
    assert.equal(policy.decidePermissionRequest(permission, { requestingUrl: 'https://smarter.poker/commander/floor' }), true, permission);
    assert.equal(policy.decidePermissionCheck(permission, 'https://smarter.poker', {}), true, permission);
    assert.equal(policy.decidePermissionRequest(permission, { requestingUrl: 'https://example.com/' }), false, permission);
    assert.equal(policy.decidePermissionRequest(permission, { requestingUrl: 'https://smarter.poker.evil.example/' }), false, permission);
    assert.equal(policy.decidePermissionRequest(permission, { requestingUrl: 'https://accounts.google.com/' }), false, permission);
    assert.equal(policy.decidePermissionRequest(permission, { requestingUrl: 'file:///index.html' }), false, permission);
    assert.equal(policy.decidePermissionRequest(permission, {}), false, permission);
    assert.equal(policy.decidePermissionRequest(permission, undefined), false, permission);
    assert.equal(policy.decidePermissionCheck(permission, 'https://example.com', {}), false, permission);
  }
});

test('Permissions: camera for the ID and barcode scanners, never the microphone', () => {
  assert.equal(policy.decidePermissionRequest('media', fromCommander({ mediaTypes: ['video'] })), true);
  assert.equal(policy.decidePermissionRequest('media', fromCommander({ mediaTypes: ['audio'] })), false);
  assert.equal(policy.decidePermissionRequest('media', fromCommander({ mediaTypes: ['video', 'audio'] })), false);
  assert.equal(policy.decidePermissionRequest('media', fromCommander({ mediaTypes: [] })), false);
  assert.equal(policy.decidePermissionRequest('media', fromCommander()), false);
  assert.equal(policy.decidePermissionRequest('media', { requestingUrl: 'https://example.com/', mediaTypes: ['video'] }), false);
  assert.equal(policy.decidePermissionCheck('media', 'https://commander.smarter.poker', { mediaType: 'video' }), true);
  assert.equal(policy.decidePermissionCheck('media', 'https://commander.smarter.poker', { mediaType: 'audio' }), false);
  assert.equal(policy.decidePermissionCheck('media', 'https://commander.smarter.poker', {}), false);
  assert.equal(policy.decidePermissionCheck('media', 'https://example.com', { mediaType: 'video' }), false);
});

test('The user agent drops embedded-browser tokens so Google sign-in is not refused', () => {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) club-commander/1.1.0 Chrome/142.0.7444.0 Electron/45.5.0 Safari/537.36';
  const clean = policy.sanitizeUserAgent(ua);
  assert.equal(clean, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.7444.0 Safari/537.36');
  assert.doesNotMatch(clean, /Electron/i);
  assert.doesNotMatch(clean, /club-commander/i);
  assert.equal(policy.sanitizeUserAgent(undefined), '');
});

test('Retry reloads the failed Commander page, or the start page for anything else', () => {
  assert.equal(policy.retryTarget('https://commander.smarter.poker/commander/cashier'), 'https://commander.smarter.poker/commander/cashier');
  assert.equal(policy.retryTarget('https://evil.example/'), policy.COMMANDER_START_URL);
  assert.equal(policy.retryTarget('file:///x'), policy.COMMANDER_START_URL);
  assert.equal(policy.retryTarget(undefined), policy.COMMANDER_START_URL);
});

test('Menu destinations are live pages, not the dead docs/support hosts', () => {
  assert.equal(policy.COMMANDER_START_URL, 'https://smarter.poker/commander/login');
  assert.equal(policy.isAppUrl(policy.COMMANDER_DOCS_URL), true);
  assert.equal(policy.isAppUrl(policy.HELP_CENTER_URL), true);
  assert.equal(policy.classifyUrl(policy.SUPPORT_EMAIL_URL), 'external');
  for (const url of [policy.COMMANDER_DOCS_URL, policy.HELP_CENTER_URL, policy.SUPPORT_EMAIL_URL]) {
    assert.doesNotMatch(url, /docs\.smarter\.poker|support\.smarter\.poker/);
  }
});

test('The allowlists are frozen', () => {
  assert.equal(Object.isFrozen(policy.APP_HOSTS), true);
  assert.equal(Object.isFrozen(policy.AUTH_HOSTS), true);
  assert.equal(Object.isFrozen(policy.GRANTED_PERMISSIONS), true);
});

test('Auto-start login item settings are enabled only for packaged macOS/Windows outside CI and smoke runs', () => {
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'darwin', env: {} }), true);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'win32', env: {} }), true);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'linux', env: {} }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: false, platform: 'darwin', env: {} }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: false, platform: 'win32', env: {} }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'darwin', env: { CI: 'true' } }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'darwin', env: { GITHUB_ACTIONS: 'true' } }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'darwin', env: { SMOKE_EXPECT_APP: '1' } }), false);
  assert.equal(policy.shouldConfigureLoginItem({ isPackaged: true, platform: 'darwin', env: { CLUB_COMMANDER_DISABLE_AUTOSTART: '1' } }), false);

  assert.deepEqual(policy.buildLoginItemSettings(true), { openAtLogin: true, openAsHidden: true });
  assert.deepEqual(policy.buildLoginItemSettings(false), { openAtLogin: false, openAsHidden: false });
  assert.deepEqual(policy.buildLoginItemSettings(true, 'darwin'), { openAtLogin: true, openAsHidden: true });
  assert.deepEqual(policy.buildLoginItemSettings(true, 'win32'), {
    openAtLogin: true,
    openAsHidden: true,
    args: ['--launch-hidden'],
  });
  assert.deepEqual(policy.buildLoginItemSettings(false, 'win32'), {
    openAtLogin: false,
    openAsHidden: false,
    args: [],
  });

  // Hidden login launch detection across Windows, macOS 13+ / Electron 45, and Linux
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'win32',
      loginItemSettings: { wasOpenedAsHidden: false, wasOpenedAtLogin: false },
      argv: ['Club Commander.exe', '--launch-hidden'],
    }),
    true
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'win32',
      loginItemSettings: { wasOpenedAsHidden: false, wasOpenedAtLogin: false },
      argv: ['Club Commander.exe'],
    }),
    false
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'darwin',
      loginItemSettings: { wasOpenedAsHidden: false, wasOpenedAtLogin: true },
      argv: ['Club Commander'],
    }),
    true
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'darwin',
      loginItemSettings: { wasOpenedAsHidden: true, wasOpenedAtLogin: false },
      argv: ['Club Commander'],
    }),
    true
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'darwin',
      loginItemSettings: { wasOpenedAsHidden: false, wasOpenedAtLogin: false },
      argv: ['Club Commander', '--launch-hidden'],
    }),
    true
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'darwin',
      loginItemSettings: { wasOpenedAsHidden: false, wasOpenedAtLogin: false },
      argv: ['Club Commander'],
    }),
    false
  );
  assert.equal(
    policy.shouldStartHiddenAtLogin({
      platform: 'linux',
      loginItemSettings: { wasOpenedAsHidden: true, wasOpenedAtLogin: true },
      argv: ['club-commander', '--launch-hidden'],
    }),
    false
  );
});
