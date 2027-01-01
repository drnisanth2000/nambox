# NamBox — instructions for every agent

This is the one instruction file for all agents working here: Claude Code,
Codex, Cursor, Gemini CLI, Antigravity, Jules, Copilot and any other.
`CLAUDE.md` and `GEMINI.md` only import this file. Edit this file, not those.

## What NamBox is

One inbox, one outbox, nothing leaves without you. NamBox sits beside the apps
a person already uses (mail, WhatsApp, Telegram, Notion, Slack) in built-in
browser tabs, reads only what the person picks, proposes what to do, and acts
only after approval. The full product thinking is in
[`docs/product-notes-brief.md`](docs/product-notes-brief.md).

## State of the repository

The First Release, V2 Core (`GB1`–`GB10`), Round-3 Architecture & QA
Waves 1–5 (`R3-01`–`R3-22`, Decisions `D1`–`D19`), and Wave 2 (`V2.1`,
Decisions `W2-D1`–`W2-D7`, **100% Landed**) codebases are implemented across
`server/`, `web/`, `mac/`, `presidio/`, `zoho-worker/`, `finance-worker/`,
`pdf-unlock/`, and `deploy/` (with automated tests and 11 CI checks: 9 jobs in
`.github/workflows/checks.yml` including Semgrep OSS + 2 jobs in
`.github/workflows/codeql.yml`). The build goes in milestones, each a GitHub
milestone:

| Milestone | Scope |
|---|---|
| Phase 0 — Week zero | design document, §11 contracts, telemetry, build plan, SOP skill |
| First release | Gmail read and send with approvals, workspaces by tag, the codebook and AI suggestions, PDF filing, a minimal unsigned Mac app, hosting on the owner's server (design: `docs/superpowers/specs/2026-12-14-mvp-design.md`) |
| V2 Core | Wave 1 (`GB1`–`GB10`) + Round-3 Waves 1–5 (`R3-01`–`R3-22`): seamless Mac login + Oracle staging loop (`presidio_staging:3000`, persistent `nambox_staged_attachments` volume), single-truth canonical views + sub-50ms SWR cache + CF Access re-auth hard-wipe, unified `TaxonomyService` & provider-agnostic `Email Labels`/`Email Disposition`, hardened per-request `LiveCodebook` + editable Transparency prompt + Zod structured JSON AI + `V2-01` Patient scrubber + Decision Model ZDR role + Recipient Profiles (`D18`), 1-click Prime Actions + composite 3-signal safe learning + DKIM 3-tier IP-pinned `mail.unsubscribe` + sender-grouped `Bulk Clean-up` (50-cap) + Snooze resurfacing (`/snoozed`), 4-layer DPDP/HIPAA-safe Rolling Context + canonical Calendar & PHI-safe `.ics` (`/calendar`) + AES-256-GCM staged Reply Attachments, canonical Living Story / Timeline Cards (`story` + `record_relations`) & Self-Improving pure-TS Template Parser (`parser_template`), unified `GDrive \| Mac \| Both` India FY filing, 4-tier Smart Router + structural-only local ML + 3-way study, dedup/mixed-sender/spam-rescue guards, daily workflows/UPI/subscriptions/compose, live `MyBox → LifeMap` & editable `Outbox`, Quick Capture + Shortcut, Zoho 4-stage deal tracker, adaptive Tablet/Phone PWA (design: `docs/superpowers/specs/2026-12-19-v2-core-design.md`, plan: `docs/superpowers/plans/2026-12-19-v2-core.md`, Round-3 decisions `D1`–`D19` in `docs/product-notes-brief.md`) |
| V2.1 | Wave 2 — **100% Landed:** Dedicated Left-Sidebar `Finance` screen & Inbox bridge (`W2-D3`, `#202`, `/finance` with Invoices, Bank Statements, Reconciliation, Imprint Layouts, & Transient PDF Preview), Multi-Line `Snippets` (`V2-28a`, `/snippets`, `Cmd+Shift+S` Quick-Pop & `EmailTab` insert), CA FY Zip/CSV Export & Bank Reconciliation (`V2-21` Part 2, exact integer paise), Provider-Agnostic Accounting Connector (`Zoho Books` / `Odoo` / `Tally Prime`), Parse-Only JSON v2 `finance-worker/`, Compile-Once `Imprint` PDF JSON Recipe Engine + fail-closed Arithmetic Linker, opt-in RAM-only `pdf-unlock` sidecar (`PyMuPDF==1.28.2`, `W2-D4` Rule 6 approved) + CI `python-workers` & Arm64 `pdf-unlock` build checks (`#204`, 8 CI jobs), Snooze/Calendar current local date/time defaults (`#200`), Lazy Department Context Overlays + Proposal-Gated `"Update Context?"` Diffs (`V2-38`, `#208`), Zero-Knowledge AES-256-GCM Encrypted Vault & `.nbvault` v1 (`V2-28b`, `#207`, `/vault`), Restricted Streamable HTTP `/mcp` Server + OAuth 2.1/PKCE (`S256`) (`V2-35`, `#206`), and Google Drive `Inbox-Drop` (24/7 cloud-first, `W2-D7`) + Approval-Gated OCR→Doc Export (`doc.export_gdrive`, native Google Doc & pure-TS OOXML `.docx`) + Privacy-First Hybrid Semantic Search (`V2-37`, `#205`, `VectorBackend` ready for future `pgvector`) |
| Phase 3 — Creator studio | idea bank, calendar board, scripts, two approval gates |
| Later | native Finance & Wealth Pack, browser tabs in the Mac app, Letters, Website, multi-user/SaaS |

