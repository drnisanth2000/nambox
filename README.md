# NamBox

**One inbox. One outbox. Nothing leaves without you.**

NamBox works beside the apps you already use. It reads only what you pick,
proposes what to do, and acts only after you approve.

## What is in this repository

First Release, **V2 Core (`GB1`–`GB10`)**, and **Round-3 Architecture & QA Waves 1–5 (`R3-01`–`R3-22`)** code, tests, containers, and product records live here:

- **[`server/`](server/)** — Node 22 + TypeScript + Hono + Postgres 17 (Drizzle migrations `0000`–`0009` with `WITH (security_invoker = true)` canonical views, `INTERNAL_RECORD_KINDS`, startup `ensureRegistryFacets()`, & `record_relations` graph, RLS, hash-chained audit log, passkey + Email/Password/`scrypt`/TOTP auth, `SessionCache`, content-free SSE, Gmail IMAP/SMTP sync & outbox worker + `/mail/sync-status` + `/mail/labels`, unified `TaxonomyService`, per-workspace Send-As, Recipient Profiles (`D18`), & up to 5 OpenAI-compatible AI Provider profiles + Decision Model ZDR & fast paraphraser slots sealed via `SecretStore`, hardened per-request `LiveCodebook` + Zod structured JSON AI + async `202` batch runner + `V2-01` Patient scrubber, DKIM-verified 3-tier IP-pinned `mail.unsubscribe`, 50-cap `mail.trash_batch` + Undo, Snooze resurfacing & `X-GM-THRID` auto-unsnooze, composite 3-signal safe learning fingerprint, 4-layer DPDP/HIPAA-safe Rolling Context, canonical `calendar_event` CRUD & PHI-safe `.ics` export, AES-256-GCM staged Reply Attachments, canonical Living Stories (`story` + `record_relations`), Self-Improving pure-TS Template Parser (`parser_template`), unified `GDrive | Mac | Both` India FY filing, 4-tier Smart Router + structural-only Local ML + 3-way blinded study, History Dedup / Mixed-Sender / Spam Rescue guards, Daily Workflows / zero-AI extractors, live `MyBox` / `Outbox` / `Snoozed` / `Bulk Clean-up` canonical views, Quick Capture + scoped revocable `POST /api/v1/capture`, Zoho 4-stage `deal` tracker + isolated Python parser slot, helper device channel, encrypted backups, synthetic staging seed script `server/scripts/seed-staging.ts`)
- **[`web/`](web/)** — React + TypeScript + Vite web client (shared `transport.ts` with CF Access re-auth hard-wipe, `useApiData.ts` transient-error preservation, independently resizable 3-column adaptive shell using `LifeMap.html` design tokens & thin SVG icons, sticky nav shell with 4 compact dropdowns + live Inbox/Outbox/MyBox/Snoozed/Calendar badges, `⌘K` `CommandPalette` with Living Stories deep-linking, server-paginated Inbox with `Needs you` / `Ready to approve` / `Promotions / Updates` / `Bulk Clean-up` / `Bin` / `Spam` + inline full-body accordion + mobile bottom-sheet Action drawer, redesigned Right Action Panel with 1-click Top Prime Actions + 3-tier Unsubscribe popover + `AI | ML | Plain Code` tabs + editable Transparency Accordion + highlight-to-Codebook + `Link to existing story` banner + encrypted Reply Attachments + `Local Drive` India FY filing, dedicated `Snoozed` (`/snoozed`) & `Calendar` (`/calendar`) screens, live `MyBox` LifeMap + searchable Living Story Timeline cards, human-readable `Outbox` ledger, shared `RecordActionPanel`, Settings with multi-LLM providers, Recipient Profiles, Rolling Context Cards, Taxonomy manager & client-side TOTP SVG QR code, adaptive Tablet/Phone PWA manifest, instant `keepPreviousData` `SwrCache` + SSE, dev-only Playwright 3-viewport E2E in `web/e2e/`)
- **[`mac/`](mac/README.md)** — Unsigned ad-hoc-signed Electron shell for Apple silicon plus local helper runtime (first-run pairing modal, same-origin Keychain Cloudflare Access header injection, sandboxed native folder picker IPC, PDF filing & folder clean-up, local `qpdf` unlock adapter)
- **[`presidio/`](presidio/README.md)** — Python 3.12 + spaCy + Presidio analyzer with custom Indian ID recognizers (Aadhaar, PAN, GSTIN, IFSC, phone/account patterns) and HIPAA-18 Safe Harbor recognizers
- **[`zoho-worker/`](zoho-worker/README.md)** — Isolated Python Zoho reseller parser worker slot (`V2-27`, stdin/stdout JSON v1 contract + synthetic `stub_parser.py`)
- **[`deploy/`](deploy/README.md)** — Production Arm64 Docker Compose stack (`deploy/compose.yml`), isolated Oracle VM staging stack (`deploy/compose.staging.yml`, including `presidio_staging:3000` and persistent `nambox_staged_attachments` volume), Cloudflare Tunnel/Access + Oracle Vault runbook, and encrypted nightly backups + weekly restore checks ([`deploy/BACKUPS.md`](deploy/BACKUPS.md))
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
