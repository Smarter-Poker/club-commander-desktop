'use strict';

/**
 * Club Commander Desktop: the security policy, as pure functions.
 *
 * Nothing in this file imports Electron, so every decision the app makes about
 * where a window may go, what it may open and which browser permissions it may
 * hold is unit-tested by `npm test` without a display (tests/policy.test.js).
 * main.js only wires these answers into Electron's hooks.
 *
 * Hosts are matched EXACTLY. The previous wrapper allowed anything whose URL
 * or hostname merely CONTAINED "smarter.poker", "vercel.app" or "supabase.co",
 * so smarter.poker.evil.example, evil-smarter.poker.example and every
 * *.vercel.app or *.supabase.co project on the internet could be navigated to
 * inside a window that holds a staff session.
 */

const COMMANDER_START_URL = 'https://smarter.poker/commander/login';
const COMMANDER_PRINT_STATION_URL = 'https://commander.smarter.poker/commander/print-station';
const COMMANDER_DOCS_URL = 'https://smarter.poker/commander/docs';
const HELP_CENTER_URL = 'https://smarter.poker/hub/help';
const SUPPORT_EMAIL_URL = 'mailto:support@smarter.poker';

// The Commander app itself. The hub serves /commander/* at smarter.poker and
// the same code runs at commander.smarter.poker; the sign-in bridge
// (Commander PR #163) hops between the two, so both stay inside the app.
const APP_HOSTS = Object.freeze([
  'smarter.poker',
  'www.smarter.poker',
  'commander.smarter.poker',
]);

// Sign-in hops that must also stay inside the app window: the platform's one
// Supabase project and the two OAuth providers the hub and Commander login
// pages offer (Google, Facebook). Opening any of these in the external
// browser would sign the BROWSER in, not the app.
const AUTH_HOSTS = Object.freeze([
  'kuklfnapbkmacvwxktbh.supabase.co',
  'accounts.google.com',
  'www.facebook.com',
  'm.facebook.com',
  'web.facebook.com',
  'facebook.com',
]);

// Schemes the operating system may be asked to open for a link that leaves
// the app. Everything else (file:, javascript:, data:, custom handlers ...)
// is refused outright.
const EXTERNAL_SCHEMES = Object.freeze(['https:', 'http:', 'mailto:', 'tel:']);

// Browser permissions Commander actually uses, and nothing more:
//  - media: camera only, for the ID / barcode scanners (members, cashier,
//    check-in). Microphone is never granted.
//  - notifications: floor calls, waitlist and tournament alerts.
//  - fullscreen: TV displays and tournament clocks.
//  - clipboard-sanitized-write: Copy buttons (links, codes, tablet URLs).
//  - screen-wake-lock: table tablets, print station and display screens keep
//    the screen on.
const GRANTED_PERMISSIONS = Object.freeze([
  'media',
  'notifications',
  'fullscreen',
  'clipboard-sanitized-write',
  'screen-wake-lock',
]);

function parse(url) {
  if (typeof url !== 'string' || url.length === 0) return null;
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isTrustedHttps(parsed, hosts) {
  return (
    parsed !== null &&
    parsed.protocol === 'https:' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.port === '' &&
    hosts.includes(parsed.hostname)
  );
}

function isAppUrl(url) {
  return isTrustedHttps(parse(url), APP_HOSTS);
}

function isAuthUrl(url) {
  return isTrustedHttps(parse(url), AUTH_HOSTS);
}

/**
 * Where a URL may be shown.
 *  'app'      - inside the app window (Commander and hub pages)
 *  'auth'     - inside the app window (a sign-in hop)
 *  'external' - handed to the operating system's default handler
 *  'block'    - refused
 */
function classifyUrl(url) {
  const parsed = parse(url);
  if (parsed === null) return 'block';
  if (isTrustedHttps(parsed, APP_HOSTS)) return 'app';
  if (isTrustedHttps(parsed, AUTH_HOSTS)) return 'auth';
  if (!EXTERNAL_SCHEMES.includes(parsed.protocol)) return 'block';
  if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname === '') return 'block';
  return 'external';
}

/**
 * A top-level navigation or server redirect in an app window.
 * Returns { allow: boolean, openExternally: boolean }.
 */
function decideNavigation(url) {
  const kind = classifyUrl(url);
  if (kind === 'app' || kind === 'auth') return { allow: true, openExternally: false };
  if (kind === 'external') return { allow: false, openExternally: true };
  return { allow: false, openExternally: false };
}

/**
 * window.open() and target="_blank" from a page.
 *  - about:blank is how Commander prints receipts, staff cards and colour-up
 *    sheets (it writes the document and calls print()), so it opens as an
 *    in-app child window with the same locked-down preferences.
 *  - Commander pages (TV displays, tournament clocks) open as in-app windows
 *    so they keep the staff session and can be dragged to a second screen.
 *  - Anything else goes to the default browser, or nowhere.
 * Returns { action: 'allow' | 'deny', openExternally: boolean }.
 */
function decideWindowOpen(url) {
  if (url === 'about:blank' || url === '') return { action: 'allow', openExternally: false };
  const kind = classifyUrl(url);
  if (kind === 'app' || kind === 'auth') return { action: 'allow', openExternally: false };
  if (kind === 'external') return { action: 'deny', openExternally: true };
  return { action: 'deny', openExternally: false };
}

