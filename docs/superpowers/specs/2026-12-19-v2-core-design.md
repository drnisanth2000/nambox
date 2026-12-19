# NamBox V2 Core — design specification

Status: **Frozen (owner-locked 2026-12-19, brief round 128 — 13/13 grill-me complete).**
This is the public, 100% synthetic specification exported from the locked V2 decisions (`V2-01`–`V2-39`). Every decision here is recorded in [`docs/product-notes-brief.md`](../../product-notes-brief.md) §4.L (round 128). Implementation follows [`docs/superpowers/plans/2026-12-19-v2-core.md`](../plans/2026-12-19-v2-core.md).

> **Synthetic data notice:** Every person, clinic, merchant, domain, and email address in this document is invented (`Dr. Meera Nair`, `Dr. Arun Kumar`, `owner@example.test`, `personal@example.test`, `company@example.test`, `clinic@example.test`, `billing@example.test`, `referral-desk@example.test`, `Rakesh Verma`, `Apex Diagnostics`, `Apex Pension`, `Snack Corner`, `Coastal Utility`, `CoastalBank`, `CompanyBank`, `FundHouse`, `HorizonAir`, `VendorOne`, `MedicalBoard`, `example-domain.test`, `Ref 4471`). Real data and secrets never enter this repository.

---

## 1. Intent & Wave 1 Goals

The First Release backend (~85% of §11) is solid in `server/`, `web/`, `mac/`, `presidio/`, and `deploy/`. V2 Core closes every daily-use gap (Electron login friction, patient/PHI over-holding, missing local ML tier, slow tab-switch reloads, rigid PDF root, and bare-bones Inbox UI) without weakening any §11 safety guarantee.

**Success outcomes for Wave 1 (`V2 Core`):**
1. Smooth sign-in inside `NamBox.app` (single bundled `.dmg` update for all of Wave 1; web/server updates refresh with `Cmd+R`).
2. Instant-feeling navigation (`0ms` cached tab switches, `<50ms` query benchmark on 1,000 synthetic emails) over **one canonical Postgres store** (`V2-25`).
3. A single calm `Inbox | Outbox | MyBox` workspace where every email is triaged inline through the 5-step Proposal Command Center with 1-click `Ignore & Bin`, visual attachment previews, and a 1-click red `Patient / Classified` toggle.
4. Direct-to-cloud Google Drive + optional Mac PDF filing using one 3-level India Financial Year folder tree (`FY2026-27` / `Permanent`) and `YYYY-MM-DD MainWord` naming.
5. A permanent 4-tier Smart Router (`Rules → Local ML → Decision Model → Generative LLM`) instrumented for a 3-way blinded 1,000-email shadow study (`Option A/B/C`, 1-in-10 blind reveal).
6. Daily-life workflows live inside `MyBox → LifeMap` (Money/UPI, Subscriptions, Open Loops, Zoho 4-stage deals) with zero duplicate database tables.

---

## 2. Eight Non-Negotiable Core Principles (§11 + `V2-25`)

