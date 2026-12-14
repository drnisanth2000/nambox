# NamBox for Mac

An unsigned Electron app that opens the NamBox web client in its own window
(design §8, ticket D1). The local helper (PDF filing, Keychain, pairing) comes
in D2–D6.

## Install (owner)

1. Download the `NamBox-mac-arm64-dmg` artifact from the latest
   "mac disk image" run in GitHub Actions, and open the `.dmg`.
2. Drag NamBox to Applications.
3. The app is unsigned, so the first time: right-click NamBox → **Open** →
   **Open**.
4. Tell it the NamBox address: create
   `~/Library/Application Support/NamBox/nambox.json` containing
   `{ "address": "https://[YOUR NAMBOX ADDRESS]" }`, then reopen the app.
   Until then it shows a page with these steps.

## What the window allows

- NamBox pages and Cloudflare's login page open in the app.
- Any other web link opens in your normal browser.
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