/**
 * setPermissionRequestHandler: deny by default.
 * details is Electron's PermissionRequest details ({ requestingUrl,
 * mediaTypes, ... }); requestingUrl is the frame asking.
 */
function decidePermissionRequest(permission, details) {
  const requestingUrl = details && typeof details.requestingUrl === 'string' ? details.requestingUrl : '';
  if (!isAppUrl(requestingUrl)) return false;
  if (!GRANTED_PERMISSIONS.includes(permission)) return false;
  if (permission === 'media') {
    const mediaTypes = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    return mediaTypes.length > 0 && mediaTypes.every((type) => type === 'video');
  }
  return true;
}

/**
 * setPermissionCheckHandler: the synchronous "is it already granted?" query.
 * Same rule as a request; for media the check names one mediaType.
 */
function decidePermissionCheck(permission, requestingOrigin, details) {
  const origin = typeof requestingOrigin === 'string' && requestingOrigin !== ''
    ? requestingOrigin
    : details && typeof details.requestingUrl === 'string' ? details.requestingUrl : '';
  if (!isAppUrl(origin)) return false;
  if (!GRANTED_PERMISSIONS.includes(permission)) return false;
  if (permission === 'media') {
    return Boolean(details) && details.mediaType === 'video';
  }
  return true;
}

/**
 * The user agent without the embedded-browser tokens Electron adds
 * ("Electron/x.y.z" and the app's own "club-commander/x.y.z"). Google refuses
 * OAuth sign-in from a user agent that names an embedded framework
 * ("disallowed_useragent"), which would strand Google sign-in. The page can
 * still tell it is the desktop app through window.clubCommanderDesktop.
 */
function sanitizeUserAgent(userAgent) {
  if (typeof userAgent !== 'string') return '';
  return userAgent
    .replace(/\s+Electron\/\S+/gi, '')
    .replace(/\s+club-commander\/\S+/gi, '')
    .replace(/\s+Club Commander\/\S+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * The URL the offline page's Retry button should reload: the page that failed
 * when it was a Commander page, otherwise the start page.
 */
function retryTarget(failedUrl) {
  return isAppUrl(failedUrl) ? failedUrl : COMMANDER_START_URL;
}

/**
 * Only packaged macOS and Windows desktop builds may configure OS login items.
 * Unpackaged development runs, unit tests, Electron smoke runs, and CI never
 * mutate host login-item settings.
 */
function shouldConfigureLoginItem(context) {
  if (!context || context.isPackaged !== true) return false;
  if (context.platform !== 'darwin' && context.platform !== 'win32') return false;
  const env = context.env && typeof context.env === 'object' ? context.env : {};
  if (
    env.CI === 'true' ||
    env.CI === '1' ||
    env.GITHUB_ACTIONS === 'true' ||
    env.SMOKE_EXPECT_APP === '1' ||
    env.SMOKE_EXPECT_OFFLINE === '1' ||
    env.CLUB_COMMANDER_DISABLE_AUTOSTART === '1'
  ) {
    return false;
  }
  return true;
}

const LAUNCH_HIDDEN_ARG = '--launch-hidden';

function buildLoginItemSettings(enabled, platform) {
  const on = Boolean(enabled);
  const settings = {
    openAtLogin: on,
    openAsHidden: on,
  };
  if (platform === 'win32') {
    settings.args = on ? [LAUNCH_HIDDEN_ARG] : [];
  }
  return settings;
}

/**
 * Decide whether the desktop app should start hidden to tray/menu bar because
 * it was auto-launched at OS login.
 *  - Windows: relies on `--launch-hidden` passed via `buildLoginItemSettings(..., 'win32')`
 *    (or `wasOpenedAsHidden` if provided).
 *  - macOS 13+ / Electron 45: SMAppService often leaves `wasOpenedAsHidden` false,
 *    so check `wasOpenedAsHidden || wasOpenedAtLogin || argv.includes('--launch-hidden')`.
 *  - Linux / other platforms: always returns `false`.
 */
function shouldStartHiddenAtLogin(context) {
  if (!context || typeof context !== 'object') return false;
  const platform = context.platform;
  if (platform !== 'darwin' && platform !== 'win32') return false;
  const argv = Array.isArray(context.argv) ? context.argv : [];
  if (argv.includes(LAUNCH_HIDDEN_ARG)) return true;
  const settings = context.loginItemSettings && typeof context.loginItemSettings === 'object'
    ? context.loginItemSettings
    : {};
  if (platform === 'darwin') {
    return Boolean(settings.wasOpenedAsHidden || settings.wasOpenedAtLogin);
  }
  return Boolean(settings.wasOpenedAsHidden);
}

module.exports = {
  COMMANDER_START_URL,
  COMMANDER_PRINT_STATION_URL,
  COMMANDER_DOCS_URL,
  HELP_CENTER_URL,
  SUPPORT_EMAIL_URL,
  APP_HOSTS,
  AUTH_HOSTS,
  GRANTED_PERMISSIONS,
  LAUNCH_HIDDEN_ARG,
  isAppUrl,
  isAuthUrl,
  classifyUrl,
  decideNavigation,
  decideWindowOpen,
  decidePermissionRequest,
  decidePermissionCheck,
  sanitizeUserAgent,
  retryTarget,
  shouldConfigureLoginItem,
  buildLoginItemSettings,
  shouldStartHiddenAtLogin,
};
