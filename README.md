# Club Commander Desktop

The desktop app for Club Commander (Windows, macOS, Linux). It is a locked-down
Electron window around https://smarter.poker/commander/login: the web app does
the work, this repo decides where the window may go and what it may do.

## What the wrapper enforces

All of it lives in `src/policy.js` (pure functions, unit-tested) and is wired
into Electron by `main.js`.

- Navigation: Commander and hub pages (`smarter.poker`, `www.smarter.poker`,
  `commander.smarter.poker`) and the sign-in hops (the platform Supabase
  project, Google, Facebook) stay in the app window, matched by exact
  hostname. Other web links open in the default browser. `file:`,
  `javascript:`, `data:` and custom schemes are refused.
- Sign-in: Commander's hub bridge (`/commander/login` to
  `smarter.poker/commander/login?bridge=1` and back) runs inside the window,
  in the default persistent session, so staff stay signed in across restarts.
- New windows: receipt printing (`about:blank`) and Commander displays open as
  in-app windows with the same locked preferences and no preload.
- Permissions: deny by default. Commander pages may use the camera (video
  only, for ID and barcode scanning), notifications, full screen, clipboard
  write and screen wake lock.
- Every window: `sandbox`, `contextIsolation`, no Node integration,
  `webSecurity`, no `<webview>`. The preload exposes read-only facts as
  `window.clubCommanderDesktop` (`isDesktopApp`, `platform`, `appVersion`).
- Offline: if the site cannot load, `renderer/index.html` shows a Retry
  button and retries by itself when the connection returns.
- Packaging: Electron fuses turn off run-as-Node, `NODE_OPTIONS` and
  `--inspect`, and load the app only from its asar.

## Commands

    npm ci
    npm test                 # unit + static checks, no display needed
    npm start                # run against production
    xvfb-run -a npx electron --no-sandbox tests/smoke/run-app.js   # real-Electron smoke

## Releasing

1. Bump `version` in `package.json` (and the lockfile: `npm install --package-lock-only`).
2. Merge to `main`, then push the tag `v<version>`.
3. `.github/workflows/build-release.yml` refuses a tag that does not match
   `package.json`, runs the tests, builds macOS (x64 + arm64), Windows (x64 +
   ia32 installer, portable) and Linux (AppImage, deb), and publishes ONE
   release with every installer plus the `latest*.yml` and `.blockmap` files
   the auto-updater reads.

The builds are not code-signed. Unsigned macOS builds cannot auto-update
(Squirrel.Mac requires a signature) and show a Gatekeeper warning on first
launch; Windows SmartScreen warns on first launch.