"First release" replaced Phases 1 and 2 (owner, 2026-12-14, round 96). `V2 Core` (Wave 1) and `V2.1` (Wave 2) were locked on 2026-12-19 (round 128), Round-3 Waves 1–5 (`D1`–`D19`, `R3-01`–`R3-22`) were recorded in Round 131, Wave 2 Finance/Imprint/Snippets/UX decisions (`W2-D1`, `W2-D2`, `W2-D4`–`W2-D6`) were recorded in Round 132, `W2-D3` (landed) + `W2-D7` (Google Drive `Inbox-Drop`) were recorded in Round 133, and Wave 2 (`V2.1`) 100% completion across all tracks (`#204`–`#208`) was recorded in Round 134 (`docs/product-notes-brief.md`). The
order is not fixed: the owner moves work earlier or later as needs change.
Work only on the current milestones. Later work gets its tickets when it
starts (SOP phase 5), not before.

**This repository is the record.** The Claude Doc it was exported from is
frozen. Decisions, brainstorming, specs and plans are written here.

## Where things are

| Path | What it is |
|---|---|
| `server/` | Node 22 + TypeScript + Hono + Postgres 17 backend, Drizzle SQL migrations `0000`–`0009` (`server/drizzle/`), canonical `security_invoker` views, `INTERNAL_RECORD_KINDS` (`server/src/records/internalKinds.ts`), startup `ensureRegistryFacets()`, & `record_relations` graph, passkey + password/TOTP auth (`AuthService.hasExpiredSession`), `SessionCache`, content-free SSE, Gmail IMAP/SMTP workers & `/mail/sync-status` + `/mail/labels`, per-workspace Send-As, unified `TaxonomyService` (`/settings/taxonomy`), Recipient Profiles (`D18`), & up to 5 OpenAI-compatible AI Provider profiles + Decision Model ZDR & fast paraphraser slots + opt-in `allow_server_pdf_unlock` (`W2-D4`, default `false`) sealed via `SecretStore` (`server/src/setup/SettingsConfigService.ts`), hardened per-request `LiveCodebook` + Zod structured JSON AI (`/api/v1/ai/revise`, `/resummarize`, `/redraft`) + async `202` batch runner (`/api/v1/proposals/run-now`) + custom Codebook terms (`/api/v1/codebook/custom-terms`) + 2-layer PHI hard local-only block (`403`) (`server/src/ai/live/`), DKIM-verified 3-tier IP-pinned `mail.unsubscribe` (`server/src/mail/out/unsubscribe.ts`), 50-cap `mail.trash_batch` + Undo (`server/src/mail/out/cleanup.ts`), Snooze persistence & `X-GM-THRID` auto-unsnooze (`server/src/records/ServerApi.ts`), composite 3-signal safe learning fingerprint (`server/src/guards/compositeFingerprint.ts`), 4-layer DPDP/HIPAA-safe Rolling Context (`server/src/context/rollingContext.ts`) + Lazy Department Context Overlays & proposal-gated `"Update Context?"` (`context.update_diff`) diffs (`V2-38`, `server/src/context/departmentOverlays.ts`, `server/src/context/routes.ts`), canonical `calendar_event` CRUD & RFC 5545 PHI-safe `.ics` export (`server/src/calendar/`), AES-256-GCM staged Reply Attachments (`server/src/mail/out/stagedAttachments.ts`, `22 MiB` auth-gated upload limit in `listen.ts`), Zero-Knowledge AES-256-GCM Encrypted Vault & `.nbvault` v1 (`V2-28b`, `vault_item`, `server/src/vault/`), Restricted Streamable HTTP `/mcp` Server + OAuth 2.1/PKCE (`S256`) & Kill Switch (`V2-35`, `mcp_client`, `server/src/mcp/`), canonical Living Stories (`story` + `record_relations`, `server/src/stories/`), Self-Improving pure-TS Template Parser (`parser_template`, `server/src/parser/`) & Compile-Once `Imprint` PDF JSON Recipe Engine + fail-closed Arithmetic Linker (`/api/v1/finance/imprint/*`, `server/src/parser/imprint/`), unified `GDrive \| Mac \| Both` India FY filing + opt-in in-memory `pdf-unlock` client (`server/src/filing/serverPdfUnlock.ts`), Multi-Line `Snippets` (`V2-28a`, `/api/v1/snippets`, `server/src/snippets/`), CA FY Zip/CSV Export & Bank Reconciliation (`V2-21` Part 2, `/api/v1/finance/ca-export`, `/api/v1/finance/reconcile`) + parse-only JSON v2 Finance Parser slot (`server/src/finance/`), Provider-Agnostic Accounting Connector (`zoho_books \| odoo \| tally_prime`, `/api/v1/accounting/connectors`, `server/src/accounting/`), 4-tier Smart Router (`server/src/router/`), structural-only Local ML (`server/src/ml/`), ZDR Decision Model (`server/src/ai/decision/`), 3-way blinded study (`server/src/study/threeWay.ts`), Patient Codebook toggle & HIPAA-18 scrubber (`server/src/ai/patient/`), History Dedup / Mixed-Sender / Spam Rescue guards (`server/src/guards/`), Daily Workflows / zero-AI extractors (`server/src/extractors/`), live `MyBox` / `Outbox` / `Snoozed` / `Bulk Clean-up` canonical SQL view projections (`server/src/views/`), Quick Capture + scoped revocable `POST /api/v1/capture` (`server/src/capture/`) + 24/7 Google Drive `Inbox-Drop` (`W2-D7`, `server/src/capture/gdriveDrop.ts`, `server/src/capture/gdriveDropRoutes.ts`) & approval-gated OCR→Doc export (`doc.export_gdrive`), Privacy-First Hybrid Semantic Search (`V2-37`, `server/src/search/`), Zoho 4-stage deal tracker (`server/src/zoho/`), helper device channel, backups CLI, `server/scripts/seed-staging.ts` (1,000 synthetic emails with PDF/DOCX/XLSX attachments) |
| `web/` | React + TypeScript + Vite web client (served same-origin by `server/`), shared `transport.ts` (`redirect: 'manual'`, CF Access re-auth hard-wipe), `useApiData.ts` transient-error preservation, independently resizable & collapsible 3-column adaptive shell (`LifeMap.html` design tokens, thin SVG vector icons only), sticky nav shell with 4 compact dropdowns + live Inbox/Outbox/MyBox/Snoozed/Calendar/Finance badges, `⌘K` `CommandPalette` (with Living Stories deep-linking & Semantic Search toggle), `web/src/ui/formatTime.ts` (local 12h AM/PM timestamps, local date/time input defaults for Snooze & Calendar pickers, & human-readable Audit labels), server-paginated Inbox (100/page, inline full-body accordion, `Needs you` / `Ready to approve` / `Promotions / Updates` / `Bulk Clean-up` / `Bin` / `Spam`, async `Run proposals now`, optimistic removal, integrated Quick Capture, mobile bottom-sheet Action drawer), redesigned Right Action Panel (`Proposal \| Attachments` sub-tabs, 1-click Top Prime Actions with optional learning + 3-tier Unsubscribe popover + Snooze/Calendar popovers defaulting to current local date/time, `AI \| ML \| Plain Code` engine tabs, warm cream `Suggested Plan`, editable LLM Transparency Accordion with highlight-to-Codebook & `context_layers_used` badge, 1-click `Link to existing story` banner, Card 3 quick reply pills + encrypted Reply Attachment upload/attach-from-mail, inline `[Edit path]` + `Local Drive` India FY filing, `FinanceBridgeCard`, sticky footer) (`web/src/components/ProposalCenter/`), shared `RecordActionPanel` (`web/src/components/UnifiedRecordPanel/`), dedicated Left-Sidebar `Finance` screen (`/finance`, `web/src/screens/Finance/` — Invoices, Bank Statements, Reconciliation, Imprint Layouts, & Transient PDF Preview, `W2-D3`, `#202`), Zero-Knowledge AES-256-GCM Encrypted `Vault` screen (`/vault`, `web/src/screens/Vault/` — `Vault.tsx` + `vaultCrypto.ts`, 30s clipboard auto-clear & deterministic wipe, `V2-28b`), Multi-Line `Snippets` panel (`/snippets`), `Cmd+Shift+S`/`Ctrl+Shift+S` `SnippetsQuickPop`, & `EmailTab` snippet insert (`web/src/screens/Snippets/`), dedicated `Snoozed` (`/snoozed`, `web/src/screens/Snoozed/`) & `Calendar` (`/calendar`, `web/src/screens/Calendar/`) screens, live `MyBox` LifeMap + searchable Living Story Timeline cards (`web/src/screens/MyBox/StoriesSection.tsx`), human-readable `Outbox` ledger (`web/src/screens/Outbox/`), Settings with Send-As, up to 5 OpenAI-compatible AI Providers + Decision/Paraphraser slots, Recipient Profiles, Rolling Context Cards (`RollingContextCard.tsx`), `DepartmentContextSection` (`DepartmentContextSection.tsx`), `McpAccessCard` (`McpAccessCard.tsx`), `GDriveInboxDropCard` (`GDriveInboxDropCard.tsx`), Workspaces/Email Labels/NB Labels/NB Tags Taxonomy manager, client-side TOTP SVG QR code, Pill Colours, Drive/Mac status & iPhone Shortcut setup (`web/src/screens/Settings/`), dedicated `/devices` route, adaptive Tablet/Phone PWA manifest (`web/public/manifest.webmanifest`) & responsive styles (`web/src/styles/responsive.css`), instant `keepPreviousData` `SwrCache`, SSE client, dev-only Playwright 3-viewport E2E (`web/e2e/`) |
| `mac/` | Unsigned Apple-silicon Electron shell (`cfHeaders.js`, `folderPicker.js`, `main-preload.cjs`), first-run pairing modal, and local helper runtime (`mac/src/helper/`) |
| `presidio/` | Python 3.12 Presidio analyzer + Indian ID and HIPAA-18 Safe Harbor recognizers (no anonymizer; replacement lives in `server/src/ai/encode/`) |
| `zoho-worker/` | Isolated Python Zoho reseller parser worker slot (`V2-27`), stdin/stdout JSON v1 contract (`zoho-worker/README.md`), and synthetic `stub_parser.py` |
| `finance-worker/` | Vendor-neutral, parse-only stdin/stdout Finance parser worker slot (`W2-D1`/`W2-D2`), JSON v2 contract (backward-compatible with `zoho-worker/` v1, exact integer paise, zero network/disk writes, `finance-worker/README.md`), and synthetic stdlib `stub_parser.py` |
| `pdf-unlock/` | Opt-in RAM-only `PyMuPDF==1.28.2` (`W2-D4` Rule 6 approved) PDF unlock & text extraction sidecar (`read_only: true`, `256M` cap, `internal: true` network, zero disk writes/logging, disabled by default unless `--profile pdf-unlock` + `allow_server_pdf_unlock: true`) |
| `deploy/` | Production Arm64 Dockerfile (creating `node:node`-owned `/data/staged_attachments`), `compose.yml` (always-on `presidio` with `restart: unless-stopped`, opt-in `--profile pdf-unlock` `pdf_unlock` service on `nambox_pdf_unlock`, forwarded `NAMBOX_GDRIVE_CLIENT_SECRET`, `NAMBOX_FINANCE_PARSER_CMD`, `NAMBOX_FINANCE_PARSER_TIMEOUT_MS`, `PDF_UNLOCK_URL`) & isolated staging stack (`compose.staging.yml`, including `presidio_staging:3000` and persistent `nambox_staged_attachments` volume), Cloudflare/Oracle Vault runbook (`deploy/README.md`), and encrypted backup scripts (`deploy/BACKUPS.md`) |
| `.agents/agents/nambox-adversarial-reviewer/` | NamBox-specific v4 (Pre-LLM Dossier + 4-Pass State-Machine, Wiring/Contracts, Security/Probing, Reflexion/FailureMode + Stage-2 Judge) adversarial reviewer agent definition |
| `STATUS.md` | Standing telemetry authorization, retention, and study governance rules |
| `docs/product-notes-brief.md` | The live brief: philosophy, decision register (§4), open questions (§5), week-zero specs (§11), screens (§12), updates log |
| `docs/product-notes-history.md` | Rounds 1–43, frozen. Read only for background |
| `docs/cloud-development.md` | How agents work on this repo in the cloud, and the AI reviewers |
| `docs/superpowers/specs/` | Design documents from brainstorming (superpowers) |
| `docs/superpowers/plans/` | Implementation plans (superpowers writing-plans) |
| `design/canvas/*.dc.html` | Screen sources, one file per screen |
| `design/canvas/canvas.json` | Where each screen sits on the canvas, and section titles |
| `design/screens/` | Generated: plain HTML and PNG of every screen, with an index |
| `scripts/render_screens.py` | Regenerates `design/screens/` from `design/canvas/` |
| `design/tools/sidebar.py` | Redraws the shared left sidebar on all desktop screens |

