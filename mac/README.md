# NamBox for Mac

An Electron app, ad-hoc signed (free, no Apple Developer account), that opens the NamBox web client in its own window
(design §8, ticket D1). The local helper (PDF filing, Keychain, pairing) comes
in D2–D6.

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

## What the window allows

- NamBox pages and Cloudflare's login page open in the app.
- Outside web links followed from NamBox pages, and NamBox pages that redirect
  to an outside site, open in your normal browser.
- While you are logging in, the login's own https pages (for example a Google
  sign-in) stay in the app, so the login can finish and return to NamBox.
- Files, scripts and other kinds of link are blocked. The page has no access
  to the Mac beyond what a browser tab has.

## Develop

```sh
cd mac
npm ci
npm test                                  # pure checks, no Electron needed
NAMBOX_URL=http://localhost:5173 npm start  # run against a local web client
npm run dist                              # build the .dmg (on a Mac)
```
