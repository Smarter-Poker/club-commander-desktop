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

Signing is automatic: each platform is signed exactly when its certificate
secret exists, and every release job summary states `Signed: yes` or
`Signed: no` per platform (macOS also states `Notarized`). With no secrets the
builds are unsigned, as 1.1.0 is: unsigned macOS builds cannot auto-update
(Squirrel.Mac requires a signature) and show a Gatekeeper warning on first
launch; Windows SmartScreen warns on first launch.

## Turn On Signing

Buying the certificates is the only manual step. Then add these repository
secrets (Settings, Secrets and variables, Actions). Nothing in the repo
changes; the next tagged release is signed.

macOS (Developer ID Application certificate, Apple Developer Program):

| Secret | Value |
|---|---|
| `CSC_LINK` | the Developer ID Application `.p12`, base64 (`base64 -i cert.p12`) |
| `CSC_KEY_PASSWORD` | the `.p12` export password |
| `APPLE_API_KEY` | full text of the App Store Connect API key `AuthKey_XXXX.p8` |
| `APPLE_API_KEY_ID` | that key's ID |
| `APPLE_API_ISSUER` | the issuer ID from App Store Connect, Users and Access, Integrations |

Instead of the API key (the API key wins when both are set): `APPLE_ID`,
`APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. With `CSC_LINK` but no Apple
credentials the app is signed but not notarized.

Windows (Authenticode code-signing certificate as a `.pfx`):

| Secret | Value |
|---|---|
| `WIN_CSC_LINK` | the `.pfx`, base64 |
| `WIN_CSC_KEY_PASSWORD` | the `.pfx` password |

Alternative, Azure Trusted Signing (used only when `WIN_CSC_LINK` is not
set): `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` (an app
registration with the Trusted Signing Certificate Profile Signer role),
`AZURE_SIGNING_ENDPOINT` (for example `https://eus.codesigning.azure.net`),
`AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` and
`AZURE_SIGNING_PUBLISHER_NAME` (exactly the certificate subject CN).

A partial set (for example an API key without its issuer) fails the build
with the missing secret names rather than shipping a half-signed release.

What turning signing on changes, per signed platform:

- The build runs with an overlay of `electron-builder.yml`
  (`scripts/signing-plan.cjs`) that adds `forceCodeSigning`, so a signing
  failure fails the build, and the `enableEmbeddedAsarIntegrityValidation`
  fuse. macOS adds `mac.notarize` (when Apple credentials are complete) and
  `dmg.sign`; the hardened runtime and `build/entitlements.mac.plist`
  (camera, network client) are always on.
- macOS: the workflow notarizes and staples each DMG (electron-builder already
  notarizes and staples the app and its update zip), re-hashes the DMG into
  `latest-mac.yml`, then verifies with `codesign --verify --deep --strict`,
  `spctl -a -t exec -vv` and `xcrun stapler validate` on every app, DMG and
  update zip.
- Windows: `signtool verify /pa` on every executable. The publisher name is
  read from the certificate and written into the installed app's
  `app-update.yml`, so every signed copy refuses an update not signed by the
  same publisher. Unsigned builds carry no publisher name, which is what lets
  unsigned 1.1.0 copies update to the first signed release. Keep the same
  certificate subject when renewing, or installed copies will refuse updates.