## How to read a decision

The brief marks every item **Decided**, **Proposed** or **Open**.

- **Decided** — build to it.
- **Proposed** — a recommendation the owner has not confirmed. Do not build
  on it; flag it.
- **Open** — needs the owner. Stop and ask.

Where two parts of the brief disagree, the later round in the Updates log
wins, and a Decided item beats a Proposed one. Report the conflict; do not
resolve it yourself.

## Decided stack (brief §4.H)

- Web client: React + TypeScript + Vite, served same-origin (147).
- Record: Postgres; note bodies are Markdown text; folder export is a
  projection, never the truth (146).
- Desktop: Electron, with the React UI kept portable to Tauri 3 once its
  Chromium runtime is stable (round 85).
- Do not add a framework, service or dependency the brief does not name.
  Propose it instead.

## Rules

1. **No real data, ever (and `V2-01` Codebook rule).** Only synthetic fixtures.
   Names on the screens (people, patients, clinics) are invented labels. Real
   patient or clinical data never enters this repository, a cloud agent, or a
   test. At runtime, inside NamBox the owner sees full encrypted
   patient/classified mail (`fields_enc`/`body_enc`), while external AI
   receives *only* anonymous Codebook generic case questions stripped via
   Presidio + Indian ID detectors + all 18 HIPAA Safe Harbor identifiers +
   quasi-identifier removal + fail-closed leak check. Compliance target:
   **India DPDP Act 2023 + Rules (May 2027)** (pending pre-launch legal review)
   and **HIPAA Safe Harbor**.
