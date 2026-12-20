# NamBox for Mac

An Electron app, ad-hoc signed (free, no Apple Developer account), that opens
the NamBox web client in its own sandboxed window and runs the local Mac helper
runtime (design §7–§8, tickets D1–D6).

## Install (owner)

1. Download the `NamBox-mac-arm64-dmg` artifact from the latest
   "mac disk image" run in GitHub Actions, and open the `.dmg`.
2. Drag NamBox to Applications.
3. The first time, macOS says it can't check the app. Press **Done**, then
   open System Settings → Privacy & Security and press **Open Anyway** next to
   NamBox. A copy built before the ad-hoc signature may say "damaged"
   instead: run `xattr -cr /Applications/NamBox.app` in Terminal once.
4. Tell it the NamBox address: create
   `~/Library/Application Support/NamBox/nambox.json` containing
   `{ "address": "https://[YOUR NAMBOX ADDRESS]" }`, then reopen the app.
   Until then it shows a page with these steps.
5. **Pair this Mac:** in NamBox **Settings → Paired devices**, click
   **Generate pairing code** (or call `POST /api/v1/devices/pair-code` from your
   authenticated session). Then open **NamBox → Pair This Mac…** from the menu
   bar, enter the one-time code (plus your Cloudflare Access Service Token ID &
   Secret if configured), and click **Pair this Mac**. Credentials are stored in
   macOS Keychain bound to your NamBox server origin (never sent to a different
   origin or over redirects).

## Local helper capabilities

- **PDF filing (`pdf.file`):** downloads approved non-password PDFs from
  `GET /api/v1/helper/jobs/:id/attachment` (streaming 25 MiB cap), verifies
  SHA-256 before and after writing to disk, and never overwrites existing files.
  *(Password-protected PDF unlock via `createQpdfUnlocker` is implemented in
  `mac/src/helper/attachment.js`; Electron does not claim `password_protected`
  jobs until `resolveAfterUnlock` is wired.)*
- **Folder clean-up (`file.cleanup`):** removes only files previously filed by
  NamBox (verified by server-side `pdf.file` receipt + SHA-256).
- **Filing root (`NAMBOX_FILING_ROOT`):** defaults to `~/Documents/NamBox`.
  Paths inside `Downloads` or `Desktop` (including symlinks) are refused.
- **Cloudflare Access header injection (`mac/src/cfHeaders.js`):** injects the
  Keychain-stored Cloudflare Access Service Token on same-origin `mainWindow`
  requests only (never cross-origin), enabling Email + Password + 6-digit TOTP
  sign-in without a nested Cloudflare browser popup.
- **Native filing-folder picker (`mac/src/folderPicker.js`):** handles
  `nambox:pick-filing-folder` IPC for the `mainWindow` top frame only, refusing
  `Downloads`, `Desktop`, and symlink bypasses.
- **Agent hand-off & Downloads counter (`mac/src/helper/handoff.js`,
  `downloadsCounter.js`):** local modules ready for Agent hand-off wiring.

## What the window allows

- NamBox pages and Cloudflare's login page open in the app.
- Outside web links followed from NamBox pages, and NamBox pages that redirect
  to an outside site, open in your normal browser.
- While the window shows a page that is not NamBox (during login, for
  example a Google sign-in), every https link on that page stays in the app,
  including links unrelated to the login, so the login can finish and return
  to NamBox. Plain http links from such a page still open in the browser.
- Files, scripts and other kinds of link are blocked. The main web window runs
  sandboxed with no Node.js access and a narrow preload
  (`mac/src/main-preload.cjs`) exposing only `namboxDesktop.isDesktop` and
  `namboxDesktop.pickFilingFolder`; the local **Pair This Mac…** modal runs in
  a separate locked-down window with `script-src 'self'` CSP and strict IPC
  sender verification.

## Develop

```sh
cd mac
npm ci
npm test                                  # pure checks, no Electron needed
NAMBOX_URL=http://localhost:5173 npm start  # run against a local web client
npm run dist                              # build the .dmg (on a Mac)
```
