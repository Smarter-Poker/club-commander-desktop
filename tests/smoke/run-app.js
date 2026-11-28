'use strict';

// Real-Electron smoke run (needs a display; CI uses xvfb-run). It starts the
// actual main.js, waits, then reports what the live app did: the window's
// effective webPreferences, which page it is showing, and how the guards
// answer real navigation and permission attempts.
//   xvfb-run -a npx electron tests/smoke/run-app.js
const { app, BrowserWindow, session } = require('electron');
const path = require('path');

require(path.join(__dirname, '..', '..', 'main.js'));

const WAIT_MS = Number(process.env.SMOKE_WAIT_MS || 12000);

app.whenReady().then(() => {
  setTimeout(async () => {
    const report = { ok: true, problems: [] };
    const fail = (msg) => { report.ok = false; report.problems.push(msg); };
    try {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) throw new Error('no window');
      const wc = win.webContents;
      const prefs = wc.getLastWebPreferences();
      report.webPreferences = {
        sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation,
        nodeIntegration: prefs.nodeIntegration, webSecurity: prefs.webSecurity, webviewTag: prefs.webviewTag,
      };
      if (prefs.sandbox !== true || prefs.contextIsolation !== true || prefs.nodeIntegration !== false || prefs.webSecurity !== true) fail('webPreferences not locked');
      report.url = wc.getURL();
      report.page = await wc.executeJavaScript(`({
        offlineVisible: !!document.getElementById('offline') && !document.getElementById('offline').hidden,
        splashVisible: !!document.getElementById('splash') && !document.getElementById('splash').hidden,
        title: (document.querySelector('#offline h1') || {}).textContent || document.title,
        reason: (document.getElementById('offline-reason') || {}).textContent || '',
        retryLabel: (document.getElementById('retry') || {}).textContent || '',
        desktop: window.clubCommanderDesktop || null,
        hasRequire: typeof require !== 'undefined',
        hasProcess: typeof process !== 'undefined',
        ua: navigator.userAgent,
      })`);
      if (report.page.hasRequire || report.page.hasProcess) fail('Node globals visible to the page');
      if (/Electron\//.test(report.page.ua)) fail('user agent still names Electron');
      const fromFile = report.url.startsWith('file:');
      if (process.env.SMOKE_EXPECT_OFFLINE === '1' && !(fromFile && report.page.offlineVisible)) fail('offline page not shown');
      if (process.env.SMOKE_EXPECT_APP === '1') {
        // Signed out, Commander's login bridges through the hub; wherever it
        // lands must still be inside this window on a Commander host.
        const host = fromFile ? '' : new URL(report.url).hostname;
        if (!['smarter.poker', 'www.smarter.poker', 'commander.smarter.poker'].includes(host)) fail('app window left Commander: ' + report.url);
      }

      // A page-initiated navigation to a look-alike host must be refused.
      const before = wc.getURL();
      await wc.executeJavaScript(`window.location.href = 'file:///etc/passwd'; 1`).catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
      report.afterFileNavigation = wc.getURL();
      if (report.afterFileNavigation.includes('/etc/passwd')) fail('file:// navigation was allowed');

      // A popup to an unknown scheme is refused; about:blank (receipt print) opens.
      const countBefore = BrowserWindow.getAllWindows().length;
      await wc.executeJavaScript(`(() => { const w = window.open('', '_blank', 'width=300,height=300'); if (w) { w.document.write('<p>Receipt</p>'); } return !!w; })()`).then((v) => { report.aboutBlankPopupOpened = v; });
      await wc.executeJavaScript(`!!window.open('javascript:alert(1)')`).then((v) => { report.javascriptPopupOpened = v; });
      await new Promise((r) => setTimeout(r, 800));
      report.windowsAfterPopups = BrowserWindow.getAllWindows().length - countBefore;
      if (report.aboutBlankPopupOpened !== true) fail('about:blank print popup was blocked');
      if (report.javascriptPopupOpened !== false) fail('javascript: popup was allowed');
      for (const w of BrowserWindow.getAllWindows()) if (w !== win) {
        const p = w.webContents.getLastWebPreferences();
        if (p.sandbox !== true || p.contextIsolation !== true || p.nodeIntegration !== false) fail('popup webPreferences not locked');
        report.popupPreload = p.preload || null;
      }
      report.before = before;
      report.sessionPersistent = session.defaultSession.isPersistent();
      if (!report.sessionPersistent) fail('default session is not persistent');
    } catch (err) {
      report.ok = false;
      report.problems.push(String(err && err.stack || err));
    }
    console.log('SMOKE_REPORT ' + JSON.stringify(report, null, 2));
    app.exit(report.ok ? 0 : 1);
  }, WAIT_MS);
});