2. **No secrets.** No keys, tokens, passwords, cookies or real email
   addresses in tracked files. `.env` files stay untracked.
3. **Nothing leaves without the person.** Any feature that sends, deletes,
   pays or posts goes through a proposal the person approves (brief §11.3,
   §11.8). No AI call sits in the request path of an approval.
4. **Human-readable names.** File names, screen names and placeholder values
   say what they are. No machine ids in anything a person reads.
5. **One task, one branch, one pull request.** Branch from the latest
   `origin/main`. Never push to `main`. Never merge your own pull request.
   Exception (234): Tiny, related tickets (decision records, short notes,
   small doc fixes) may share one pull request that closes each of them.
6. **Stop and ask** on: a dependency or stack change, a schema or security
   boundary change, anything destructive, deployment, or a product question
   the brief leaves Open.
7. **Single source of truth & auto-flushed cache (`V2-25`).** Store every fact
   once in canonical Postgres tables (`records`/`record_versions`,
   `proposals`/`action_proposals`, `audit_events`) — zero duplicate or parallel
   tables for Inbox, Outbox, Workspaces, Money/UPI, Subscriptions, or LifeMap.
   Every screen and dashboard card reads a plain `WITH (security_invoker =
   true)` read-only SQL `VIEW` or projection (never materialized views over
   tenant tables, §11.5), backed by indexes on the canonical base tables. Any
   speed cache or temporary buffer (client SWR RAM cache, short-TTL session
   cache, ephemeral read digest, in-flight PDF/helper buffer) must have a
   bounded TTL and deterministic flush/wipe on completion, logout, `401`,
   revocation, or `record.erase`.

