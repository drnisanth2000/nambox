# NamBox

**One inbox. One outbox. Nothing leaves without you.**

NamBox works beside the apps you already use. It reads only what you pick,
proposes what to do, and acts only after you approve.

## What is in this repository

First Release and **V2 Core (Wave 1, `GB1`–`GB10`)** code, tests, containers, and product records live here:

- **[`server/`](server/)** — Node 22 + TypeScript + Hono + Postgres 17 (Drizzle migrations `0000`–`0009` with `WITH (security_invoker = true)` canonical views & `record_relations` graph, RLS, hash-chained audit log, passkey + Email/Password/`scrypt`/TOTP auth, `SessionCache`, content-free SSE `EventBus`/`CommittedAuditFeed`, Gmail IMAP/SMTP sync & outbox worker + `Primary | Promotions | Bin | Spam` & `/mail/sync-status` + `/mail/labels`, unified `GDrive | Mac | Both` India FY filing engine with `drive.file`-only Drive adapter, 4-tier Smart Router + structural-only Local ML + ZDR Decision Model + 3-way blinded study + Workspace Context Cards, Patient Codebook toggle & HIPAA-18 scrubber (`server/src/ai/patient/`), History Dedup Guard / Mixed-Sender Protection / Spam Rescue Watchdog (`server/src/guards/`), Daily Workflows / Read & Digest / Open Loops / `+ New → Email` / zero-AI money, UPI, subscriptions & OTP parsers (`server/src/extractors/`), live `MyBox` LifeMap / History & editable `Outbox` canonical SQL view projections (`server/src/views/`), Quick Capture + scoped revocable `POST /api/v1/capture` for iPhone Apple Shortcut (`server/src/capture/`), Zoho 4-stage canonical `deal` tracker + isolated Python parser worker slot (`server/src/zoho/`), same-origin PWA `/manifest.webmanifest` static serving, Presidio encoder + leak check, OpenRouter AI + rules/study/budgets, helper device pairing & attachment streaming, encrypted backups, synthetic staging seed script `server/scripts/seed-staging.ts`)
- **[`web/`](web/)** — React + TypeScript + Vite web client (refactored V2-07 nav shell with `⌘K` `CommandPalette`, `MailTabsBar`, live `Last pulled`, Today, Inbox, Approvals, live `MyBox` LifeMap cards + vanish-to-History (`web/src/screens/MyBox/`), editable `Outbox` ledger with inline §11 approvals & rule management (`web/src/screens/Outbox/`), Clean-up, Rules, Settings with Google Drive filing card, Setup, `FilingPicker`, `EngineCards` + `ContextCardsPanel` + `Study` screen, 5-step `ProposalCommandCenter` & Patient Codebook toggle (`web/src/components/ProposalCenter/`), `GuardBanners` for History Dedup / Mixed-Sender / Spam Rescue (`web/src/components/GuardBanners/`), `+ New → Email` / `+ New → Capture / Note` / Read & Digest / Open Loops / UPI prompt (`web/src/components/NewModal/`), adaptive Tablet/Phone PWA manifest (`web/public/manifest.webmanifest`) & responsive polish (`web/src/styles/responsive.css`), Passkey & Email/Password/TOTP login, `SwrCache` + SSE live invalidation, dev-only Playwright 3-viewport E2E in `web/e2e/`)
- **[`mac/`](mac/README.md)** — Unsigned ad-hoc-signed Electron shell for Apple silicon plus local helper runtime (first-run pairing modal, same-origin Keychain Cloudflare Access header injection, sandboxed native folder picker IPC, PDF filing & folder clean-up, local `qpdf` unlock adapter)
- **[`presidio/`](presidio/README.md)** — Python 3.12 + spaCy + Presidio analyzer with custom Indian ID recognizers (Aadhaar, PAN, GSTIN, IFSC, phone/account patterns) and HIPAA-18 Safe Harbor recognizers
- **[`zoho-worker/`](zoho-worker/README.md)** — Isolated Python Zoho reseller parser worker slot (`V2-27`, stdin/stdout JSON v1 contract + synthetic `stub_parser.py`)
- **[`deploy/`](deploy/README.md)** — Production Arm64 Docker Compose stack (`deploy/compose.yml`), isolated Oracle VM staging stack (`deploy/compose.staging.yml`), Cloudflare Tunnel/Access + Oracle Vault runbook, and encrypted nightly backups + weekly restore checks ([`deploy/BACKUPS.md`](deploy/BACKUPS.md))
- **[`design/screens/`](design/screens/README.md)** — Every screen as a picture and as plain HTML
- **[`docs/product-notes-brief.md`](docs/product-notes-brief.md)** — Live product brief, decision register (§4), and §11 contracts
- **[`docs/product-notes-history.md`](docs/product-notes-history.md)** — Earlier discussion (rounds 1–43, frozen)
- **[`AGENTS.md`](AGENTS.md)** — Instructions for all agents and contributors
- **[`LICENSE`](LICENSE)** (AGPL-3.0) and **[`CONTRIBUTING.md`](CONTRIBUTING.md)**

## Quick local checks

On a fresh clone, install dependencies first:

```sh
npm --prefix server ci && npm --prefix web ci
python3 -m pip install -r presidio/requirements.txt
```

Then run the local checks:

```sh
npm --prefix server run typecheck && npm --prefix server test && npm --prefix server run build   # tests require a running Docker-compatible container runtime
npm --prefix web run typecheck && npm --prefix web test && npm --prefix web run build
npm --prefix web run test:e2e   # optional: requires Playwright Chromium installed
npm --prefix mac test
PYTHONPATH=presidio python3 -m unittest discover -s presidio/tests
```

All names and data shown on the screens and in tests are invented.