1. **One inbox, one outbox, nothing leaves without you.** Every send, delete, Gmail move, PDF file, or external hand-off executes only after explicit owner approval. No AI call sits in the request path of an approval.
2. **Immutable record versions & exact-byte binding.** Every record mutation writes an immutable `record_versions` row with JCS (RFC 8785) + SHA-256 `content_hash`. Every `proposals`, `proposal_items`, and `action_proposals` approval binds to exact bytes/hashes (`base_version_id`, `content_hash`, `action_hash`).
3. **Append-only tamper-evident audit chain.** `audit_events` logs every approval, refusal, conflict, expiry, and external receipt in a per-tenant gapless hash chain without storing PHI or content.
4. **Strict database tenant isolation.** `NOBYPASSRLS` application role, `FORCE ROW LEVEL SECURITY` on every tenant table, `SET LOCAL app.tenant_id`, and composite `(id, tenant_id)` foreign keys.
5. **Audited erasure, kill switch, and PDF safety.** `record.erase` empties content safely without breaking the audit chain; the kill switch blocks all outside-action approvals; PDF filing strictly blocks `Downloads` and `Desktop` (`Downloads` counter stays count-only).
6. **Cascade Learning (CL) & The Codebook (`V2-01`).** Rules for facts, learning for habits, AI for language. Inside NamBox the owner always sees full encrypted patient/classified mail (`fields_enc`/`body_enc`); external AI receives **only** anonymous Codebook generic case questions stripped via Presidio + Indian ID detectors + all 18 HIPAA Safe Harbor identifiers + quasi-identifier removal + fail-closed leak check. Compliance target: **India DPDP Act 2023 + Rules (May 2027)** (owner-stated target, pending pre-launch DPDP legal review) and **HIPAA Safe Harbor**. Keep a future per-tenant *"local model only"* toggle before onboarding paying doctors.
7. **Human-readable names & zero real data in repos.** Plain words in UI copy, screen names, and filenames; 100% synthetic fixtures in all docs, tests, and screenshots.
8. **Single source of truth, view-only projections & auto-flushed temp/cache (`V2-25`).** Every fact lives once in canonical Postgres tables (`records`/`record_versions`, `proposals`/`action_proposals`, `audit_events`) — **zero parallel copied tables** for Inbox, Outbox, Workspaces, Money/UPI, Subscriptions, or LifeMap. Every screen and dashboard card reads a plain **`WITH (security_invoker = true)` read-only SQL `VIEW`** or projection (never materialized views over tenant tables, §11.5), backed by indexes on the canonical base tables. Any copy kept for latency or transient processing is strictly disposable cache/temp with bounded TTL and deterministic flush/cleanup:
   - Client SWR RAM cache (wiped on logout, `401`, revoke, or `record.erase`).
   - 15–30s server session cache (flushed immediately on logout/revoke).
   - Ephemeral read digests (`V2-18`, flushed on completion/binning).
   - In-flight PDF and Mac `qpdf` temp/buffer artifacts (wiped/removed in `finally` blocks) plus janitor sweep for any expired temp rows.

---

## 3. Complete Locked Decision Map (`V2-01`–`V2-39`)