## Working with the screens

- Edit the `.dc.html` source in `design/canvas/`, never the generated files.
- After any change, run `python3 scripts/render_screens.py` and commit the
  regenerated `design/screens/` with it. It needs Chrome, Edge or Chromium
  for the PNGs; `--no-png` writes HTML only.
- `{{accent}}` in a source file is the accent colour; the renderer fills it.
- The canvas is also kept as a Claude Design artifact. The repository copy is
  what agents read; tell the owner when you change a screen here so the
  canvas can be updated to match.

## Workflow: milestone, branch, review

1. V2 work is broken into **~8–12 vertical Goal-Block issues** (`V2-14`) in
   the **`V2 Core`** GitHub Milestone, written with the *Task contract*
   template. Link each pull request with `Closes #<issue>` so milestone
   burn-down updates automatically — **skip manual GitHub Projects v2 board
   dragging**.
2. Size it (brief §I): Tiny, One session or Several sessions. Login,
   permissions, database, secrets and new dependencies are never Tiny.
3. Branch from the latest `origin/main`, one branch per Goal Block / issue.
   `main` is protected: pull request only, no force-push.
4. Open a pull request that says `Closes #<issue>` and fills in the template.
   Open it as a **draft** with synthetic seed data and Playwright Desktop /
   Tablet / Phone E2E checks (no local preview, `V2-23`; skip E2E and staging
   verification only for docs-only PRs where every changed path is `*.md` with
   no code, config, workflow, or deploy-behavior change). Cloud agents do **not**
   deploy to the Oracle VM directly: in interactive sessions, hand the owner
   the 1-command staging step; during an **owner-authorized autonomous wave**
   (Decision 250), batch Oracle VM `staging` verification into **one combined
   wave-end check** on `main` (delivered in the morning briefing before any
   production deploy). Follow the review routine in `docs/cloud-development.md`
   (234).
5. **Always** run the v4 adversarial review (Pre-LLM Dossier + 4-Pass +
   FailureMode + Stage-2 Judge,
   `.agents/agents/nambox-adversarial-reviewer/agent.md`, plus `AGENTS.md`'s
   `Rules` 1–7 and `Review guidelines` 1–7 below) alongside free reviewers
   (Codex, Gemini, Qodo) on **every** pull request — including tiny docs-only
   PRs — in **draft** first. Apply risk-tiered CodeRabbit gating (Decision 250):
   - **Docs-only / small / low-risk PRs** (no auth, DB, secrets, PHI/PII egress,
     or send/delete/pay paths): skip CodeRabbit's 1/hour queue once adversarial
     review is `CLEAN` (`0 Critical, 0 Major`), Qodo is handled, and all CI checks
     pass.
   - **Core / security-sensitive PRs**: promote **at most 1 Ready pull request
     per ~60 minutes** (oldest Ready PR first) so CodeRabbit reviews it once;
     batch all fixes in **one push**. After fixing any **Major or Critical**
     finding, re-run adversarial review until `CLEAN`; if the PR is already
     **Ready** and CodeRabbit reported a **Major or Critical** finding,
     automatically request `@coderabbitai review` once the next hourly slot
     opens (for Minor-only findings, fix, verify CI green, and do not spend a
     second CodeRabbit pass).
   Answer **every** comment: fix it, or reply why not. All conversations must
   be resolved before merge.