| ID | Summary | Status |
|---|---|---|
| `V2-01` | Owner sees full encrypted patient/classified mail (`fields_enc`/`body_enc`) with 1-click red toggle; external AI gets only anonymous Codebook generic case questions (Presidio + Indian IDs + 18 HIPAA Safe Harbor identifiers + quasi-identifier removal + fail-closed leak check). Target: DPDP Act 2023 + Rules (May 2027, pending legal review) & HIPAA Safe Harbor. | Frozen |
| `V2-02` | Right-side sticky Action Panel: drag-resizable, collapsible, visually linked to the active expanded mail row. | Decided |
| `V2-03` | Compact auto-collapsing engine cards above one shared Action/PDF footer (expanded by `V2-15` to 3 cards: Generative AI / Decision Model / Local ML & Code). | Decided |
| `V2-04` | 1,000-email shadow study: upgraded to 3-way comparison (up to 2 hosted calls per mail under the separate $50/mo study budget with pause/deviation handling; nullable `true \| false \| null` 8-subset outcome tracking excluding incomplete `null` rows from the complete denominator), randomized order, neutral labels (`Option A/B/C`), and 1-in-10 blind reveal hiding all 3 proposals until decision. | Decided |
| `V2-05` | 2-screen core (`Inbox` + `Outbox`). | Superseded by `V2-33` |
| `V2-06` | Seamless `NamBox.app` login: Keychain Cloudflare Service Token injection on `mainWindow` (updating root Cloudflare Access policy in `deploy/README.md` to allow `nambox-mac-helper` Service Auth while preserving browser email/IdP policy) + Email + Password + Authenticator TOTP 2FA (30-day session) in Electron; Passkeys kept for browsers. | Decided |
| `V2-07` | Single top `Workspace` dropdown (with workspace email inside menu) + recipient-matching backfill + Gmail tabs (`Inbox \| All mail \| Bin \| Spam`, `Primary \| Promotions`, `Bin`/`Spam` read-only). | Decided |
| `V2-08` | Inline accordion body + visual attachment thumbnails + 1-click atomic commit (`Apply & Learn` / `Do it!`) + 5s Undo toast + keyboard triage (`J`/`K`/`Enter`/`E`/`#`/`!`/`Cmd+Enter`) + batch bar. | Decided |
| `V2-09` | Editable Action History & Learning Ledger inside `Outbox → Done / History` (edit kept summaries, adjust learned rules, trigger reversible undo/restore). | Decided |
| `V2-10` | Native Mac OS folder picker IPC (`dialog.showOpenDialog`, blocking `Downloads`/`Desktop`) + inline PDF password & local Mac `qpdf` unlock (Decision 227; temp dir removed in `finally`). | Decided |
| `V2-11` | 3-tier cascade & sub-50ms list perf. | Superseded (merged into `V2-16` & `V2-24`) |
| `V2-12` | Continuous year-long local ML training from owner decisions/corrections; round 128 Q3 explicitly supersedes round 72's blanket exclusion (`brief` line 213) strictly for **non-identifying structural features only** (`sender_domain`, `has_pdf`, `dept`, `subject_shape`) — zero PHI text inside weights; `phi = true` records stay strictly excluded from study telemetry (specialty domains bucketed/excluded pending DPDP review). | Decided |
| `V2-13` | Multi-device adaptive layout across Desktop (≥1200px), Tablet (768–1199px), and Phone / PWA (<768px). | Decided |
| `V2-14` | Vertical Goal-Block delivery (~8–12 end-to-end PRs, ~6–15 files / 400–900 LOC), Goal-Contract (*Task contract* template) issues in `"V2 Core"` Milestone (`Closes #N`, skip manual Projects v2 board dragging), draft-first free reviewers → 1 CodeRabbit review per block (~1/hr). | Decided |
| `V2-15` | 4-tier cascade (`Rules → Local ML → Decision Model → Generative LLM`) with hosted ZDR Decision Model via Codebook + OpenRouter (pinned version); 3 compact auto-collapsing engine cards above 1 shared `V2-36` Proposal Pipeline. | Decided |
| `V2-16` | Permanent `<1ms` confidence-driven Smart Router (task type + calibrated empirical confidence + risk class); shadow mode during the 1,000-email study; auto-tightens thresholds on drift/overrides; 1-line status pill in right panel. | Decided |
| `V2-17` | 3-layer History-Aware Dedup & Repeat-Reminder Guard (90-day lookback; PDF SHA-256 + anchor/period keys → local TF-IDF → borderline Decision Model tie-breaker) offering `Delete only`, `Update existing`, or `Not duplicate`. | Decided |
| `V2-18` | Ephemeral Read & Digest → `Ignore & Bin` (3–5 readable bullet pointers; **zero retained mail body, digest, PDF, or Outbox/Memory summary** while preserving the content-free §11 tombstone and minimal `audit_events` linkage; 30d Bin safety net). | Decided |
| `V2-19` | Action-Link Open Loops (`Open Link ↗`, domain-verified) tracked as `Waiting for Receipt` and auto-proposed for closure when receipt arrives. | Decided |
| `V2-20` | `+ New → Email` / Reply with verified Gmail `send-as` per workspace, explicit retention choice (`Keep Short Summary` / `Keep Full Body` / `Don't Retain` / `Save to Gmail Drafts`), and optional `Waiting for Reply (N days)`. | Decided |
| `V2-21` | Plain-code (`<2ms`, `$0` AI) parsers onto canonical records for Bank Statements, Personal UPI (inline Note + Category), Company NetBanking (workspace-isolated), and Subscriptions (`Active`/`Trial`/`Cancelled`, Next Renewal, Manage Link). | Decided |
| `V2-22` | Live `MyBox → LifeMap` cards powered by 4 `WITH (security_invoker = true)` read-only SQL views (Money & UPI, Subscriptions, Open Loops, Orders/Deals/Travel/Credentials) + companion OTP vs. Security Alert & Commitments in Wave 1. | Decided |
| `V2-23` | Test-Before-PR loop on Oracle VM `staging` container (isolated synthetic DB, **no local preview**, owner-authorized deploy/preview step before marking Ready), Playwright Desktop/Tablet/Phone E2E in Draft, single bundled `mac/src/` DMG block so 85–90% of updates need only `Cmd+R`. | Decided |
| `V2-24` | 6-layer speed architecture: zero-dependency client SWR RAM cache (auto-wiped per `V2-25`), SQL-paginated slim list DTO (`LIMIT 50`) + lazy body/hover prefetch, Hono `compress()` + `/api/v1/bootstrap`, lock-free reads, 15–30s session cache, SSE `/api/v1/events` + `Server-Timing` + CI `<50ms` benchmark on 1,000 synthetic mails. | Decided |
| `V2-25` | Single source of truth & zero-redundancy DB + bounded-TTL auto-flushed cache/temp rule (Principle #8). | Decided |
| `V2-26` | Server-side Google Drive direct OAuth upload (scoped to NamBox root folder, encrypted token in `secrets`) alongside optional Mac local save (`GDrive \| Mac \| Both`). | Decided |
| `V2-27` | 4-stage Zoho reseller order cycle on one canonical `deal` record (`Payment Received → Vendor Purchase → Cost Receipt → Approved Zoho Filing`, auto-margin + phone-context prompt + §11-approved writes) + tested Python Zoho parser worker slot in late Wave 1; Compile-Once Self-Improving Neuro-Symbolic Parser in Wave 2. | Decided |
| `V2-28` | Protected multi-line `Snippets` (`V2-28a`) and AES-256-GCM encrypted `Vault` (`.nbvault`, `V2-28b`) in Wave 2 (`V2.1`). | Decided |
| `V2-29` | Universal 3-level India FY folder tree (`<Workspace>/FY2026-27/<Category>/` + `<Workspace>/Permanent/`) + `YYYY-MM-DD <Entity/MainWord> <DocType> [<ShortRef>].<ext>` document-date naming + vanish-to-history LifeMap lifecycle. | Decided |
| `V2-30` | Mixed-Sender Guard classifying compound `(sender, sub-intent)` (`τ_delete_from_trusted ≥ 0.95` + zero transactional anchors; promos routed to Bin, never Spam). | Decided |
| `V2-31` | Read-only `[Gmail]/Spam` Rescue Watchdog (15–30 min background `EXAMINE`, SPF/DKIM/DMARC anti-spoof check, quiet review pill, owner-approved `mail.unspam`). | Decided |
| `V2-32` | Live Gmail label sync (`LIST`) + editable Gmail label pills + 1-click compound `Label + Mark Read + Archive` reusing `server/src/mail/out/writer.ts` primitives. | Decided |
| `V2-33` | Refactored IA & Navigation: top `Workspace` dropdown → top `⌘K` Search → single **`+ New`** button (`Email \| Capture / Note`) → `Inbox` (tabs + 1-level chips) · `Outbox` (`Scheduled · Queue · Done`) · `MyBox` (`LifeMap · Everything · Notes`) · `Snippets` (V2.1) · `Pinned` · `...more` / `Settings`. | Decided |
| `V2-34` | Canonical schema refinement & knowledge graph: `occurred_at timestamptz` + `source_date date`, structured `participants`, `record_kind` / `source_channel` / `media_types[]` / `retention_mode`, orthogonal `workspaces[]` / `department` / `people[]` / grouped `tags[]`, `waiting_on`, `due_at`, `completed_at` (all versioned immutably in `record_versions` per §11.1), joined `WITH (security_invoker = true)` read-only `proposed_action` / `action_taken` view, `record_relations` edge table (with `tenant_id`, `FORCE ROW LEVEL SECURITY`, composite `(id, tenant_id)` FKs per §11.5), dual-plane sensitivity (`phi`/`vault` barred from filter/sort/group/search indexing per Decision 155), hybrid search, and `as_of` replay. | Decided |
| `V2-35` | Restricted Streamable HTTP `/mcp` server (Wave 2 `V2.1`): OAuth 2.1 + PKCE per-client tokens, workspace allowlist (default denies `Clinic` & `Vault`), hard-denied `phi`/`vault`/`body_enc`, Codebook-sanitized reads, proposal-only writes, audit log, Kill Switch. | Decided |
| `V2-36` | 5-step Proposal Command Center pipeline UX & control grammar (details in §5 below). | Decided |
| `V2-37` | Universal Quick Capture: minimal `+ New → Capture / Note` + iPhone Apple Shortcut (`POST /api/v1/capture`) in late Wave 1; Mac `Inbox-Drop`, OCR → `.docx`/GDoc reply, flyer contact extractor, voice, and `pgvector` semantic search in Wave 2. | Decided |
| `V2-38` | Scoped Workspace Context Card (~200–400 words, owner-locked Pinned Facts, Codebook leak check on save) in Wave 1; lazy Department overlays + proposal-gated `"Update Context?"` diffs in Wave 2. | Decided |
| `V2-39` | Muted **`Last pulled 02:47 AM`** *(example format)* sync timestamp placed directly beside the Inbox **Refresh** button, updated live on background sync, SSE delta push, or manual Refresh. | Decided |

---

## 4. Refactored Navigation & Multi-Device Adaptive Rules (`V2-13`, `V2-33`)

- **Top chrome:** Single `Workspace` dropdown (`All workspaces`, `Personal`, `Family`, `Clinic`, `Company` / `Job1`… with each workspace's email address inside the menu and a subtle active chip when filtered) · Global Search (`⌘K`) · single **`+ New`** button with two tabs (`Email` | `Capture / Note`).
- **Primary destinations:**
  - `Inbox`: Folder tab toggle (`Primary | Promotions` and `All mail | Bin | Spam`, with `Bin` and `Spam` read-only) + 1-level filter chips (`All · Reply · Save/File · Remind · Digest · OTP`), `Refresh` + muted **`Last pulled 02:47 AM`** *(example format)* (`V2-39`), quiet dismissible banners for Decode Mismatch / Budget Prompts / Spam Rescue Watchdog.
  - `Outbox`: 3 tabs — `Scheduled · Running / Queue · Done / History` (`Done / History` holds editable summaries, learned-rule tweaks, reversible undo/restore, and content-free audit-only tombstones for binned ephemeral digests).
  - `MyBox`: 3 tabs — `LifeMap · Everything · Notes` (all inheriting the top `Workspace` dropdown).
  - `Snippets` (shown with `V2.1` placeholder badge until Wave 2), `Pinned`, `...more` (`Vault [V2.1]`, `Rules & Smart Router`, `AI Touch Rate`, `Connected AI / MCP [V2.1]`, `Settings`).
- **Adaptive layouts (`V2-13`):**
  - **Desktop (≥1200px):** Collapsible left rail + dense ~40px Gmail-style accordion list + right-side sticky drag-resizable collapsible panel.
  - **Tablet (768–1199px):** Compact icon rail + full-width accordion list + slide-over/docked right panel drawer.
  - **Phone / PWA (<768px):** Compact header (`Workspace`, `⌘K`, `+ New`), dense list, raised bottom sheet with compact engine tabs + shared Action/PDF footer, 4-item bottom nav (`Inbox`, `Outbox`, `MyBox`, `Settings`).

---

## 5. Proposal Command Center (`V2-36`), 6 Outcomes & 4 Read-Only Views

### 1→5 Dashed Pipeline Control Grammar (`V2-36`)
- **Header:** Compact 1-line strip + clickable icon-only content badges (`.exe` / `.xlsm` quarantined with red lock) + 1-click **`Ignore & Bin`** fast path (**zero retained mail body, digest, PDF, or Outbox/Memory summary** — preserves only the required content-free §11 tombstone and minimal `audit_events` linkage; still creates a single-item approved §11 `action_proposals` entry bound to `base_version_id`/`content_hash`, executed past the 5s Undo window per Decision 245; 30d Gmail Bin safety net; permanent **`Delete forever…`** stays strictly a single-item explicit confirm under `▾`, never batched or default).
- **Step 1 · File in NB:** 4-option segmented radio (`Ignore | One-liner | Summary + Key points | Full mail`); `Ignore` auto-collapses Steps 2–4.
- **Step 2 · Files & Data:** Per-attachment pills (`Save | Digest | Ignore | Rename`; auto-skips tiny inline signature PNGs; replaces unsafe Gmail `"delete attachment"` with `"Don't save"`), conditional `GDrive | Mac | Both` + folder path / `Select…` (shown only when `Save` active), conditional password / `Open PDF` (shown only when encrypted; unlocked locally on Mac per Decision 227), `Extract → LifeMap` preview when a parser matches.
- **Step 3 · Place & Gmail:** NamBox `Workspaces[]` multi-select pills + `Department` dropdown **separated** from Gmail `Label(s)` pills + `Remove Inbox` toggle (`V2-32`).
- **Step 4 · Triage:** `Priority` 4-pill radio (`Low | Normal | High | Urgent`) + `Stage` dropdown (+ optional `Waiting on`) + grouped `Tags[]` multi-select chips & `+ Add` combobox.
- **Step 5 · Action:** Split into **5A Gmail Disposition** (exclusive segmented radio: `Keep | Archive | Bin | Spam` with `V2-30` trusted-sender warning) and **5B Follow-Up Actions** (multi-select toggles: `Reply/All`, `Forward`, `Draft`, `Task`, `Event`, `Open Link`, `Zoho/Ledger`, `Snooze`, `Download`, red `Patient / Classified`, `Pin`, `Mark Duplicate`), expanding micro-forms inline only when active.
- **Dual comment boxes:** `Internal Remark` (saved to canonical record) vs. `AI Instruction` (returns a revised draft proposal; never auto-executes external actions).
- **Footer:** `☑ Learn` checkbox showing a Hazel-style `"Next time…"` rule preview, split **`[ Do it! ⌘↵ ▾ ]`** button (`Do it & Next`, `Apply to N similar` — bound to the exact list/hashes of those N items, single-workspace only, and never bulk `Delete forever` per Decision 226 — `Save draft`, single-item `Delete forever…`), 5s Undo toast, and per-step idempotent retry states for partial failures.

### 6 Unified Outcomes & 4 Read-Only Views (`V2-18`–`V2-22`, `V2-25`)
1. **Read & Digest → Bin (`V2-18`)** — 3–5 bullets, zero retained body/summary/digest (content-free tombstone + audit link only), 1-click `Ignore & Bin`.
2. **Save PDF/Summary → Bin or Archive (`V2-08`, `V2-17`, `V2-26`, `V2-29`)** — History Guard → FY filing → summary in Outbox.
3. **Extract Structured Fields + Note → Bin or Archive (`V2-21`)** — Plain-code Bank, Personal UPI (inline Note + Category), Company NetBanking, Subscriptions written once onto canonical record.
4. **Action Link → Open Loop (`V2-19`)** — Domain-verified `Open Link ↗` pill, `Waiting for Receipt`, auto-matched receipt closure proposal.
5. **`+ New → Email` / Reply (`V2-20`, `V2-33`)** — Verified `send-as`, retention choice, optional `Waiting for Reply (N days)`.
6. **OTP `Ignore & Bin` / Spam / Unsubscribe (`V2-22`, `V2-36`)** — `<1ms` fast path separating disposable OTPs from red Security Alerts.

All 4 `MyBox → LifeMap` cards (**Money & Banking**, **Subscriptions & Renewals**, **Open Loops & Waiting-On**, **Orders, Deals, Travel & Credentials**) read plain `WITH (security_invoker = true)` read-only SQL `VIEW`s over `records`/`record_versions` + `action_proposals` (`V2-25`, never materialized views). Completed items flip status on their single canonical record and vanish cleanly from active LifeMap views into searchable History (`V2-29`).

---

## 6. Unified Filing Engine & India FY Tree (`V2-10`, `V2-26`, `V2-29`)

Identical 3-level structure on both **Google Drive** (cloud direct) and **Local Mac** (optional helper):

```text
NamBox/
├── Personal/
│   ├── FY2026-27/                 # India Apr–Mar financial year
│   │   ├── Bank-Statements/       # 2026-07-01 CoastalBank Statement.pdf
│   │   ├── Tax-and-Investments/   # 2026-07-15 FundHouse Statement.pdf
│   │   ├── Receipts-and-Bills/    # 2026-08-03 CoastalUtility Bill.pdf
│   │   └── Travel-and-Orders/     # 2026-09-12 HorizonAir Itinerary.pdf
│   └── Permanent/                 # Licences, warranties, encrypted Vault (.nbvault)
├── Company/
│   ├── FY2026-27/
│   │   ├── Sales-and-Receipts/    # 2026-10-04 Ref4471 PaymentReceipt.pdf
│   │   ├── Vendor-Purchases/      # 2026-10-04 VendorOne LicenceInvoice.pdf
│   │   └── Bank-and-GST/          # 2026-10-31 CompanyBank Statement.pdf
│   └── Permanent/
└── Clinic/
    ├── FY2026-27/
    │   ├── Invoices-and-Labs/     # 2026-11-02 ApexDiagnostics Report.pdf
    │   └── CME-and-Credentials/   # 2026-11-18 MedicalBoard Certificate.pdf
    └── Permanent/
```

- **Naming rule:** `YYYY-MM-DD <Entity/MainWord> <DocType> [<ShortRef>].<ext>` using the **document date** (never download date).
- **Safety:** `Downloads` and `Desktop` are blocked on both targets. Local Mac `qpdf` temp dirs (`fs.mkdtemp`) and in-flight server PDF upload/download buffers are cleaned up/zeroed inside `finally` blocks (`V2-25`, Decision 227 — no server-side `qpdf` added in Wave 1).

---

## 7. 4-Tier Smart Router, Study & Safety Guards

- **Smart Router (`V2-16`):** `<1ms` router across **Tier 1 Plain Code Rules → Tier 2 Local Online ML → Tier 3 Hosted ZDR Decision Model (Codebook + OpenRouter, pinned version) → Tier 4 Generative LLM (Codebook + OpenRouter)**. Governed by task type, empirically calibrated confidence, and risk class. Confidence selects *which engine proposes*, never silent execution.
- **Tier 2 Local ML Privacy (`V2-12`, Q3):** Pure TypeScript/SQL online classifier. Round 128 Q3 (2026-12-19) explicitly supersedes round 72's blanket learning exclusion (`docs/product-notes-brief.md` line 213) strictly for **non-identifying structural features only** (`sender_domain`, `has_pdf`, `dept`, `subject_shape`) — zero PHI text enters model weights; `phi = true` records stay strictly excluded from study telemetry (and potentially identifying specialty `sender_domain` values on `phi = true` records are bucketed/excluded pending DPDP legal review).
- **3-Way Blinded Shadow Study (`V2-04`, `V2-15`):** Eligible non-PHI study emails (subject to the separate `$50/mo` study budget pause/protocol-deviation rule in `STATUS.md`, up to 2 hosted calls per mail) receive proposals from all 3 engine cards (`Generative AI`, `Decision Model`, `Local ML & Code`), displayed in **randomized order with neutral labels (`Option A/B/C`)** and **1-in-10 blind reveal** (all 3 proposals hidden until owner decides). Telemetry uses nullable three-state values (`true | false | null`, where `null` = `missing` for paused/declined/unsent/errored calls), excluding incomplete comparisons from the complete 3-way 8-subset denominator while reporting them separately beside protocol deviations and availability counts. Router runs in shadow mode to calibrate thresholds (`τ_ml`, `τ_dm`).
- **History Dedup (`V2-17`):** 90-day lookback across 3 cheap layers (exact PDF SHA-256 + thread/anchor/period keys → local TF-IDF cosine similarity → borderline Decision Model tie-breaker) so new billing months are never misclassified as duplicates.
- **Mixed-Sender Guard (`V2-30`):** Compound `(sender, sub-intent)` classification; `τ_delete_from_trusted ≥ 0.95` + zero transactional anchors required; promos go to **Bin**, never **Spam**.
- **Spam Rescue Watchdog (`V2-31`):** 15–30 min background read-only `[Gmail]/Spam` scan (`EXAMINE`, no remote images/pixels) with SPF/DKIM/DMARC anti-spoof checks; surfaces quiet review pill; owner-approved `mail.unspam`.
- **Workspace Context Cards (`V2-38`):** One compact canonical `context_card` record per workspace (~200–400 words, owner-locked Pinned Facts, hard Codebook leak check on save) injected compactly (~250–500 tokens) into routing/drafting.

---

## 8. Wave Phasing & Explicit Drop/Ignore List

| Wave | Scope |
|---|---|
| **Wave 1 — `V2 Core`** | Seamless Mac login + native picker IPC + local `qpdf` cleanup + Oracle staging loop (`GB1`), canonical single-truth `security_invoker` views + zero-dep SWR + sub-50ms (`GB2`), refactored IA + `⌘K` + Gmail tabs/labels + `Last pulled` (`GB3`), unified `GDrive \| Mac \| Both` India FY filing (`GB5`), 4-tier Smart Router + structural-only Local ML + ZDR Decision Model + 3-way study + Workspace Context Cards (`GB6`), 5-step Proposal Command Center + inline previews + Patient Codebook toggle (`GB4`), History Dedup + Mixed-Sender + Spam Rescue (`GB7`), Digest + Open Loops + `+ New → Email` + Bank/UPI/NetBanking/Subscriptions/OTP parsers (`GB8`), live `MyBox → LifeMap` + editable `Outbox` (`GB9`), basic `+ New → Capture` + iPhone Shortcut + Zoho 4-stage deal tracker + Python worker slot + adaptive Tablet/Phone PWA polish (`GB10`). |
| **Wave 2 — `V2.1`** | Multi-line `Snippets` (`V2-28a`), AES-256-GCM `Vault` (`.nbvault`, `V2-28b`), restricted `/mcp` server (`V2-35`), Mac `Inbox-Drop` + OCR → `.docx`/GDoc reply + flyer extractor + `pgvector` semantic search (`V2-37`), Self-Improving Neuro-Symbolic Parser + Paper #2 (`V2-27`), Department context overlays + proposal-gated `"Update Context?"` diffs (`V2-38`), line-by-line bank PDF reconciliation, 1-click India FY CA Zip/CSV Pack, Travel/Warranty/Compliance/CME parsers, `List-Unsubscribe` hygiene. |
| **Later** | Native **Finance & Wealth Pack** (porting domain logic from `evesh-wealth` onto canonical Postgres — never merging Flutter/Supabase raw), multi-user/SaaS, built-in Chromium browser tabs, WhatsApp/Telegram channels, Creator Studio (Phase 3), `@agent` workers, Clinic FHIR/DICOM/MedGemma & other profession packs. |

**Explicitly dropped / do not build:**
- Separate top-level `Today`, `Approvals`, `Cleanup`, `Rules` screens and static Settings PDF-path box.
- Gmail **`delete attachment`** action (replaced by `"Don't save"`).
- Default 1-click **`Delete forever`** (single-item explicit confirm only; default is 1-click `Ignore & Bin`).
- Manual **GitHub Projects v2** board dragging (use `"V2 Core"` Milestone + `Closes #N`).
- **Local preview** workflow (`V2-23` uses Oracle VM `staging` container only).
- Server-side scraping of login-walled Instagram / X / paywalled sites (use device-side Shortcut screenshot/caption).
- Raw Flutter/Supabase merge of `evesh-wealth`.
- Self-hosted CPU Decision Models (`laya:en`).

---

## 9. Approved Dependencies (`V2 Core`)

| Package / Layer | Status | Reason |
|---|---|---|
| **Runtime dependencies (`server/`, `web/`, `mac/`, `presidio/`)** | **ZERO new packages** | TOTP/scrypt via Node `node:crypto`; SWR memory cache built in-house; Hono built-in `compress()`; Google Drive REST via native `fetch()`; pure-TS online ML classifier; OpenRouter Decision Model via existing transport. |
| **`@playwright/test`** (`web/` `devDependencies` only) | Approved (brief decision 67; `V2-23`) | Automated Desktop / Tablet / Phone E2E and viewport checks inside Draft PRs (`GB1`). |

---

## 10. Verification & Staging Loop (`V2-14`, `V2-23`)

- **Bundled Mac block (`GB1`):** All Wave 1 `mac/src/` changes (Keychain Cloudflare token injection, Electron login, native folder picker IPC, local `qpdf` temp-dir cleanup in `finally`) ship inside **one single `.dmg` build**. Blocks `GB2`–`GB10` touch only web/server/presidio and update via `Cmd+R`.
- **Oracle VM `staging` container (no local preview):** Isolated synthetic DB deployed per Draft branch (~30s). Cloud agents do **not** deploy directly; stop and obtain owner authorization (or hand the owner the 1-command staging step) so the owner verifies live staging before spending a CodeRabbit slot.
- **Draft-first review discipline:** CI (`checks.yml`, secret scan, Playwright viewports, `<50ms` benchmark) + independent adversarial subagent (`AGENTS.md` §1–7) + free Draft bots (Codex, Gemini, Qodo) FIRST → promote **at most 1 Ready PR per ~60 min** for 1 CodeRabbit review → batch all fixes in 1 push. Never push to `main` or self-merge.