6. When 2+ pull requests are open against `main`, dry-run their combined merge
   using `git merge-tree --write-tree <branch-a> <branch-b>` (Git ≥ 2.38,
   non-zero exit = conflict; chain checks for 3+ PRs; avoid legacy 3-arg mode,
   which always exits `0`). Build unrelated Goal Blocks **in parallel** using
   isolated `git worktree` folders on disjoint paths.
7. **Merge gating (Decisions 249 & 250):**
   - **Default (interactive mode):** Never self-merge. Once the PR is **Ready**,
     all CI checks pass, all required reviews/re-reviews are clean, staging is
     verified where required, and zero threads remain unresolved, offer a
     **one-click merge option** and run `gh pr merge` only after explicit owner
     approval.
   - **Pre-authorized autonomous wave mode (Decision 250):** When the owner
     upfront authorizes an autonomous wave/goal (e.g. `/goal Run Wave C
     autonomously`), agents may automatically mark PRs Ready and squash-merge
     (`gh pr merge --squash --delete-branch`) without per-PR prompts once **all**
     gates pass: every applicable CI check green (11/11 base checks: 9 jobs in
     `checks.yml` incl. Semgrep OSS + 2 CodeQL jobs, plus `unsigned dmg (Apple
     silicon)` from `.github/workflows/mac-dmg.yml` when `mac/**` changes),
     Playwright 3-viewport E2E pass (code PRs),
     independent adversarial review `CLEAN` (`0 Critical, 0 Major`), risk-tiered
     CodeRabbit pass/re-review complete, and `0` unresolved review threads.
     Always **stop and ask the owner** only on the 4 hard triggers: (a) a new
     external dependency/framework/paid service, (b) an unlocked DB schema or
     security/PHI boundary change, (c) an Open/contradictory product question in
     the brief, or (d) a destructive action or a gate failing twice in a row.
8. **Owner updates & project sync:** In owner updates and PR status messages
   (not code, APIs, DB, logs, or brief dates, which keep ISO-8601/UTC), report
   timestamps in **12-hour AM/PM IST first** with UTC in parentheses (e.g.
   `4:15 PM IST (10:45 AM UTC)`). Periodically run the `full-project-sync`
   skill from `drnisanth2000/drnambison-skills` pinned at `f25170e` (not yet
   vendored in `.claude/skills/`; do not execute unpinned upstream revisions —
   `full` every 5 merges or weekly, `audit` at wave gates) to keep docs
   reconciled with the code.

## Review guidelines

Used by every AI reviewer (CodeRabbit, Codex, Cursor Bugbot, Gemini Code
Assist, Grok Build). Flag, in this order:

1. Real or realistic personal data, patient data, secrets, tokens, cookies or
   real email addresses anywhere, including fixtures, logs and screenshots.
2. Anything that sends, deletes, pays or posts without an approved proposal,
   or an AI call in the request path of an approval.
3. A database table without tenant scoping and row-level security (§11.5),
   a view missing `WITH (security_invoker = true)` or any materialized view
   over tenant tables, a write that bypasses versions and the audit log (§11.1,
   §11.4), or a duplicate/parallel table or unbounded/unflushed cache
   violating `V2-25` single source of truth.
4. A weakened test: edited assertions, skipped tests, looser types or lint.
5. A dependency, framework or service the brief does not name.
6. Work outside the issue's task contract or the current milestones.
7. Machine ids or unreadable names in anything a person reads.

Skip style nits a formatter would fix. Do not review generated files in
`design/screens/`.

## Recording decisions

A new owner decision goes into `docs/product-notes-brief.md`: the register
row in §4, and a new row at the top of the Updates log with the date and the
next round number. Mark it Decided only if the owner said so in their own
words. Grill the owner on Open and Proposed items after each brainstorming
round, and record the answers here in the same pull request.
