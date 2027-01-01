# NamBox — brief for grilling

> **The record, from 2026-12-13 (round 92).** This file began as an export of the Claude Doc "NamBox — product notes and decisions", which is now frozen. Every new decision and Updates log row is made here, through a pull request.

Consolidated on 2026-12-05 from rounds 1–43. This file is the live record. The full discussion, designs, use cases and sources stay in [`product-notes-history.md`](product-notes-history.md) (rounds 1–43, frozen).

## How to use this brief

- **Decided** = the owner said so. **Proposed** = Claude's recommendation, not yet confirmed. **Open** = needs an owner answer.
- Decision numbers (1–139) and question numbers (Q1–Q80) are kept from the history, so references still work. Merged duplicates share one row.
- Grill in the order of section 6. Each answer changes a status here and adds a row to the Updates log below.

**Updates log**

| Date | Round | What changed |
| --- | --- | --- |
| 2027-01-01 | 134 | **Wave 2 (`V2.1`) 100% Landed across all tracks (`PR #204`–`#208`):** CI `python-workers` (`finance-worker` + `pdf-unlock` unit tests) & Arm64 `pdf-unlock` image build + `--profile pdf-unlock` compose check (`#204`, `8e7a9c7`, 8 required CI jobs); Lazy Department Context Overlays + proposal-gated `"Update Context?"` diffs (`V2-38`, `#208`, `2c4492d`, canonical `department_context_card`, `context.update_diff`, owner-locked `pinned_facts`, stale-proposal version binding, C3 leak checks, PHI/Clinic/Vault hard blocks); Zero-Knowledge AES-256-GCM Encrypted Vault & `.nbvault` v1 (`V2-28b`, `#207`, `b9fa7e2`, `/vault`, `vault_item`, `eraseRecordHistory`, async 64 MiB capped `scrypt`, WebCrypto PBKDF2 + header-bound AAD, 11 MiB authenticated import, 2-step delete, 30s clipboard auto-clear, deterministic wipe); Restricted Streamable HTTP `/mcp` Server + OAuth 2.1/PKCE (`S256`) (`V2-35`, `#206`, `ae48bd5`, `mcp_client`, browser consent, JSON-RPC 2.0 batch/notifications, hard-denied `Clinic`/`Patient`/`Classified`/`Vault`/PHI, Codebook redaction + 100k-char fail-closed bound, proposal-only writes `mcp.capture`/`mcp.task`/`mcp.reply_draft`, Kill Switch `503`, narrow CF Access bypass docs in `deploy/README.md`); and Google Drive `Inbox-Drop` (24/7 cloud-first, `W2-D7`) + approval-gated OCR→Doc export (`doc.export_gdrive`, native Google Doc & pure-TS OOXML `.docx`) + Privacy-First Hybrid Semantic Search (`V2-37`, `#205`, `c0d9b0c`, `VectorBackend` interface ready for future `pgvector`, Indic Unicode support, pre-ranking SQL privacy CTE, `CommandPalette` Semantic toggle). |
| 2026-12-31 | 133 | **Wave 2 (`V2.1`) `W2-D3` landed & `W2-D7` locked (recorded in §4.N):** Dedicated Left-Sidebar `Finance` screen & Inbox bridge (`W2-D3`) landed on `main` (`PR #202`, `63c6fe6`, `/finance` with Invoices, Bank Statements, Reconciliation, Imprint Layouts, & Transient PDF Preview); owner locked **`W2-D7`** replacing `Mac Inbox-Drop` (from `V2-37`) with **Google Drive `Inbox-Drop` (24/7 cloud-first)** so drops work 24/7 even when the laptop is closed (e.g. from iPhone/mobile), with server-side OCR → Doc / `pgvector` indexing against the Drive drop folder while optional Mac local filing remains intact. |
| 2026-12-30 | 132 | Owner locked Wave 2 (`V2.1`) Finance, Imprint, Snippets & UX decisions (`W2-D1`, `W2-D2`, `W2-D4`, `W2-D5`, `W2-D6`, plus Snooze/Calendar local-time default, recorded in §4.N): vendor-neutral parse-only `finance-worker/` JSON v2 contract in exact integer paise (`W2-D1`), provider-agnostic `AccountingConnector` (`zoho_books \| odoo \| tally_prime`) behind §11 `action_proposals` (`W2-D2`), Rule 6-approved opt-in RAM-only `pdf-unlock` sidecar pinned at `PyMuPDF==1.28.2` (`profiles: ["pdf-unlock"]`, `read_only: true`, `256M` cap, `internal: true` network, tenant `allow_server_pdf_unlock` defaulting to `false` so Mac-only `qpdf` remains default, `W2-D4`), compile-once `Imprint` pure-TS PDF JSON Recipe Engine + fail-closed 0-paise Arithmetic Linker stored in canonical `parser_template` (`W2-D5`), Multi-Line `Snippets` (`V2-28a`, `/snippets`, `Cmd+Shift+S` Quick-Pop & `EmailTab` insert, `W2-D6(a)`) and CA FY Zip/CSV Export & Bank Reconciliation (`V2-21` Part 2, exact integer paise, formula-injection neutralization, `W2-D6(b)`), and defaulting Snooze & Calendar pickers to current local date/time (`#200`). (`W2-D3` reserved; not yet merged on `main`.) |
| 2026-12-28 | 131 | Owner locked Round-3 Staging QA, AI Pipeline & Architecture decisions (`D1`–`D19`, `R3-01`–`R3-22`, recorded in §4.M): 4 separate Sidebar filter dropdowns (`Workspaces`, `Label (Email)`, `Label (NB)`, `Tags`) backed by one canonical Postgres `TaxonomyService` (`D1`), immutable workspace `key` for display-only rename + premature `Department` UI removed (`D2`), active taxonomy injected into LLM prompts with locked Workspaces/Email Labels and `+ Create & apply` proposed chips for new tags/NB labels (`D3`), async 10–25 batch runner (`202` + SSE) + `BudgetService` with `queueOnPause: false` (`D4`), sender-grouped unchecked-by-default `Bulk Clean-up` tab capped at 50/sweep (`D5`), 3-tier DKIM-verified `mail.unsubscribe` ladder (`D6`), NamBox-only Snooze (read-time SQL + SSE ping + auto-unsnooze on thread reply) & canonical `calendar_event` + `.ics` (`D7`), 4-layer DPDP/HIPAA-safe Rolling Context (`~800 tok`, zero new DB tables, `D8`), Reply Attachments (`10 MiB/file`, `18 MiB` raw, strict allowlist, persistent AES-256-GCM volume, `D9`), explicit Rule 6 security boundary sign-off (`D10`), zero new dependencies & zero SQL migrations (`D11`), Frozen `V2-01` Patient scrubber restored with Presidio + HIPAA-18 + Indian IDs + strict C3 + optional Local-Only Patient AI toggle (`D12`), Approve-time Local ML training + Decision Model slot + `SmartRouter` winning engine tab (`D13`), canonical Living `story` timeline cards (`D14`), Left Sidebar `Snoozed` & `Calendar` top-nav links with badges (`D15`), 1-click Top Prime Icons + composite 3-signal safe learning fingerprint (`D16`), provider-agnostic `Email Labels` / `Email Disposition` naming + vendor-neutral system prompt (`D17`), Recipient Profiles (`To`/`Delivered-To`/`+alias` → owner NB Label + anonymous AI alias/role + optional Workspace/subfolder, `D18`), and Self-Improving TypeScript Template Parser (`parser_template`, `<1 ms`, C3-checked, self-healing on drift, `D19`). |
| 2026-12-23 | 130 | Owner locked Decision 250 (Decided, extends Decision 249 and `AGENTS.md` Workflow Steps 4, 5, 7): **Autonomous Overnight Wave Policy**. When the owner gives one upfront wave/goal authorization (e.g. `/goal Run Wave C autonomously`), agents may automatically promote and squash-merge PRs without per-PR prompts once all gates pass (7/7 CI green, Playwright 3-viewport E2E for code PRs, independent v2 3-Pass + Reflexion adversarial review `CLEAN`, risk-tiered CodeRabbit review/re-review complete, `0` unresolved threads). Docs-only / small / low-risk PRs skip CodeRabbit once adversarial review is `CLEAN` + CI green; core/security PRs drain through CodeRabbit's hourly slot (re-reviewing only after Major/Critical fixes). Oracle VM `staging` verification batches into one combined wave-end check on `main` before production deploy. Agents still stop and ask on 4 hard triggers: new dependency/paid service, unlocked schema/PHI boundary change, Open/contradictory spec question, or destructive action / 2x failed gate. |
| 2026-12-21 | 129 | Owner approved Decision 249 (Decided, refines `AGENTS.md` Workflow Step 7 and Decisions 109/113; Rule 5's *"Never merge your own pull request"* ban and Decision 234's review routine stay intact): once a Ready PR passes all CI checks, required reviews/re-reviews are clean (not merely rate-limited), staging is verified where required, and zero threads remain unresolved, agents offer a one-click merge option (direct GitHub merge link or explicit owner-approved merge prompt) and may run `gh pr merge` **only** after the owner explicitly approves merging — never self-merge. Standing workflow rules live in `AGENTS.md` Steps 4–8 (single source of truth, pointed to from `docs/cloud-development.md`). |
| 2026-12-19 | 128 | Owner locked NamBox V2 design (13/13 grill-me complete, `V2-01`–`V2-39` recorded in §4.L; spec `docs/superpowers/specs/2026-12-19-v2-core-design.md`, build plan `docs/superpowers/plans/2026-12-19-v2-core.md`): Wave 1 (`V2 Core`, 10 vertical Goal Blocks) and Wave 2 (`V2.1`) follow First release; `V2-01` Codebook generic case questions target India DPDP Act 2023 + Rules (May 2027) and HIPAA Safe Harbor (18 identifiers); `V2-04`/`V2-15`/`V2-16` upgrade the 1,000-email study to a 3-way blinded shadow comparison (`Option A/B/C`, 1-in-10 reveal, nullable `true \| false \| null` outcomes, up to 2 hosted calls under the separate $50/mo study budget); `V2-12` (Q3) explicitly supersedes round 72's blanket learning exclusion (line 213) strictly for non-identifying structural features only while keeping `phi = true` out of study telemetry; `V2-25` locks single source of truth (zero duplicate tables, bounded-TTL auto-flushed caches); `V2-14` adopts vertical Goal-Block issues in the `"V2 Core"` Milestone (`Closes #N`, skipping manual Projects v2 board dragging); `V2-23` locks Oracle VM `staging` container verification + Playwright E2E (no local preview); `V2-39` adds muted `Last pulled 02:47 AM` beside Inbox Refresh; 6 synthetic V2 screens added to `design/canvas/`. |
| 2026-12-17 | 127 | Owner hosting & backup decisions (247–248, Decided): keep NamBox isolated in its own Free Tier Oracle Cloud compartment (`nambox`, dedicated 1 OCPU / 6 GB RAM / 50 GB Arm VM with budget/limit email alerts, without upgrading to PAYG) so other projects stay separate; support Cloudflare R2 (10 GB free, $0 egress) alongside Oracle Object Storage for F3 encrypted backups. 231 rows in §4 are now Decided (0 Proposed, 0 Open). |
| 2026-12-16 | 126 | Owner decisions on the final 9 future profession pack rows (all "yes please", for later): 33/34 (Creator), 29 (Industry/Tile), 30–32 (Sales), 36 (Gov), 39–41 (Law), 101 (Hospital), 102 (Course), 103 (Business/Manufacturer), and 64–66 (Developer). All 229 rows in §4 are now Decided (0 Proposed, 0 Open). |
| 2026-12-16 | 125 | Owner decisions on the 12 parked infrastructure/AI/dev rows (all "yes", kept for later): 53, 120, 122, 45–47/37, 104, 105, 20 ("MedGemma or similar"), 38, 70, 111, 143 (deferred), and 144 (deferred). Only the 9 future profession packs remain Proposed. |
| 2026-12-16 | 124 | Owner decisions on the final 6 unparked proposals: 107 ("ok"), 108 ("ok"), 116 ("ok"), and 117 ("ok") approved; 143 (`ai-memory`, "ok differed as of now") and 144 (Pocock SOP, "differed antigravity gemini skills being used as of now") deferred/parked for later. All 205 active rows are now Decided (21 parked/deferred for later, 0 open). |
| 2026-12-16 | 123 | Owner decisions on rows 55 ("ok"), 78 ("ok"), 84 ("ok"), 88 ("ok"), and 136 ("ok"): pack views, life-map/daily-note navigation, tag promotion, 13 facets in 3 layers, and Raycast snippets/password manager. |
| 2026-12-16 | 122 | Owner decisions on rows 50 ("AGPL parts REQUIRES owner approval after thorough r & d"), 43 ("ok"), 49 ("ok"), 35 ("ok"), and 110 ("ok"). |
| 2026-12-16 | 121 | Owner decisions on rows 76 ("ok"), 80 ("ok"), 83 ("ok"), 98 ("ok"), and 82 ("ok"): typed/faceted tags, field types, universal view action bar, and read-only folder export with per-entity encryption. |
| 2026-12-16 | 120 | Owner decisions on rows 21/112/114 ("ok", without Hermes per round 109), 113 ("ok", adding `pr-review-orchestrator` adversarial review), 109 ("ok"), 115 ("ok"), and 27 ("ok"). |
| 2026-12-16 | 119 | Owner decisions on rows 140 ("ok"), 44 ("ok"), 48 ("ok"), 121 ("ok"), and 145 ("ok"): urgent-action cards, isolated browser agent (no PHI), typed MCP adapters, 12-stage content pipeline SOP, and Life OS renewal tracker/rituals. |
| 2026-12-16 | 118 | Owner decisions on rows 56 ("ok"), 81 ("ok"), 86/96 ("ok"), 61 ("ok"), and 62 ("ok"): record pages & Today home, privacy-up-only tagging, hybrid search with pre-ranking privacy filter, and desktop companion + safety rules. |
| 2026-12-16 | 117 | Owner decisions on rows 67 ("ok"), 52 ("yes", noting packs include custom workflows, agents, and skills designed by the user), 119 ("yes"), 100 ("yes"), and 54 ("yes"). |
| 2026-12-16 | 116 | Owner decisions on rows 18 ("yes"), 68 ("yes"), 71/63 ("sure"), 95 ("ok"), and 85 ("ok"): modular monolith, portable Postgres/RLS backend, React web + PWA first + Tauri desktop (Electron for first release), Postgres from day one, and JSONB + generated columns. |
| 2026-12-16 | 115 | Owner decision on row 17: TypeScript and Postgres, with Python only for machine learning and documents, not Rust ("yes"). |
| 2026-12-16 | 114 | Owner decisions on rows 130 ("yes"), 51 ("yes"), 72 ("ok"), and 75 ("yes"): piece-by-piece switch from OneOS, one platform with profession packs, server/personal modes with tenant IDs from day one, and email cleanup + PDF autopilot (AI suggests, never deletes). |
| 2026-12-16 | 113 | Owner decision on row 19: HIPAA and DPDP as per-tenant compliance profiles on one core ("Yes. #19"). |
| 2026-12-16 | 112 | Owner decision on row 28: build the compliance-ready core now (isolation, keys, audit, roles, consent table) and heavy modules later ("ok"). |
| 2026-12-16 | 111 | Owner decision on row 242: add direct logins to AI providers (such as Gemini or Grok) alongside OpenRouter so work files can move between them ("yes"). |
| 2026-12-16 | 110 | Owner decision on row 23: no IT policy restrictions on connecting work/job email ("no restrictions i can use all emails"), closing the last Open row. |
| 2026-12-15 | 109 | Owner review, batch 4: agents. 59 approved; 127, 128 and 129 dropped: in the owner's words, NamBox doesn't need Hermes, and any outside assistant connects later through NamBox's own connection point (60); 42 approved, with browser automation after the first release |
| 2026-12-15 | 108 | Owner review, batch 3: AI tools and agents. 106 rewritten: the AI rules stand, evals run in Vitest, and Promptfoo and Langfuse are not added now; the research module (45–47, 37) parked for later; 58 and 60 approved. 142 (Apple's on-device model) approved as an optional extra for later, outside the study |
| 2026-12-15 | 107 | Owner review, batch 2: AI and privacy. 69 approved for codebook / de-identified requests, with cost per customer later and fixed-monthly Gemini and Grok sign-in plans added as gateway providers (tokens and estimated API cost logged, monthly fees counted, separate from the OpenRouter caps, zero-retention calls kept on OpenRouter); 132 rewritten to match the codebook and to move own models to later; 133 rewritten: rules first plus one AI suggestion per mail during the study; 97 approved and named Cascade Learning, with broken rules sent to the owner; 141 approved for the first release, with browser reading of other accounts later |
| 2026-12-15 | 106 | Owner review of the Proposed rows, batch 1: rows already overtaken. 77, 137 and 124–125 dropped ("no"); 25 rewritten to match 179 and 208 ("change"); 134 approved with wording matching the codebook rules of 198–200, so patient mail goes as a generic case question. The owner parked 18 rows that only later work needs (Letters, Website, later packs, billing, model workshop and others): they stay Proposed and are marked parked |
| 2026-12-15 | 108 | "Delete forever" now wipes the mail's older copies, proposal snapshots and telemetry link through one audited erasure path; saving drafts moves to B4 (246). |
| 2026-12-15 | 107 | Approved Gmail changes stay "approved" until the mail runner makes them in Gmail, then show "done" or "failed" (245). |
| 2026-12-15 | 106 | A mail deleted in Gmail is not put in NamBox's Trash; NamBox only notes that it was deleted (244). |
| 2026-12-15 | 105 | The owner agreed the mail reader holds possible patient mail, keeping only where it sits in Gmail, until encrypted patient storage exists (243). |
| 2026-12-15 | 104 | The owner chose how the AI keeps its memory across models: a work file kept in NamBox, the main way, with stable-first requests, one model per task and short summaries (241). Requests are built stable-first from C5 on; the work file comes with the Creator studio. Direct log-ins to Grok or Gemini are proposed, not decided (242). |
| 2026-12-15 | 103 | The owner approved how secrets are stored (240): sealed by the server with AES-256-GCM, versioned keys, the master key from Oracle's vault. Envelope encryption is looked at again in F2. |
| 2026-12-15 | 102 | The owner settled a naming mismatch between §11.1 and the client contract: version sources use the contract's names, the latest (239). |
| 2026-12-15 | 101 | The review routine (234) becomes a reusable skill, `ai-review-routine`, with no NamBox names in it. It lives in the owner's public skills repository, `drnambison-skills`, for anyone to use, with a copy in `.claude/skills/ai-review-routine/` for agents here. The owner first chose CC BY 4.0, then moved it to MIT with the rest of that repository, separate from NamBox's AGPL (238) |
| 2026-12-15 | 100 | The owner approved how old telemetry rows are removed (235), and that the SOP log is kept forever so the SOP list stays rebuildable (236); and approved `@types/node` for the server (237): only a separate purge role may delete, and only rows past 24 months or inside a named phi migration; the app's own role can never delete. Raised by CodeRabbit's review of the S2 status note (pull request 86). |
| 2026-12-14 | 99 | The owner chose to keep CodeRabbit on its free open-source plan, with no paid seat (233), replacing the paid seat in 205. Reviews come about one an hour; fixes are pushed once per round of comments. Paying per review (about $1 each) stays an option if waiting slows the build. The owner also approved a review routine (234): drafts while building, free reviewers first, tiny tickets batched, one CodeRabbit review per pull request. The CodeRabbit CLI is for the owner's Mac only |
| 2026-12-14 | 98 | The first release build plan merged (pull request 39): 42 tickets, now issues 40–81 in the First release milestone. Two owner decisions with it: mail tests use a pretend mailbox written in the tests (230), and tickets become issues only after the plan is approved (231). The owner also approved TypeScript and Vitest for the server (232) |
| 2026-12-14 | 97 | The owner set the AI budgets — $50 a month for ordinary use and a separate $50 for the study's holdout (222) — and that NamBox asks before spending past either (223). The study length changes from twelve months to "3 months or 6 months or 1000 email study target" (224), read as 1,000 holdout mails or 6 months, whichever first, with a first look at 3 months (225, confirmed by the owner). Both are recorded as a dated amendment to the pre-registration, before any row was written. Also: `import` is no longer listed as a proposal origin (167). The owner then went through Claude's ten Proposed calls one by one and approved all of them: 209 with two changes (out-of-list AI answers are shown, not discarded; unmatched codes go to the owner to map or mark as made up), 214 with memory kept as low as possible (about 2 GB). New: a Clean-up list that moves ticked mail to Gmail Trash in one approval, never deleting forever in bulk (226); PDF unlocking stays on the Mac for the first release (227) Finally, the owner replaced the pre-registered holdout with a side-by-side study: every mail gets an AI proposal and a rules proposal and the owner chooses, measuring how early the system learns (228), with random order and a blind tenth as safeguards (229); the study is 1,000 mails or 6 months |
| 2026-12-14 | 96 | The MVP grill: 29 rounds with the owner, recorded as section 4.K. The first release is a cloud app that reads Gmail and, after approval, sends and changes it (all nine actions), plus a minimal unsigned Mac app that files PDFs; it replaces Phases 1 and 2 as a "First release" milestone (219), with the order kept open to change. Workspaces are views of one database filtered by tag (182). AI from day one through the owner's **codebook**: identities never leave the server, the AI sees roles and facts and answers fixed questions; patient mail goes only as a generic case question (198–200), overturning round 83's read-only IMAP and patient guard. OpenRouter with zero retention (settles C4 for now); the owner's Oracle server behind a Cloudflare tunnel; app password locked with its key in Oracle's vault, OAuth before selling (208). Selling to doctors is a goal; AGPL plus a paid licence and the NamBox trademark (202); the name stays NamBox (203). Success: 400 unread sorted in a week, no PDFs in Downloads, two papers. Design: docs/superpowers/specs/2026-12-14-mvp-design.md |
| 2026-12-13 | 95 | The owner started the Phase 1 web client in parallel with Phase 0 (176), chose a typed client copying 11.7 answered by an in-browser stand-in that enforces the approval guards (177), and defined the kill switch: outside actions blocked, content approvals, edits and refusals still allowed, a plain audited toggle that will also pause agents (178). The client design reads the sidebar as settled by round 89 and the canvas Outbox's Waiting state as drift per round 82; the Phase 1 Outbox is read-only, since the state machine has no hold. Raised, not decided: which code a no-op caught at approval returns (#4), and refusal reason codes (#14) |
| 2026-12-13 | 94 | The owner renamed the Cascade **Cascade Learning (CL)**, positioned as new research in harness engineering; the academic description stays a cost-aware cascade with rule distillation. The engines now carry plain labels — coding → ML → AI — and the summary line "rules for facts, learning for habits, AI for language" is added to the Cascade and to the routing examples. Name collision with Cascade-Correlation and Deep Cascade Learning recorded, with how to manage it. Also: NamBox moves to its own Claude Code project rooted at the repository folder |
| 2026-12-13 | 93 | Three owner decisions. (1) **Phases:** section 2's plan is confirmed as the build order — Phase 0 week zero, Phase 1 thin core (now including the Electron desktop shell with browser tabs, per round 82), Phase 2 read-only email, Phase 3 Creator studio, then later phases; this also settles conflict C2 as recommended. Each phase is a GitHub milestone. (2) **Kanban:** development runs on a GitHub Project board; requirements are broken into issues with a task-contract template, and later phases get their tickets from SOP phase 5 (to-tickets), not up front. (3) **Every pull request is reviewed by several AI reviewers** — CodeRabbit, Codex, Cursor Bugbot and Gemini Code Assist (Google's GitHub reviewer, standing in for Antigravity), with Grok Build run before a PR is opened. This replaces SOP rule 1 (one reviewer per job). Their comments are advice: the builder answers each one, and only the owner merges. `main` is protected: changes only through a pull request, no force-push, all review conversations resolved |
| 2026-12-13 | 92 | The owner made the GitHub repository the record. The Claude Doc is frozen; brainstorming, specs and plans from the superpowers skills now live in `docs/` |
| 2026-12-13 | 92 | Doc frozen. The owner made the GitHub repository nambox the record; further rounds are logged in its docs/product-notes-brief.md |
| 2026-12-13 | 91 | Public GitHub repository nambox created on the owner's instruction: brief and history exported, 28 screen sources plus HTML and PNG renders, AGENTS.md as the one agent file with CLAUDE.md and GEMINI.md importing it, cloud-development rules. Open: whether this doc or the repository Markdown is the record from now on |
| 2026-12-13 | 90 | TeleDrive dropped. Sidebar on all 23 desktop screens gets the NamBox name and logo back, a collapse button, the earlier full-width workspace picker, Search as a place, and shaded section labels. Proposed: Gemini as one async model provider (video, audio, long documents, cheap bulk drafting) on the paid tier only and never with patient material; MedGemma on the owner's server as a candidate local model for patient material, assistance only; Antigravity as a build-and-test tool on the public repository with synthetic data, not part of the product |
| 2026-12-13 | 89 | Owner decided the sidebar order (places, Favourites, Boxes with Action and Knowledge, Agents, More; boxes replace Utilities), an adaptive multi-device app, and an always-uncluttered sidebar. Redrawn on all 23 desktop screens, light and dark: compact header with workspace and search, four places, apps as one icon row, Favourites, Boxes, collapsed Agents, More, and a one-line footer; Settings menu opens from the gear. Drew the phone form of WhatsApp: share from WhatsApp into a NamBox sheet, reply opened in WhatsApp with the draft. Proposed for media on TeleDrive: non-patient media only, encrypted before upload, a second copy elsewhere, a stub with checksum in the vault; TeleDrive's own maintenance is in doubt |
| 2026-12-13 | 88 | Sidebar redrawn on all 21 desktop screens, light and dark: PACKS replaced by drag-reorderable APPS tabs (Hospital mail, WhatsApp, Telegram, Notion, Slack, Open an app), Today and Life map kept, status line shows Gmail by IMAP, boards heightened. Boxes versus Utilities, an Agents section and the open workspace menu were not applied because they are undecided. Proposed for Q51: a NamBox Telegram bot locked to the owner and run by Hermes, capturing text, voice, photos, links and a daily-note thread into the Inbox and giving briefs, reminders and nudges; approval stays in NamBox, no patient material through the bot because bot chats are not end-to-end encrypted, and personal Telegram chats stay in the tab |
| 2026-12-13 | 87 | Drew the WhatsApp tab · action panel screen beside the mail tab: read-only, three bracketed messages from a patient picked as one run and joined to the panel by tint and number, a local-model-only patient marker, filing to the patient record and holding a slot as automatic actions, a reply drafted for the owner to send with tablet advice left to the owner, and the sketch's Send to # replaced by Tag and place with a separate workspace picker. #PaMo left out until the owner explains it. Light only |
| 2026-12-13 | 86 | Drew the Browser tab · action panel screen on the canvas at the owner's request: an APPS section of drag-reorderable tabs in the sidebar, an occasional mail account in a tab with three picked rows, the focused row joined to the action panel by accent bar, tint and shared number, a resizable panel with summary, automatic and manual actions, a reply drafted into the page for the owner to send, @agent hand-off and a local-only patient row, and a Stop the agent control. Light only; the mail page is drawn simplified |
| 2026-12-13 | 85 | The owner decided Electron now for the desktop shell, with a plain React interface kept portable to Tauri 3's Chromium runtime once stable, and Rust for Obscura and heavy local modules. Round 84's desktop and cloud split stays Proposed |
| 2026-12-13 | 84 | The owner asked why Electron rather than Rust, and what the cloud app then achieves. Proposed answer: Tauri 2's macOS web view offers no DevTools protocol and is not Gmail's supported browser, and Tauri 3's Chromium runtime is alpha with an open Windows sandbox item, so Electron now, with a plain React interface that can move to Tauri 3 once stable, and Rust for Obscura and heavy local modules. The desktop is eyes and hands (signed-in tabs, agent-browser, action panel, local files; sign-ins never leave the Mac). The cloud is memory, clock and approvals: Postgres with versions and audit, IMAP while the laptop is shut, schedules, Hermes and agent jobs, Obscura, outgoing mail, backups, phone access to Today, Inbox and approvals, and server-side models for patient material |
| 2026-12-13 | 83 | Decided: read-only IMAP for Gmail plus tabs for occasional mail accounts, closing round 82's arrival gap; browser use through an agent skill, on user-selected rows only, per-row summary and an automatic or manual action, covering video, screenshots and web clips; WhatsApp read on selection; patient data for research and assistance, final call the user's. Proposed combination: an Electron desktop app with real Chromium tabs (Tauri ruled out because macOS's web view offers no DevTools protocol), Vercel agent-browser attached to those tabs as the hands, Mastra running the @agents with results returned as proposals, and Obscura on the VPS reading public links. Kitesurf deferred because it is stateless, cannot play video and sends pages through Cloudflare. Guards: page text never instructs the agent, outgoing actions stay proposals drafted into the app's compose box, patient pages never reach a cloud model, and research use still needs consent or ethics approval |
| 2026-12-13 | 82 | The owner decided where NamBox lives: beside the user's apps, each opened in a built-in browser tab in the left sidebar, signed in by the user and remembered by that browser, with no per-app connector. The Inbox stays for local files, text, images and links. Today and Life map stay. The inbox flow follows the doc, so the canvas Outbox's Waiting state is drift. WhatsApp is read only on selection. Patient data is to be used for clinical assistance after identifiers are removed. This overturns decision 141's refusal of webmail in a browser and C3's web-app-on-the-VPS shape, brings decision 61's desktop shell into the core, and replaces decision 44's server browser agent for this use. Four points are left Proposed: an optional IMAP feed so Today, learning and measurement still see arrivals; drafts written into the app's compose box with the owner pressing Send; a maintained reader per app; and three tiers for patient data, with summaries and payment history kept on the owner's server, decision support cited and confirmed, and the learning engine still barred |
| 2026-12-13 | 81 | The owner's Browser use sketch read and recorded as Proposed: Gmail and WhatsApp as tabs with a resizable, draggable action panel growing out of the selected row, @agent assignment, and a message selection sent to hashtags. It confirms round 80's row-to-panel link and fits decision 58 and the Cascade. It raises five open points: whether NamBox sits beside the source apps or pulls everything into one inbox; that Gmail and WhatsApp cannot be framed, so this is an extension side panel or a remote browser; WhatsApp automation risks the account and has no authorized connector; #patient makes the selection phi, which decision 44 and round 72 keep away from the browser agent and the learning engine; and Send to # mixes filing with sending while #clinic is a workspace, not a tag |
| 2026-12-13 | 80 | The Inbox UI reviewed against eight real apps at the owner's request; suggestions only, nothing redrawn, all Proposed. The workspace switcher gains All workspaces and New workspace, with pack installation deferred because packs are out of the first release. Packs should leave the sidebar but "Utilities" is the wrong replacement, since calendar, tasks and notes are the Action, Knowledge and Memory boxes; showing boxes would close the box-naming question. Today is in the first-release core, so it is proposed to fold into the Action box rather than be removed. No Chats section exists in the doc; agents do (7 Decided, 58–60 Proposed) and skills live inside an agent. The sidebar is drag-reorderable, hideable and sectioned as a per-person preference. The selected row joins the right panel by accent bar, tint and notch, with J/K following. The owner's flow differs from both doc and canvas on two points: a proposal is not yet acted upon, and the canvas decides internal changes in the Inbox and outgoing ones in the Outbox while the doc puts the Outbox after approval |
| 2026-12-13 | 79 | Three owner points on the canvas and one on building. File and placeholder names are now always human readable: nine boards renamed to what they show, and the new screens' machine ids replaced with readable labels. The sidebar is recorded as never designed and therefore Open: workspace, packs and saved views were drawn as three equal groups, "Clinic" appears as both a workspace and a pack, a pack is a capability rather than a destination, and the packs system is out of the first release; the proposal is scope switcher, places, then kinds with their saved views nested beneath. The Inbox table's view strip gains state on Filter, Sort and Group and a Fields control with its panel open, covering visibility, order and row height, with a sensitive field showable as a column but absent from every condition. The owner also raised building screens on the decided stack; that is a new codebase on React and Postgres (146, 147), not this repository, whose own rules pin FastAPI, Jinja and HTMX, and week zero is not yet locked |
| 2026-12-13 | 78 | Five screens drawn for parts of section 11 the canvas had never shown, no decision changed: the proposal builder, action receipts, the refused write, the saved-view editor, and bulk import staging. They are a new canvas row below the adaptive set, 1360 by 1020 each, light only. What they commit to visually: a proposal is one decision with no partial approval and an edit rebuilds it with a new hash; an outside action writes a receipt and never a version, a failure is an outcome, and sending is not revertible; a refused write names which of the five codes it is and never re-bases the held edit; a view holds facet references and non-phi literals, fixes one kind, bars a sensitive facet from any condition, and pins id last in every sort; an import approves one job by its fingerprint, writes in chunks and reverts by id. Seven items from the overview are still undrawn, the facet registry, the degraded view, Trash with the three-way delete, audit verification, the learned-rules list, the AI touch rate, and the adaptive set past Today. The naming stays Inbox / Record / Outbox because round 68's eight boxes remain Proposed |
| 2026-12-08 | 77 | The owner agreed to the ten per cent holdout, closing the last of round 75's four exposures. Ten per cent of eligible shapes keep going to the LLM for the full twelve months and are never promoted, accepted knowingly as the price of a comparison that survives review. One methodological constraint is recorded with the agreement: the share is fixed for the window, so changing it part-way invalidates the arm comparison and a change of mind means a new window rather than a new percentage. The share is carried in the pre-registration and on every telemetry row through seed\_version. With that, telemetry is authorized, its home, erasure rule, retention and shape identity are settled, and the holdout is agreed; the only thing still owed before the first row is written is the STATUS.md entry naming telemetry's scope and this authorization, which belongs in the repo and not in this doc |
| 2026-12-08 | 76 | The owner authorized telemetry as a week-zero scope item, and four points are settled with it so that it reads as a scope decision rather than an open invitation. It lives in its own telemetry schema inside the same Postgres and the same tenancy, under the same NOBYPASSRLS role and SET LOCAL context as everything else, so it is a second schema and not a second data store. The erasure collision is resolved by nulling object\_id when its record is erased or thirteen months after that row's arrival, whichever comes first, leaving every other column and therefore every aggregate and the whole decay curve intact; append-only accordingly permits exactly one update, object\_id to NULL and no other column, enforced by trigger and writing its own audit event, and that is stated as the only exception to append-only anywhere in the schema. Row-level telemetry is purged twenty-four months after arrival, with monthly aggregates written into a plain table beforehand rather than a materialized view, because 11.5 bars materialized views over tenant tables. And shape\_id is fixed as a hash over structure alone — channel, object kind, facet shape, and the presence and type of attachments — never over a sender, number, address or filename, as a review check with a named owner. Round 75's exposures (a), (b) and (c) close with this. Two things remain owed before the first row is written: the STATUS.md entry naming telemetry's scope and this authorization, which belongs in the repo and not in this doc, and the owner's explicit agreement to the ten per cent holdout, which stays open as exposure (d) |
| 2026-12-08 | 75 | The architecture has a name: the Cascade, rules first, learning next, AI last, with anything the AI settles becoming a rule so the cascade shortens every month. In technical and academic writing it is a cost-aware cascade with rule distillation, both established terms, which places the novelty where it actually is — not in cascading but in distilling a model's behaviour into human-readable rules the owner approves. Three-Engine Cascade is allowed once on a technical page. 3D hybrid and best of all worlds are recorded as rejected, because they describe no mechanism. Two week-zero items are now drafted in the Measurement section. The pre-registration runs to thirteen numbered parts: three hypotheses with the holdout comparison as the one that separates distillation from everything else that changed in the owner's year, eight fixed definitions including needed the model counting an overridden rule as a case the model should have had, a deterministic arm assignment by hash of shape and seed version rather than randomisation at runtime, an analysis plan whose headline result is the asymptote rather than the slope, pre-specified exclusions, what would falsify the claim, the conflict of interest declared in advance, and an amendments policy. The telemetry schema is three append-only tables and one derived view, holding no object content at all, with phi false enforced by constraint, cost in integer micros, shape identity derived from structure and never from a sender, and the recommendation that engine events and owner decisions be written in the same transaction as the version they describe so telemetry cannot drift from the audit trail. Four exposures queued, led by telemetry being an unauthorized fourth data store and append-only rows colliding with the right to erasure |
| 2026-12-08 | 74 | A new section, Measurement and the paper, follows Brand and positioning. The owner intends to publish the touch-rate result once real figures exist, which turns measurement into a week-zero engineering requirement rather than a later analysis task, because a decay curve cannot be reconstructed from a database that was not logging it. The claim is stated so it can fail: the fraction of objects needing an LLM falls over time and settles at a floor set by the novelty rate of the environment, not at zero. The section argues that the floor is the contribution rather than the fall, since the irreducible novelty rate of one person's incoming information has not been measured and is useful to anyone building a cost-aware assistant. It fixes what must be logged per object from the first commit, including which engine resolved it, whether an engine abstained, token counts and cost, whether the proposal matched the decision, the SOP written and every later override keyed to the same id. The methodological core is a holdout: a random, pre-declared ten per cent of eligible cases keep going to the LLM instead of being promoted, giving a counterfactual measured in the same install and the same weeks, which is nearly impossible to add later. Four validity threats are recorded with their answers, pre-registration is required before the first object arrives, twelve months is set as the minimum honest window, IUI is named as the closest venue, and a single install is to be written as a case study. Clinic and hospital data stay out of the study population under the respect rule, which also removes the ethics-approval gate |
| 2026-12-08 | 73 | Brand and positioning gains a second USP, placed beside the approval USP at the owner's instruction rather than replacing it: NamBox costs less the longer you use it, because the AI's only job is to turn the unfamiliar into a rule and then step aside. The first USP is about trust, the second about economics, and the section now says a visitor needs both. The whole sales treatment is filed with it — the claim written at four lengths from five words to a spoken one-liner, the thirty-second spoken version, the commercial argument that this is what makes flat pricing honest because a metered competitor earns more as the customer depends on it more, the restatement of the environmental point as architecture rather than virtue so it stays outside the EU, UK and ASCI substantiation rules, and two pre-answered objections on whether the product stops being smart and whether it is even an AI product. One operational idea comes with it: AI touch rate, the percentage of incoming objects that needed the model this month, shown on the dashboard as a figure that falls and is checkable against the provider's bill. No percentages may appear in copy until a real install measures them, which is written into the section |
| 2026-12-08 | 72 | Decay is replaced by the owner's rule: a broken rule is fixed, not weakened — the first time it gets something wrong NamBox asks whether to update it, and nothing is allowed to break twice. The promotion path is now the centre of the economics: the AI handles the genuinely new case once, then writes the shape of the decision down as a plain if-this-then-that SOP, after which the case is a rule and the AI is never called for it again, so NamBox costs less the longer it is used rather than more. Four of round 71's five exposures are answered. Deleting becomes a three-way choice — permanently, recoverable for a month, or recoverable for ever — which also supplies the permanent delete that DPDP erasure requires and the model never had. The compound action is confirmed as an ordered sequence, summarise then file then delete, as one learned action with one approval. The channel gap is to be closed by driving a browser over the Chrome DevTools Protocol rather than by a channel API, recorded in the owner's own terms (Mastra's AgentBrowser with cdpUrl pointed at a self-hosted Obscura instance or a Cloudflare Kitesurf endpoint, or the Vercel agent-browser CLI) and kept Proposed. And the learning engine never sees phi at all — the respect rule for clinic and hospital records — which dissolves both the shadow-log and the learned-weight erasure exposures. Exposure 5 is restated as a scope question: Phase 3 already matches learned rules with no screen to read, pause or delete them. Five new exposures queued, led by the permanent delete having no revertible diff and the browser route being a second runtime rather than a connector |
| 2026-12-08 | 71 | The philosophy is reframed to the owner's framing: one big box holding many small ones, each with a single job, interconnected wherever the owner's life connects, because a doctor is also a friend and a contract touches the family that depends on it. The failure mode is named as chaos from volume rather than difficulty — too much information leaves you unable to move — and the lifecycle is stated as every box being an inbox the moment something lands in it, leaving as an outbox, with what it meant retained as memory for later retrieval. The routing question from round 70 is closed by three worked examples the owner supplied: a known sender with a recognisable subject that gets summarised, noted and deleted goes to Learning, because no rule could predict a habit that specific; a PDF from a known WhatsApp number or filename filed to one folder goes to Rules, because sender and filename are facts; and tag suggestion or a drafted reply goes to AI, because there is language to understand and to produce. Graduation is confirmed as the mechanism, with confidence earning scope and never approval, and eight further practices are proposed: correction as the only configuration, shadow mode before graduation, abstain as a valid answer, never learning from silence, one line of why on every suggestion, learned rules as a visible and pausable list, decay for rules that stop matching, and a blast radius with one class that never graduates. Five exposures queued, the sharpest being that example one is a compound action ending in a delete, which invariant 1 makes a Trash proposal rather than a delete, and that example two needs a WhatsApp connector nobody has authorized |
| 2026-12-08 | 70 | Acted upon is restored as the fourth step at the owner's instruction. Three subsections were added to the philosophy. A life is several boxes, not one — family, business, personal — which is decision 13's workspaces told as a story rather than a feature. Three engines now carry the processing, each named with what it costs: deterministic rules for anything with one right answer, a model trained on the owner's own decisions for patterns, and a language model called last for the genuinely new. The loop is suggest, you decide, it learns, and next time the suggestion is already the decided one, carrying the line that every decision you make is the last time you have to make it, and the chief-of-staff arc from week one to month six. The restraint claim — AI called last because it costs tokens, money and energy — is written as engineering discipline with the lighter footprint as its consequence, not as a green claim, which the grill queue now challenges along with four other exposures: what a learning layer does to DPDP erasure and to phi, whether learned confidence ever graduates into auto-action under decision 97, whether a chief of staff who never acts alone is the right metaphor, and that the router choosing between three engines is the hardest part and is unscoped |
| 2026-12-08 | 69 | The analogy is now the brain: what the mind does with everything it receives, done digitally and reliably. The philosophy opens with it, carries the four-step line Received, Processed, Organised, You decide, and ends on the five things that make it more than a filing cabinet — context, relationships, commitments, knowledge, action. The hero sub-line is replaced by "Think less about managing information. Do more of what you love." Two candidate marks were considered and rejected with reasons recorded: "Your Second Brain" is the most crowded phrase in the category and contradicts section 1's claim that this is not a notes app, and "Your Personal Operating System" is what every all-in-one workspace says. The brain analogy is kept, the brain label is not, and the supporting line names the exception the analogy needs: it never forgets and never acts without you. The owner also set aside whether a Box is a kind, a facet or a container, as a build decision rather than a branding one; the facet remains the standing recommendation. The fourth step of the four was made active on purpose — "Acted upon" left the owner out of their own sentence, which is the same drift as "determines where it belongs" in principle 2, still open in the grill queue |
| 2026-12-08 | 68 | The owner reframed the philosophy and replaced the box list. NamBox is stated as not an inbox, not a productivity app and not a filing system, but an intelligent system for everything entering and leaving your world; the creed is everything is a box, everything has a place, nothing gets lost; and three principles now carry it — everything is an object, every object has a destination, nothing remains loose. The eight boxes are now Inbox, Memory, Action, Knowledge, People, Private, Outbox and Archive, with the sketch's names mapped so nothing is lost. The owner also proposes the Box as the fundamental unit of the whole product. That is recorded as Proposed and unresolved: section 11 already settles records with an immutable kind, record\_versions and facets per kind, so a Box is a kind, a single-select facet, or a container of its own, and the three differ sharply in whether an object can move between boxes. Trashbox and Spambox are gone from the list, so expulsion has no home, and Calendar is folded into Action Box. The diagram was redrawn to the eight |
| 2026-12-08 | 66 | The canvas redrawn to clear the seven drifts, no decision changed. The record-level privacy switch is gone, and with it the Sensitive column on the inbox table, the chip on the record header and board card, the line on the Today and tablet cards, and the saved view “Sensitive only”; one field badge on the address takes their place. Commit copy is now a version for content and, on the Outbox, a receipt that cannot be reverted; the batch line reads one new version each. The Activity feed states that it reads record versions joined to audit events. The tool-call card has lost “Always this site” on desktop and phone. Every saved view names one kind. Theme, accent and density stay under Appearance, since only their storage was ever wrong. Sixteen artboards changed, light and dark |
| 2026-12-08 | 67 | The philosophy section gained its picture: one Inbox in, four places to hold an item (Memory, Filebox, Vaultbox, Calendar and Tasks), and two exits that are both decisions — Outbox after approval, or Expelled to Trashbox and Spambox. A new section, Brand and positioning, records the tagline (everything is a box), the hero sub-line, the USP as one sentence (nothing leaves, changes or disappears without your approval, and every approval can be reverted), the three claims under it, and a six-row table setting NamBox against unified inboxes, notes apps, task tools, AI assistants, all-in-one workspaces, and folders-and-labels. The owner asked for the material to serve a client-facing website, so it is written as visitor-facing copy. All of it is Proposed: the differentiation claims assume channel connectors that are neither built nor authorized, and the website framing assumes selling, which Q80 has not settled |
| 2026-12-08 | 66 | Renamed: the product is NamBox (Nambison Box), not Gatehouse. Every occurrence replaced in both tabs, in the doc title, and in the UI mockups canvas and its title; the router skill is nambox-sop and the services are nambox\_app, nambox\_migrate, nambox\_verify. A new unnumbered section, The NamBox philosophy, now sits before section 1 and holds the brand copy: everything is a box; whatever arrives, NamBox receives, processes and files it; the owner then decides respond, remember, classify, schedule or expel; and the product is built around how a person visualises, conceptualises and internalises what they hold, with tag, label and extra groups mixed and matched so a set is seen at once. The eight boxes from the owner's sketch (Inbox, Outbox, Filebox, Vaultbox, Trashbox, Spambox, Calendar, Tasks) are recorded as Proposed naming and are not yet reconciled with the screens in section 12 or with decision 42's working-name row |
| 2026-12-08 | 65 | The canvas cross-checked against sections 11 and 12, no decision changed. All four recorded drifts are still drawn, and section 12 gained three more rows. The tool-call card still offers “Always this site”, which 161 removed. Record-level sensitivity reaches further than the detail panel the table records: it is also a column on every inbox row, a line on the Today card, and the saved view “Sensitive only”. The saved views in the sidebar span kinds, which 175 defers past v1, and “Needs a kind” has no kind to project at all. What matches: the Outbox binds an approval to exact bytes and makes an edit a new proposal, a board drag writes a proposal and moves nothing, the record was created from a receipt with the raw source never stored, the AI panel decides by rule and logs every tool call, and the five view types are drawn. Nothing is drawn for the proposal builder (11.10), an outside action's receipt (11.8), the 409 two tabs now produce (166) or saved views as 11.12 defines them; the adaptive set still covers only Today and the AI sheet |
| 2026-12-08 | 64 | Import staging closed at 100-row chunks and a 24-hour life shared with the job's expiry, under tenant RLS with phi-mapped columns encrypted at parse time; that forced a distinction worth having, since job\_hash binds the staged bytes as stored while a content hash is over plaintext (171). Audited phi search and a ref board axis are now recorded as deliberately post-v1, the ref axis carrying a cap or allowlist requirement because a ref column resolves a label per row. New 11.12 designs saved views: a row in its own table rather than a record, the single write that bypasses the builder, bounded by holding only facet references and non-phi literals (172); the definition is the query grammar itself, so compiling is projection not translation, with id appended to every sort because keyset pagination needs a total order (173); bindings for all five view types travel in one definition (174); a view projects one kind in v1 and every kind has a computed default table view (175). Still open: cross-kind views, when shared visibility arrives. Next: whether anything still blocks locking week zero and writing Slice 1 tickets |
| 2026-12-08 | 63 | Two contradictions caught in 11.10 and one question closed. The write ceiling is now stated as the read ceiling, which makes a blind phi proposal impossible rather than merely unusual, and the owner's card shows values for every changed facet — phi is withheld from off-server prompts, audit\_events and telemetry, never from the owner's own diff (165). No caller says “latest” any more, the browser included: the UI sends the version it rendered, so two tabs produce a 409 instead of a silent overwrite (166). Bulk import leaves proposals entirely for its own path — parse once into staging, validate per row, approve one job bound by a job\_hash, commit in chunks, creates only, revertible by job id (167). New 11.11 sets the projection rules: one capability table per facet type that every view reads, phi readable in a column and barred from filter, sort and group (168), degradation that disables a broken clause rather than repairing itself, with a phi raise stripping predicates and extending 157's sweep to saved views (169), and declared fan-out for multi\_select grouping (170). Still open: audited phi search, a ref axis for the board, the import chunk size. Saved views are next |
| 2026-12-08 | 62 | New 11.10 designs the proposal builder, the single path every writer takes. A caller sends a per-facet intent of set and unset, never a whole fields object, and the builder merges over the base version rather than assembling from the caller's view, which is what makes preserving phi its duty and not the agent's (162). Five fixed steps: resolve base, merge, validate, encrypt and hash, write. A no-op is caught by the hash alone, so re-trashing, a re-fired rule and a stale agent proposal are one case. The diff is computed from the same bytes the hash covers, so what is read and what is approved cannot drift. A proposal is one decision: items must share a change shape or they split, and there is no partial success (163). Inline editing is one gesture, one version, with no coalescing (164). Still open: whether a 400-row import needs its own grouping rule, the one case where one decision and one change shape come apart |
| 2026-12-08 | 61 | A proposal is now a header plus proposal\_items, because the base version and hash belong per record and a refused multi-record proposal would otherwise leave no trace of what it was about; composition was pinned to build time, not approval. New 11.8 gives outside actions their own action\_proposals table with an action\_hash (159), with approval writing a receipt and no version, failure recorded as an outcome, and the two-step rule that approving a page read never approves what the page says. New 11.9 sets the agent's ceiling by where its model runs (160) and ships the tool-call card without “Always this site” (161). Section 12 now records four places where the mockups drift from the model: no record-level privacy switch, no “one revertible commit”, theme and density as UI preferences, and Activity read from record\_versions joined to audit\_events. The proposal builder is still next |
| 2026-12-08 | 60 | Three checks folded in. POST /records/:id/edit carries base\_version\_id and base\_content\_hash like any other write, and inline edits commit on save or blur rather than per keystroke. SameSite=Lax is paired with no state-changing GETs, a required JSON content type, and Sec-Fetch-Site: same-origin that rejects absent as well as cross-site and same-site. The 157 trigger is spelled out, and checking it forced a column change in 11.1: phi ciphertext now lives in fields\_enc outside fields, with the hash input restated as record\_id, kind, fields, phi, body, attachments, trashed. The proposal builder is next and is held, not dropped |
| 2026-12-08 | 59 | 11.6 closed: datetimes normalised to UTC while plain dates keep no zone, sensitivity changes made two-phase with a backfill and a ciphertext-only carve-out on immutability (157), custom facets scoped per kind and namespaced (156), and the promotion escape hatch corrected from a rename to a migration. New 11.7 sets the API shape (158): same-origin cookie session, one query endpoint by POST so filters stay out of logs, no record-mutation endpoint, five 409 codes as a recovery contract, keyset pagination, and an agent that can propose but not approve |
| 2026-12-08 | 58 | 11.5 finished: every foreign key carries tenant\_id against a unique (id, tenant\_id), nullable ones safe under MATCH SIMPLE; views require security\_invoker and materialized views over tenant tables are barred; the expiry sweep loops tenants under SET LOCAL rather than taking a bypass role. New 11.6 sets the facet registry (154): three tiers with code authoritative for core and pack, a closed type list mapped to operators, sort, group and index, ISO text for dates because text::date cannot be indexed, no migration-built index for a custom facet, one Zod validator for all three callers, and phi facets barred from filters, sorts and groups (155) |
| 2026-12-08 | 57 | Three operational fixes to 11.4: audit\_heads takes a brief row lock last in the transaction instead of CAS, so unrelated writes in one tenant queue rather than bounce as false conflicts; conflict and lazily-expired events commit in their own transaction after the rollback, which makes them best-effort where a committed event is guaranteed; reason takes a structured code and no patient text, with the owner's own words kept on the purgeable proposal row. The owner deferred 11.4's two open items. New 11.5 sets the RLS policy set: three roles, SET LOCAL context through one STABLE helper, USING plus WITH CHECK on every table, composite foreign keys because keys ignore policies, seven ways it breaks, and the CI isolation test |
| 2026-12-08 | 56 | Both open items in 11.3 settled as decisions 152 and 153: create proposals pre-assign a uuid v7 at build time, and expiry runs 30 minutes, 24 hours or 7 days by origin, enforced in the approval guard. 11.3 also gained the create path for null base fields, the no-op refusal rule, and a primary-key violation mapped to conflict rather than fault. New 11.4 sets the audit event shape: one append-only table holding hashes and not content, a per-tenant hash chain on a CAS head row, append-only enforced by both revoke and trigger, and an event for every outcome including conflicts and expiries |
| 2026-12-08 | 55 | Four edge cases closed in 11.1 and 11.2 after an outside read: Trash state moved onto record\_versions as a hashed boolean with records.deleted\_at kept only as a mirror; kind left on records alone and immutable; unique\_violation and zero-rows-affected mapped to one conflict; the create path given a deferrable foreign key; attachments hashed as (attachment\_id, blob\_sha256); revert reworded as superseding, with its confirmation bound to current\_version\_id. New 11.3 designs proposal binding: three guards, no re-basing, refusals recorded in the audit log and never as a version |
| 2026-12-05 | 54 | Version row and revert semantics designed in 11.1 and 11.2: immutable record\_versions, content\_hash over canonicalised content only, one guarded pointer swap, revert that stops and asks. The two items left open in section 11 closed as decisions 150 and 151. TanStack Table pinned to v8 in 87. Mockups filed as section 12 with the canvas link |
| 2026-12-05 | 53 | Four decisions locked after an outside review: Postgres is the record and Markdown the body format and export (146, resolves C1); React chosen for the five-view engine, not for a grid library (147); same-origin httpOnly cookie sessions (148); RLS enforced with a NOBYPASSRLS role, FORCE ROW LEVEL SECURITY and SET LOCAL (149). AG Grid dropped from 87. New section 11 opens the week-zero versioning, proposal-binding and audit model |
| 2026-12-05 | 49 | Proposed schema drawn as a diagram in section C: tenancy levels, core tables, custom-object layer, cross-cutting layers, conflict C1; no new decision |
| 2026-12-05 | 52 | Owner kept the Yes ideas from Life OS Dashboard (decision 145); timing deferred |
| 2026-12-05 | 51 | Life OS Dashboard (Notion template) reviewed: what to adopt, when, and what to skip; decision 145 |
| 2026-12-05 | 50 | Outside review of the SOP: twelve tightenings accepted into decision 144; it stays Proposed until the first real run |
| 2026-12-05 | 49 | Development SOP: Matt Pocock's seven phases as the spine, superpowers as the main skill set, four Pocock skills added, three task sizes, one router skill; decision 144 |
| 2026-12-05 | 48 | Updated OneOS vs NamBox table, including where OneOS stays better; no new decision |
| 2026-12-05 | 47 | ai-memory compared with how OneOS handles agent memory today; no new decision |
| 2026-12-05 | 46 | How ai-memory is set up for development (one server on the VPS, a key per agent, project scope, privacy settings, handoffs); decision 143 |
| 2026-12-05 | 45 | Urgent-action emails and browser actions, webmail in a browser vs IMAP, Apple's on-device AI, what browser actions expose; decisions 140–142 |
| 2026-12-05 | 44 | Doc restructured: this Brief tab (decisions by topic, nine conflicts, questions sorted, grill queue); rounds 1–43 kept unchanged in the History tab |

## The NamBox philosophy

**Everything is a box. Everything has a place. Nothing gets lost.**

Start with the brain. Everything you experience enters your mind, is understood, processed, remembered, prioritised, and ends as either an action or something put away in the right place. NamBox does that job digitally — the way your mind works, except that it never forgets and never acts without you.

So think of your life as a box. Every day information enters it: messages, conversations, emails, meetings, ideas, documents, reminders, experiences. Your brain receives them, processes them, remembers what matters, organises it and decides what needs doing. NamBox works on the same principle.

**Received → Processed → Organised → Acted upon.**

Nothing gets lost, and your attention is free for the work you actually want to do.

What makes it more than a digital filing cabinet: NamBox understands context, remembers the relationships between people and things, spots commitments, organises knowledge, and helps you act on it. A cabinet stores. This does the job your mind does.

### One big box, and many small ones

Your life is one box. Inside it are many — family, business, personal, health, money, the people you answer to and the people who answer to you. Each small box has one job, and none of them is sealed. Your doctor is also a friend. A contract touches both the business and the family that depends on it. The boxes connect wherever your life connects.

This is the part most tools get wrong. They hand you one undifferentiated pile and call it an inbox. A single pile is how a day becomes chaos — not because any one item is hard, but because fifty of them arrive at once with no order, no destination and no indication of which three actually matter. Too much information does not leave you better informed. It leaves you unable to move.

NamBox gives every object a box, and every box a purpose.

**What happens inside a box.** Every box is an inbox the moment something lands in it — an email, a message, a call, a photograph, a document, something you noticed and said out loud. NamBox reads it, places it, and tells you what it thinks should happen. You decide. It leaves as an outbox: a reply sent, a task raised, a file filed, a note kept, something let go. And what it meant stays behind as memory — so in two years, when it matters again, you find it by asking rather than by digging.

In, through, out. Nothing leaves without leaving something you can find again.

### Cascade Learning (CL): three engines, cheapest-right first

Most products say "AI-powered" and stop there. NamBox runs three technologies, and the craft is knowing which to reach for.

| Engine | What it is | What it handles | What it costs |
| --- | --- | --- | --- |
| Rules (coding) | plain deterministic code | anything with one right answer — a bank statement is a bank statement | nothing to run, and exact every time |
| Learning (ML) | a machine-learning model trained on your own decisions | your patterns: who matters, what you always archive, what you never leave unanswered | almost nothing per item, and it sharpens with use |
| AI (LLM) | a large language model | the genuinely new — an unfamiliar contract, a reply in your voice | tokens, money and energy, so it is called last and not first |

Most of what reaches you is routine, and routine does not need a language model. By the time anything reaches the AI, the other two engines have already taken everything they could. That is what keeps NamBox fast, cheap to run, and lighter than a product that sends every message to a model.

In one line: **coding → ML → AI. Rules for facts, learning for habits, AI for language.**

**The name, decided 2026-12-08.** The architecture is called **the Cascade**: rules first, learning next, AI last, each engine handing on only what it cannot settle, and anything the AI settles becoming a rule so the cascade gets shorter every month. In technical and academic writing it is described as a *cost-aware cascade with rule distillation* — both established terms, which places the work in a vocabulary a reviewer already has and puts the novelty where it actually is: not in cascading, but in distilling a model's behaviour into human-readable rules the owner approves. **Three-Engine Cascade** may be used once on a technical page; everywhere else it is simply the Cascade.

**Renamed 2026-12-13 (round 94): Cascade Learning (CL).** The owner renamed the architecture **Cascade Learning**, short form **CL**, and positions it as new research in **harness engineering** — the design of the runtime around a model (its tools, context, constraints and feedback loops) rather than the model itself. CL is a harness-level contribution: it decides *which* engine handles each object, and it learns by turning the AI's settled answers into rules. The academic description stays *a cost-aware cascade with rule distillation*. Use **Cascade Learning (CL)** on first mention and **CL** after; "the Cascade" in older rows of the Updates log means the same thing.

*Name collision to manage.* "Cascade learning" already names older neural-network training methods — Cascade-Correlation (Fahlman and Lebiere, 1990) and Deep Cascade Learning (Marquez et al., 2018), which train a network layer by layer. Neither is about routing work between rules, ML and an LLM. Any paper or page using CL should say so in one sentence, and pair the name with *harness engineering* so searches and reviewers land in the right field.

**Names considered and rejected.** "3D hybrid" reads as three-dimensional and suggests graphics. "Hybrid" and "best of all worlds" describe no mechanism and are what a vendor says when it cannot explain one. The word *cascade* is itself the explanation, which is why it was chosen.

### Then it asks you, and then it learns

NamBox proposes the action. You decide. That does not change as it gets better or as it grows confident — you remain the only approver this system will ever have.

Your decision is the training. The next time something like it arrives, the suggestion is already the one you would have made, and a correction only has to be made once.

**Every decision you make is the last time you have to make it.**

Week one it asks about everything. Month three it suggests, and is mostly right. Month six it reads less like software and more like a chief of staff who has been with you for years — one who knows your people, your commitments and your preferences, and who still sends nothing without you.

So you do what you love, and NamBox handles what you do not.

### What routes what — the owner's three examples (2026-12-08)

The routing question is settled by example rather than by rule, and these three are now the reference cases. The line between them: **rules for facts, learning for habits, AI for language.**

| What arrives | What you do with it | Engine | Why that one |
| --- | --- | --- | --- |
| An email from a known address with a recognisable subject | summarise it, keep a short note, delete the original | **Learning** | the pattern is yours, not universal. No rule could have predicted this three-step habit; after the third or fourth time it becomes the standing suggestion |
| A PDF on WhatsApp from a known number, or with a recognisable filename | filed in one specific folder | **Rules** | sender and filename are facts. One right answer, written once in code, exact for ever, nothing to run |
| Something genuinely new, or a reply that has to be written | suggest a tag, draft the email | **AI** | there is language to understand and language to produce. Nothing cheaper can do it |

NamBox does what is required, as and when — not everything, every time, at the highest cost available.

### Practices that keep the learning safe (proposed, 2026-12-08)

Graduation is confirmed as the mechanism: confidence earns **scope**, never approval. Eight further practices are proposed alongside it.

1. **Correction is the only configuration.** There is no rules screen to set up before NamBox is useful. You correct a suggestion, and that correction *is* the setting. Every competitor asks you to describe your life in a form first; this one watches you live it.
2. **Shadow mode before graduation.** A learned rule runs silently first and records what it *would* have done. You read that record — twenty items, right nineteen times — and then grant it scope. Graduating on a count of agreements is a guess; graduating on a reviewable log is evidence.
3. **Abstain is a valid answer.** The learning engine must be able to say "I do not know" and fall through to the next engine, or to you. A low-confidence suggestion is worse than none, because it teaches you to stop reading them.
4. **Never learn from silence.** Only an explicit decision trains. Leaving something unread, closing the tab, clearing a backlog in bulk — none of that is approval, and a system that learns from inaction will learn the wrong thing inside a month.
5. **One line of why, always.** "Suggested because you did this to the last four from this sender." It costs nothing to show, and it is the whole difference between trust and superstition. It is also the only thing that makes a wrong suggestion correctable rather than merely irritating.
6. **Learned rules are a visible list.** Every one inspectable, pausable, deletable, with the decisions that created it attached. A black box that files your life becomes unusable the first moment you disagree with it.
7. **A broken rule gets fixed, not weakened.** The first time a rule gets something wrong, NamBox asks whether to update it, and the rule changes there and then. Nothing is allowed to break twice. A rule that quietly loses confidence leaves you wondering why the suggestions got worse; a rule that asks once leaves you with a rule that is right.
8. **A blast radius, not just a permission.** Where anything acts without asking, cap it — per hour, per batch, per class — and keep one class that never graduates: anything you cannot take back.

### The AI works itself out of a job

This is the part that makes the economics work, and it is the owner's design (2026-12-08).

The first time something genuinely new arrives, the AI handles it: it reads, it suggests, you decide. NamBox does not merely remember the outcome. It writes down the shape of it — if an object looks like *this*, do *that* — as a plain if-this-then-that SOP, derived from one real decision you made.

From then on, that case is a rule. It costs nothing to run, it answers the same way every time, and the AI is never called for it again.

**So the longer you use NamBox, the less AI it needs.** Every other product in this category costs more as you give it more of your life. This one costs less, because the AI's only job is to turn the unfamiliar into a rule and then step aside.

And every SOP it writes is readable, in the same plain language you would have used to write it yourself. When one gets something wrong you are not left with a black box that has drifted — you are asked whether to update it, and it is updated once.

### The owner's answers to round 71 (2026-12-08)

Four of the five exposures are answered. The fifth needed restating, and is restated here.

- **Deleting is a choice with three settings.** Delete permanently, delete recoverable for a month, or delete recoverable for ever — the owner's choice, asked at the point of deleting. This closes a compliance gap as well as a product one: the right to erasure under DPDP requires a permanent delete to exist, and nothing in the model has provided one until now.
- **The compound action is a sequence, not a batch.** The email is summarised, then filed, then deleted, in that order, as one learned action with one approval.
- **The channel gap is to be closed by driving a browser, not by a channel API.** Recorded in the owner's own terms: the built-in browser over the Chrome DevTools Protocol, with Mastra's `AgentBrowser` class configured through its `cdpUrl` parameter to point at a self-hosted Obscura instance or a Cloudflare Kitesurf endpoint, mixed and matched by deployment; the Vercel `agent-browser` CLI is named as a further option. Proposed, not decided — see the grill queue.
- **The learning engine never sees phi.** Clinic and hospital records are excluded from learning altogether — the respect rule. Both the shadow-log exposure and the erasure-of-learned-weight exposure disappear with it, because there is nothing learned to log or to erase.
- **Exposure 5, restated.** The Phase 3 slices authorized on 2026-10-26 already include matching learned rules without Trash authority, so a learned-rule feature is in the authorized build. The practice above says every learned rule must appear in a list the owner can read, pause and delete — and Phase 3 has no such screen. The moment it ships, NamBox acts on learned rules the owner cannot see, which is the black box that practice forbids. Two ways out: add the rules list and the pause switch to Phase 3's scope, or do not make the claim until the screen exists. Corrected the same day: that Phase 3 authorization belongs to OneOS, the app being replaced, not to NamBox, so nothing shipped contradicts the practice. The practice stands as a design rule for whatever ships the first learned rule, and the exposure is withdrawn.

NamBox is not an inbox, a productivity app or a filing system. It is an intelligent system for managing everything that enters and leaves your world — one personal operating system in place of a row of apps, which knows your life in and out.

Three principles carry it:

1. **Everything is an object.** An email, a call, a meeting, a document, an idea or an observation becomes an object.
2. **Every object has a destination.** NamBox processes it and determines where it belongs.
3. **Nothing remains loose.** An object is filed, acted on, remembered, communicated or securely retained.

The product is named **NamBox** — the Nambison Box. The name is the argument: *everything is a box.*

Information does not reach you as a stream. It reaches you as objects, and every object lands somewhere. Email, SMS, calls, conversations, meetings, documents, what you read and what you notice — each one arrives, and each one has to go somewhere. NamBox is where it arrives and where it goes.

Whatever comes in, NamBox receives it, works it out and files it. Nothing stays loose; nothing is lost.

What happens next is your decision, never the system's:

- **Respond** — act in person, or answer by email, SMS, call or voice reply, from the same place the message arrived.
- **Remember** — hold it in memory, long-term or short-term.
- **Classify** — general, classified or private.
- **Schedule** — turn it into a task, a calendar entry or a to-do.
- **Expel** — trash or spam.

Information you cannot see is information you do not have. So NamBox is built around how you **visualise, conceptualise and internalise** what you hold: view, sort, filter, search, people and mentions on every record. Tags, labels and extras mix and match into named groups, so a whole set is visible in one look instead of one query at a time.

**Where it arrives from:** email, WhatsApp, Telegram, Instagram, the browser, and folders of documents, spreadsheets, images, links and text — and whatever comes next.

**The boxes** (the owner's eight, 2026-12-08). Architecturally the Box is proposed as the fundamental unit of the whole product, not a screen and not a folder. The sketch's earlier names are mapped in the last column so nothing is lost:

| Box | What it holds | From the earlier sketch |
| --- | --- | --- |
| Inbox Box | incoming information, before it is decided | Inbox |
| Memory Box | what NamBox remembers, long-term and short-term | Memory |
| Action Box | tasks, reminders and commitments | Tasks, Calendar |
| Knowledge Box | documents, information and learning | Filebox |
| People Box | contacts and conversations | — |
| Private Box | confidential information | Vaultbox |
| Outbox | emails, replies, messages and other outputs | Outbox |
| Archive Box | completed and retained objects | — |

Two things the eight do not cover. Trashbox and Spambox were in the sketch and are not here, so an expelled object has no box — Archive Box holds what was completed and kept, which is a different disposition. And Calendar is folded into Action Box, so a dated thing and an owed thing now share one box.

What a Box *is* in the data model is not decided, and section 11 already settles `records` with an immutable `kind`, `record_versions`, and facets per kind. So a Box is one of three things, and the choice is consequential: a `kind` (immutable, so an object could never move from Inbox Box to Knowledge Box), a single-select facet on every record (movable, audited, cheap — and then "fundamental unit" is a promise the architecture keeps rather than a new primitive), or a container of its own (eight homes, and cross-box queries get expensive). The owner deferred this on 2026-12-08: the philosophy does not depend on the answer, and either reading delivers the same product. It returns as a build decision at the first screen, not as a branding one — the recommendation on the table is the facet.

Within a box, work is found by tag group rather than by folder. The owner's worked example for Filebox: `#ContentCreation`, `#Youtube`, `#Topic`, `#Publish`, `#nisanth`, `#SCH`, `#Neshalin` — one group, seen at once.

This section is the brand's fixed point. Screens, schema and slices may change; the philosophy above does not change without an explicit decision row.

&#91;embedded content: the philosophy in one picture · one way in, six boxes to hold an object, one way out\]

Leaving is a decision: an object reaches the Outbox only after an approval. Expulsion has no box in the eight, which is why it is drawn open.

## Brand and positioning

Status: Proposed, 2026-12-08. Written to serve the client-facing website as well as this register — the lines below are what a visitor should read, not an internal paraphrase of them.

**Tagline:** Everything is a box.

**Hero sub-line:** Think less about managing information. Do more of what you love.

**Supporting line, once, in the body and never as the mark:** it works the way your mind does — except it never forgets, and never acts without you.

**Considered and rejected as the mark, 2026-12-08.** "Your Second Brain" is the most crowded phrase in this category — Tiago Forte's book, Obsidian, Notion, Mem, Reflect and Capacities all use it — and section 1 of this brand already says NamBox is not a notes app with AI bolted on; taking the phrase puts the product inside the pile it was built to stand outside. "Your Personal Operating System" is what every all-in-one workspace says, and nobody wants an operating system; they want their day handled. The brain *analogy* is kept because it explains the model better than anything else does; the brain *label* is not. One more reason to keep it as analogy only: a brain forgets, infers and acts on its own, which is the opposite of what this product promises, so the comparison only works when the exception is said out loud.

**The USP, in one sentence:** nothing leaves, changes or disappears without your approval, and every approval can be reverted.

Three claims hold that up, and each is already a decision in section 4 rather than a marketing line:

1. **One box, every channel.** Email, WhatsApp, Telegram, Instagram, SMS, calls, meetings, the browser and your folders arrive in the same Inbox and are filed by the same rules.
2. **The AI proposes; you decide.** Classification runs on rules, judgement runs asynchronously, and nothing an agent produces reaches the outside world except as a proposal bound to exact bytes that you approve.
3. **Every change is a version.** A record is never overwritten and never silently deleted. Each approved change is one revertible version with an audit entry behind it.

**The second USP, in one sentence (Proposed, 2026-12-08):** NamBox costs less the longer you use it, because the AI's only job is to turn the unfamiliar into a rule and then step aside.

It sits beside the approval USP rather than replacing it, at the owner's instruction. The first says nothing happens without you; the second says it gets cheaper as it learns. One is about trust and the other about economics, and a visitor needs both. It rests on the promotion path in the philosophy section — AI handles the new case once, writes the decision down as a plain if-this-then-that SOP, and the case is a rule from then on.

**The claim at every length.**

| Where | Copy |
| --- | --- |
| Five words | NamBox uses less AI monthly. |
| Headline | Most AI costs more the more you use it. NamBox costs less. |
| Sub-line | It turns every decision you make into a rule — and a rule does not need a model. |
| One line, spoken | The only assistant that gets cheaper to run as it gets better at your life. |

**Thirty seconds, spoken.** Every AI product in this category meters you. The more of your life you hand over, the bigger your bill, because every single item goes through a model, for ever. NamBox sends a thing to the AI *once*. It handles the unfamiliar case, you approve the outcome, and then it writes down the rule: if something looks like this, do that. From then on the case is a rule — instant, identical every time, free to run. So the curve goes the other way. Month one, the model touches most of what arrives. Month six it touches almost nothing, because almost nothing is unfamiliar any more. The AI's only job is to work itself out of a job.

**Make it a number, or it is only a nice sentence.** Put it in the product as **AI touch rate** — the percentage of incoming objects that needed the model this month. One figure on the dashboard, and it goes *down*. A claim with a counter behind it is worth ten claims without one, and this one is independently checkable against the provider's bill. Any figures used in copy must come from a real install: nothing is measured yet, so no percentages go on a page until they are.

**Why it sells harder than it reads.** It makes flat pricing honest. Every metered competitor carries an incentive the customer would rather they did not have: they earn more when the customer depends on them more. NamBox can charge one flat price and mean it, because the cost genuinely falls — and saying that out loud, that the business earns more when the AI does less work, is a position no competitor can copy without rebuilding their product. It also settles the environmental point without a green claim: the copy describes an architecture — less work, so less cost, so less energy — as a consequence, never as a virtue, which is what keeps it outside the EU, UK and ASCI substantiation rules.

**Two objections, pre-answered.** *"So it stops being smart?"* The opposite. The AI is permanently employed on the frontier — the contract you have never seen, the sender you have never had, the thing that happened today. It is simply never spent on the forty-third invoice from the same supplier. *"Then is it even an AI product?"* It is an AI product that knows what AI is expensive at. Anyone can call a model on everything; the engineering is in calling it once.

**How it differs from what a visitor already uses:**

| What they have now | What that does | What NamBox does instead |
| --- | --- | --- |
| Unified inboxes — Superhuman, Shortwave, Spark | Make one channel faster to clear | Takes every channel, and keeps what you decided long after the message is gone |
| Notes and second brain — Notion, Obsidian, Evernote | Store what you remember to put in them | Receives what arrives, files it by rule, and routes it to memory, calendar or task |
| Task and project tools — Todoist, Asana, Linear | Track work you already typed in | Turns an arriving item into a task without retyping it |
| AI assistants and agent bots — ChatGPT, Copilot, Hermes | Act on your behalf, with the record left somewhere else | Lets an agent propose; the approval, the version and the audit stay in the record |
| All-in-one workspaces — ClickUp, Notion | Give you a place to build a system yourself | Ships the system: inbox, outbox, approval, versions and sensitivity are built in |
| Folders and labels, anywhere | Make privacy a folder you remember to use | Makes sensitivity a property of the record — general, classified or private — carried everywhere it goes |

## Measurement, and the paper

Status: Proposed, 2026-12-08. The owner intends to publish the touch-rate result once there are real figures. That makes measurement a week-zero engineering requirement rather than a later analysis task: a decay curve cannot be reconstructed from a database that was not logging it, and the window to build the instrumentation closes the day the first object arrives.

**The claim, stated so it can fail.** In a system that promotes LLM-resolved cases into deterministic rules, the fraction of incoming objects requiring an LLM call falls over time and settles at a floor set by the novelty rate of the user's environment, not at zero.

**The contribution is the floor, not the fall.** That AI use falls when you cache decisions is unsurprising. What nobody has measured is *how far* it falls and what sets the limit — the irreducible novelty rate of one person's incoming information, per channel and per domain. That number is the publishable thing, and it is useful to anyone building a cost-aware assistant.

**What has to be logged per object, from the first commit.** Arrival time, channel and box; which engine resolved it (rule, learned, or LLM) and whether an engine abstained and fell through; for an LLM call, the model, token counts and cost; the owner's decision and whether it matched the proposal; whether a new SOP was written and its id; every later override of that SOP, keyed to the same id; and a novelty label under a definition fixed in advance. Non-phi only — the respect rule keeps clinic and hospital records out of the learning layer, so they are out of the study population too.

**The holdout is the part that makes it a study rather than a chart.** Withhold promotion for a random, pre-declared share of eligible cases — ten per cent is enough — and keep routing those to the LLM. That gives a counterfactual touch rate measured in the same install, in the same weeks, under the same workload. Without it the curve is confounded by every other thing that changed, and a reviewer will say so. It costs almost nothing to build if it is designed in now and is close to impossible to add afterwards.

**Four threats that would sink it, and what answers each.** The owner adapts to the system — unsubscribing, retraining senders, changing habits — so report absolute counts beside the rate and read both. Overridden rules flatter the curve if an override is not counted as a case the model should have had; count it. A clinic's year is not uniform, so twelve months is the minimum honest window and six is a progress report. And what counts as "needed the model" decides the headline number, so fix the definition, in writing, before collection starts.

**Pre-register before the first object arrives.** A dated registration of the claim, the definitions, the holdout share and the analysis plan costs nothing and is the difference between a measurement and a marketing chart. Publish the figures either way, including a flat curve.

**Fit and gating.** IUI is the closest venue for cost-aware routing between deterministic rules and a language model in a personal assistant, with CHI, UIST and CSCW as alternatives and arXiv first. A single-install result is a case study, not a population finding, and must be written as one until there are several installs. Any use of clinic or hospital data needs ethics approval and consent, which the respect rule already makes unnecessary for this study.

### Pre-registration (draft, week-zero item)

To be registered and dated before the first object is logged. After that nothing below changes except by a dated amendment published alongside it.

**1. Title.** How far does AI use fall when an assistant distils its own decisions into rules? A twelve-month instrumented case study of Cascade Learning (CL), a cost-aware cascade, in harness engineering.

**2. Study type.** Prospective, single-install, instrumented longitudinal case study with an internal randomised holdout.

**3. Hypotheses.** H1: the monthly AI touch rate declines across the twelve-month window. H2: it settles above zero — the floor is the quantity of interest and is estimated, never assumed. H3: the holdout arm does not decline, or declines materially less than the promoted arm. H3 is the one that separates distillation from every other thing that changed in the owner's year.

**4. Definitions, fixed before collection.** *Object*: one record created from one arriving item. *Arrival*: the timestamp the receipt was committed, not when the sender sent it. *Resolved by the LLM*: a language-model call produced the proposal the owner acted on; a call made and discarded still counts. *Needed the model*: resolved by the LLM, **or** resolved by a cheaper engine and then overridden by the owner — the second clause is deliberate, because a wrong rule is a case the model should have had. *AI touch rate*: objects that needed the model in a calendar month, over objects that arrived in that month. *Novel shape*: no active SOP matched the object, recorded per object at arrival. *Promotion*: writing an SOP from an approved LLM-resolved decision. *Override*: an owner decision differing from the proposal an active SOP produced.

**5. Design.** One install, the owner's own, twelve consecutive months. Arm assignment happens when an object first becomes eligible for promotion and is deterministic rather than random at runtime, so it is reproducible and auditable: `hash(shape_id, seed_version) mod 10 == 0` sends the shape to the holdout, where it keeps going to the LLM and is never promoted. Holdout share ten per cent. The seed version is recorded on every row and never changed inside the window. Blinding is impossible and is declared as a limitation rather than worked around.

**6. Measures.** Primary: monthly AI touch rate, per arm. Secondary: absolute LLM calls; cost per object; override rate per SOP; count of active SOPs; days from an object's first occurrence to its promotion; abstention rate of the learning engine.

**7. Analysis plan.** Fit a decay with an asymptote to the monthly series and report the asymptote with an interval — that estimate is the headline result, not the slope. Compare arms month-paired. Report absolute counts beside every rate, because a falling rate under falling volume is a different finding and must not be presented as this one. Report a flat curve if a flat curve is what appears.

**8. Exclusions, pre-specified.** phi records; objects created by migration or backfill; synthetic and test objects; and any month in which instrumentation was down for more than 48 hours, which is reported as a gap rather than dropped quietly.

**9. What would falsify the claim.** A touch rate flat in both arms; a floor indistinguishable from the starting rate; or a promoted arm no better than the holdout.

**10. Limitations stated in advance.** One install, so this is a case study and generalises to nobody. The owner built the system, which is a conflict of interest and is declared in the paper. The owner also adapts to the system — unsubscribing, retraining senders, changing habits — which the holdout bounds but does not eliminate.

**11. Data availability.** Aggregate monthly counts and the analysis code. No object content, no sender identifiers and no phi at any level of aggregation.

**12. Ethics.** No clinic or hospital record enters the study, under the respect rule, so no patient data is involved and the study as designed needs no approval. If that ever changes, the study stops until approval exists.

**13. Amendments.** Dated, published, never retroactive.

### Telemetry schema (week-zero item)

Append-only, non-phi, and holding no object content. Three tables and one derived view. Every table carries `tenant_id`, every foreign key is composite against `(id, tenant_id)` per 11.5, and the view is `security_invoker`.

**`engine_events`** — one row per routing attempt, so one object normally has one to three rows.

| Column | Type | Notes |
| --- | --- | --- |
| `event_id` | uuid v7 | primary key |
| `tenant_id` | uuid | RLS context |
| `object_id` | uuid | the record only; no content is ever copied |
| `attempt_seq` | smallint | 1–3 — position in the cascade |
| `arrived_at` · `decided_at` | timestamptz | `decided_at` null while pending |
| `channel` · `box` | text | registry values, never hardcoded |
| `engine` | text | `rule` · `learned` · `llm` |
| `outcome` | text | `resolved` · `abstained` · `no_match` |
| `confidence` | numeric | learned engine only, else null |
| `model` | text | llm only |
| `prompt_tokens` · `completion_tokens` | int | llm only |
| `cost_micros` | bigint | integer micros, never a float |
| `proposal_id` | uuid | the proposal produced |
| `shape_id` | uuid | structural shape identity; derived from structure, never from a sender |
| `sop_id` | uuid | the SOP that matched, null if none |
| `novel_shape` | bool | no active SOP matched at arrival |
| `arm` | text | `promoted` · `holdout` |
| `seed_version` | smallint | which assignment generation produced `arm` |
| `phi` | bool | must be false — a CHECK constraint, not a convention |

**`owner_decisions`** — `decision_id`, `tenant_id`, `event_id`, `action` (`approved` · `edited` · `rejected`), `matched_proposal` bool, `decided_at`. This table is what makes "needed the model" computable rather than guessed.

**`sop_events`** — `sop_event_id`, `tenant_id`, `sop_id`, `kind` (`created` · `shadow_started` · `graduated` · `paused` · `resumed` · `overridden` · `updated` · `retired`), `event_id` nullable (the routing attempt that triggered it), `at`. A `sops` table may hold current status for the UI, but it is derived and must be rebuildable from this log alone.

**`monthly_touch_rate`** — derived view: `month`, `arm`, `objects_arrived`, `needed_model`, `touch_rate`, `llm_calls`, `cost_micros`.

**Invariants.** Append-only on all three tables, enforced by revoke and trigger exactly as `audit_events` is in 11.4. No object content of any kind — no subject lines, no sender addresses, no filenames; shape identity travels as a hash over structure. `phi = false` enforced by constraint, and a facet raised to phi after the fact under decision 157 requires a named migration that purges every affected row, never a manual delete. Cost in integer micros. A retention date is set now, not later.

**One build decision to take deliberately.** `engine_events` and `owner_decisions` should be written in the same transaction as the version or receipt they describe, so telemetry can never drift from the audit trail; they are small enough that this is cheap. Writing them asynchronously instead means accepting gaps, and gaps must then be recorded as gaps. This must not be allowed to put anything new in the request path beyond two small inserts, and it puts no model there, so invariant 3 is untouched.

**Authorized by the owner, 2026-12-08.** Telemetry is a week-zero scope item, which closes round 75's exposure (a). Four things are settled with the authorization so that it is a scope decision and not an open invitation.

**Where it lives.** The same Postgres and the same tenancy, in its own `telemetry` schema, under the same NOBYPASSRLS role and the same `SET LOCAL` context as everything else. A second schema, not a second data store: nothing new to operate, back up, or lose.

**Erasure, and the one carve-out in append-only.** `object_id` is set to NULL when its record is erased, or thirteen months after that row's `arrived_at`, whichever comes first. Every other column survives, so every aggregate and the whole decay curve survive an erasure intact. Append-only therefore permits exactly one update — `object_id` to NULL, no other column — enforced by the trigger rather than by convention, and each such update writes its own audit event. That is the only exception to append-only anywhere in the schema, and it is written here as the only one. (Round 108, decision 246, adds a second, for erasure itself: an audited record.erase path that may only empty a record's older versions and proposal snapshots, once; audit_events stays untouched.) This closes exposure (b).

**Retention.** Row-level telemetry is purged twenty-four months after `arrived_at`. Monthly aggregates are written into a plain table before each purge and kept — a plain table and not a materialized view, because 11.5 bars materialized views over tenant tables.

**Shape identity.** `shape_id` is a hash over structure alone: channel, object kind, facet shape, and the presence and type of attachments. Never over a sender, a number, an address or a filename. This is a review check with a named owner, not a comment in a migration. This closes exposure (c).

**The holdout, agreed 2026-12-08.** The owner agreed to the ten per cent holdout, which closes exposure (d). Ten per cent of eligible shapes keep going to the LLM for the full twelve months and are never promoted, accepted knowingly as the price of a comparison that survives review. The share is fixed for the window: changing it part-way invalidates the arm comparison, so a change of mind means a new window, not a new percentage. It is recorded in the pre-registration and on every row through `seed_version`.

**Amendment, 2026-12-14 (round 97), before any row was written.** Five changes, by the owner's decision (the fifth is the analysis rule that follows from the first two):
1. **Design.** The ten per cent holdout of shapes is replaced by a side-by-side design (228). In the owner's words: rules are learnt from day one; every email gets an AI proposal and a proposal from the learnt rules or plain code, and the owner decides which to go with; the study measures how early the system learns and how many proposals from each source are taken, on day one and on day ninety. Two safeguards (229): the two proposals appear in random order with neutral labels, and on a random tenth of mails both stay hidden until the owner has decided. Each mail is recorded as one of four outcomes: both agreed with the owner, only the rules, only the AI, or neither.
2. **Length.** In the owner's words: "3 months or 6 months or 1000 email study target", replacing twelve months (224). The reading, confirmed by the owner (225): the study ends after 1,000 mails or 6 months, whichever comes first. Progress checks at day 30, 60 and 90 are progress checks only, never a rule to stop early, so the result is not biased by choosing when to stop.
3. **Budget.** During the study the AI is asked about every mail; those calls have their own AI budget of $50 a month, separate from the $50 cap on ordinary AI use (222). When either limit is reached, NamBox asks the owner whether to spend more and does what the owner says (223). While the question waits, affected study calls pause and each one is logged, so nothing is skipped silently. A call skipped because the owner declined, or still unsent when the study ends, is a protocol deviation, reported as it happened.
4. **Blinding.** The blind tenth of design change 1 replaces the earlier plan to hide only the AI's suggestion on one mail in ten (206).
5. **Analysis for a short window.** Because 1,000 mails can arrive within weeks, the series in measures (6) and the analysis plan (7) is indexed by **blocks of 100 mails in arrival order**, not by calendar month: ten points at 1,000 mails. Per block: the share of accepted proposals that came from the rules, the share from the AI, the four outcomes, and the AI touch rate. The decay with an asymptote is fitted only when there are at least five blocks. With fewer (the window closed at 6 months below 500 mails), the per-block series and the outcome counts are reported descriptively with no fitted asymptote, and the short window is stated as a limitation. Calendar months stay as a secondary view. Arms are no longer compared, since every mail gets both proposals; the comparison is rules against AI on the same mail.

**Amendment, 2026-12-19 (round 128), before V2 collection starts.** Owner-locked changes (`V2-01`, `V2-04`, `V2-12`, `V2-15`, `V2-16`): (1) The side-by-side comparison expands from 2 engines to a **3-way shadow comparison** (`Generative LLM` via Codebook + OpenRouter ZDR, `Decision Model` via Codebook + OpenRouter ZDR with pinned version, and `Local ML & Code`) across eligible non-PHI study emails. (2) Amends Decision 222's earlier "one per mail" allowance: each eligible study mail issues **up to 2 hosted Codebook calls** (1 Generative LLM + 1 ZDR Decision Model), both billed in integer micros against the separate `$50/mo` study budget; at the limit, affected study calls **pause** and log as protocol deviations (never skipped silently). (3) Engine cards display in **randomized order with neutral labels (`Option A` / `Option B` / `Option C`)** and a **1-in-10 blind reveal** where all 3 proposals stay hidden until the owner decides. (4) Replaces the V1 2-engine "four outcomes" with **nullable three-state per-engine match values** (`true | false | null`, where `null` = `missing` when a hosted call was paused, declined, unsent, or errored — never coerced to `false`), excluding incomplete comparisons from the complete 3-way 8-subset denominator and reporting them separately alongside protocol deviations and per-engine availability, plus the owner's final choice (`chosen_option`, `edited`, or `custom`), randomized label mapping, latency, and `cost_micros`, reported per block of 100 mails. (5) The 4-tier **Smart Router** (`V2-16`) logs in shadow mode during the 1,000-email window to empirically calibrate `τ_ml` and `τ_dm` before live skipping begins; confidence never executes actions silently. (6) **Tier 2 local ML** (`V2-12`): round 128 Q3 (2026-12-19) explicitly supersedes round 72's blanket learning exclusion (`brief` line 213) strictly for **non-identifying structural features only** (`sender_domain`, `has_pdf`, `dept`, `subject_shape`) — zero PHI/patient free text enters model weights, while `phi = true` records remain strictly excluded from study telemetry (specialty domains bucketed/excluded pending DPDP legal review). All storage invariants in `STATUS.md` (`phi = false` CHECK constraint, append-only + purge role, `sop_events` kept forever, blocks-of-100 indexing) stay unchanged.

**Still owed before the first row is written.** A `STATUS.md` entry naming telemetry's scope and this authorization, written and committed in the repo rather than in this doc. That is the last thing standing between the schema and week zero.

**What NamBox does not claim.** It is not a faster email client, not a notes app with AI bolted on, and not an autonomous agent. It is the box every channel empties into, and the record of what you decided.

## 1. What NamBox is

- **One inbox, one outbox, a second brain in between.** Everything that arrives (email, WhatsApp, letters, web clips) is sorted and acted on; everything that leaves (replies, posts, letters) goes out only after your approval.
- **Replaces** Notion (tables, docs, knowledge), GoHighLevel (CRM, conversations, automations, client sub-accounts) and paid social posting.
- **Shape:** one multi-tenant platform; professions are packs switched on per workspace; every record can be a table, board, calendar or page.
- **Principle:** plain code and small trained models do most of the work; chat AI is used sparingly and never acts without approval.
- **Year one:** mostly you, on your VPS, with your five priorities. Selling to others comes after, from the same code.
- **Why switch from OneOS:** tags instead of folders, views, search by meaning, agents and SaaS are hard to add to OneOS; database versions replace the Git ceremony that took about 70% of OneOS build time.

## 2. What we build first (Decided 2026-12-13, round 93; replaced 2026-12-14, round 96)

**Replaced in round 96 (219).** A "First release" milestone replaces Phases 1 and 2 below: Gmail read and send with approvals, workspaces by tag, the codebook and AI suggestions, PDF filing, a minimal unsigned Mac app without browser tabs, hosting on the owner's server. Design: docs/superpowers/specs/2026-12-14-mvp-design.md. The order stays open to change, in the owner's words: something will be deferred, something will come earlier. The table below is kept as the round 93 record.

**Followed by V2 Core and V2.1 (round 128, owner-locked 2026-12-19).** Wave 1 (`V2 Core`, 10 vertical Goal Blocks) closes First release daily-use gaps and ships the refactored `Inbox | Outbox | MyBox` workflow, 5-step Proposal Command Center, unified `GDrive | Mac | Both` India FY filing, 4-tier Smart Router + 3-way blinded shadow study, Workspace Context Cards, basic Quick Capture + iPhone Shortcut, and Zoho 4-stage deal tracker. Wave 2 (`V2.1`) adds Snippets, encrypted Vault, restricted `/mcp` server, Mac `Inbox-Drop`, OCR→Doc, `pgvector` semantic search, self-improving parser, Department context overlays, and FY CA Zip/CSV pack. Spec: `docs/superpowers/specs/2026-12-19-v2-core-design.md`. Plan: `docs/superpowers/plans/2026-12-19-v2-core.md`.

Proposal (decision 137, with conflict C2 resolved as recommended):

| Weeks | What |
| --- | --- |
| 0 (3–5 days) | design document and build plan for these features only |
| 1–2 | thin core on the VPS: passkey login, Postgres with versions and audit log, outbox and approvals, Today screen, kill switch and limits, tenant IDs from day one |
| 2–4 | Email: read-only mailbox connection, sorting by rules and a small model, suggested actions as cards (reply draft, archive, file the PDF, remind me), drafts to your Drafts folder |
| 4–6 | Creator studio: idea bank, calendar board, script and storyboard, AI drafts with personal details hidden, two approval gates, Postiz scheduling |
| next | Email step 2 (cleanup with Trash receipts, PDF autopilot), then Letters, Website, Finance and Wealth |

Left out of the first release: packs system, Gantt, phone app, other users, letters, website, finance.

**Confirmed by the owner, 2026-12-13 (round 93),** as the phase order, with one change from later rounds: the Electron desktop shell with built-in browser tabs (rounds 82–85) joins the thin core. Phases map to GitHub milestones: Phase 0 week zero, Phase 1 thin core, Phase 2 email, Phase 3 Creator studio, Later.

## 3. Conflicts found

Nine places where earlier answers disagree. Each needs your yes to the recommendation, or a different answer.

| # | Conflict | Where | Recommendation |
| --- | --- | --- | --- |
| C1 | **Where the truth lives:** Markdown files plus Git, or the database | 77, 79, 82, 85, 100 say files; 95, 137 and the data model say Postgres with versions | **Resolved: Postgres is the record; Markdown is the body format and an export projection.** Note bodies are stored as Markdown text in a column, so decision 100 stands untouched, and the read-only folder export of decision 82 stays — written on demand from the database rather than being the truth. Decision 79 keeps its ideas in database form: IDs never change, an encrypted area for sensitive data, attachments stored by fingerprint. Drop 77 and the file-as-truth part of 82. |
| C2 | **What comes first** | 118 (Decided) puts Letters second; 137 puts Creator studio second; 75 puts cleanup first; 57 has Gantt at launch | **Resolved in round 96 (219):** the First release (email read and send, PDF filing) comes first; Creator studio next; Letters, Website, Finance later; order open to change. Earlier recommendation: Email, then Creator studio, then Letters, Website, Finance. First email release reads and suggests; cleanup and PDF autopilot are email step 2. Gantt comes with the first SaaS launch, not the first personal release |
| C3 | **Where year one runs** | 72 and 73 say your Mac; 74 (Decided) says the VPS | Year one is the server version for one user on the VPS; the Mac uses it in the browser. An all-on-one-Mac mode stays a later option for solo doctors |
| C4 | **Which cloud AI** | 69 and 134 say OpenRouter; 132 says Vertex AI Gemini as the one provider | **Resolved for the first release in round 96 (199, 200):** OpenRouter with zero retention, through the codebook; patient mail only as a generic case question. Vertex stays a later option. Earlier recommendation: Start with OpenRouter (zero retention is already on) for ordinary text after hiding personal details; sensitive items only on our own models; add Vertex later only if needed |
| C5 | **Is the Hermes email bridge still needed** | 124, 125, Q65 and Q79 assumed NamBox email was months away; 137 says 3–4 weeks | Skip bridge cleanup and moving OneOS to the VPS (closes Q65 and Q79). Hermes stays your personal assistant; bridge digest and drafts only if NamBox slips |
| C6 | **Propose-only vs automatic small actions** | 138 guard 1 says every change is a proposal; the pipeline design lets tags and filing happen automatically; Q52 asks | Rules and trained models may tag, sort and file inside NamBox automatically (versioned, undoable, logged). Chat-AI output, anything that leaves, deletes or spends is always a proposal |
| C7 | **Timeline** | old roadmap: daily use after about 3 months; round 32: 2–3 months; 137: 5–6 weeks | 137 replaces both for the first release; a product others can buy stays 12–18 months away; redraw the roadmap with the design doc |
| C8 | **Duplicates (no answer needed)** | 16 and 73; 63 and 71; 21, 112 and 114; 37 and 45–47; 59 and 138; 88 and 89; the parking-lot companion and 61 | Merged into one row each in the register below |
| C9 | **Clinic first vs your five priorities** | 10 (Decided) says clinical is the first business use case; 130 says year one is only your five priorities | Both hold: your own use first; clinic is the first pack for other people after that |

## 4. Decision register, by topic

233 non-V2 rows are decided by the owner (covering decisions 1–250; merged duplicates share a row), 0 are proposals awaiting your yes, and 0 are open; §4.L adds 39 V2 rows (`V2-01`–`V2-39`). Change a status with its dropdown.

### A. Vision and scope

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 1 | Rebuild from scratch on a new stack instead of extending OneOS | Decided | OneOS keeps running until NamBox replaces it |
| 2 | General multi-tenant, multi-user SaaS on a private server | Decided |  |
| 11 | Rename away from OneOS | Decided | Name itself is decision 22 |
| 22 | Product name | Decided | NamBox, named by the owner on 2026-12-08; confirmed in round 96 (203): "namma" = ours, mine. Trademark and domain check still to do |
| 12 | Modular and plug-and-play: swap a module or outside service without rework | Decided |  |
| 13 | Workspaces: personal, professional, company, client | Decided |  |
| 14 | Agency account with client sub-accounts (GoHighLevel style) | Decided | Agency level in the database from day one |
| 10 | Clinical work is the first business use case | Decided | Comes after the owner's own year one (conflict C9) |
| 130 | Switch from OneOS piece by piece if selling to others is a real goal; checkpoint after the email slice | Decided | Owner (round 114): "yes" (depends on Q80) |
| 51 | One platform, one codebase, one login; each profession is a pack switched on per workspace | Decided | Owner (round 114): "yes" (editions are marketing only) |
| 52 | Pack contract: a manifest of data types, screens, workflows, rules, templates, adapters, AI skills, roles, compliance; core never depends on a pack | Decided | Owner (round 117): "yes it has its own work flow agents skills as custom desigen by the user" (turning a pack off hides it and keeps its data) |
| 53 | Packs that need stricter hosting (Clinic, Gov office) run on a dedicated or India-hosted copy of the same code | Decided | Owner (round 125): "yes" (for later) |

### B. Year one: your setup and what comes first

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 73, 16 | Year one is mostly the owner; selling to others (server mode for many) comes after | Decided | Wording 'on the owner's Mac' replaced by decision 74 (conflict C3) |
| 74 | The always-on machine is the owner's VPS: inbox, agents, schedules, database, backups; the Mac uses the app in the browser, later the companion | Decided | VPS size and region in Q64 |
| 72 | Same code, two modes: server (VPS, SaaS) and personal (all on one Mac); tenant IDs and permissions from day one | Decided | Owner (round 114): "ok" (year one runs server mode for one user, conflict C3) |
| 118 | First slices in the owner's order: Inbox, Letters with memory, Content pipeline, Website, Finance and Wealth | Decided | Decision 137 proposes Creator studio before Letters (conflict C2) |
| 137 | Dropped: the quick start (Email plus Creator studio in 5–6 weeks) is replaced by the First release milestone (219) | Decided | Owner, round 105: "no". Was: thin core plus Email and Creator studio; versions and audit in the database; thorough tests only on the approval and version core |
| 75 | Email cleanup and PDF autopilot (unlock, file, dedupe), carried over from OneOS Phase 3; AI suggests, never deletes | Decided | Owner (round 114): "yes" (conflict C2) |
| 119 | Two tracks: existing tools keep running with simple SOPs; NamBox absorbs them slice by slice; no new building in OneOS | Decided | Owner (round 117): "yes" (answers Q67) |
| 124, 125 | Dropped: no email bridge through Hermes; NamBox email comes first (conflict C5) | Decided | Owner, round 105: "no". Was: Hermes bridge for digest, drafts and cleanup saving verdicts, rules and memory in NamBox formats |
| 120 | Letters with memory: intake by email or scan, context from past letters and promises, sourced draft in your style, outbox approval, memory updated | Decided | Owner (round 125): "yes" (sensitive letters drafted only by our own models; for later) |
| 121 | Content pipeline SOP: 12 stages from idea bank to weekly review, two approval gates, repurposing, Postiz scheduling | Decided | Owner (round 119): "ok" (NMC medical-advertising and AI-label checks) |
| 122 | Website: WordPress Astra, posts from the pipeline, SEO checks and weekly report, backlink tracker with approved outreach | Decided | Owner (round 125): "yes" (Astra or Astro is Q76; for later) |
| 99, 123 | The Agent finance tool and eVesh become the Finance and Wealth packs; statements and CAS arrive in the inbox; Zoho pushes go through the outbox | Decided | Both keep running until their slice; Agent tool backup is a separate session |
| 136 | Snippets: everyday text in Raycast Snippets (sync off); secrets only in a password manager; later a vault in the desktop companion | Decided | Owner (round 123): "ok" (no building needed now) |
| 23 | Whether the job inbox is allowed under the employer's IT policy | Decided | Owner: "no restrictions i can use all emails" |
| 145 | From Life OS Dashboard: renewal and subscription tracker fed by email (first release); then review rituals (daily to yearly) built from your data, goals linked to projects and habits with streaks, ICE scoring for ideas and projects, a limit on active projects, scores worked out by code; skip personality and astrology profiles, AI reading all your data in the cloud, and Notion lock-in | Decided | Owner (round 119): "ok" (round 51; extends 78, 94, 121 and 140) |

### C. Data, notes, fields and views

&#91;embedded content: proposed schema, three tenancy levels, 14 core tables, 4 custom-layer tables\]

The fourteen core tables are fixed; anything a user defines lands in the custom-object layer. Versions, facets and the sensitivity class apply to both. Conflict C1 still decides whether a Postgres row or a Markdown file is the truth.

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 3 | Everything in related tables (Notion and GoHighLevel style), including PII, PHI and transactions | Decided |  |
| 95 | Postgres from day one, also for one user; SQLite only as the desktop app's offline cache | Decided | Owner (round 116): "ok" (pgvector, row-level security, many writers) |
| 77 | Dropped: Markdown files are not the source of truth; the database is (146) | Decided | Owner, round 105: "no". Was: Markdown files as the source of truth with a rebuildable database index |
| 79 | Folders for protection and storage, tags for meaning: stable IDs that never move, an encrypted area for sensitive data, attachments stored by SHA-256 fingerprint | Decided | File-layout wording now describes the export projection (C1 resolved) |
| 85 | Fields stored once and indexed in Postgres JSONB, hot fields as generated columns; no EAV tables | Decided | Owner (round 116): "ok" (original said 'front-matter is the truth'; fields are now columns, C1 resolved) |
| 100 | Notes and articles saved as Markdown text with a field header; Notion-like editor; HTML only for output | Decided | Owner (round 117): "yes" (Markdown inside the database; files are the export projection, C1 resolved) |
| 82 | Saved views as small files; read-only folder export for Finder and Obsidian; one encryption key per entity | Decided | Owner (round 121): "ok" (file part is the export projection, C1 resolved) |
| 76 | Typed tags from a registry replace module folders; entity becomes a field; status replaces active/archive folders; stable IDs | Decided | Owner (round 121): "ok" |
| 78 | Navigation by life map, typed-tag lists and saved views; daily note and quick capture; weekly planner | Decided | Owner (round 123): "ok" (ICOR for Life ideas) |
| 80 | Faceted tags: each tag belongs to a registry facet; free tags only in Topics | Decided | Owner (round 121): "ok" (prevents tag sprawl) |
| 81 | Tags suggested by rules, a classifier and a PII detector, approved in triage; Privacy can be raised automatically, lowered only by a person | Decided | Owner (round 118): "ok" |
| 83 | Field types: single and multi select, relation with rollups, date and range, person, text, number, money, URL, file, formula | Decided | Owner (round 121): "ok" |
| 84 | Taxonomy from registries plus free topic tags; a popular free tag is proposed for promotion | Decided | Owner (round 123): "ok" |
| 88 | Thirteen facets in three layers: automatic, per kind, optional; Importance defaults to none | Decided | Owner (round 123): "ok" (Status and Stage separate per 89) |
| 89 | Progress (status) and Stage stay separate fields | Decided |  |
| 90 | Plain words everywhere: Belongs to, Kind, Progress, Stage, Importance, Next step, Came from, Where or when, Privacy, Topics, Project, People, Dates | Decided |  |
| 91 | Users can add fields and choices; near-duplicate warning; hidden fixed keys so renames never break anything | Decided |  |
| 92 | Next step adds Edit and Delete; Delete only marks, then confirm, then Trash with recovery | Decided |  |
| 93 | Project and People are separate fields, each a link to its own page | Decided |  |
| 94 | Dates add Remind me and Expires on; Overdue and Expired are worked out automatically as badges | Decided |  |
| 54 | Views over one set of records: table, board, calendar, timeline, list, gallery, chart, page; saved filters, sort, group; never copy data; obey permissions | Decided | Owner (round 117): "yes" |
| 57 | Launch views: table, board, calendar, page and Gantt timeline with dependencies; gallery and charts later | Decided | Decision 137 leaves Gantt out of the first personal release (conflict C2) |
| 55 | Packs ship ready-made views plus a few purpose-built screens | Decided | Owner (round 123): "ok" (avoids the blank-tool feeling) |
| 56 | Every record opens as a page: fields, body, related records, activity timeline; Home is a Today view | Decided | Owner (round 118): "ok" |
| 98 | One action bar on every table and view: sort, filter, group, copy, export, share with a person, share with AI (scoped, expiring, logged key) | Decided | Owner (round 121): "ok" |
| 86, 96 | Search: keyword plus meaning (pgvector, own-server models), merged and reranked; privacy filters before ranking; Meilisearch only if needed | Decided | Owner (round 118): "ok" |
| 87 | Tables and views: @tanstack/react-table pinned to v8 (headless) with TanStack Virtual for long lists, React Query Builder for saved filters; AG Grid dropped — TanStack Table has grouping, aggregation, expansion, selection and pinning built in, and AG Grid keeps all of those behind Enterprise. No live-sync engine until several people edit at once | Decided | OneOS part dropped; AG Grid dropped, so no Enterprise licence wall; v8 pinned because v9 makes sorting, filtering, pagination, selection and sizing opt-in |
| 146 | Postgres is the record; Markdown is the body format and an export projection. Note bodies live as Markdown text in a column; the folder export is written on demand from the database and is never the truth | Decided | Resolves conflict C1. Replaces 77 and the file-as-truth part of 82; 100 and the export in 82 stand |
| 154 | The facet registry has three tiers: core and pack facets defined in typed code, custom facets as policy-protected rows. The three merge into one runtime registry per tenant and nothing downstream distinguishes them. The type list is closed | Decided | Core facets stay out of the database so a schema change is not a per-tenant migration (11.6) |
| 156 | A custom facet is defined per (tenant\_id, kind), and every custom key is namespaced custom.\<slug>; unprefixed keys are reserved for core and pack facets | Decided | A pack release then cannot collide with a key a tenant has spent, so no collision rule is needed. Promotion to a pack is a migration, not a rename (11.6) |

### D. Inbox, outbox and channels

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 4 | One inbox and one outbox, with categories, tags and labels | Decided |  |
| 25 | Email read by IMAP and sent by SMTP through Gmail, with an app password stored encrypted (179, 208); Google sign-in (OAuth) with Google's review before the first paying doctor | Decided | Owner, round 105: "change" to match 179 and 208. Was: IMAP or a forwarding rule, sent by SMTP from our own domain |
| 133 | Email handled by rules and code first (small classifiers, parsers, OCR, patterns, templates, local search), plus one recorded AI suggestion on every mail during the study (197, 228); once rules graduate after the study, repeats skip the AI (97) | Decided | Owner, round 106: "change", in the owner's words. Was: AI for new replies and odd documents only |
| 24 | Personal WhatsApp and iPhone SMS by copy-paste or share, plus WhatsApp's chat export | Decided | No automation of WhatsApp Web |
| 26 | Web capture through a small browser extension | Decided |  |
| 27 | Customers and patients use messaging; secure one-time links for consent, uploads and signatures | Decided | Owner (round 120): "ok" |
| 9 | No paid Zernio; free social posting | Decided | Postiz proposed |
| 35 | Newsletters through self-hosted Listmonk and an email provider | Decided | Owner (round 122): "ok" (run unmodified, AGPL) |
| 141 | For the first release and the study, mail is read only through IMAP or the official API, never by an AI reading webmail in a browser. Later, once browser tabs ship in the Mac app, an occasional account that does not land in the IMAP-connected Gmail may be read in the browser, on rows the person selects | Decided | Owner, round 106: "yes" for the first release and the study, with the later browser-tab case added. Round 45: webmail scraping is fragile, slow, costly, needs a browser open and holds full-account cookies |

### E. AI, privacy and learning

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 5 | Code and machine learning first; LLMs sparingly, for decisions only | Decided |  |
| 6 | Long-term memory layer | Decided | Hindsight proposed |
| 69 | Own AI gateway: usage ledger, quota and spend caps; OpenRouter as a provider for codebook / de-identified requests (198–200); cost per customer later. Fixed-monthly Gemini and Grok sign-in (OAuth) plans can be providers too: the gateway logs their tokens and an estimated equivalent API cost for usage tracking, and their fixed monthly fees count in the cost calculation, kept separate from the OpenRouter $50 + $50 metered caps (222). Patient mail and any call that needs zero retention stay on OpenRouter unless the other provider guarantees zero retention | Decided | Owner, round 106: "yes", with the wording changed to codebook / de-identified requests, per-customer tracking moved to later, and the Gemini and Grok plans added in the owner's words (conflict C4) |
| 132 | Privacy in layers: rules first; identifiers hidden by the codebook before any cloud call (198); zero-retention OpenRouter for calls that need it (199); patient mail only as an anonymous generic case question (200); the gateway routes by Privacy and logs every call. The first release has no model of our own; sensitive work on our own models comes later | Decided | Owner, round 106: "change": Vertex replaced by OpenRouter, and "sensitive items only on our models" moved to later since the first release has no own model (conflict C4) |
| 134 | OpenRouter with zero retention, training opt-out and prompt logging off is used for all mail, always through the codebook: identities never leave the server, and patient mail goes only as a generic case question (198–200) | Decided | Owner, round 105: "yes", with the wording changed to match 198–200 rather than ordinary mail only (conflict C4) |
| 135 | Presidio is the main tool for hiding personal details, plus our own Indian ID detectors | Decided |  |
| 97 | Graduation (Cascade Learning, CL): AI decisions logged with your verdict, then a small model, then a rule; shadow-tested, owner-approved, falls back on accuracy loss. A rule that breaks asks the owner for a fix; it is never silently weakened | Decided | Owner, round 106: "yes", noting the Cascade Learning name and that broken rules prompt the owner |
| 106 | AI engineering rules: Zod-checked outputs, all calls through the gateway, golden-set evals in CI run with the existing test tool (Vitest), full traces, guardrails. Promptfoo and Langfuse are not added now; each comes back as its own proposal only if needed | Decided | Owner, round 107: "change" as recommended, to keep the server within its ~2 GB memory share (214). Was: self-hosted Promptfoo and Langfuse |
| 45, 46, 47, 37 | One research module: AI cites only passages in our store; code checks every citation; accuracy test set gates releases | Decided | Owner (round 125): "yes" (threshold is Q41; for later) |
| 104 | Model workshop: train small models on approved, de-identified examples with MLX on the Mac or a rented GPU | Decided | Owner (round 125): "yes" (for later) |
| 105 | Knowledge packs: a professional's own books answer with checked page citations | Decided | Owner (round 125): "yes" (for later) |
| 20 | MedGemma or similar for drafting only; regulator-cleared models for detection | Decided | Owner (round 125): "yes" (MedGemma or similar; Clinic pack, for later) |
| 142 | Apple's on-device model is an optional extra local model through the Mac app, later, not in the first release; it stays out of the study's AI arm. Apple Mail's own summaries are fine for personal reading; it cannot run on the VPS | Decided | Owner, round 107: "yes, optional extra for later". Challenges noted: the Mac must be awake, a small model (sorting and summaries, weak at drafting), a small Swift helper beside the Electron app, Apple-chip Macs with Apple Intelligence only |

### F. Agents, assistants and the desktop

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 7 | Agents work in tandem, with tool calling and outside connectors | Decided |  |
| 131 | Keep tool calls, browser use (sites with no API) and computer use (desktop companion) | Decided | Timing per 48–50 and 61–62 |
| 126 | Test OpenWorker Harness against Mastra on one real task before choosing the agent engine; keep the engine behind our own interface | Decided |  |
| 58 | Agents are workspace members you assign work to; results come back as proposals | Decided | Owner, round 107: "yes". Consistent with 158 |
| 59 | Each agent has a job description: skills, tools, data scope, schedule, budget, approval level | Decided | Owner, round 108: "yes". Kill switch and caps now in 138 |
| 60 | Outside assistants (Hermes, Claude and others) connect through our MCP server with a scoped token; never approval authority | Decided | Owner, round 107: "yes". Consistent with 158 |
| 127 | Dropped: NamBox does not name a personal assistant; Hermes is not part of the spec | Decided | Owner, round 108: "NamBox doesn't need Hermes; any outside assistant connects later through NamBox's own connection point (60)". Was: one personal assistant, Hermes, self-hosted on the VPS; skip Nous Portal and OpenWorker Desktop |
| 128 | Dropped: no Hermes setup in the spec | Decided | Owner, round 108: dropped with 127. Was: no email channel on the real mailbox; read-only mail skill; Telegram locked to you; Docker; private dashboard; Hindsight memory |
| 129 | Dropped: OneOS's eight Hermes rules are not carried into NamBox. Approvals are recorded only in NamBox, as 158 and 60 already require | Decided | Owner, round 108: dropped with 127. Was: keep OneOS's eight Hermes rules; approvals never in Telegram |
| 42 | Outside tools are orchestrated, not rebuilt: official API, then MCP, then aggregator, browser agent last; browser automation comes after the first release | Decided | Owner, round 108: "yes", with browser automation kept for later |
| 43 | Media pipeline: durable job, two approval gates, cost estimate per paid step, budget cap | Decided | Owner (round 122): "ok" (used by Creator studio) |
| 44 | Browser agent in an isolated browser on our server; user signs in; screenshots logged; never PHI | Decided | Owner (round 119): "ok" |
| 48 | Every outside tool is one adapter with a typed contract and tests, reached through our own MCP server | Decided | Owner (round 119): "ok" |
| 49 | Sites with no API: record once, replay without AI; AI only proposes repairs | Decided | Owner (round 122): "ok" |
| 50 | Prefer MIT/Apache parts; AGPL parts require owner approval after thorough R&D | Decided | Owner (round 122): "AGPL parts REQUIRES owner approval after thorough r & d" |
| 61 | Desktop companion (Tauri, Mac first): open apps and files, organise folders, watch intake folders, capture, computer use | Decided | Owner (round 118): "ok" (Phase 2; Electron for first release) |
| 62 | Companion safety: paired device token, outbound only, approved actions, chosen folders, audited, kill switch | Decided | Owner (round 118): "ok" |
| 8 | Reuse open-source projects | Decided | Mind AGPL licences |
| 140 | Urgent-action emails (renewals, cancellations): first release shows a deadline card with the direct link; later the browser agent prepares the steps and stops before sign-in, payment or the final confirm, which you do; it never types passwords, card numbers or one-time codes; auto-renew or an official API first | Decided | Owner (round 119): "ok" (round 45; extends 44 and 131; uses local model where it can) |

### G. Security and compliance

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 138 | Eighteen AI guards: least access, schema checks, rate limits, kill switch, anomaly alerts, tamper-evident audit log, second check on risky items, prompt-injection guard, daily digest, exact-detail approvals, scope walls, no duplicates, check before retry, allow lists, receipts for outside actions, spending caps, owner-held secrets | Decided | Propose-only is guard 1 (conflict C6) |
| 139 | Security baseline: year one passkeys, encryption, secrets manager, private network, tested backups, patching, code scanning, agent sandboxes, OWASP LLM tests, device encryption; before SaaS monitoring, breach plan, data rules, pen tests, SOC 2 then ISO 27001, vendor agreements | Decided |  |
| 15 | The app only proposes; the doctor reads, edits and signs every clinical output | Decided |  |
| 19 | HIPAA and DPDP as per-tenant compliance profiles on one core | Decided | Owner (round 113): "Yes. #19" |
| 28 | Compliance-ready core now (isolation, keys, audit, roles, consent table); heavy modules later | Decided | Owner (round 112): "ok" |
| 38 | Government tenants: Indian hosting, self-hosted models only, on-premise option | Decided | Owner (round 125): "yes" (for later) |
| 148 | Sessions: the app is served from the same origin as its API, with httpOnly, Secure, SameSite cookie sessions set by the server. No tokens held in the browser and no CORS | Decided | Passkeys and patient data make browser-held tokens the wrong default (139) |
| 149 | Row-level security is enforced, not conventional: the app connects as a NOBYPASSRLS role, every tenant table carries FORCE ROW LEVEL SECURITY, and the tenant context is set with SET LOCAL inside the transaction so a pooled connection cannot leak it. A cross-tenant isolation test runs in CI from the first slice | Decided | Days of work, not an afternoon; a policy per migration is part of the review. The policy set is spelled out in 11.5 |
| 150 | A receipt for an outside action goes in audit\_events, never in a version. Any local state change that action causes writes an ordinary record\_version linked to that audit\_event\_id | Decided | External side effects are not revertible, so they are logged rather than versioned (section 11) |
| 151 | Audit events are kept indefinitely in v1: append-only, no auto-purge. An archival policy may be added later; a deletion job may not | Decided | Patient data makes the log evidence (section 11) |
| 152 | A create proposal pre-assigns the record's uuid (v7) when it is built; nothing is written to records until approval, so a refused or expired proposal leaves no orphan row | Decided | record\_id is in content\_hash, so the hash must be final before the owner reads it (11.3) |
| 153 | Proposal expiry by origin: 30 minutes for an interactive confirmation, 24 hours for an external action, 7 days for an async proposal. expires\_at is enforced inside the approval guard, not by a sweep | Decided | This makes state a lagging label, so queues filter on expires\_at (11.3) |
| 155 | A phi facet cannot be filtered, sorted or grouped in v1: it is encrypted at rest, and deterministic encryption would leak the distribution it protects. Lowering a facet's sensitivity is an owner-approved, audited action because the whole version chain is retroactively exposed | Decided | Needing to filter on a clinical field means it was modelled at the wrong sensitivity (11.6) |
| 157 | Raising a facet to phi is two-phase: change the definition, then backfill history, and do not report it as phi until the backfill verifies. The ciphertext column is the only column ever written in place on record\_versions, under an audited maintenance action | Decided | Safe because the hash is over plaintext, so re-encryption changes no content and chain verification still passes (11.6) |

### H. Stack and architecture

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 17 | TypeScript and Postgres, with Python only for machine learning and documents; not Rust | Decided | Owner (round 115): "yes" |
| 18 | Modular monolith with adapters, not microservices | Decided | Owner (round 116): "yes" |
| 67 | TypeScript monorepo, Zod at trust boundaries, generated DB types, Vitest, Playwright, GitHub Actions, Sentry and PostHog without PHI | Decided | Owner (round 117): "ok" |
| 68 | Portable backend: plain Postgres with RLS, our own API, Temporal workers, runnable on our VPS; Supabase optional | Decided | Owner (round 116): "yes" |
| 71, 63 | Clients: React web app; phone as a PWA first (capture, approve, today), Expo app later; Tauri desktop companion | Decided | Owner (round 116): "sure" (answers Q9 and Q49; Electron used for first release, portable to Tauri 3) |
| 70 | Billing: Zoho Payments and Billing plus RevenueCat, one entitlement table that also switches packs | Decided | Owner (round 125): "yes" (before SaaS, for later) |
| 147 | React with TypeScript and Vite for the web client, served same-origin. Chosen for the view engine — five views over one record set (table, board, calendar, timeline, page) with saved filters, sort, group and inline editing — not for any grid library | Decided | Carries 54 and 57; tightens the client half of 71 and 63 |
| 158 | The API has no endpoint that mutates a record. Every write is a proposal; an owner's own edit creates and approves one inside a single transaction; an agent session can propose but has no approve capability at all | Decided | Hermes proposing and never approving becomes a missing permission rather than a remembered rule (11.7) |
| 159 | Outside actions live in their own action\_proposals table, not a widened proposals, bound by an action\_hash over the canonicalised {action\_type, params} and checked at approval beside the pending state and the expiry | Decided | Carries S7's exact-bytes rule into the world without exempting half of proposals from the invariants that make the rest trustworthy (11.8) |
| 160 | An agent's sensitivity ceiling is set by where its model runs: phi for a model on the owner's own server, sensitive for anything off it, stripped server-side as the prompt is assembled | Decided | Settles the sensitivity half of C4. The Proposal Builder must carry untouched fields\_enc and the encrypted body through from the base version (11.9) |
| 161 | The tool-call card ships with “Approve once” and “No” only. No “Always this site” in v1 | Decided | Host and path scoping, a mode constraint, an expiry, a visible grant list and a revocation path must exist before the switch does (11.9) |
| 162 | One proposal builder for every writer. It takes a per-facet intent of set and unset, never a whole fields object, and merges over the base version rather than assembling from the caller's view | Decided | Makes preserving phi the builder's duty, so a redaction ceiling cannot turn into data loss (11.10) |
| 163 | A proposal is one decision: items must share a change shape or they become separate proposals, and the commit is all-or-nothing with no partial success | Decided | Without the shared shape, all-or-nothing stops being a guarantee and becomes a trap (11.10) |
| 164 | One gesture, one version: an inline edit commits on save or blur and successive edits to the same field never coalesce; a multi-field form submit is still one version | Decided | Coalescing needs a window, and a chain that is sometimes coalesced cannot be reasoned about afterwards (11.10) |
| 165 | The write ceiling is the read ceiling: a caller that may not read a facet may not set or unset it. The owner's approval card shows old and new values for every changed facet, phi included; phi is withheld only from off-server prompts, audit\_events and telemetry | Decided | Approving “changed” without values is approving bytes you did not read, which is the one thing S7 exists to prevent (11.10) |
| 166 | No caller says “latest”, the owner's own browser included: the UI always sends the base\_version\_id it rendered. The affordance survives only for a non-interactive single-owner script | Decided | Two open tabs and a background sync are the ordinary case; the second save must get a clean 409 rather than overwrite silently (11.10) |
| 167 | Bulk import leaves proposals for its own path: parse once into staging, validate per row, approve one job bound by a job\_hash, commit in chunks with an audit event each, creates only, revertible by job id | Decided | 400 rows are not one decision, and all-or-nothing would discard 399 good rows for one bad date (11.10) |
| 168 | One capability table per facet type is the contract every view reads: what may be filtered, sorted, grouped and shown. A facet at phi may be read in a column and nothing else | Decided | A filter is an oracle: a phi predicate reveals values without drawing them and then persists in the saved view (11.11) |
| 169 | A saved view degrades by disabling a broken clause and saying so, never by repairing itself. A facet raised to phi is the exception: its predicates are stripped at once, so 157's sweep now covers saved views as well as versions | Decided | A disabled filter still stores its predicate, which would leave plaintext phi in a table with no encryption (11.11) |
| 170 | Grouping by a multi\_select is legal only when the view declares fanout, and the UI prints the true row count beside the sum | Decided | Stops a board shipping whose column totals quietly disagree with the row count (11.11) |
| 171 | Import staging: chunks of 100 rows, a 24-hour life shared with the job's expiry, tenant RLS, and phi-mapped columns encrypted at parse time. job\_hash is taken over the staged bytes as stored, ciphertext included, not over plaintext | Decided | A content hash proves identical content; a job hash binds the commit to approved bytes. Different purposes, different rules (11.10) |
| 172 | A saved view is a row in its own table, not a record: no version chain, no proposal, no audit event in v1. It is the one write that bypasses the builder, bounded by holding only facet references and literal non-phi filter values | Decided | A column order is a preference, not a fact about the world. Sharing a view is what would earn it an audit event (11.12) |
| 173 | A saved view stores exactly the query grammar POST /records/query accepts, so compiling one is a projection of fields rather than a translation; the compiler appends id to every sort for keyset determinism | Decided | Removes the class of bug where a view means one thing and its query another; a non-unique sort key repeats or skips rows at every page boundary (11.12) |
| 174 | One definition carries the bindings for every view type at once, so switching between the five keeps the board axis and the date bindings | Decided | The five views are one engine (147), so the state it holds should survive a change of drawing (11.12) |
| 175 | A view projects one kind in v1, and every kind has a default table view computed from the registry rather than stored as a row | Decided | A kind works the moment it exists, and a kind whose facets change gets a default that follows instead of a stale row (11.12) |
| 176 | Start the Phase 1 web client now, beside the open Phase 0 issues: the real client that later connects to Postgres and the approval rules, not a throwaway prototype, built on GitHub through issues and pull requests | Decided | Owner, 2026-12-13 (round 95). Design: docs/superpowers/specs/2026-12-13-web-client-design.md |
| 177 | The client talks only to one typed interface copying the 11.7 API, answered for now by an in-browser stand-in over synthetic data that enforces the 11.3 and 11.8 guards; content and action proposals modelled separately from the first commit | Decided | Owner chose option A of three, 2026-12-13 (round 95) |
| 178 | The kill switch blocks outside-action approvals only (sends, browser opens, archive copies); content approvals, owner edits and every refusal keep working. A plain toggle, no confirmation, an audit event on each flip; once agents exist it also pauses them | Decided | Owner, 2026-12-13 (round 95). Defines the kill switch named in 138 |

### I. How we build

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 21, 112, 114 | Build with coding agents on GitHub: protected main, task-contract issues, cloud agents, preview per PR; GitHub Projects is the board (with Roadmap view) | Decided | Owner (round 120): "ok" (Hermes dropped per round 109; answers Q70 and Q72) |
| 107 | Team of agents: orchestrator, planner, 2–3 builders, cross-model reviewer, tester, eval keeper, compliance checker, librarian, shared ai-memory | Decided | Owner (round 124): "ok" (you stay the only approver) |
| 108 | Eight skills to write: doc-sync, pack-scaffold, schema-change, eval-author, connector-author, compliance-check, adr-writer, release-notes | Decided | Owner (round 124): "ok" |
| 109 | Card to production: spec, task contract, tests first, CI with evals, cross-model review, owner merge, staging, owner-approved production | Decided | Owner (round 120): "ok" (at most 3 open agent PRs) |
| 110 | Project Sync as a process: small on every PR, full every 5 merges or weekly, audit at each gate | Decided | Owner (round 122): "ok" |
| 113 | Review layers: CI hard checks, CodeRabbit line review, cross-model agent against the spec, `pr-review-orchestrator` adversarial review, owner decides | Decided | Owner (round 120): "ok we are also using the pr-review-orchestrator adversarial review" |
| 115 | No babysitting: testable goal per card, time and cost caps, 3 automatic CI fixes, stop conditions to owner, daily digest | Decided | Owner (round 120): "ok" |
| 116 | Goal-based development on top of task contracts; /goal only for testable goals | Decided | Owner (round 124): "ok" |
| 117 | Also: AI budget dashboard, protected CI files, made-up data generator, safe migrations, dependency bot, pipeline numbers, repo mirror, weekly use session | Decided | Owner (round 124): "ok" |
| 111 | Dev kit plugin: build for our own repos first, publish free later | Decided | Owner (round 125): "yes" (after Q42 and Q75, for later) |
| 143 | ai-memory setup: one server on the VPS (private network, TLS); one API key per agent and machine; NamBox as its own project with grants; no AI calls at first; secrets and real-data paths never captured; changes it suggests to itself need approval; handoffs on; wiki pushed to a private backup repo; repo docs stay the truth | Decided | Owner (round 125): "yes" (deferred as of now, MIT, v3.7) |
| 144 | Development SOP: Pocock's seven phases as the spine; superpowers stays the main skill set; add four Pocock skills (research, grill-with-docs, to-tickets, two-axis code-review) as editable copies, not his whole plugin; three task sizes; one router skill (nambox-sop) that sizes each task and runs the right steps with our gates | Decided | Owner (round 125): "yes" (deferred while using Antigravity/Gemini skills) |

### K. First release (MVP), grilled 2026-12-14

Design: docs/superpowers/specs/2026-12-14-mvp-design.md. Rows 179–208 and 217–219 are the owner's answers in round 96; rows 209–216, 220 and 221 are Claude's calls awaiting the owner's yes. Round 97: the owner approved rows 209–216, 220 and 221 one by one (209 and 214 with changes), and decided 222–224, 226 and 227; the owner also confirmed Claude's reading of the study length (225).

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 179 | First release: a cloud app that reads Gmail by IMAP and sends by SMTP, plus a minimal Mac app, unsigned (no Apple Developer account for now) | Decided | Owner, round 96. Merges Phase 1 with the read side of Phase 2 |
| 180 | NamBox may change things inside Gmail, replying to the sender included; every change only after approval | Decided | Owner, round 96. Overturns round 83's read-only IMAP |
| 181 | First mailbox: the owner's personal Gmail; company mail reaches it by forwarding | Decided | Owner, round 96 |
| 182 | Everything lands in "All workspaces"; NamBox proposes workspace tags from the to and from addresses; one mail can carry several tags. A workspace is a view of one database filtered by tag; untagged or mixed mail shows in All; work done in a workspace is saved with its tag; a reply takes the tags of the mail it answers | Decided | Owner, round 96. Builds on 13 |
| 183 | A reply goes from the address the mail was sent to (Gmail send-as is set up) | Decided | Owner, round 96 |
| 184 | Fixing tags is instant — one click to add, remove, swap or add a second tag, no approval screen — and NamBox learns from the fixes | Decided | Owner, round 96 |
| 185 | All nine mail actions are in the first release: reply, archive, add or remove a label, mark read or unread, save a Gmail draft, new mail, forward, move to Trash, delete forever — each only after approval | Decided | Owner, round 96 |
| 186 | Hosting: the owner's Oracle Cloud server, pay-as-you-go, India region, shared with the owner's website, Hermes, n8n and agentes.chat; managed with CloudPanel; domains on Cloudflare | Decided | Owner, round 96 (superseded by 247: dedicated Oracle Free Tier compartment and Arm VM) |
| 187 | Access through a Cloudflare tunnel with Cloudflare's login in front | Decided | Owner, round 96 |
| 188 | Records stored in Postgres on the owner's Oracle server; Supabase and Netlify not used for now | Decided | Owner, round 96. Consistent with 68 |
| 189 | Day one: the ~400 unread mails are sorted first, plus everything new; older mail later, in steps (the mailbox holds 9.6 GB) | Decided | Owner, round 96 |
| 190 | PDF filing is a main feature: NamBox proposes a Mac folder or a designated Google Drive folder by rule, never Downloads or the Desktop; plain-code parsing files a short summary in NamBox; the mail is deleted from Gmail if the owner says so; each folder keeps one or two financial years and older files are proposed for deletion | Decided | Owner, round 96 |
| 191 | The Mac app does the filing; Google Drive through the Drive-for-desktop folder | Decided | Owner, round 96 |
| 192 | Bank statements and invoices are handed to the owner's Agent project, which takes them to Zoho; NamBox starts it so no terminal command is needed. Overnight parsing on the server comes later; whether PDF passwords then live on the server is decided then | Decided | Owner, round 96. The Agent project needs a small change, a separate task with the owner's approval |
| 193 | No browser tabs in the first Mac app; the app tabs are placeholders | Decided | Owner, round 96 |
| 194 | Rules: a short first-run setup (workspaces and their addresses, main PDF folders and keep-years), then suggestions | Decided | Owner, round 96 |
| 195 | No alerts; the owner opens NamBox when they choose | Decided | Owner, round 96 |
| 196 | The owner's rule always wins: owner rule, then a learned rule the owner approved, then a suggestion; an override is remembered | Decided | Owner, round 96 |
| 197 | AI from day one, so Cascade Learning has a day-one baseline; the AI's suggestion is recorded on every mail | Decided | Owner, round 96. Reverses the owner's earlier "no AI in the first version" in the same round |
| 198 | The codebook: identities never leave the server; the AI sees only roles and facts (finance or academic, director or professor, urgency, tone, spam or useful) and answers questions from a fixed list; an email is never treated as an instruction for action or destructive work | Decided | Owner's invention and the product's headline feature, round 96. First paper |
| 199 | AI through OpenRouter with zero data retention enforced | Decided | Owner, round 96. Settles C4 for the first release |
| 200 | Patient mail goes to the AI too, as a generic case question with nothing that identifies the patient; the full mail stays recorded in NamBox. Purpose, in the owner's words: record the details, help plan diagnosis and treatment suggestions, and draft a reply so the patient's condition isn't affected. The AI only proposes; the final decision always lies with the doctor | Decided | Owner, round 96. Overturns round 83's patient guard. A check with a DPDP Act adviser is listed before anyone other than the owner uses NamBox |
| 201 | Selling NamBox is a real goal; other doctors first | Decided | Owner, round 96 |
| 202 | Licence: AGPL, plus a paid commercial licence, plus "NamBox" as the owner's trademark; outside contributors sign a contributor agreement | Decided | Owner, round 96 |
| 203 | The name stays NamBox — "namma" means ours or mine, so "my box"; a life has several boxes | Decided | Owner, round 96, "for now". Settles 22 except the trademark and domain check |
| 204 | Success in three months: the 400 unread sorted within a week, and no PDFs in Downloads; two papers, the codebook and Cascade Learning | Decided | Owner, round 96 |
| 205 | The owner reviews 10 or more hours a week: four agents in parallel; budget option C — Claude and Codex build and review, a paid CodeRabbit seat, an OpenRouter top-up | Decided | Owner, round 96. The CodeRabbit seat is replaced by its free plan (233) |
| 206 | Holdout: on a random 1 in 10 mails the AI suggestion is hidden until the owner has decided, recorded silently, shown before anything acts | Decided | Owner, round 96. Superseded in round 97 by 229: both proposals are hidden on the blind tenth |
| 207 | The server is one program in sections (mail in, mail out, codebook and AI, rules and learning, records and approvals), in Docker beside its database and the tunnel | Decided | Owner chose A of three, round 96. Consistent with 18 |
| 208 | Gmail login: an app password stored encrypted, its key in Oracle's key vault; the login part swappable; OAuth with Google's review before the first paying doctor | Decided | Owner chose A of four (Composio considered), round 96. Settles 25 for the first release |
| 209 | Codebook rules: fresh meaningless codes per request, roles in a separate field, facts instead of text (amount bands, relative dates), quasi-identifiers dropped, a leak check that blocks the request on any hit, an answer outside the owner's lists shown as a new suggestion the owner may accept (never acting on its own), every outgoing request logged, a code that cannot be matched sent to the owner to map or mark as made up | Decided | Owner approved in round 97 with two changes: an answer outside the owner's lists is shown as a new suggestion the owner may accept, not discarded; a code that cannot be matched goes to the owner, who maps it or marks it made up, optionally re-asking another model |
| 210 | Mail the gate is unsure about is treated as patient mail | Decided | Owner approved, round 97. One click marks a wrong guess, and NamBox learns from it |
| 211 | A view is a filter, not a lock: sharing a workspace with another person needs its own rule first. One mail in two workspaces is one record, never a copy | Decided | Owner approved, round 97 |
| 212 | Without send-as for an address, NamBox does not fall back on its own: the reply card cannot be approved until the owner sets up send-as in Gmail or explicitly switches that one reply to the personal address, which changes what is approved. After the same tag fix twice, NamBox offers an "always" rule shown on a Rules screen | Decided | Owner approved, round 97 |
| 213 | Trash and delete-forever cards say whether the mail is recoverable; delete forever is never batched; every action keeps a receipt. Importing never marks mail read | Decided | Owner approved, round 97 |
| 214 | NamBox runs in its own Docker set beside CloudPanel with a fixed memory share; the Gmail password and AI key are encrypted, never given to Hermes or n8n; nightly encrypted backups to Oracle's free storage with a weekly restore test | Decided | Owner approved in round 97 with one change: reserve as little memory as possible, about 2 GB for the whole set, since the server may have only 5 GB |
| 215 | PDF passwords only in the Mac Keychain; clean-up follows India's financial year (April to March) as one approved list naming every file; the Agent project's page opens in the owner's browser with the PDF loaded; a passkey login behind Cloudflare's | Decided | Owner approved, round 97. Storing PDF passwords on the server is a later step (192) |
| 216 | AI spend cap, warning at 80%, AI pauses at the cap; Today shows the unread left of the starting 400; the Mac app counts new PDFs in Downloads each week, count only | Decided | Owner approved, round 97. The $10 cap part is superseded by 222 and 223 |
| 217 | Filed PDFs are named `yyyy-mm-dd_content-name` (ISO 8601 date with hyphens), for example 2026-11-30_axis_statement, dated by the document's own date | Decided | Owner, round 96 |
| 218 | The PDF clean-up deletes only files NamBox itself filed; files already in a folder are never touched | Decided | Owner, round 96 |
| 219 | A "First release" milestone replaces Phases 1 and 2. The order is not fixed: in the owner's words, needs and features keep changing, something will be deferred, something will come earlier, decided by where we move | Decided | Owner, round 96. Updates section 2 and round 93's phase order |
| 220 | After the builder review: two holdouts (the pre-registered shape holdout unchanged, plus the per-mail blind of 206, with a dated amendment to the pre-registration); outgoing AI requests kept in their own per-tenant table, never in telemetry; Presidio (135) in its own container before the leak check; patient mail stored as phi and kept out of the papers' data; changes made in the Gmail app imported as versions; the owner's own tag clicks update Gmail labels at once; non-password PDFs summarised on the server for the approval card | Decided | Owner approved, round 97. The two holdouts are superseded by the side-by-side design (228, 229); length by 224 and 225; budget by 222 and 223 |
| 221 | After CodeRabbit's review of the design: (a) the owner's tag click commits the tag at once, while the Gmail label action stays pending under the kill switch until the owner approves it after; (b) the pre-registered holdout is exempt from the $10 AI cap, with its own $10 ceiling, and any call skipped beyond that is logged as a protocol deviation; (c) deleting a mail after filing runs only once the filing receipt confirms the save; (d) a locked PDF's approval binds folder, naming rule and attachment hash, and its final name is set after unlocking | Decided | Owner approved, round 97. Part (b) is superseded by 222–225 |
| 222 | AI budgets: $50 a month for ordinary AI use; the study's AI calls (one per mail during the study) have their own separate $50 a month, outside that cap | Decided | Owner, round 97 |
| 223 | When either AI budget is reached, NamBox asks the owner whether to spend more, and acts on the answer | Decided | Owner, round 97 |
| 224 | Study length, in the owner's words: "3 months or 6 months or 1000 email study target", replacing the twelve months agreed in round 77 | Decided | Owner, round 97. Recorded as a dated amendment to the pre-registration |
| 225 | Reading of 224: the study ends after 1,000 mails or 6 months, whichever comes first, with progress checks only at day 30, 60 and 90; while a budget question waits, affected study calls pause and are logged | Decided | Claude's reading, confirmed by the owner in round 97 |
| 226 | A Clean-up list: one screen of mails proposed for the bin (spam, newsletters, promotions, old notifications), ticked by default; one approval moves the ticked mails to Gmail Trash, bound to exactly the list shown; recoverable for 30 days, a receipt per mail, undo from NamBox; delete forever stays one mail per approval | Decided | Owner, round 97: "bulk to Trash only" |
| 227 | PDF unlocking stays on the Mac for the first release; unlocked PDFs are not routed to the server for processing while the laptop is closed | Decided | Owner, round 97, dropping their own idea for now; later with 192 |
| 228 | The study is side by side, replacing the pre-registered holdout: rules learn from day one; every study mail gets an AI proposal and a rules proposal (learned rules or plain code), and the owner chooses; the study measures how early the system learns and how many proposals from each source are taken, from day one to day ninety | Decided | Owner, round 97, in their own words. Recorded as a dated amendment to the pre-registration |
| 229 | Safeguards for 228: the two proposals appear in random order with neutral labels; on a random 1 in 10 mails both stay hidden until the owner decides; each mail is recorded as one of four outcomes (both right, only rules, only AI, neither) | Decided | Claude's proposal, approved by the owner in round 97 |
| 230 | Mail tests use a pretend mailbox written in the tests, with made-up mails; no test mail server is added | Decided | Owner, round 98: "yes, pretend mailbox is ok" |
| 231 | The first release's tickets are created as GitHub issues after the build plan is approved, in the First release milestone | Decided | Owner, round 98: asked for the issues to be created after the plan merged |
| 232 | The server uses TypeScript and Vitest, the same toolchain as the web client | Decided | Owner, round 98: "yes, approve TypeScript and Vitest for the server" |
| 233 | CodeRabbit stays on its free open-source plan: no paid seat. Its free limit (about one review an hour for this repository) is accepted; fixes for one round of comments go in one push, and pull requests are reviewed in turn. Paying per review can be reconsidered when waiting slows the build | Decided | Owner, round 99: "No paid seat, stay on the free plan". Replaces the paid CodeRabbit seat in 205 |
| 234 | Review routine: pull requests open as drafts; free checks first (tests, the builder's review, Codex, Gemini; the CodeRabbit CLI only on the owner's Mac); tiny related tickets share one pull request; CodeRabbit reviews each pull request once when marked ready, and again only after a Major or Critical finding; fixes go in one push; waiting pull requests are reviewed oldest first | Decided | Owner, round 99: "yes, approve the review routine". Amends AGENTS.md rule 5 for tiny tickets |
| 235 | Telemetry rows leave only through two named purges — the 24-month retention purge (after that month's aggregates are written) and a named phi migration (157). Only a separate purge role may delete; the trigger allows a delete only for that role and only for rows past 24 months or inside a named phi migration. The app's normal role has no delete right, and the aggregates table is never purged | Decided | Owner, round 100: "yes, approve the clean-up account rule" |
| 236 | The SOP log (`telemetry.sop_events`) is kept forever: the 24-month retention purge does not remove it, so the SOP list stays rebuildable from it alone (brief, Telemetry schema). It holds no mail content. A named phi migration (157) can still remove its rows | Decided | Owner, round 100: "yes, keep the rule log forever" |
| 237 | The server adds `@types/node` (dev only, version 22), Node's type definitions, so the build no longer depends on getting them through Testcontainers | Decided | Owner, round 100: "add @types/node to the server" |
| 238 | The review routine ships as a reusable skill in the owner's public skills repository, `drnambison-skills` (folder `ai-review-routine`), for anyone to see and use, with a copy in `.claude/skills/ai-review-routine/` for agents here. Licensed MIT; NamBox itself stays AGPL (202) | Decided | Owner, round 101: "new repository for all to see n use", then "yes, update #92 to drnambison-skills and MIT" (replacing the earlier "CC BY 4.0") |
| 239 | Version sources use the names in the client contract, the latest: `create` (a record's first version), `approval` (an approved proposal) and `owner_edit` (the owner's own edit). The database also keeps `import`, `revert` and `system` for the tickets that will write them. This replaces the list in §11.1 | Decided | Owner, round 102: "A naming mismatch - use the latest" |
| 240 | Secrets (the Gmail app password, the AI key) are sealed by the server with AES-256-GCM, Node's built-in crypto, before they reach the database: a fresh nonce each write, and the tenant, the name and the key version bound in so a sealed value cannot be moved. One row per secret per tenant, with row-level security. The master key is read once at start-up: made up in tests, from Oracle's vault on the server, how it is read there settled in F2. Keys are versioned so they can be rotated. Nothing logs a secret. The industry step up, envelope encryption (Oracle Vault holds the master key and only wraps per-secret keys), stays open for F2 | Decided | Owner, round 103: "yes, store the passwords that way for A6" |
| 241 | Keeping the AI's memory when switching models: NamBox keeps the memory, not the AI company. Each piece of long work (a script in the Creator studio, say) gets a short **work file**, a normal NamBox record with versions, history and owner approval: the goal and style rules, decisions so far, a running summary and the latest draft. Any model reads it at the start, so a switch loses nothing that matters. Like every request, it holds codes, never real patient details. With it: every request puts the parts that rarely change first and the new question last, so each model reuses its cache (built now, in C5); one model per task, switched between tasks, not in the middle; and the summary kept short. The work file is built with the Creator studio (Phase 3) | Decided | Owner, round 104: "yes, record it with the work file as main" |
| 242 | Logging in to AI companies directly (such as Grok or Gemini, through the owner's own account) as well as through OpenRouter, which the build uses today. It would let a work file move between those models too | Decided | Owner (round 111): add direct Gemini/Grok logins alongside OpenRouter |
| 243 | Until encrypted patient storage exists (C4), the mail reader holds any mail the gate does not call ordinary (patient, unsure, or a gate error): its record keeps only where the mail sits in Gmail and the title "Held: possible patient mail", never its sender, subject or text. Held mail is filled in once encrypted storage lands. | Decided | Owner, round 105: "ok" (to holding possible patient mail until encrypted storage is built) |
| 244 | A mail deleted in Gmail stays out of NamBox's own Trash: Trash lives in one place, Gmail. NamBox keeps the record and shows a small note that the mail was moved to Gmail's Trash or deleted for good. | Decided | Owner, round 106: "deleting a mail in Gmail is deleted from gmail and a small mention in nambox that it has been deleted why keep trash at two places" |
| 245 | An approved Gmail change shows as "approved" first and "done" (or "failed", with the reason) only once Gmail confirms it. The mail runner carries it out a few seconds after approval; the kill switch holds anything not yet sent. | Decided | Owner, round 107: "yes, connect approvals to Gmail" |
| 246 | "Delete forever" also empties the mail's older copies in its history, the proposal snapshots and settled actions about it, and its telemetry link (object_id). It runs through one audited erasure path: the transaction first writes its own record.erase audit event, and the database allows only emptying, once, for that record. Ordinary code still cannot rewrite or delete history, and audit_events is never touched, so the chain still verifies (§11.4). Saving a Gmail draft moves to B4 and stays its own approved action. | Decided | Owner, round 108: "Yes, wipe the older copies on "delete forever" too (that matches §11.4's erasure model)" and "Moving "save draft" into B4 sounds good (just keep saving a Gmail draft as its own approved action)" |
| 247 | NamBox runs in its own isolated Oracle Cloud Free Tier account compartment (`nambox`, separate from `other-projects`) on a dedicated 1 OCPU / 6 GB RAM / 50 GB Arm VM, with Free Tier budget and limit email notifications enabled and no PAYG upgrade unless Arm capacity blocks creation and the owner approves. | Decided | Owner, round 127: new Oracle Free Tier account, keep NamBox separate from other projects, stay on Free Tier with limit alerts |
| 248 | F3 encrypted backups (`NAMBOX_BACKUP_STORAGE=r2` or `oci`) support Cloudflare R2 (10 GB free, $0 egress) via built-in SigV4 HTTPS alongside Oracle Object Storage, so an encrypted backup copy can live outside Oracle. | Decided | Owner, round 127: "this is a good option ... Use Cloudflare R2 (10 GB free, $0 egress) for F3 encrypted backups (alongside or instead of Oracle Object Storage)" and "yes please" |
| 249 | Explicit owner-approved merge carve-out (refines `AGENTS.md` Workflow Step 7 and Decisions 109/113; Rule 5's *"Never merge your own pull request"* ban and Decision 234's review routine stay intact): once a PR is Ready (not draft), all CI checks pass, all required reviews/re-reviews are clean (not merely rate-limited), staging verification is complete where required, and zero threads remain unresolved, agents offer a one-click merge option (direct GitHub PR merge link or an explicit owner-approved merge prompt) and may run `gh pr merge` **only** after the owner explicitly approves merging — never self-merge. Standing workflow rules live in `AGENTS.md` Steps 4–8 (pointed to from `docs/cloud-development.md`). | Decided | Owner, round 129 session (PR `#158`): `"when cealr offer one click merge option"` and `"1 & 2 no 3"` (approving `/learn` `learning_proposal.md`, which explicitly defined the `gh pr merge` carve-out; confirmed in session by `"merge 156"` / `"Merge [PR #154]"`). |
| 250 | **Autonomous Overnight Wave Policy** (extends Decision 249 and `AGENTS.md` Workflow Steps 4, 5, 7): when the owner gives one upfront wave/goal authorization (e.g. `/goal Run Wave C autonomously`), agents may automatically promote and squash-merge PRs without per-PR prompts once all gates pass (7/7 CI green, Playwright 3-viewport E2E for code PRs, independent v2 3-Pass + Reflexion adversarial review `CLEAN`, risk-tiered CodeRabbit review/re-review complete, `0` unresolved threads). Docs-only / small / low-risk PRs skip CodeRabbit once adversarial review is `CLEAN` + CI green; core/security PRs drain through CodeRabbit's hourly slot (re-reviewing only after Major/Critical fixes). Oracle VM `staging` verification batches into one combined wave-end check on `main` before production deploy. Agents stop and ask only on 4 hard triggers: new dependency/paid service, unlocked schema/PHI boundary change, Open/contradictory spec question, or destructive action / 2x failed gate. | Decided | Owner, round 130 (2026-12-23): `"yes lock policy into AGENTS.md and /goal Run Wave C (#148 GB4, #149 GB7, #150 GB8) autonomously to merge + Wave C project sync"`. |

### L. V2 Core and V2.1 (locked 2026-12-19, round 128)

Spec: `docs/superpowers/specs/2026-12-19-v2-core-design.md`. Plan: `docs/superpowers/plans/2026-12-19-v2-core.md`. Every active row below was locked by the owner across V2 brainstorming and the 13/13 grill-me ballot completed on 2026-12-19 (round 128). *(Status note for §4.L: `Frozen` denotes an owner-frozen invariant; `Superseded` marks an earlier V2 row replaced by a later locked V2 row.)*

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| V2-01 | Owner always sees full encrypted patient/classified mail inside NamBox (`fields_enc`/`body_enc`) with a 1-click red `Patient / Classified` toggle. External AI receives only anonymous Codebook generic case questions stripped via Presidio + Indian ID detectors + all 18 HIPAA Safe Harbor identifiers + quasi-identifier removal + fail-closed leak check. Target: India **DPDP Act 2023 + Rules (May 2027)** (pending pre-launch legal review) and **HIPAA Safe Harbor**. | Frozen | Owner-frozen, 2026-12-18, locked round 128 (2026-12-19); confirms decision 200 and supersedes earlier blanket cloud-block draft note. |
| V2-02 | Right-side sticky Action Panel: drag-resizable, collapsible, visually linked to the active expanded mail row. | Decided | Owner, 2026-12-18, round 128 ("right side, drag resizable, collapsible"). |
| V2-03 | Engine card split above one shared Action/PDF footer, with pricier engines auto-collapsing to 1-line strips once graduated. Expanded by `V2-15` to 3 compact engine cards (`Generative AI` / `Decision Model` / `Local ML & Code`). | Decided | Owner, 2026-12-18 & 2026-12-19 (Q1), round 128. |
| V2-04 | 1,000-email shadow study: upgraded to 3-way comparison (`Generative LLM` / `Decision Model` / `Local ML & Code`; up to 2 hosted Codebook calls per mail under the separate $50/mo study budget with pause/protocol-deviation rules; three-state nullable `true \| false \| null` engine outcomes where declined/unsent calls are `null` / `missing` and excluded from the complete 8-subset denominator), displayed in randomized order with neutral labels (`Option A/B/C`) and 1-in-10 blind reveal hiding all 3 proposals until decision. | Decided | Owner, 2026-12-19 (Q1–Q2), round 128 (amends Decision 222 "one per mail" allowance). |
| V2-05 | 2-screen core (`Inbox` + `Outbox`). | Superseded | Superseded by `V2-33` (`Inbox \| Outbox \| MyBox`), round 128. |
| V2-06 | Seamless desktop login in `NamBox.app`: Keychain Cloudflare Access Service Token injection on `mainWindow` + Email + Password + Authenticator TOTP 2FA (30-day session) in Electron; WebAuthn Passkeys kept for browsers. Requires updating the root Cloudflare Access application policy (`deploy/README.md`) to allow the `nambox-mac-helper` Service Auth token alongside the browser email/IdP `Allow` policy. | Decided | Owner, 2026-12-19 (Q4), round 128. |
| V2-07 | Single top `Workspace` dropdown (with workspace email address inside menu), recipient-matching backfill (`To`/`Delivered-To`/`Cc`), and Gmail tabs (`Inbox \| All mail \| Bin \| Spam`, `Primary \| Promotions`, `Bin`/`Spam` read-only). | Decided | Owner, 2026-12-19 (Q5), round 128 (aligned with `V2-33`). |
| V2-08 | Inline accordion body + visual attachment thumbnail preview + 1-click atomic commit (`Apply & Learn` / `Do it!`) + 5s Undo toast + keyboard triage (`J`/`K`/`Enter`/`E`/`#`/`!`/`Cmd+Enter`) + batch bar. | Decided | Owner, 2026-12-19 (Q8), round 128. |
| V2-09 | Editable Action History & Learning Ledger inside `Outbox → Done / History` (edit kept summaries, adjust learned rules, trigger reversible undo/restore). | Decided | Owner, 2026-12-19 (Q9), round 128. |
| V2-10 | Native Mac OS folder picker IPC (`dialog.showOpenDialog`, blocking `Downloads`/`Desktop`) + inline PDF password input & local Mac `qpdf` unlock (Decision 227; temp dir removed in `finally`). | Decided | Owner, 2026-12-19 (Q7), round 128 (unified with `V2-26`, `V2-29`). |
| V2-11 | 3-tier local-first cascade & sub-50ms list perf. | Superseded | Merged into `V2-16` (4-tier Smart Router) and `V2-24` (6-layer speed architecture), round 128. |
| V2-12 | Continuous year-long local ML training from owner decisions/corrections, using **non-identifying structural features only** (`sender_domain`, `has_pdf`, `dept`, `subject_shape`) — zero PHI text inside weights; `phi = true` records excluded from study telemetry (specialty domains bucketed/excluded pending DPDP legal review). **Reconciliation:** round 128 Q3 explicitly supersedes round 72 ("clinic/hospital records excluded from learning altogether") *strictly* for these non-identifying structural features; confirm or reverse before `GB6`. | Decided | Owner, 2026-12-18 & 2026-12-19 (Q3), round 128 (supersedes round 72 strictly for non-identifying structural features). |
| V2-13 | Multi-device adaptive layout across Desktop (≥1200px), Tablet (768–1199px), and Phone / PWA (<768px). | Decided | Owner, 2026-12-18, round 128 ("our design is multi device, adaptive"). |
| V2-14 | Vertical Goal-Block delivery (~8–12 end-to-end PRs, ~6–15 files / 400–900 LOC), Goal-Contract (*Task contract* template) issues in `"V2 Core"` Milestone (`Closes #N`, skip manual Projects v2 board dragging), draft-first free reviewers → 1 CodeRabbit review per block (~1/hr). | Decided | Owner, 2026-12-18 & 2026-12-19 (Q12), round 128. |
| V2-15 | 4-tier cascade (`Rules → Local ML → Decision Model → Generative LLM`) with hosted ZDR Decision Model via Codebook + OpenRouter (pinned version) and 3 compact auto-collapsing engine cards above 1 shared `V2-36` Proposal Pipeline. | Decided | Owner, 2026-12-19 (Q1), round 128. |
| V2-16 | Permanent `<1ms` confidence-driven Smart Router (task type + calibrated empirical confidence + risk class); shadow mode during the 1,000-email study; auto-tightens thresholds on drift/overrides; 1-line status pill in right panel. | Decided | Owner, 2026-12-18, round 128 ("we can design a smart router which sends the task according to confidence rating"). |
| V2-17 | 3-layer History-Aware Dedup & Repeat-Reminder Guard (90-day lookback: PDF SHA-256 + thread/anchor/period keys → local TF-IDF cosine → borderline Decision Model tie-breaker) offering `Delete only`, `Update existing`, or `Not duplicate`. | Decided | Owner, 2026-12-19 (Q8), round 128. |
| V2-18 | Ephemeral Read & Digest → `Ignore & Bin` (3–5 readable bullets; **zero retained mail body, digest, PDF, or Outbox/Memory summary**, while preserving the content-free §11 tombstone and minimal `audit_events` linkage; 30d Bin safety net). | Decided | Owner, 2026-12-19 (Q9, Q12), round 128 (Wave 1 `V2 Core`). |
| V2-19 | Action-Link Open Loops (`Open Link ↗`, domain-verified) tracked as `Waiting for Receipt`, auto-proposing closure when receipt arrives. | Decided | Owner, 2026-12-19 (Q12), round 128 (Wave 1 `V2 Core`). |
| V2-20 | `+ New → Email` / Reply with verified Gmail `send-as` per workspace, explicit retention choice (`Keep Short Summary` / `Keep Full Body` / `Don't Retain` / `Save to Gmail Drafts`), and optional `Waiting for Reply (N days)`. | Decided | Owner, 2026-12-19 (Q12), round 128 (Wave 1 `V2 Core`). |
| V2-21 | Plain-code (`<2ms`, `$0` AI) parsers onto canonical records for Bank Statements, Personal UPI (inline Note + Category), Company NetBanking (workspace-isolated), and Subscriptions (`Active`/`Trial`/`Cancelled`, Next Renewal, Manage Link). | Decided | Owner, 2026-12-19 (Q12), round 128 (core parsers Wave 1; PDF reconciliation & CA pack Wave 2). |
| V2-22 | Live `MyBox → LifeMap` cards powered by 4 plain `WITH (security_invoker = true)` read-only SQL views (never materialized views, §11.5: Money & UPI, Subscriptions, Open Loops, Orders/Deals/Travel/Credentials) + companion OTP vs. Security Alert & Commitments in Wave 1. | Decided | Owner, 2026-12-19 (Q12), round 128. |
| V2-23 | Test-Before-PR loop on Oracle VM `staging` container (isolated synthetic DB, **no local preview**; cloud agents do not deploy directly — owner authorizes or runs the 1-command staging step before marking Ready), Playwright Desktop/Tablet/Phone E2E in Draft, single bundled `mac/src/` DMG block so 85–90% of updates need only `Cmd+R`. | Decided | Owner, 2026-12-19, round 128 ("yes no local"). |
| V2-24 | 6-layer speed architecture: zero-dependency client SWR RAM cache (auto-wiped per `V2-25`), SQL-paginated slim list DTO (`LIMIT 50`) + lazy body/hover prefetch, Hono `compress()` + `/api/v1/bootstrap`, lock-free reads, 15–30s session cache, SSE `/api/v1/events` + `Server-Timing` + CI `<50ms` benchmark on 1,000 synthetic mails. | Decided | Owner, 2026-12-19 (Q6), round 128 (no new package). |
| V2-25 | Single source of truth & zero-redundancy DB: canonical Postgres tables + plain `WITH (security_invoker = true)` read-only SQL views (never materialized views, §11.5; zero duplicate tables). Every cache/temp buffer has bounded TTL and guaranteed flush/wipe on completion, logout, `401`, revoke, or `record.erase`. | Decided | Owner, 2026-12-19, round 128 ("one source of truth no maintaining two three places ... No redundancy"). |
| V2-26 | Server-side Google Drive direct OAuth upload (scoped to NamBox root folder, encrypted token in `secrets`) alongside optional Mac local save (`GDrive \| Mac \| Both`). | Decided | Owner, 2026-12-19 (Q7), round 128. |
| V2-27 | 4-stage Zoho reseller order cycle on one canonical `deal` record (auto-margin, phone-context prompt, §11-approved writes) + tested Python Zoho parser worker slot (`zoho-worker/`) in late Wave 1; Compile-Once Self-Improving Neuro-Symbolic Parser in Wave 2 (`V2.1`). | Decided | Owner, 2026-12-19 (Q10), round 128. |
| V2-28 | Protected multi-line `Snippets` (`V2-28a`) and AES-256-GCM encrypted `Vault` (`.nbvault`, `V2-28b`) in Wave 2 (`V2.1`). | Decided | Owner, 2026-12-19 (Q11), round 128. |
| V2-29 | Universal 3-level India FY folder tree (`<Workspace>/FY2026-27/<Category>/` + `<Workspace>/Permanent/`) + `YYYY-MM-DD <Entity/MainWord> <DocType> [<ShortRef>].<ext>` document-date naming + vanish-to-history LifeMap lifecycle. | Decided | Owner, 2026-12-19 (Q7), round 128. |
| V2-30 | Mixed-Sender Guard classifying compound `(sender, sub-intent)` (`τ_delete_from_trusted ≥ 0.95` + zero transactional anchors; promos routed to Bin, never Spam). | Decided | Owner, 2026-12-19 (Q5), round 128. |
| V2-31 | Read-only `[Gmail]/Spam` Rescue Watchdog (15–30 min background `EXAMINE`, SPF/DKIM/DMARC anti-spoof check, quiet review pill, owner-approved `mail.unspam`). | Decided | Owner, 2026-12-19 (Q5), round 128. |
| V2-32 | Live Gmail label sync (`LIST`) + editable Gmail label pills + 1-click compound `Label + Mark Read + Archive` reusing `server/src/mail/out/writer.ts` primitives. | Decided | Owner, 2026-12-19 (Q5), round 128. |
| V2-33 | Refactored IA & Navigation: top `Workspace` dropdown → top `⌘K` Search → single **`+ New`** button (`Email \| Capture / Note`) → `Inbox` (tabs + 1-level chips) · `Outbox` (`Scheduled · Queue · Done`) · `MyBox` (`LifeMap · Everything · Notes`) · `Snippets` (V2.1) · `Pinned` · `...more` / `Settings`. | Decided | Owner, 2026-12-19, round 128 ("lets do this" / "i accept your proposed mechanism and proposals"). |
| V2-34 | Canonical schema refinement & knowledge graph: `occurred_at timestamptz` + `source_date date`, structured `participants`, `record_kind` / `source_channel` / `media_types[]` / `retention_mode`, orthogonal `workspaces[]` / `department` / `people[]` / grouped `tags[]`, `waiting_on`, `due_at`, `completed_at` (all versioned immutably in `record_versions` per §11.1), joined `WITH (security_invoker = true)` read-only `proposed_action` / `action_taken` view, `record_relations` edge table (with `tenant_id`, `FORCE ROW LEVEL SECURITY`, composite `(id, tenant_id)` FKs per §11.5), dual-plane sensitivity (`phi`/`vault` barred from filter/sort/group/search indexing per Decision 155), hybrid search, and `as_of` replay. | Decided | Owner, 2026-12-19, round 128 ("i accept your proposed mechanism and proposals"). |
| V2-35 | Restricted Streamable HTTP `/mcp` server (Wave 2 `V2.1`): OAuth 2.1 + PKCE per-client tokens, workspace allowlist (default denies `Clinic` & `Vault`), hard-denied `phi`/`vault`/`body_enc`, Codebook-sanitized reads, proposal-only writes, audit log, Kill Switch. | Decided | Owner, 2026-12-19 (Q11), round 128. |
| V2-36 | 5-step Proposal Command Center pipeline UX: 1-click `Ignore & Bin` (zero retained body/digest/summary, content-free tombstone + audit link, single-item §11 `action_proposals` binding executed past 5s Undo per Decision 245; single-item `Delete forever…` confirm only), 4-mode retention radio, per-attachment pills without `"delete attachment"`, `.exe`/`.xlsm` quarantine, separated NamBox vs. Gmail labels, `5A` exclusive Disposition vs. `5B` multi-select Follow-Ups, dual comment boxes (`AI Instruction` returns draft only), Hazel `"Next time…"` preview, split `[ Do it! ⌘↵ ▾ ]` (with single-workspace exact-hash `Apply to N similar`, never bulk `Delete forever` per Decision 226), 5s Undo, partial-failure idempotency. | Decided | Owner, 2026-12-19 (Q8–Q9), round 128. |
| V2-37 | Universal Quick Capture: minimal `+ New → Capture / Note` + iPhone Apple Shortcut (`POST /api/v1/capture`) in late Wave 1; Google Drive `Inbox-Drop` *(replaces earlier Mac `Inbox-Drop`, see `W2-D7` Round 133)*, OCR → `.docx`/GDoc reply, flyer extractor, voice, and `pgvector` semantic search in Wave 2 (`V2.1`). | Decided | Owner, 2026-12-19 (Q11), round 128; updated round 133 (`W2-D7`). |
| V2-38 | Scoped Workspace Context Card (~200–400 words, owner-locked Pinned Facts, hard Codebook leak check on save) in Wave 1; lazy Department overlays + proposal-gated `"Update Context?"` diffs in Wave 2 (`V2.1`). | Decided | Owner, 2026-12-19 (Q13), round 128. |
| V2-39 | Muted **`Last pulled 02:47 AM`** *(example format)* sync timestamp placed directly beside the Inbox **Refresh** button, updated live on background sync, SSE delta push, or manual Refresh. | Decided | Owner, 2026-12-19, round 128 ("small text message placed near refresh button last pulled 02:47AM"). |

### M. Round-3 Staging QA, AI Pipeline & Architecture (locked 2026-12-28, round 131)

Every row below (`D1`–`D19`, mapping to phased implementation requirements `R3-01`–`R3-22`) was locked by the owner on 2026-12-28 (round 131) after Round-3 live staging QA and red-team design review.

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| D1 | **4 separate filter dropdowns** on Left Sidebar: `Workspaces`, `Label (Email)`, `Label (NB)`, and `Tags` — all driven by one canonical Postgres source (`TaxonomyService`) plus live mailbox provider labels (with staging fallback deriving labels from seeded `fields.gmail_state.labels` when mail isn't connected). | Decided | Owner, 2026-12-28, round 131 (`R3-04`, `R3-05`). |
| D2 | Keep immutable workspace `key`; renaming updates **display `label` only** so all existing emails remain seamlessly linked (zero vanished records). Remove premature V2.1 `Department` dropdown from V2 Core UI (leave stored `fields.department` passively intact for V2.1). | Decided | Owner, 2026-12-28, round 131 (`R3-04`). |
| D3 | Inject active (non-archived) `Workspaces`, `Email Labels`, `NB Labels`, and `Tags` into LLM prompt. **Strictly lock** `Workspaces` and `Email Labels` to existing items only. Any genuinely new `NB Tags` (max 2) or `NB Labels` (max 1) go into `proposed_new_taxonomy` and render as 1-click **`+ Create & apply`** dashed chips in Card 4 (never silently pollute lists). | Decided | Owner, 2026-12-28, round 131 (`R3-08`). |
| D4 | Run **10–25 unscored emails asynchronously in the background** (`202 Accepted` + live progress over SSE `/api/v1/events`, avoiding Cloudflare's 100s `524` timeout). Always skip already-scored mail (`ai_suggestion.used_external === true`) even when `record_ids` is passed, unless single-mail `force: true`. Add per-tenant single-flight lock (`409`). Wire `BudgetService` pre-flight + actual/estimated USD tracking (`$0` for local/Ollama, safe token estimate when cloud provider omits `usage.cost`) with `queueOnPause: false` so paused manual clicks never auto-queue into background drain. | Decided | Owner, 2026-12-28, round 131 (`R3-11`). |
| D5 | Dedicated **`Bulk Clean-up`** tab in Inbox for emails proposed for `bin`/`spam`/`unsubscribe`. Group by sender and start **UNCHECKED by default**, cap `mail.trash_batch` at **50 emails per sweep**, hard-exclude `phi`/`vault`/`held`, show amber warning on attachment-bearing / `<0.80` confidence / trusted-sender rows, 1-click `Keep in Inbox` rescue pill (trains ML negatively), 30-day Bin + 5-second Undo + Outbox `mail.untrash_batch`, zero bulk `Delete Forever`. | Decided | Owner, 2026-12-28, round 131 (`R3-14`). |
| D6 | Approval-gated `mail.unsubscribe` action with 3-tier execution ladder: **Tier 1** RFC 8058 One-Click HTTPS `POST` only when `dkim=pass` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` + strict `assertPublicHttpsUrl()` (blocks private/loopback/link-local/CGNAT/ULA/own-host/egress IP, IP-pinned connect, `redirect: 'manual'`, exact target domain bound in `action_hash`); **Tier 2** `mailto:` SMTP only when `dkim=pass` + sender-domain match, stripping query params, fixed subject `"Unsubscribe"`, empty body; **Tier 3** (safe default) Local Mute Rule (composite fingerprint + Mixed-Sender Guard) + 30d Bin. Never blind server-GET arbitrary links. | Decided | Owner, 2026-12-28, round 131 (`R3-13`). |
| D7 | **Snooze stays inside NamBox only** (zero Gmail folder churn): persists `inbox_state: 'snoozed'`, `snoozed_until` (UTC ISO), `snooze_note` on canonical mail record; resurfaces via read-time SQL predicate + lightweight read-only SSE ping timer (no mutating 60s DB sweeper) + auto-unsnooze on new thread reply (`X-GM-THRID`). **Calendar** saves canonical `calendar_event` record (`event_start_at`, linked via `record_relations`, excluded from `v_lifemap_open_loops` double-count) with 1-click RFC 5545 `.ics` download (PHI-safe) + non-PHI Google Calendar deep-link. | Decided | Owner, 2026-12-28, round 131 (`R3-15`, `R3-17`). |
| D8 | **Full 4-layer DPDP/HIPAA-safe Rolling Context (~800 token hard budget, zero new DB tables):** (A) Workspace Context Cards (`≤250 tok`); (B) Multi-Email Person Context Cards (`kind = 'person_context_card'`, `≤200 tok`, Codebook-coded identity before LLM, gated by `dmarc=pass` or aligned `dkim=pass`, owner-approved updates only, never for patients); (C) Manual Project/Topic Context Cards (`kind = 'topic_context_card'`, `≤150 tok`, C3-strict, 90-day auto-archive); (D) Last 5 verified same-thread / same-person `kept_summary` entries (`≤200 tok`, SQL-excluding `phi`/`vault`/`held`/`patient_classified`/`fields_enc`/`body_enc`). Entire assembled prompt passes `LiveCodebook` + strict C3 `checkLeak()` + `<HISTORICAL_CONTEXT_DATA>` anti-injection framing before egress. | Decided | Owner, 2026-12-28, round 131 (`R3-16`). |
| D9 | **Reply Attachments** ship both: (1) Local file uploads (`10 MiB/file`, `18 MiB` raw total / `≤24 MiB` MIME, max 10 files, strict extension + magic-byte allowlist, BiDi/control filename stripping, tenant Keyring AES-256-GCM encrypted on persistent `nambox_staged_attachments` Docker volume, TTL `proposal.expires_at + 1h`, `sha256` bound in `action_hash` & re-verified before SMTP, deterministic wipe on send/draft/cancel/refuse/expiry/logout/`401`/revoke/`record.erase`, path-scoped streaming limit in `listen.ts` keeping 1 MiB cap on all JSON routes); (2) `"Attach from original email"` via on-demand IMAP `fetchGmailAttachment()`. | Decided | Owner, 2026-12-28, round 131 (`R3-18`). |
| D10 | Explicit owner approval of Rule 6 security boundaries for Round 3: (1) single-route multipart upload + persistent encrypted staging volume, (2) DKIM-only RFC 8058 Unsubscribe `POST`, (3) strict C3 leak-checked 4-layer Rolling/Person/Project Context for non-PHI mail, (4) PHI-safe Snooze/Calendar, (5) `V2-01` Patient cloud AI strictly gated by Presidio + HIPAA-18 + Indian IDs + strict fail-closed C3 leak check. | Decided | Owner, 2026-12-28, round 131. |
| D11 | **Zero new runtime dependencies and zero new SQL migrations** for Round 3: reuse existing packages and add new canonical kinds/facets idempotently via `DEFAULT_BOOTSTRAP_REGISTRY` + startup `ensureRegistryFacets()`. | Decided | Owner, 2026-12-28, round 131. |
| D12 | **Restore Frozen `V2-01` for `Patient / Classified` mail:** replace blanket `403` block with `buildPatientCaseQuestion()` (Presidio + Indian IDs + HIPAA-18 + age-banding + relative dates + quasi-ID removal + strict fail-closed C3 `checkLeak()`). Fail closed (`503`/`422`) if Presidio is unreachable or any identifier remains — never fall back to basic regex. Keep Patient mail excluded from Study telemetry and Rolling Context, store patient AI drafts encrypted in `fields_enc`, erase prior plaintext history (`keepCurrent: true`) when `Patient / Classified` is toggled ON, add optional `Local-Only AI for Patient mail` toggle in Settings, and wire `presidio` into `deploy/compose.staging.yml` (internal network, zero host ports). | Decided | Owner, 2026-12-28, round 131 (`R3-09`). |
| D13 | Wire owner **Approve** clicks and 1-click quick actions into **Local ML (`StructuralClassifier`)** training (zero-PII structural features only) + Plain Code rules (`Learn`); never train on unreviewed AI guesses. Add a **Decision Model** role slot in Settings → AI Providers; wire `SmartRouter` (`Plain Code` → `Local ML ≥0.85` → `Decision Model ≥0.85` → `Main AI`) into `/proposals/run-now` and auto-open the winning engine tab (`$0` skip on repeat mail, 1-click `"Ask AI"` override, `shadow_mode` preserved). | Decided | Owner, 2026-12-28, round 131 (`R3-10`). |
| D14 | **Living Story / Timeline Cards:** club multi-day, multi-sender sagas (auto-skipping ephemeral OTPs) into 1 canonical living `story` record in MyBox linked via `record_relations` (`part_of`, zero new DB tables). Match via policy/invoice/order ref + vendor + amount + 30-day active Open Stories hint; show 1-click `Link to existing story` confirmation banner on Proposal (never silent auto-merge) + manual merge; strict PHI isolation. | Decided | Owner, 2026-12-28, round 131 (`R3-19`, `R3-20`). |
| D15 | Add **`Snoozed`** (`/snoozed`) and **`Calendar`** (`/calendar`) as 2 dedicated top-nav links right under `Inbox / Outbox / MyBox` on the Left Sidebar, each with a live count badge backed by canonical Postgres views. | Decided | Owner, 2026-12-28, round 131 (`R3-15`, `R3-17`). |
| D16 | Top Prime Icons (`Delete`, `Spam`, `Unsubscribe`, `Unread`, `Snooze`, `Calendar`) execute as immediate **1-click Quick Actions** (5-second Undo toast where reversible; external Unsubscribe confirms once before irreversible POST). **Never learn Delete/Spam/Mute on sender alone** — every learned Plain Code rule and Local ML signal requires a composite 3-part fingerprint: (1) Sender + `List-Id`, (2) Subject/content pattern + mail category, (3) Attachment state (`has_attachment` + file type). Hard breakout rule: a Delete/Mute rule learned on a no-attachment promo never matches an email carrying a PDF/DOC/XLS attachment or invoice/OTP/statement signal. | Decided | Owner, 2026-12-28, round 131 (`R3-12`). |
| D17 | **Provider-Agnostic Naming & Generic System Prompt:** use **`Email Labels`** (`Label (Email)` in Sidebar, `Email Labels` in Card 4, `email_labels` in AI JSON & API query `email_label`, `Email Disposition` for Keep/Archive/Bin/Unsubscribe) instead of `Gmail Labels` (accept `gmail_labels`/`gmail_label` strictly as backward-compatible server aliases). Use a vendor-neutral system prompt (`"You are an email triage assistant."`). | Decided | Owner, 2026-12-28, round 131 (`R3-05`, `R3-08`). |
| D18 | **Recipient Profiles (`To:` / `Delivered-To:` / `+alias` Routing & Anonymous AI Role Alias):** map each incoming recipient email ID/alias in Settings → Taxonomy (`Recipient Profiles`) to: (1) owner-visible label (auto-registered as an NB Label for 1-click Sidebar filtering), (2) anonymous AI Codebook alias + generic role (`[MEMBER_A · Family student]`, zero PII/real email, C3-strict checked), and (3) optional default Workspace & filing subfolder prefix. Plain Code matches `Delivered-To`/`To`/`Cc`/`+alias` at `$0`; Local ML uses anonymous `profile_id`; Codebook + LLM sends anonymous role context and decodes `[MEMBER_A]` back to owner label on screen. Stored in canonical `TaxonomyService` (zero new DB tables). | Decided | Owner, 2026-12-28, round 131 (`R3-21`). |
| D19 | **Self-Improving TypeScript Template Parser (Wave 5):** lightweight pure-TypeScript neuro-symbolic parser (`<1 ms`, zero extra Python RAM, zero new DB tables — canonical `parser_template` records added to `INTERNAL_RECORD_KINDS`). After `≥ 2` owner-approved non-PHI emails of the same format, synthesizes a non-PII structural template (generalizing numbers/dates/amounts, C3 `strict: true` leak check before save, `Patient / Classified` excluded, bound to composite fingerprint `D16`), back-tests against prior approved examples before activation, parses future matching mail at `$0`, and self-heals by falling back to Cloud AI whenever vendor layout changes or owner overrides twice (`DRIFT_CONSECUTIVE_TRIGGER = 2`). Strictly proposal-only (Rule 3). | Decided | Owner, 2026-12-28, round 131 (`R3-22`). |

### N. Wave 2 (V2.1) Finance, Imprint, Snippets, Cloud Inbox-Drop & UX Polish (locked 2026-12-30–2026-12-31, rounds 132–133)

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| W2-D1 | **Parse-Only `finance-worker/` Contract (JSON v2):** vendor-neutral stdin/stdout worker contract (`version: 2`, backward-compatible with `zoho-worker/` JSON v1) emitting exact integer paise (`INR * 100`), zero vendor SDK imports, zero network calls, zero disk writes, and zero logging of PDF text/bodies/GSTINs/account numbers (masked suffixes only). Configured via `NAMBOX_FINANCE_PARSER_CMD` / `NAMBOX_FINANCE_PARSER_TIMEOUT_MS` (`server/src/finance/parserSlot.ts`, `finance-worker/stub_parser.py`). | Decided | Owner, 2026-12-30, round 132 (`#198`). |
| W2-D2 | **Provider-Agnostic Accounting Connector (`server/src/accounting/`):** vendor-neutral `AccountingConnector` interface and registry (`zoho_books \| odoo \| tally_prime`, `GET /api/v1/accounting/connectors`) with exact integer-paise `ParsedInvoice` / `ParsedStatement` validators. `zohoBooksConnector` wraps `server/src/zoho/` strictly behind §11 `action_proposals` (`409` fail-closed on unapproved proposals); `odooConnector` and `tallyPrimeConnector` are contract stubs (`501 not_built`). | Decided | Owner, 2026-12-30, round 132 (`#198`). |
| W2-D3 | **Dedicated Left-Sidebar `Finance` Screen & Inbox Bridge (`web/src/screens/Finance/`):** top-level `/finance` screen (Invoices, Bank Statements, Reconciliation, Imprint Layouts, & Transient PDF Preview) plus Inbox `FinanceBridgeCard` (`ProposalCenter/FinanceBridgeCard.tsx`), with workspace isolation (`Personal` vs `Company`), hard PHI/vault/held-string exclusion, Zoho deal stage progression, and deterministic PDF buffer wipe on unmount/auth change. | Decided & Landed | Owner, 2026-12-31, round 133 (`PR #202`, `63c6fe6`). |
| W2-D4 | **Opt-In In-Memory `PyMuPDF==1.28.2` PDF Unlock Sidecar (Rule 6 Approved):** isolated optional container `pdf_unlock` (`pdf-unlock/`, pinned `PyMuPDF==1.28.2` prebuilt Arm64 wheel, `profiles: ["pdf-unlock"]` in `deploy/compose.yml`, `read_only: true`, `no-new-privileges: true`, `cap_drop: ["ALL"]`, `mem_limit: 256m`, `nambox_pdf_unlock` `internal: true` network, zero disk writes/logging, buffer wipe + `gc.collect()` in `finally`). Tenant opt-in `allow_server_pdf_unlock` defaults to **`false`** — Mac-only `qpdf` remains the default zero-server-password path; sealed `SecretStore` passwords are retrieved only when opted in. | Decided | Owner, 2026-12-30, round 132 (`#198`, Rule 6 dependency & security boundary approval). |
| W2-D5 | **Compile-Once `Imprint` PDF JSON Recipe Engine (`server/src/parser/imprint/`):** Zod-validated declarative JSON recipe schema (zero `eval`/`exec`, ReDoS guard), pure-TS `<1 ms` `$0` scanner, fail-closed 0-paise **Arithmetic Linker**, canonical `parser_template` (`subtype: 'imprint_pdf_recipe'`) storage with strict C3 `checkLeak()`, hard `403` PHI/vault block, owner-triggered `/api/v1/finance/imprint/compile` only, and drift demotion at `DRIFT_CONSECUTIVE_TRIGGER = 2`. | Decided | Owner, 2026-12-30, round 132 (`#198`). |
| W2-D6 | **Multi-Line `Snippets` (`W2-D6(a)`, `V2-28a`) & CA FY Export / Bank Reconciliation (`W2-D6(b)`, `V2-21` Part 2):** (a) canonical `snippet` records (`server/src/snippets/`, `/api/v1/snippets`, `ordinary \| sensitive` only, rejecting `vault`/`phi`/`patient`), `/snippets` panel, `Cmd+Shift+S` / `Ctrl+Shift+S` `SnippetsQuickPop`, and `EmailTab` snippet insert (`#197`); (b) read-only India FY (`Apr 1 – Mar 31`, IST-aware) Zip/CSV pack (`GET /api/v1/finance/ca-export`, RFC 4180 formula-injection neutralization, pure-TS PKZIP, `Personal` vs `Company` isolation, hard PHI/vault/encrypted exclusion) and exact-integer-paise line-by-line bank reconciliation (`POST /api/v1/finance/reconcile`, `±3` day window, `#196`). | Decided | Owner, 2026-12-30, round 132 (`#196`, `#197`). |
| W2-D7 | **Google Drive `Inbox-Drop` (24/7 Cloud-First, supersedes `Mac Inbox-Drop` in `V2-37`):** replace `Mac Inbox-Drop` with a Google Drive `Inbox-Drop` folder so drops work 24/7 even when the laptop is closed (e.g. from iPhone/mobile). Server-side OCR → Doc / `pgvector` indexing runs against the Google Drive drop folder; optional Mac local filing remains intact. | Decided | Owner, 2026-12-31, round 133. |
| W2-UX1 | **Snooze & Calendar Current Local Date/Time Defaults:** pre-fill Snooze popovers, Calendar popovers, Calendar `+ New Event` form, and Snoozed reschedule fallbacks with the device's current local date and time (e.g. IST in India) via shared helpers in `web/src/ui/formatTime.ts`, omitting optional +1h end time on midnight rollover and guarding past-time Snooze submission. | Decided | Owner, 2026-12-30, round 132 (`#200`). |

### J. Packs for later (after the first release)

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 33, 34 | Creator pack: ideas and media become scheduled posts; DMs, comments, fan email and brand deals share the inbox; paid-partnership label required on brand posts | Decided | Owner (round 126): "yes please" (Creator studio in the first release uses part of this; for later) |
| 29 | Industries set up by templates plus a few industry workers; tile retail is the first non-clinical test | Decided | Owner (round 126): "yes please" (for later) |
| 30, 31, 32 | Sales pack: capture, score, drip, offer, call, close; prices only from a pricing-rules engine; consent-gated voice agents | Decided | Owner (round 126): "yes please" (for later) |
| 36 | Gov office pack: registered letters and RTIs with deadlines and cited draft replies | Decided | Owner (round 126): "yes please" (for later) |
| 39, 40, 41 | Law practice pack: matter record, hearing-driven deadlines in code, conflict check, matter walls, no marketing for Indian advocates | Decided | Owner (round 126): "yes please" (for later) |
| 101 | Hospital: clinic pack, then a layer that connects to an existing HMIS, then a full HMIS only on proven demand | Decided | Owner (round 126): "yes please" (ABDM M1–M3, FHIR R4; for later) |
| 102 | Course pack: lessons as notes, checked sources, approved quizzes, SCORM/xAPI export | Decided | Owner (round 126): "yes please" (for later) |
| 103 | Business pack (customers, quotes, GST invoices) and Manufacturer pack (stock, batches, BOM, orders) | Decided | Owner (round 126): "yes please" (for later) |
| 64, 65, 66 | Developer pack: inbox items become feature cards; coding agents as adapters in their own branches; ai-memory for code, Hindsight for business | Decided | Owner (round 126): "yes please" (for later) |

## 5. Open questions, sorted

80 questions were raised over 43 rounds. 11 are answered and 9 more are settled if you accept the recommendations; the rest are sorted by when they matter. Full wording is in the History tab.

**Answered or settled:** round 96 settled Q17 (204), Q18, Q71 and Q73 (205), Q42 (202), Q64 (186), Q77 (181), Q80 (201) and decision 22 (203). Earlier: Q1–Q4 (channels), Q38 (by 131), Q48 (by 57), Q63 (by 73), Q66 (by 79), Q67 (by 119: NamBox only), Q68 (by 88), Q69 (by 99; Agent tool backup in a separate session). Settled if you accept the recommendations: Q9 and Q49 (by 71), Q47 (by C2), Q62 (by C4), Q65 and Q79 (by C5), Q52 (by C6), Q70 and Q72 (by 21/112/114).

**A. Needed before the first release** (grill these first)

| Q | Question |
| --- | --- |
| Q27 | Which social platforms first for Creator studio (Instagram, YouTube, LinkedIn, X)? |
| Q37 | Which creator tools do you use today (voice, video, avatar, image)? Which two first? |
| Q28 | May routine replies to comments go out automatically, or do you approve every reply? |
| Q14 | Which actions are never automated, even after the AI proves accurate? |
| Q78 | Is Hermes running today, and where? Which model does it use? |
| Decision 23 | Is the job inbox allowed by your employer's IT policy? |
| Q74 | Start agents through GitHub Agent HQ or the Claude Code GitHub Action? (Q71 answered in round 96: Claude Code plus Codex) |

**B. Direction (answer before the repo goes public or anyone else uses it)**

| Q | Question |
| --- | --- |
| Q8 | Do we keep a promise that all your data can be taken out as files? |
| Q5, Q24 | One product or three? In one sentence, why would a customer switch to us? |
| Q6, Q45, Q46 | First paying customer; pricing per user, workspace, pack or usage; outside packs or only ours? |

**C. Before selling to others (SaaS)**

Q7 on-premise installs · Q10 India or US first for clinics · Q11 retention vs erasure · Q12 backup and uptime promise · Q13 replace or connect hospital systems · Q15 who pays for AI and the cap per tenant · Q16 when a GPU server pays off · Q19 support, on-call, security reviews · Q36 customers' own tool keys or resold credits · Q43 who builds connectors · Q50 who may customise · Q53 user-added agent skills · Q60 managed services or our VPS for everyone · Q61 international customers in year one · Q75 dev-kit brand and licence

**D. Later packs and features**

Q20 automation builder · Q21 tile visualizer · Q22 payments provider · Q23 consent ledger timing · Q25, Q26 voice agents · Q29 Zernio or Meta API for DMs · Q30–Q32 government · Q33–Q35 lawyers · Q39–Q41 research sources and citation bar · Q44 first no-API sites · Q51 talking to agents from Telegram or WhatsApp · Q54–Q56 desktop companion · Q57–Q59 developer pack · Q76 Astra or Astro for the website

## 6. Grill queue

One question at a time, in this order. Each answer updates section 4 and the Updates log.

1. **Conflicts first:** C2 (what comes first), C6 (automatic small actions), C4 (which cloud AI), C3, C5, C9. C7 and C8 need no answer.
2. **First-release scope:** Q77, Q27, Q37, Q28, Q14, Q17.
3. **Your setup:** Q64, Q78, decision 23, Q18, Q73, Q71/Q74.
4. **Direction:** Q80, Q42, decision 22, Q8.
5. **Proposals the first release needs** (yes, change or later): B: 72, 75, 119, 121, 136 · C: 95, 76, 80, 81, 83, 88, 54, 56, 86/96, 87 · D: 25, 133 · E: 69, 132, 134, 97, 106 · F: 58, 59, 60, 127–129, 42, 43 · H: 17, 18, 67, 68, 71 · I: 21/112/114, 107–110, 113, 115–117.
6. Naming (new): does NamBox close decision 22, or stay a working name until the domain and trademark are checked? And are the eight box names — Inbox, Outbox, Filebox, Vaultbox, Trashbox, Spambox, Calendar, Tasks — the user-facing vocabulary that replaces the screen names drawn in section 12 (Today, Inbox, Outbox, Record, Life map, Settings), or a second vocabulary sitting beside them? Filebox also needs its three divisions confirmed: Personal, Family, and Nambison read as customers and know-how.
7. Positioning (new): the comparison table claims one box for every channel, but WhatsApp, Telegram and Instagram have no connector designed, costed or authorized anywhere in this register — do we say so on the website, cut the channels back to what the first release actually reaches, or hold the page until they exist? The same question for the website itself: it presumes NamBox is sold to others, which Q80 has not settled, and the USP sentence promises revert on every approval, which section 11 gives for records but not for the Phase 3 external actions (an outside send or a provider Trash move is reversed by a separate audited recovery, not by revert).
8. The Box model (new, five challenges): (a) principle 2 says NamBox “determines where it belongs”, which reads as the system deciding — the standing invariant is rules on the click path with AI proposing only, and the USP promises nothing changes without approval; does determines mean deterministic rules, with anything a model infers arriving as a proposal? (b) Private Box makes confidentiality a location, which the comparison table holds against other tools and which section 11 already solves as a property of the record — is Private Box a real box or a saved view over sensitivity, and if it is a box, what happens to a private item that is also a contract? (c) one object plausibly belongs in several boxes at once (a confidential client contract is Knowledge, People, Private, Action, then Archive), so either it has one home box with references, or boxes are lenses over one record — and if several, “everything has a place” becomes “everything has places”. (d) the eight hold four different natures — arrivals in Inbox, derived state in Memory, entities in People, a disposition in Archive — so Box may be a UI grouping rather than a type, which would make the architectural claim a product promise instead. (e) expulsion has no box and Calendar has been folded into Action: are Trash and Spam deliberate omissions, and is a dated thing really the same kind of thing as an owed thing?
9. The three engines and the learning loop (new, five exposures): (a) the learning layer is new to this register — rules and an asynchronous language model already exist, a model trained on the owner's decisions does not — and the router that chooses between the three is the hardest part of the design and is unscoped and uncosted; (b) learning from decisions taken on phi is a training-data problem the version and audit model does not cover: is learned state per tenant, can it leave, and does erasing a record erase what was learned from it, which DPDP's right to erasure will ask directly; (c) suggest-the-decided-action-next-time invites the obvious next request, which is to stop asking after the fiftieth time — decision 97's graduation already exists, so does it apply here, and is there a ceiling that auto-action can never cross without breaking the USP; (d) a real chief of staff acts alone on small things, so either the metaphor softens or a class of small reversible actions is defined that NamBox may take unasked; (e) do not ship the environmental line as a green claim — a model trained on your decisions still costs compute, "does not burn tokens" is true only of per-item API cost, and an unquantified environmental benefit in marketing carries greenwashing exposure under EU, UK and ASCI rules; the defensible framing, already used in the copy, is that the cheapest engine that gets it right happens also to be the lightest.
10. **Round 71 — the three worked examples and the eight practices (2026-12-08).** The owner closed round 70's routing question by example and confirmed graduation. Five things that follows from, none of them resolved: (a) example one is not a classification, it is a *compound learned action* — summarise, keep a note, delete — three writes of which one is destructive. Nothing in section 11 models a multi-step learned action, and under invariant 1 "delete" is a Trash proposal bound to exact bytes, never a delete; say so in the copy, or the first demo breaks the audit trail. (b) Example two arrives on WhatsApp, and there is still no authorized WhatsApp connector — the rule engine cannot route what cannot arrive. Either Phase 3 widens, or the reference example moves to email and folder intake, which both exist today. (c) Shadow mode needs somewhere to live, and a log of what a rule *would* have done to a phi record is a second copy of phi. It needs 11.1's fields\_enc treatment and the expiry sweep, or it is a leak with a friendly name. (d) Decay and DPDP erasure are one mechanism seen twice: a rule's weight is derived data about the owner, so erasing the source record has to demote or delete the derived weight, and nothing in 11.x reaches learned state. (e) "Correction is the only configuration" is contradicted by shipped code — Phase 3 already matches learned rules without Trash authority, with no visible list and no pause switch. Either that rule set gets both now, or the practice is a promise the product already breaks.
11. **Round 72 — the answers raise five more (2026-12-08).** (a) A permanent delete has no revertible diff, which invariant 2 requires of every side effect. It needs a tombstone plus an audit event recording that a deletion happened, who asked and which record it was, without the content — otherwise the audit trail has a hole exactly where it matters most. And "recoverable for a month" is a retention job: the expiry sweep in 11.x covers proposals and staging, not deleted records. (b) The ordered sequence collides with decision 163: a proposal is one decision, and items must share a change shape or they split. Summarise, file and delete are three shapes, so today they become three proposals and three approvals — the opposite of what the copy promises. A sequence needs to be a first-class object with one approval and one revert. (c) The browser route costs nothing in stack terms: NamBox is already TypeScript, so Mastra and the Vercel `agent-browser` CLI add no second runtime. The Python and FastAPI constraint cited in round 72 belongs to OneOS, the app being replaced, and was quoted here in error. Obscura and Kitesurf are recorded as the owner named them and are not verified here. Two further exposures travel with it: automating WhatsApp Web is against WhatsApp's terms and gets numbers banned, which is a business risk on the owner's own number, and a logged-in WhatsApp Web session is a standing credential living in the deployment, which nothing in the NamBox register yet accounts for. (d) The no-learning-on-phi rule needs an enforcement hook, not a policy line: decision 157 allows a facet to be raised to phi after the fact, and when that happens everything already learned from it must be purged, which nothing today reaches. The trade-off also deserves saying plainly — the clinic is the most repetitive workload in the business and now gets the least automation, rules and AI only. If that is wrong, the alternative is learning that runs on the clinic's own machine and never leaves it, which is a larger build. (e) Confirm the reading of the respect rule: learning is off for clinic and hospital records entirely, not merely limited or anonymised.
12. **Round 75 — telemetry and the holdout (2026-12-08).** Four exposures on the measurement design. (a) Telemetry is a new table surface entirely outside the authorized Phase 3 scope: it needs its own line in `STATUS.md`, its own retention decision and its own owner authorization before a single row is written, or week zero quietly grows a fourth data store nobody approved. (b) Append-only telemetry collides with the right to erasure. Erasing a record has to erase or anonymise its telemetry rows, which breaks append-only unless the rows stop carrying `object_id`. The way out is to hold `object_id` only for the study window and null it afterwards, keeping the aggregate — but that is a decision to take now, because it changes the retention job and the schema. (c) `shape_id` is a pseudonymous identifier, and a stable hash of a sender is still personal data under DPDP. Shape identity must therefore be derived from structure alone; if it ends up derived from the sender it becomes a tracking key with a technical name. (d) The holdout deliberately gives the owner a worse experience in ten per cent of cases for twelve months — that is the price of the result, and it should be agreed explicitly rather than discovered in month three. Also unconfirmed: whether twelve months is acceptable before anything is published, since the copy carrying the second USP cannot quote a figure until the study produces one.
13. **Then stop:** write the design document for the first release; everything in sections 5C and 5D waits until the first release is in daily use.

## 7. Top risks

| # | Risk | What we do |
| --- | --- | --- |
| 1 | Planning everything, shipping nothing (over 100 proposals) | Freeze scope to section 2; grill only what the first release needs |
| 2 | Your review time is the bottleneck | Small cards, CI as first reviewer, at most 3 open agent PRs |
| 3 | Mail content reaches outside AI servers | Rules first, local models for sensitive items, Presidio redaction, zero-retention provider, gateway log |
| 4 | An agent misbehaves or overspends | The 18 guards (decision 138) |
| 5 | Undoable inside NamBox is not undoable in Gmail | Receipts and recovery for every outside action (guard 6); cleanup only after the read-only release proves itself |
| 6 | Vendors that won't sign a BAA or data agreement, once others' data comes in | PHI routing guard; vendor list before choosing |
| 7 | AGPL code copied into a closed product | Decide the licence (Q42) before reusing AGPL parts |
| 8 | Lock-in to one managed backend or AI router | Plain Postgres, our own API and gateway, adapters |

The full ranked list of 22 risks is in the History tab.

## 8. Actions now

- [ ] Owner: answer the grill queue, starting with C2
- [ ] Owner: check the employer's IT policy for the job inbox (decision 23)
- [ ] Owner: share VPS details (Q64) and whether Hermes is running (Q78)
- [ ] Owner + Claude: label 200–300 real emails as the first training and test set
- [ ] Claude: write the first-release design document after the grill, then the build plan
- [ ] Claude: set up the repo, board and Roadmap view after the plan is approved
- [ ] Later, separate session: Agent tool backup and setup

**Standing rules:** every change of direction is recorded here with its status; Claude grills after each brainstorming round; every coding task has a full task contract; cloud agents get made-up data only; nothing merges without green CI and your approval; data moves are copy, verify, then quarantine.

## 9. Skills and tools for the grill

| What | Use |
| --- | --- |
| Brainstorming skill (superpowers) | Runs the grill: one question at a time, recommendation first, then writes the design document when the grill ends |
| Question cards in the app | Multiple-choice answers with Claude's pick first, for conflicts and yes/no proposals |
| Docs skill | Keeps this Brief current: status chips, Updates log, counts |
| Writing-plans skill | Turns the approved design document into the build plan |
| A small custom grill skill (optional) | Written once with the skill-creator: walks this queue, files each answer here, never asks a settled question twice |

No ready-made grill skill was found in your skill catalogue.

## 10. Answers since the restructure

**Round 45: urgent emails, browser actions, Apple AI**

- **Renewals and cancellations by browser action (decision 140):** yes, planned (decisions 44, 131), in two steps. First release: such an email becomes a red card with the deadline, the amount and a direct link; you finish it in a minute. Later: the browser agent opens the site, goes through the steps and stops at sign-in, payment and the final confirm, which you do. Where a service offers auto-renew or an API, use that instead: more reliable than any browser robot.
- **Webmail in a browser instead of IMAP (decision 141):** no. A robot reading Gmail's web page breaks when Google changes the page, needs a browser open, costs AI on every mail, and its login cookie opens the whole account. IMAP read-only with a revocable app password runs all day on the VPS without AI.
- **Apple's AI for reading mail (decision 142):** safe, but limited. Apple Intelligence runs on the device, and Apple's Private Cloud Compute is built so Apple cannot see the data. Apps can use only the small on-device model, on a Mac or iPhone that is on, not on the VPS. So: use Apple Mail's own summaries for your own reading; the Mac companion can later use Apple's model as one more local model for private mail. Check Apple's current developer terms before building on it.
- **Do browser actions send passwords?** They can, if built carelessly. Whatever the AI looks at (page text or screenshots) goes to the model; with a cloud model it leaves our server. Rules: you sign in yourself or your password manager fills it; the AI never types passwords, card numbers or one-time codes; screenshots of payment and login pages are blanked; saved logins are stored encrypted per site; a local model drives the browser for private sites; it stops before any payment.

**Round 46: setting up ai-memory for development (decision 143)**

ai-memory (MIT, v3.7) is one program that keeps coding agents' shared notes as a Git-backed Markdown wiki with a search index. It works with no AI calls by default. When one agent stops, it writes a handoff that the next agent (Claude Code or Codex) picks up at start.

| Part | Setting |
| --- | --- |
| Where | one server on the VPS (`ai-memory setup`, or the Docker image), bound to 127.0.0.1, reached over Tailscale; TLS through Caddy. Only one server: two servers do not sync |
| Who | you hold the root token; `user add-human` for you; one API key per agent and machine (`api-key add --label mac-claude`, `mac-codex`, `ci-claude`), each revocable |
| Projects | a `.ai-memory.toml` in the NamBox repo names the project; OneOS, the Agent tool and eVesh are separate projects; cloud-agent keys get access to NamBox only |
| Your Mac | start agents with `ai-memory run claude` or `ai-memory run codex`: it installs the hooks and the connection the first time |
| Cloud agents | the server address and that agent's key as GitHub secrets (`AI_MEMORY_SERVER_URL`, `AI_MEMORY_AUTH_TOKEN`); the job joins Tailscale; it runs `ai-memory finalize-session` at the end so a handoff is written |
| Privacy | no AI provider at first; `capture_assistant = false`; `[capture] ignore_paths` for .env, secrets and any real-data folder; built-in credential redaction is a backstop, not a guarantee |
| Self-changes | `[auto_improve] require_approval = true`, so it never rewrites its own pages without you |
| Handoffs | `[handoff] create_on_session_end` and `claim_on_session_start` on; a short briefing at session start |
| Backup | push the wiki to a private GitHub repo nightly, plus the VPS backups |

**Rule:** ai-memory is the agents' scratch memory, not the record. STATUS, ADRs and the code are the truth; doc-sync moves lasting facts into the repo. Business memory stays in Hindsight (decision 66).

**Round 47: ai-memory compared with OneOS**

They do different jobs: OneOS is your second brain and approval screen; ai-memory is a shared notebook for coding agents. It replaces OneOS's hand-written handoffs and per-tool memory files, not OneOS itself.

| Need | OneOS today | ai-memory |
| --- | --- | --- |
| Switching from Claude to Codex mid-task | re-explain, or paste a hand-written handoff (root, SHA, branch, worktree, gates) | handoff note written when a session ends and read when the next starts |
| Recording what happened | agents update STATUS.md and memory files when told | captured automatically by hooks |
| Shared between agents and machines | Claude's memory is per Mac and per tool; Codex has none of it | one server for every agent, on the Mac or in the cloud |
| Finding old context | agents read files and grep | search tools over all past sessions, by words and meaning |
| Old notes | cleaned up by hand | fade and expire on their own; can be restored |
| Approval and safety | strong: exact-bytes approvals, outbox, one revertible commit | weak by design: it writes freely; only its self-rewrites can need approval |
| History | Git | Git |
| Privacy | private vault, protected folders | redacts known passwords, can miss things; keep real data out |
| Cost to start | already running | install, server, keys (about half a day) |

Verdict: use ai-memory for the agents that build NamBox; keep decisions and records in the repo and in NamBox, where approvals apply.

**Round 48: OneOS vs NamBox (updated from round 33)**

| Area | OneOS today | NamBox (planned) |
| --- | --- | --- |
| Status | built and running on your Mac (4 months, 591 commits) | on paper; first release about 5–6 weeks after the design |
| Where it runs | localhost on the Mac; stops when the Mac sleeps | always on, on your VPS; phone and Mac through the browser |
| Storage | Markdown files in a Git vault, SQLite index | Postgres: tables, versions, search by meaning, tenant walls |
| Undo and audit | one Git commit per approved change | a version row per change plus a tamper-evident audit log |
| Build speed | slow: about 70% of time went into Git and revert tests | faster: thorough tests only on the approval and version core |
| Organising | entity and module folders | tags, fields and saved views; no folder moves |
| Views | inbox, Board, home | table, board, calendar, page, Gantt later |
| Email | Phase 3 slices on test data only; no live mailbox | live read-only email in the first release, suggested actions as cards |
| AI | rules only, no AI in the request path | rules and small models first, chat AI only when needed, through a privacy gateway with redaction |
| Learning | learned rules (no Trash authority) | graduation: AI, then small model, then rule, with your approval |
| Agents | Hermes rules on paper | agents as workspace members with 18 guards, budgets and a kill switch |
| Content and creators | none | Creator studio in the first release |
| Users and selling | one owner only | many users, workspaces, clients, packs; SaaS-ready |
| Compliance | strong local safety, not HIPAA/DPDP ready | built for HIPAA and DPDP profiles |
| Phone | no | phone view first, app later |

**Where OneOS stays better for now:** it exists, it is tested, and its approval rules are proven. NamBox carries those rules over and must beat OneOS in your daily use before each part takes over (decision 130).

**Round 49: the development SOP, and making it a skill (decision 144)**

**What we use now:** the superpowers skills (brainstorming, writing-plans, test-driven-development, subagent-driven-development, using-git-worktrees, requesting-code-review, verification-before-completion, finishing-a-development-branch, systematic-debugging) plus our own rules: task contracts, stop conditions, GitHub Projects, CodeRabbit, cross-model review, Project Sync, testable goals (decisions 107–117) and ai-memory (143).

**Matt Pocock's method** (mattpocock/skills, MIT, 27 skills; seven phases from his AI Hero article) matches this closely. Use his phases as the spine, keep superpowers as the main skill set, and copy in only the four skills superpowers lacks. Installing both full sets gives two skills for the same job, and the wrong one fires.

| Phase | What happens | Skill |
| --- | --- | --- |
| 1. Idea | a card on the board | GitHub Projects (later the Developer pack) |
| 2. Research (if needed) | unfamiliar library or API checked; findings saved with sources | Pocock research (new) |
| 3. Prototype (if needed) | throwaway try-out to settle a look or design | superpowers brainstorming spike |
| 4. Grill and spec | questions until nothing is open; glossary and decision records updated; design document | superpowers brainstorming + Pocock grill-with-docs (new; replaces our adr-writer) |
| 5. Tickets | small end-to-end slices with blocking links, each with a task contract | superpowers writing-plans + Pocock to-tickets (new) |
| 6. Build | fresh session per ticket, tests first, loop until the goal command passes | superpowers TDD, worktrees, subagent-driven-development; /goal |
| 7. Review and QA | standards pass and spec pass by a different model, CI, CodeRabbit; you test against the acceptance list; bugs become new tickets | Pocock two-axis code-review (new) + verification-before-completion |
| After | handoff to the next agent; weekly retro; docs synced | ai-memory, doc-sync |

**Three sizes:**

| Size | Example | Steps |
| --- | --- | --- |
| Tiny | typo, one-file fix | test first, review, PR |
| One session | a small feature | grill, build with tests, review, PR |
| Several sessions | the email slice | all seven phases, tickets, parallel agents, fresh context per ticket |

**As a skill:** one router skill, nambox-sop, written with the skill-creator and tested on sample tasks. It sizes each task, runs the right skills in order, and enforces our gates: task contract before code, stop conditions to you, made-up data only, your approval to merge, doc-sync, and answers filed in this Brief. The other skills stay separate, so each can be swapped. Later it goes into the dev kit plugin (decision 111) for your other repos. Write it with the first build plan, not before.

**Round 50: tightening the SOP after an outside review**

The owner pasted a second opinion. All of it is accepted; the rules join decision 144 and go into nambox-sop.

| # | Rule | Where |
| --- | --- | --- |
| 1 | ~~One reviewer per job~~ Replaced in round 93: CI for hard checks, then several AI reviewers on every pull request (CodeRabbit, Codex, Cursor Bugbot, Gemini Code Assist; Grok Build before opening). Their comments are advice; the builder answers each; the owner merges. Rule 9's blind second-model review still applies | Phase 7 |
| 2 | Clear handovers: brainstorming explores options; grill-with-docs closes questions and updates the glossary and decision records; writing-plans makes the technical plan; to-tickets cuts it into end-to-end slices | Phases 4–5 |
| 3 | /goal stops after 3 failed fix rounds, or 2 rounds with no progress, and the card goes to you | Phase 6 |
| 4 | Never weaken a test to pass: no edited assertions, skipped tests, looser types or lint. A test that looks wrong is a stop condition. Review flags any change to tests | Phases 6–7 |
| 5 | Prototypes live on a throwaway branch and are rebuilt with tests, never merged | Phase 3 |
| 6 | Move up a size mid-task if a Tiny job touches several files, changes shared behaviour or breaks unexpected tests | Sizing |
| 7 | Never Tiny: login and permissions, database changes, secrets and settings, new dependencies; these need at least One session with a contract and review | Sizing |
| 8 | Fixed handoff note in ai-memory: what changed, differences from the spec and gotchas, checks run with results, next ticket; notes expire once the ticket merges | After each ticket |
| 9 | Blind reviewer: the second model gets the contract, the diff and the test output only, never the builder's explanation | Phase 7 |
| 10 | Before asking you to merge a multi-session feature: full tests, build, type and lint checks on the combined branch, plus rollback notes for any database change | Phase 7 |
| 11 | Secret and personal-data scan of fixtures, logs and docs, beside the made-up-data rule | CI |
| 12 | nambox-sop stays thin: a size check, the order of skills and the gates; it points to the other skills and never copies them | The skill |

Decision 144 stays Proposed. Lock it after one Tiny and one One-session task have gone through nambox-sop and any friction is fixed.

**Round 51: Life OS Dashboard, what to adopt (decision 145)**

What it is: a $149 Notion template (one-time, no refunds) for goals, habits, tasks, journaling, money and a reading library, with five AI "agents" that write weekly to yearly reports from your Notion data. No privacy policy found; it does not say where the AI processes your data.

| Idea | Adopt? | How in NamBox | When |
| --- | --- | --- | --- |
| Subscription autopilot: next payment date, renewal flags | **Yes** | renewal emails create a subscription record with amount, next date and Expires on; a red card before the deadline (decisions 94, 140) | first release (email) |
| Review rituals: daily, weekly, monthly, quarterly, yearly | **Yes** | a Today and weekly review screen built from your own data: done, slipped, waiting, money in and out; AI summary optional, on the privacy rules | after first release |
| Weekly actions: kill, automate, focus, unblock, experiment | **Yes** | review suggestions arrive as cards you accept or reject; "automate" feeds the graduation loop | with reviews |
| ICE scoring (impact, confidence, ease) | **Yes** | three fields on ideas and projects; Creator studio ranks ideas with it | Creator studio |
| Only 3 active projects | **Yes, optional** | a limit you set on any board column | with views |
| Goals linked to projects; habits with streaks and routines | **Yes** | goal, habit and routine kinds with rollups and streaks, on the life map (decision 78) | Personal pack, later |
| Auto scores: execution, time accuracy | **Yes** | worked out by code: done vs planned, estimate vs actual; never typed | with reviews |
| Reading library, stages from researching to integrated | **Yes** | Kind = book, podcast, article; uses the Stage field | with notes |
| Energy and money matrix for tasks | Maybe | two optional fields if you want them | later |
| Profit First budget buckets | Maybe | Finance pack option | Finance slice |
| Skill tree, gamification | No for now |  |  |
| Personality, astrology and Human Design profiles fed to AI | No | not useful, and sensitive |  |
| AI agents reading all your data | No | reviews are built by code; AI sees only what the privacy rules allow |  |
| Built on Notion | No | NamBox replaces Notion |  |

## 11. Week zero: versioning, proposals and the audit log

Making Postgres the record (146) takes away `git revert`, which was the whole undo and audit mechanism of the old build. Decision 95 said database versions replace the Git ceremony; this is that replacement, spelled out before any feature is built. Four rules bound the work.

| Rule | What it means | What it rules out |
| --- | --- | --- |
| Immutable record-level snapshots | Every approved change writes a new version row for the whole record. Nothing is updated in place | Field-level diffing, and a mutable current row that history has to be reconstructed from |
| Proposals bind to bytes | A proposal carries `(base_version_id, content_hash)`. Approval is refused if either has moved since the proposal was shown | An approval drifting onto content that changed after the owner read it — the old S7 guarantee, rebuilt on the database |
| Append-only audit events | One event per reviewed action, approved and refused alike: actor, proposal id, base version, outcome, reason. Events are never updated or deleted | A log that records only what succeeded, so a refusal leaves no trace |
| Revert fails on conflict | Revert restores a prior snapshot only when no later version has touched that record. Otherwise it stops and asks | Automatic merging in v1 |
| Outside-action receipts are events, not versions | A receipt for an external side effect goes in audit\_events. Any local state change that action causes — status: sent, say — writes an ordinary record\_version carrying that audit\_event\_id | Treating a sent email as something a revert could take back |
| Audit events are kept indefinitely | No auto-purge in v1. Patient data makes the log evidence, so an archival policy can be added later but never a deletion job | A retention job that could quietly erase the record of a refusal |

The two items this section first left open are closed as decisions 150 and 151, and 11.3 names two new ones at its end. The three subsections below set the contract the rest of week zero builds on, in the order the owner chose: the version row first, because what it stores and how its hash is computed is what proposal binding in 11.3 hangs off.

### 11.1 The version row

Two tables carry it. `records` holds identity and one mutable pointer; `record_versions` holds the immutable snapshots.

`records` is deliberately almost empty: `id` (never changes), `tenant_id`, `kind`, `current_version_id`, `created_at`, and `deleted_at` as a derived mirror only. `kind` is immutable — changing a record's type creates a new record and a link, never a mutation — so it is safe on the identity row and still feeds the hash, and `record_versions` carries no second copy of it. Every attribute a person edits lives on the version, never here.

| Column on record\_versions | Holds | In the hash |
| --- | --- | --- |
| `id` | the version's own uuid | no |
| `record_id` | which record this is a version of | yes |
| `tenant_id` | the RLS scope, copied for policy checks | no |
| `seq` | 1, 2, 3 … per record, with `UNIQUE (record_id, seq)` | no |
| `parent_version_id` | the version this one was edited from | no |
| `trashed` | true while the record sits in Trash; the timestamp itself lives in `trashed_at`, which is not hashed | yes |
| `fields` | the plain-word fields as jsonb, sensitivity class included | yes |
| `body` | the note text, as Markdown | yes |
| `attachments` | ordered list of `(attachment_id, blob_sha256)` pairs — never labels, filenames or URLs, which are mutable and belong in `fields` | yes |
| fields\_enc | the phi facets as ciphertext, keyed by facet key, kept out of fields | no — its plaintext is |
| `content_hash` | SHA-256 over the hashed columns, canonicalised | — |
| `created_at`, `created_by`, `source`, `audit_event_id` | provenance: create, approval, owner_edit, import, revert or system (239) | no |

**How content\_hash is computed.** Canonicalise exactly `{record_id, kind, fields, phi, body, attachments, trashed}` with JCS (RFC 8785) — keys sorted, no insignificant whitespace, text in Unicode NFC — then SHA-256, stored as hex. `phi` there is the plaintext of the encrypted facets, which is hashed and never stored in that form.

What is deliberately left out: the version's own id, `seq`, `parent_version_id`, every timestamp and actor column, and anything derived (search vectors, embeddings, rendered HTML, computed facets). Two versions with identical content must hash identically. That is what lets a proposal still bind when it is re-shown unchanged, and lets a revert that would change nothing be recognised and refused.

**Encrypted values are stored apart from the rest.** A `phi` facet's ciphertext goes in `fields_enc`, keyed by facet key, never inside `fields`; a `phi` body goes in its own encrypted column rather than in `body`. The hash is still taken over the plaintext before encryption, so it survives key rotation — and keeping ciphertext out of `fields` is what makes the re-encryption carve-out in 157 enforceable, because a trigger can then allow an update touching only the encrypted columns and reject one that touches anything else. Were the ciphertext mixed into `fields`, that trigger would have to decrypt in order to tell the two apart.

**Where Trash state lives.** On the version, not the identity row. Trashing writes a version with `trashed` true; restoring writes one with it false. The flag is in the hash, and that is what stops a proposal written against a live record from being approved onto a trashed one: the hash has moved, so approval fails like any other conflict. The timestamp is not hashed, so re-trashing an already-trashed record hashes identically and is caught as the no-op it is. `records.deleted_at` survives only as a mirror, written in the same transaction as the pointer swap, because list queries filter on it constantly and should not join to versions to do it; nothing reads it as truth. While a record is trashed the only action offered is restore, and no new proposal is built against it.

**How current\_version\_id moves.** One transaction, one guarded update, no locks.

```sql
BEGIN;
SET LOCAL app.tenant_id = :tenant;

-- 1. append the snapshot, numbered from the base
INSERT INTO record_versions
       (record_id, seq, parent_version_id, kind, fields, body,
        attachments, content_hash, created_by, source, audit_event_id)
SELECT v.record_id, v.seq + 1, v.id, :kind, :fields, :body,
       :attachments, :content_hash, :actor, :source, :audit_event
  FROM record_versions v
 WHERE v.id = :base_version
RETURNING id;          -- :new_version

-- 2. swap the pointer, guarded on what the writer believed was current
UPDATE records
   SET current_version_id = :new_version
 WHERE id = :record
   AND current_version_id = :base_version;
-- 0 rows affected means someone else moved first: ROLLBACK, return a conflict

COMMIT;
```

The `AND current_version_id = :base_version` is the whole concurrency control — no advisory lock and no `SELECT ... FOR UPDATE` anywhere. But the insert runs before that guard, so a racing writer usually fails earlier, on `UNIQUE (record_id, seq)`. Both paths are the same conflict, and the spec has to say so or one of them surfaces as a fault.

| What happens | What Postgres raises | What the API returns |
| --- | --- | --- |
| The racing writer's insert takes the same `seq` | `23505 unique_violation` on `(record_id, seq)` | conflict, carrying the current `version_id` |
| It got past the insert, but the pointer had moved | no error; the `UPDATE` affects 0 rows | conflict, carrying the current `version_id` |
| Anything else | whatever it was | a fault, not a conflict |

Both conflict rows return one shape, never an unhandled 500. The caller re-reads and decides; it never retries blind, because a blind retry against a record someone else has just changed is exactly how a silent overwrite happens.

**Creating a record** cannot use the statement above: there is no base version to number from, and the two foreign keys point at each other. Insert the first version with `seq = 1` and `parent_version_id` null, then the `records` row with `current_version_id` set, and make `record_versions.record_id` `DEFERRABLE INITIALLY DEFERRED` so a version may name a record that appears later in the same transaction. That keeps `records.current_version_id` `NOT NULL` for the whole life of the row, which a nullable column would not — and since `NOT NULL` cannot be deferred in Postgres, the deferral has to sit on the foreign key instead.

### 11.2 Revert

Revert never deletes a row. It appends a new version whose content equals the target snapshot and then swaps the pointer through the same guarded update as any other change. So a revert is itself revertible, and it appears in the chain as an ordinary version with `source = revert`.

| Case | Condition | What v1 does |
| --- | --- | --- |
| Undo the last change | the target is the parent of current, and current is still what the reverter read | Allowed without asking: append the target's content as a new version |
| Undo an older change | later versions have touched the record | Stops and asks. The owner is shown what changed since and how many versions would be superseded — nothing is deleted; on their confirmation one new version carries the target's content, and the audit event records the count |
| Nothing to undo | the target's `content_hash` equals current's | Refused as a no-op |
| The record is in Trash | the current version has `trashed` true | Restore writes its own version with the flag false; revert then behaves normally |

No merge in v1. Nothing is three-way merged, field-picked or auto-resolved: either the chain is clean and the revert is silent, or the owner decides explicitly and the log says what they superseded.

**The confirmation binds too.** The prompt that asks the owner to supersede N versions carries the `current_version_id` it was computed against, and the confirmation sends that back. Approving the revert then runs the same guarded update as any other write, so an edit that lands while the dialog sits open turns the confirmation into a conflict instead of quietly clobbering it. Structurally an older revert is a proposal — it names a base version and the exact content that should follow — which is why 11.3 covers both with one mechanism.

What this hands to proposal binding: a proposal names the `(base_version_id, content_hash)` it was built from, and approval re-runs exactly the guarded `UPDATE` in step 2 above. If the pointer has moved, the approval fails the same way a concurrent write does. 11.3 spells that out.

### 11.3 Proposal binding

A proposal says one thing: against this version of this record, exactly this content should follow. Approving it is the write from 11.1 with two extra guards in front. Nothing else about approval is special, and an older revert goes through the same path.

The proposal carries the content, not a recipe for it. Approval copies those bytes into a version; it never re-derives them from a rule, a template or a model, because the owner approved what they were shown and nothing else.

Composition happens when the proposal is **built**, not when it is approved. A proposer — an agent, a rule, a form — sends only its intent: which facets change, and to what. The server reads the base version, merges that intent over it, stores the whole resulting snapshot and hashes that. So a proposer never echoes back the fifteen fields it did not mean to touch, and an agent that may not read a `phi` facet (11.9) still produces a complete and correct snapshot, because the untouched values were merged in by the server from a version it could read itself. The invariant holds either way: by approval time the bytes already exist and are only copied.

It follows that `proposals` carries the same column split as `record_versions` — `fields`, `fields_enc`, an encrypted body — because a snapshot that includes untouched `phi` values has to store them as ciphertext too.

| Column on proposals | Holds |
| --- | --- |
| `id` | the proposal's own uuid; a spent id is never reused |
| `tenant_id` | RLS scope |
| `record_id` | the record it targets, null when it would create one |
| `kind` | only on a create proposal, where there is no base version to read it from |
| `base_version_id` | the version it was built against, null on a create |
| `base_content_hash` | that version's hash, copied at build time |
| `fields`, `body`, `attachments`, `trashed` | the proposed content, in the shape a version stores it |
| `content_hash` | the hash of that content, computed at build time |
| `state` | pending, approved, refused, superseded, expired |
| `origin` | rule, Hermes, owner edit, revert. Never import: a bulk import is an import job with its own approval, not a proposal (167) |
| `rationale` | why it was proposed, shown to the owner verbatim |
| `created_at`, `decided_at`, `decided_by` | provenance |

**A proposal is a header and its items.** One proposal may cover several records — three inbox items filed in one go — so the base it binds to cannot sit on the header: each record has a base version and a hash of its own.

| Column on proposal\_items | Holds |
| --- | --- |
| `proposal_id` | the header |
| `record_id` | the record this item targets, pre-assigned where it creates one (152) |
| `base_version_id` | the version this item was built against, null on a create |
| `base_content_hash` | that version's hash as at build time |
| `fields`, `fields_enc`, `body`, `attachments`, `trashed` | the proposed snapshot for this record |
| `content_hash` | its hash |

The three guards below run **per item**, inside one transaction, and either the whole proposal commits or none of it does. A batch of three where one record moved under the owner is a single 409 naming that record — not two writes and a complaint. A single-record proposal has exactly one item and nothing else about the path differs.

The split also closes a hole in the audit trail. A refused multi-record proposal writes no versions at all, and 11.4's event reaches records only through the versions it produced — so without `proposal_items` there would be no record of which records a refusal had been about.

**What approval does.** One transaction.

```sql
BEGIN;
SET LOCAL app.tenant_id = :tenant;

-- 1. claim the proposal; a second approval of the same id gets 0 rows
UPDATE proposals
   SET state = 'approved', decided_at = now(), decided_by = :actor
 WHERE id = :proposal
   AND state = 'pending';

-- 2. append the version, numbered from the base the proposal named,
--    and only if that base still holds the bytes the owner was shown
INSERT INTO record_versions
       (record_id, seq, parent_version_id, fields, body, attachments,
        trashed, content_hash, created_by, source, audit_event_id)
SELECT v.record_id, v.seq + 1, v.id, :fields, :body, :attachments,
       :trashed, :content_hash, :actor, 'approval', :audit_event
  FROM record_versions v
 WHERE v.id = :base_version
   AND v.content_hash = :base_content_hash
RETURNING id;          -- :new_version

-- 3. the same guarded pointer swap as any other write
UPDATE records
   SET current_version_id = :new_version,
       deleted_at         = :trashed_at_or_null
 WHERE id = :record
   AND current_version_id = :base_version;

COMMIT;
```

Three guards, each catching something the others cannot see.

| Guard | What it catches |
| --- | --- |
| `state = 'pending'` | the same proposal approved twice — a double click, a retried request, a second tab |
| `v.content_hash = :base_content_hash` | the base version existing but not holding the bytes the owner was shown |
| `current_version_id = :base_version` | the record having moved on since the proposal was built |

Any of the three failing is one conflict result and nothing is written. The owner is told which record moved and offered a freshly built proposal; the stale one moves to `superseded` and is never silently re-based onto the new current version. Re-basing is the one thing that would let an approval mean something other than what was read.

**Why check the hash as well as the pointer.** In a correct system the pointer guard covers it: versions are immutable, so if the pointer still names the base, the base still holds those bytes. The hash guard is there for the incorrect system — a bad migration, a change to the canonicalisation, a key rotation that altered what the stored bytes hash to. In any of those an approval that checked only the pointer would commit content the owner never actually read. It costs one comparison.

**What a refusal writes.** No version, because nothing changed; the record's history should not carry an entry for something that did not happen. `state` goes to `refused`, `decided_by` and `decided_at` are set, and an audit event records the actor, the proposal id, its `content_hash` and the owner's reason. That is where refusals live (151), and it is why the audit log cannot be a view over the version chain.

**Expiry** is the same shape: a job moves a pending proposal past its window to `expired` and writes an audit event. Nothing is deleted, so a proposal row is itself a complete record of an offer and its outcome.

**Create proposals pre-assign the record id.** The uuid is generated when the proposal is built, not when it is approved, because `record_id` is in the hash and the hash has to be final before the owner reads it. Nothing is inserted into `records` until approval, so a refused or expired proposal leaves no orphan row, and a batch creating several linked records can reference each other's ids before anything commits. Use uuid v7 rather than v4: these are primary keys written in time order, and v7 keeps the index from fragmenting.

A create proposal has `base_version_id` and `base_content_hash` null, so it cannot use the statement above — there is no base version to select from. It takes the creation path from 11.1 instead: the first version with `seq = 1` and `parent_version_id` null, then the `records` row with the pre-assigned id. Its extra guard is the primary key on `records(id)`, and a violation there maps to the same conflict as everything else rather than to a fault, because the benign cause is a retried approval of a proposal already applied — case one of the table above.

**No-op proposals are refused** on the same rule as no-op reverts: if `content_hash` equals `base_content_hash` there is nothing to approve. Check it when the proposal is built, so it never reaches the queue, and again at approval, because the base can move under a proposal that was legitimate when it was written.

**Expiry windows, by origin.**

| Origin | Window | Why |
| --- | --- | --- |
| An interactive confirmation, such as an older revert | 30 minutes | The owner is at the keyboard; a dialog left open overnight should not still be armed |
| An outbound or other external action | 24 hours | What leaves is time-sensitive, and a day-old send is a different act from the one approved |
| An async proposal from a rule or from Hermes — triage, a draft, enrichment | 7 days | Queue hygiene, nothing more |

`expires_at` is computed from the origin at build time and stored on the row, and the approval guard carries `AND expires_at > now()`, so expiry never depends on a sweep having run. Use `now()` rather than `clock_timestamp()`, so every guard inside one transaction agrees on the time.

That makes `state` a lagging label: a row can read `pending` and already be dead. The sweep that moves rows to `expired` exists for display and for the audit event, not for correctness — so anything asking what is still waiting filters on `expires_at`, never on `state = 'pending'` alone.

### 11.4 The audit event shape

One table, `audit_events`, append-only and never purged (151). It cannot be a view over the version chain: a version exists only where something changed, and the log has to hold what was refused, what expired, what hit a conflict, and what left the building.

| Column | Holds |
| --- | --- |
| `id` | uuid v7 |
| `tenant_id` | RLS scope |
| `seq` | per tenant, gapless, 1 upward — the chain's order |
| `at` | `now()` at append; never editable |
| `actor_id` | the person or agent; null only for `system` |
| `actor_kind` | `owner`, `agent`, `rule`, `system` |
| `on_behalf_of` | set when an agent acted under the owner's authority |
| `action` | what was attempted: `proposal.approve`, `proposal.refuse`, `proposal.expire`, `record.revert`, `record.trash`, `record.restore`, `outbox.send`, `archive.copy` |
| `outcome` | `committed`, `refused`, `expired`, `conflicted`, `failed` |
| `proposal_id` | the proposal decided, null where there was none |
| `record_id` | the record touched, null where a proposal covered several |
| `version_id` | the version written, null where none was |
| `content_hash` | the bytes the decision was about, so the event stands as evidence on its own |
| `reason` | a structured code, plus non-PHI text where more is useful — never a quote from the record |
| `detail` | jsonb for structured extras, such as how many versions a revert superseded |
| `receipt` | jsonb for an outside action: provider, remote id, status, their timestamps (150) |
| `prev_hash` | the previous event's `event_hash` in this tenant |
| `event_hash` | SHA-256 over this event canonicalised, with `event_hash` itself excluded |

**What it does not hold is the content** — only its hash. Approved content lives on the version and refused content on the proposal, and both are retained, so copying it here would duplicate patient data into the one table that is never purged. That is also what keeps indefinite retention compatible with an erasure request: erasing content from versions and proposals leaves the log's hashes, ids and chain intact and still verifiable, so the record of what was decided survives the removal of what it said.

**And no patient text in `reason` either.** That column takes a structured code and, where more is useful, a description written so as not to quote the record. The owner's own words on a refusal are worth keeping verbatim, so they live on the proposal row, which erasure can reach — not on the event, which it cannot. Without that rule the one table that is never purged slowly fills with exactly the content the rest of this design is careful to keep erasable.

**Tamper-evidence is a per-tenant hash chain.** `event_hash` is SHA-256 over the JCS canonicalisation of every column above except `event_hash`, with `prev_hash` included. An edited or deleted row then breaks either the `seq` run or the next row's `prev_hash`, and both are visible to anyone verifying — including someone who holds table privileges, which is the only threat a chain adds over a trigger.

A gapless `seq` cannot come from a Postgres sequence, which skips on rollback. It comes from a head row — but, unlike `records`, not from CAS. On `records` a failed compare means something: two people edited the same record. On `audit_heads` it would mean nothing, because two people editing different records in the same tenant are not in conflict, and optimistic CAS would bounce them as though they were. So the head row is taken with a brief lock instead, and appends queue rather than fail.

```sql
-- always last in the transaction, after the record work is done
SELECT last_seq, last_hash
  FROM audit_heads
 WHERE tenant_id = :tenant
   FOR UPDATE;        -- a concurrent append queues here for a moment

UPDATE audit_heads
   SET last_seq  = last_seq + 1,
       last_hash = :event_hash
 WHERE tenant_id = :tenant;
```

The lock is always taken **last**, after the transaction's record work is finished. That is a rule, not a preference: a transaction taking it first and `records` second would deadlock against one doing the reverse. Taking it last also holds it for well under a millisecond, so nothing slow — an external call, a large recomputation — may happen after it is acquired. Where the version has to be inserted before the event id exists, make `record_versions.audit_event_id` `DEFERRABLE INITIALLY DEFERRED`, as `record_id` already is.

Within a tenant this still serialises appends. At one owner that is nothing; at scale the exit is batching several appends into one transaction, not dropping the chain.

**Append-only is enforced twice.** `REVOKE UPDATE, DELETE ON audit_events` from the application role, and a `BEFORE UPDATE OR DELETE` trigger that raises whatever the role. The first stops the application; the second stops a migration or a console session running as something stronger.

**One event per decision, not per row touched.** A proposal covering several records writes one event, and the versions it produced carry its `audit_event_id`, so the affected records are reachable from the event without it listing them. That link already exists from 11.1.

| Action | Version written | Event written |
| --- | --- | --- |
| Approval that commits | yes | `committed` |
| Approval that hits any of the three guards | no | `conflicted` |
| Refusal | no | `refused` |
| Expiry, by the sweep | no | `expired` |
| Revert, including an older one | yes | `committed`, with the superseded count in `detail` |
| Trash and restore | yes | `committed` |
| An outside action | only where local state changed | `committed` or `failed`, with `receipt` |

**A conflict event is written after the rollback, in its own transaction.** The conflict is detected inside the approval transaction, which then rolls back and takes everything written inside it along — so the `conflicted` event has to be caught and then committed separately. The same applies to an `expired` event raised at approval time rather than by the sweep.

That makes the two kinds of event honestly different. A `committed` event is guaranteed, because it commits in the same transaction as the version it describes. A `conflicted` or lazily `expired` event is best-effort, because the process can die between the rollback and the second write. Nobody should later read a missing conflict event as evidence that no conflict happened. The chain survives either way: `seq` advances only when an event actually commits, so a lost conflict event leaves no gap to explain.

**Verification** is a function that walks a tenant's chain and returns the first break and the `seq` it happened at. Run it in CI against fixtures and on a schedule in operations. A break is an incident, not a warning.

Deferred by the owner rather than open: whether verification stores its last-good `seq` so a routine run is incremental, and whether the chain is also anchored outside the database — which only starts to matter once somebody other than the owner holds the server.

### 11.5 The RLS policy set

Decision 149 says isolation is enforced rather than conventional. This is what that costs in practice, table by table, plus the six ways it quietly stops working.

**Three roles, and one of them must never run the app.**

| Role | Used by | Attributes |
| --- | --- | --- |
| `nambox_app` | the API's connection pool | `NOBYPASSRLS`, not superuser, owns nothing |
| `nambox_migrate` | migrations only | owns the tables, so it bypasses policies unless they are forced; never used by running code |
| `nambox_verify` | the chain verifier and backups | `NOBYPASSRLS`, `SELECT` only |

A table's owner bypasses its policies by default. That is the whole reason `FORCE ROW LEVEL SECURITY` sits on every tenant table — it makes the policy apply to the owner too. It does not apply to a superuser or to a role granted `BYPASSRLS`, so neither is ever given to anything that serves a request.

**The tenant context.**

```sql
SET LOCAL app.tenant_id = :tenant;   -- never SET, never set_config(..., false)
```

`SET LOCAL` dies with the transaction, so a pooled connection handed to the next request carries nothing from the last one. Plain `SET` persists on the connection and leaks the previous request's tenant, and it is the single most likely way this design fails in production: it works perfectly in development, where there is one tenant.

Policies read the context through one `STABLE` helper:

```sql
CREATE FUNCTION app_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.tenant_id', true), '')::uuid
$$;
```

The `true` makes a missing setting return null instead of raising. Null then fails every policy, so a job that forgot to set the context reads nothing — which is what you want, rather than an exception somebody wraps in a `try`.

**The policies.** One per table, all the same shape: `USING (tenant_id = app_tenant())` and `WITH CHECK (tenant_id = app_tenant())`, on `records`, `record_versions`, `proposals`, `audit_heads`, `attachments` and `audit_events`. `audit_events` gets its policy for `SELECT` and `INSERT` only, and deliberately none for `UPDATE` or `DELETE`: with no policy those commands match no rows, which is the third layer of append-only behind the revoke and the trigger.

`WITH CHECK` matters as much as `USING`. `USING` governs what you can see and change; `WITH CHECK` governs what you can write. A policy with only `USING` still lets an insert plant a row carrying another tenant's id.

**Any view over a tenant table needs `WITH (security_invoker = true)`.** Without it a view runs as its owner — the migration role — and reads its base tables with that role's bypass, so one convenience view undoes the whole policy set. The isolation test asserts the option on every view it finds. Materialized views cannot take it at all: they are populated by their owner, so a materialized view over a tenant table is a leak by construction, and none are used.

**Foreign keys do not consult policies.** The system checks them itself, so an insert into `record_versions` naming a `record_id` from another tenant passes the foreign key, and `WITH CHECK` only validates the new row's own `tenant_id` — not that it matches its parent's. Without more, the policy set looks complete and still permits a cross-tenant stitch.

So the rule is general: **every foreign key carries `tenant_id`**, and every referenced table carries a unique constraint on `(id, tenant_id)` to receive it.

| Foreign key | Becomes |
| --- | --- |
| `record_versions.record_id` | `(record_id, tenant_id)` → `records (id, tenant_id)` |
| `record_versions.parent_version_id` | `(parent_version_id, tenant_id)` → `record_versions (id, tenant_id)` |
| `record_versions.audit_event_id` | `(audit_event_id, tenant_id)` → `audit_events (id, tenant_id)` |
| `records.current_version_id` | `(current_version_id, tenant_id)` → `record_versions (id, tenant_id)`, still `DEFERRABLE INITIALLY DEFERRED` |
| `proposals.record_id` | `(record_id, tenant_id)` → `records (id, tenant_id)` |
| `audit_events.proposal_id`, `.record_id`, `.version_id` | the same pattern against each parent |
| `attachments.record_id` | `(record_id, tenant_id)` → `records (id, tenant_id)` |

The nullable ones are safe under the default `MATCH SIMPLE`: where `parent_version_id` or `audit_event_id` is null the constraint is simply not checked, which is exactly what a record's first version and an event-less write both need. `MATCH FULL` would demand both columns or neither, and is wrong here.

**Where it breaks.**

| Failure | How it happens | What catches it |
| --- | --- | --- |
| The next request sees the last tenant's rows | `SET` instead of `SET LOCAL` | one helper that opens every transaction, and a lint that forbids the other forms |
| A new table ships with no policy at all | RLS is per table, and silent when absent | a test that walks `pg_class` and fails on any tenant table with `relrowsecurity` false or zero policies |
| A policy exists but the owner bypasses it | the migration role owns the table | the same test asserts `relforcerowsecurity` |
| An insert plants a row in another tenant | the policy was written with `USING` only | the test asserts a `WITH CHECK` expression on every policy |
| A child row points at another tenant's parent | foreign keys ignore policies | the composite foreign key above |
| A background job runs with no context | a worker that never set it | `app_tenant()` returns null, every policy fails, the job errors instead of reading everything |
| A `SECURITY DEFINER` function reads across tenants | it runs as its owner | none are allowed without review, and the reviewed ones are listed |

**The CI test runs from the first slice,** as 149 requires, and on every migration rather than once. Seed two tenants, then for every table: read as A and assert nothing of B comes back; insert as A carrying B's `tenant_id` and assert it fails; update one of A's rows to B's tenant and assert it fails; insert a child row pointing at B's parent and assert it fails. Then run the whole suite once with no `app.tenant_id` set at all and assert every read returns empty.

**On pooling:** transaction-level pooling is fine, because `SET LOCAL` and the transaction live and die together on one server connection. Statement-level pooling is not, and is not used.

**The expiry sweep runs per tenant.** `proposals` is policy-protected, so one cross-tenant `UPDATE ... WHERE expires_at < now()` under the app role would only ever reach the current tenant's rows. The sweep loops tenants instead, one transaction each with its own `SET LOCAL`, and batches that tenant's expiries into that transaction so the `audit_heads` lock is taken once rather than per row (11.4). It is deliberately not handed a `BYPASSRLS` role to make the loop unnecessary — that is the hurried answer this section exists to prevent. Since the approval guard already enforces `expires_at > now()`, the sweep is never on the critical path, so being slow costs nothing.

Still open: how the owner's own cross-tenant support access works once there are other tenants — a separate role with its own audited policy, or a read-only replica reached another way. It needs no answer while there is one tenant, but it should not be answered by granting `BYPASSRLS` in a hurry.

### 11.6 The facet registry

A facet is one field on a record: Stage, Importance, Next step. The registry says which facets exist, what type each one is, and what may be done with it. Everything downstream reads only the registry — validation, the query grammar, the table's columns, the indexes, the redaction rules — which makes this the thing that decides how much of the product is configuration and how much is code.

**Three tiers, two sources.**

| Tier | Defined in | Changed by |
| --- | --- | --- |
| Core | code, typed, present in every tenant | a release |
| Pack | code, shipped with the pack, present when the pack is on | a release |
| Custom | rows in `facet_defs`, tenant-scoped and policy-protected | the owner, through the outbox |

Core and pack facets stay in code rather than being seeded as rows, so the TypeScript types and the Zod schemas come from one authoritative source and a mistake in them is a compile error. Only custom facets live in the database, and they are therefore the only tier needing a policy of their own. At runtime the three merge into one registry per tenant, served to the client as a single document; nothing downstream knows or cares which tier a facet came from.

The reason not to put core facets in rows as well, for symmetry: a schema change would become a per-tenant data migration, and the compile-time safety that makes the first two tiers worth having would be gone.

**What a facet definition holds.**

| Field | Holds |
| --- | --- |
| `key` | stable snake\_case identifier; it appears in `fields`, so it is inside the content hash |
| `label` | the plain word a person reads |
| `type` | one of the closed list below |
| `cardinality` | one, or many |
| `required` | whether a record of this kind can be saved without it |
| `options` | for `select`: the allowed values, each with its own key, label and position |
| `ref_kinds` | for `relation`: which kinds it may point at |
| `sensitivity` | `normal`, `sensitive` or `phi` |
| `applies_to` | which kinds carry it |
| `origin` | core, pack or custom |
| `retired_at` | set instead of deleting, so old versions still read |

Keeping `key` and `label` as separate fields is what lets a facet be renamed without touching a single `content_hash`: the hash is over `fields` keyed by `key`, so a rename moves only `label`. Renaming is free; reusing a retired `key` is forbidden, because an old version still holds data under it.

**The type list is closed, and short on purpose.** Every type costs an operator set, a sort rule, a group rule, an index strategy and a renderer, so adding one is a release rather than a configuration change. This table is the contract the query grammar, the Query Builder and the table view all read.

| Type | Filter operators | Sorts | Groups | Index |
| --- | --- | --- | --- | --- |
| `text` | is, is not, contains, starts with, is empty | collated | by exact value, rarely useful | btree on the expression; trigram if contains must be fast |
| `long_text` | contains, is empty | never | never | GIN over a tsvector |
| `number` | the six comparisons, between, is empty | numeric | into buckets | btree on `::numeric` |
| `money` | as `number` | by minor units | into buckets | btree on `::numeric` |
| `date` | on, before, after, between, in the last N, is empty | chronological | day, week, month, quarter | btree on the ISO text |
| `datetime` | as `date`, plus time of day | chronological | as `date`, plus hour | btree on the ISO text |
| `bool` | is true, is false, is empty | false before true | the two values | partial btree |
| `select` | is, is not, is any of, is empty | **by option position** | by option | btree on the expression |
| `multi_select` | has any of, has all of, has none of, is empty | never | **fans out** | GIN containment |
| `person` | is, is not, is any of, is me, is empty | by display name | by person | btree on the expression |
| `relation` | is, is any of, is set, is empty | by the target's title | by target | GIN containment |
| `url`, `email`, `phone` | is, contains, is empty | collated | rarely useful | btree on the expression |
| `file` | is set, is empty | never | never | none |
| `duration` | as `number` | numeric | into buckets | btree on `::numeric` |

Three of those rows exist to stop a wrong default. A `select` sorts **by option position, not alphabetically** — Drafting before Sent before Signed is the entire point of a stage field, and an alphabetical status column is the classic mistake. A `multi_select` grouping **fans out**: a record with three topics appears under three headings, so the group counts add up to more than the number of records and the view has to say so rather than look broken. And `long_text` is never sortable or groupable; offering it is a trap, not a feature.

**What gets indexed, and what cannot be.** Views query a `records_current` view — `records` joined to its current version, `WITH (security_invoker = true)` per 11.5 — while the indexes live on `record_versions`.

Two mechanisms. One GIN containment index over `fields` serves every `is` and `has any of` query cheaply and needs no per-facet work. Expression btree indexes are created by migration for the specific paths that saved views actually filter and sort on, such as `((fields->>'stage'))`.

The cast rules are not symmetric, and it matters. `text::numeric` is immutable, so a number can be indexed as `((fields->>'amount')::numeric)`. `text::date` is not — it reads `DateStyle` — so it cannot be indexed directly. Dates are therefore stored as ISO-8601 strings and indexed as text, which works because ISO text sorts in the same order as the dates it spells.

Two rules keep that true. A `datetime` is normalised to UTC with a trailing `Z` before it is stored, because `2026-12-08T10:00:00+05:30` and `2026-12-08T04:30:00Z` are the same instant and sort differently as text. A `date` is **not** normalised: it stays a plain `YYYY-MM-DD` with no zone at all, because a date of birth is not an instant and putting one through a timezone is how it arrives a day early. Where the local wall-clock time is itself the fact — an appointment at nine in the clinic's morning — the zone is stored beside the instant, since UTC alone cannot reconstruct it across a daylight-saving change.

And the honest limit: **a custom facet cannot get a migration-built index**, because migrations are not per tenant and nobody is running DDL from the app role. Custom facets rely on the GIN containment index, so they filter by equality well and sort or range-scan badly.

Promotion to a pack facet is the escape hatch, but it is not a rename. A custom key is namespaced, and the key sits inside `fields`, so moving `custom.chair_supplier` to `chair_supplier` changes the content of every record carrying it: promotion is a migration that writes one new version per affected record, through the outbox, with every hash recomputed. Affordable once, worth avoiding twice — which is a reason to put a field in a pack the first time it looks obviously general.

**One validator, three callers.** Zod schemas are generated from the merged registry at startup — core and pack straight from code, custom compiled from their rows. The API, the proposal builder and the importer all validate through it, so a proposal written by a rule cannot carry a shape a human form would have rejected. A validation failure on a proposal is a refusal with a code (11.3), never a 500, and the code names the facet.

**Sensitivity is per facet, and it reaches into four other sections.**

| Level | What follows from it |
| --- | --- |
| `normal` | nothing special |
| `sensitive` | kept out of `audit_events.reason` and out of logs (11.4); redacted in the folder export unless the owner includes it explicitly |
| `phi` | all of the above, plus encrypted before storage, with the hash taken over the plaintext (11.1) |

The consequence worth writing down before it is discovered: **a `phi` facet cannot be filtered, sorted or grouped in v1.** What sits in the column is ciphertext, so an index over it is an index over noise — and the usual way round that, deterministic encryption so equality matching works, leaks the distribution of the values it was protecting. A `phi` facet can be read, written and shown on a record page; it cannot drive a view. A pack that needs to filter on something clinical has modelled the field at the wrong sensitivity, which is a reason to change the model rather than to weaken this.

**Changing sensitivity is not flipping a flag.** Raising a facet to `phi` encrypts what is written from then on and leaves every historical `record_versions` row in plaintext. So raising it is a two-phase action: change the definition so new writes encrypt, then backfill the history — and do not report the facet as `phi` until the backfill has verified. A partial backfill is resumable and never reports success.

That backfill needs a carve-out, and it is the only one in this design. `record_versions` is immutable, but re-encrypting a stored value rewrites ciphertext without changing content, and the system can prove it, because the hash is taken over the plaintext before encryption (11.1). So the ciphertext column is the one column that may ever be written in place, under an audited maintenance action, and chain verification passes untouched. Nothing else on a version row is ever updated.

The trigger that makes `record_versions` immutable is written to permit exactly that and nothing more. It rejects every `UPDATE` in which any column other than `fields_enc` or the encrypted body differs between `OLD` and `NEW` — `fields`, `body`, `attachments`, `trashed`, `content_hash`, `seq`, `parent_version_id`, `record_id`, `tenant_id` and every provenance column included — and it additionally requires a session flag that only the maintenance path sets, so an ordinary request cannot reach the exception even by touching the right column. `DELETE` is rejected unconditionally.

Lowering sensitivity is the mirror, with the same carve-out, and it stays an owner-approved audited action because the whole version chain is retroactively exposed: a field that was `phi` for a year and becomes `normal` has a year of history behind it that nobody wrote with that in mind.

**Retiring, never deleting.** A facet is retired by setting `retired_at`. Existing versions still hold data under its `key`, and the record page renders it read-only, so nothing silently vanishes from history. A retired key is never reused. Turning a pack off works the same way: the data stays, the inputs go.

**Custom facets are scoped to a kind.** A custom facet is defined per `(tenant_id, kind)`, so one kind's extra fields never show up in another kind's view or filter list. Core and pack facets keep an `applies_to` list; a custom facet's is always the single kind it was made for. The consequence to accept: the same idea added to two kinds is two definitions, so no view groups across them — and a field that genuinely spans kinds is the signal that it belongs in a pack.

**Custom keys are namespaced.** Every custom facet key is `custom.<slug>`, and unprefixed keys are reserved for core and pack facets. A pack release therefore cannot collide with or shadow a key a tenant has already spent, and no collision-resolution rule is needed because no collision can happen.

### 11.7 The API shape

One origin, cookie sessions, JSON bodies, and a surface deliberately narrower than a resource tree. The registry generates the client's interface and one endpoint feeds all five views, so there are few endpoints and one of them does most of the work.

**Transport and session.** Served from the same origin as the client (148), so there is no CORS configuration to get wrong and no token in the browser. The session cookie is `httpOnly`, `Secure`, `SameSite=Lax`, and everything sits under `/api/v1`.

`SameSite=Lax` alone is not the CSRF defence, because it still sends the cookie on a top-level cross-site **GET** and because it treats the whole site as same-site, subdomains included. Three rules together close it:

| Rule | Closes |
| --- | --- |
| No GET ever changes state | the top-level cross-site navigation `Lax` permits |
| Mutations require `Content-Type: application/json` | the HTML form post, which can only send urlencoded, multipart or plain text |
| Mutations require `Sec-Fetch-Site: same-origin`, rejecting `cross-site`, `same-site` and **absent** | a subdomain the site shares, and any client that is not a browser — a browser always sends the header, so its absence on a cookie-authenticated write is itself the signal |

**Reads.**

| Endpoint | Returns |
| --- | --- |
| `GET /registry` | the merged facet registry, the kinds, the packs that are on. ETagged; the client generates its forms, columns and filter controls from this and nothing else |
| `POST /records/query` | the view engine's single endpoint |
| `GET /records/:id` | the current version: fields, body, related, activity |
| `GET /records/:id/versions` | the chain, and `/versions/:vid` for one snapshot |
| `GET /proposals` | the queues, filtered on `expires_at` rather than `state` (11.3) |
| `GET /audit` | the log, read-only, newest first |

The query endpoint is a POST despite being a read, for a reason that is not about size: a filter can hold a `sensitive` value, and in a query string that value lands in every access log between the browser and the database. Bodies stay out of logs.

**Writes — and there is no endpoint that mutates a record.**

| Endpoint | Does |
| --- | --- |
| `POST /proposals` | builds a proposal: the content, `base_version_id`, `base_content_hash`. Returns it with its own `content_hash` and `expires_at` |
| `POST /proposals/:id/approve` | runs 11.3's three guards and commits, or returns 409 |
| `POST /proposals/:id/refuse` | takes a reason code and the owner's note; writes no version |
| `POST /records/:id/edit` | the owner's own typing: creates and approves a proposal inside one transaction, origin `owner edit` |

There is no `PATCH /records/:id`, and that absence is the architecture rather than an oversight. The last endpoint exists so the owner is not asked to approve their own sentence twice, but it takes the same path underneath — one proposal, one version, one audit event that records the approval as self-made. Two conveniences, one write path, one log.

**The edit endpoint still carries the guards.** `POST /records/:id/edit` takes `base_version_id` and `base_content_hash` from whatever the client loaded, exactly as a proposal does. Without them two open tabs overwrite each other in silence, and so does an owner typing into a record an agent's proposal was approved against a second earlier — the convenience of self-approval must not quietly cost the conflict check. It returns the same 409 codes as any other write.

Inline edits commit on save or blur, never per keystroke. Per-keystroke writes would produce a version per character: a chain nobody can revert through, an audit log of no evidential value, and a `audit_heads` lock taken a hundred times a sentence.

**The query grammar mirrors the registry,** so nothing is expressible that a facet's type does not support.

```json
{
  "kinds": ["matter"],
  "where": { "all": [
    { "facet": "stage", "op": "is_any_of",    "value": ["drafting", "sent"] },
    { "facet": "due",   "op": "in_last_days", "value": 14 }
  ]},
  "sort":   [{ "facet": "stage", "dir": "asc" }],
  "group":  { "facet": "stage" },
  "select": ["title", "stage", "due", "people"],
  "cursor": null,
  "limit":  50
}
```

Validation runs against the registry rather than a hand-written allow list: an operator absent from that facet's row in 11.6 is a 422 naming the facet and the operator, never a silently empty page. A `phi` facet in `where`, `sort` or `group` is a 422 with its own code (155), and is perfectly fine in `select`.

**Pagination is keyset, never offset,** on the sort keys plus `record_id` as the tiebreaker. An offset page over a set that is being edited shows some records twice and skips others — which in a triage queue means items that are never seen at all. The cursor is opaque and carries a hash of the sort and filter spec, so it cannot be replayed against a different query.

**409 is a contract, not an error page.** Every write can return one, carrying what the client needs to recover in a single round trip.

| Code | The guard that failed |
| --- | --- |
| `proposal_not_pending` | the proposal had already been decided |
| `base_moved` | `base_content_hash` no longer matches the base version |
| `record_moved` | `current_version_id` has advanced |
| `already_created` | the create hit the primary key on `records(id)` |
| `proposal_expired` | `expires_at` has passed |

Each carries `current_version_id` and `current_content_hash` in the body, so the client rebuilds the proposal from what is true now and can show the owner what moved. A fault is a 500 and is never one of these five: the distinction drawn in 11.1 survives all the way out to the wire.

**Idempotency.** Every write takes an `Idempotency-Key`, and a repeat returns the first response instead of acting again. Approvals barely need it, since `state = 'pending'` already makes them idempotent, but proposal creation does: a retried build on a bad connection should not leave two proposals in the queue for one intent.

**One error envelope** — `{ code, message, facet?, current? }`. Codes are stable strings the client switches on; messages are for people and carry no record content, under the same rule as `audit_events.reason` (11.4).

**The AI panel gets no API of its own.** An agent proposes through `POST /proposals` with `origin: agent` and `on_behalf_of` set, and has no approve capability at all — enforced by what its session may call, not by what the client offers it. That is the invariant that Hermes proposes and never approves, expressed as a missing permission rather than a rule somebody has to remember.

Still open: rate limits per origin, and whether the registry is fetched per session or built into the client for a single-tenant install — which trades one round trip against a deploy for every facet the owner adds.

### 11.8 Action proposals

A page read, an email sent, a file copied to an archive: each needs the owner's approval, and none of them is record content. They get a table of their own, because `proposals` binds to bytes that already exist in the database and an action binds to nothing there.

**Why not widen `proposals`.** Every row in it has a `content_hash`, a base version and three guards that compare against a version chain. An action has no base and produces no version, so widening would exempt half the rows from the invariants that make the other half worth trusting, and every query would have to know which kind it was holding. What the two kinds share is the state machine, not the payload.

| Column on action\_proposals | Holds |
| --- | --- |
| `id` | uuid v7 |
| `tenant_id` | RLS scope |
| `action_type` | `browser.open`, `email.send`, `archive.copy`, `trash.move` |
| `params` | jsonb: the url, the recipient, the path — everything the action actually is |
| `action_hash` | SHA-256 over the JCS canonicalisation of `{action_type, params}` |
| `state` | pending, approved, refused, superseded, expired |
| `origin` | rule, agent, owner |
| `on_behalf_of` | set where an agent raised it |
| `rationale` | why, shown to the owner verbatim |
| `expires_at` | 24 hours for an external action (153) |
| `about_record_id` | the record it concerns, where there is one — context, not a target |
| `created_at`, `decided_at`, `decided_by` | provenance |

**Three guards again, and the middle one is the whole point.**

| Guard | Catches |
| --- | --- |
| `state = 'pending'` | the same action approved twice |
| `expires_at > now()` | a card left open since yesterday |
| `action_hash = :shown_hash` | the parameters having moved since the owner read them |

That third guard carries S7's exact-bytes rule out of the database and into the world. Approving `browser.open` approves **that url, in that mode, sending exactly that** — not a url assembled a moment later from the same template. Editing any parameter makes a new action proposal with a new hash, exactly as editing a draft makes a new content proposal.

**Approval writes no version.** It writes one `audit_events` row: `action` from `action_type`, `outcome` `committed` or `failed`, the `receipt` from 150 holding what the provider or the page returned, and `content_hash` set to the `action_hash` so the event still stands as evidence of what was approved. Nothing in `records` moves, because nothing about a record changed.

**The two-step rule, enforced rather than described.** `browser.open` approves reading a page. It approves nothing the page then says. Whatever the agent finds comes back as an ordinary content proposal through 11.3, with its own base version and its own approval.

| Step | What is approved | What is written |
| --- | --- | --- |
| 1 | the exact action, by `action_hash` | one audit event, with a receipt |
| 2 | the content a finding would become | one version per item, one audit event (11.3) |

The enforcement is structural: the action-approval path has no access to the version-writing path at all. There is no code route from approving an action to writing a record, so the two steps cannot be collapsed later by someone adding a convenience.

**Failure is an outcome, not an exception.** An approved action that fails — the page is gone, the provider rejects the send — writes `outcome: failed`, with the error in `reason` (no PHI, 11.4) and the provider's response in `receipt`. The action proposal stays `approved`, because it was approved and it failed. A retry is a new action proposal: a second attempt at an outside action is a second act in the world and deserves its own row.

**Not revertible, by construction.** This is what invariant 2's exception is for: an external side effect has no revert. What exists afterwards is the receipt, plus a recovery action where the provider offers one — itself an action proposal, separately approved. Nothing in this design pretends a sent email can be unsent.

Settled in round 96 (185, design doc §6): moving a mail to Trash at the provider, and deleting it forever, are action proposals with receipts; the local record then changes through an ordinary version carrying that action's audit event id. Earlier note: whether this was an action proposal or a content proposal with a side effect was the first case where the two kinds touch.

### 11.9 What an agent may see and do

Two limits, both enforced where the agent cannot reach them.

**The sensitivity ceiling is a property of where the model runs**, not of the prompt it is given.

| Where the model runs | Ceiling | What a `phi` facet looks like to it |
| --- | --- | --- |
| On the owner's own server | `phi` | the value |
| Anywhere else | `sensitive` | a redaction marker naming the facet, never the value |

Stripping happens server-side, while the prompt is assembled — not by instructing the model to ignore a field, which is not a control at all. A cloud model cannot quote, summarise or leak a `phi` value because it never receives one.

The reason this does not break writing is 11.3's composition rule. The agent proposes an intent over the facets it can see; the server reads the base version and merges that intent over it, carrying the untouched `fields_enc` and the encrypted body through unchanged. So the agent's proposal is a complete, correct, hashable snapshot without the agent ever having read the parts it may not see — and the Proposal Builder must preserve those parts verbatim, because a builder that re-derived them from the agent's partial view would silently blank every `phi` facet it could not see.

This settles the sensitivity half of conflict C4. Which cloud model, and whether a cloud agent sees `sensitive` facets at all or only `normal`, is still open.

**One exception, round 96 (200).** For patient mail, plain code may build a *generic case question* from a `phi` body — age band, sex, and the clinical sentences after Presidio has removed names and places and dates are made relative — and send only that to OpenRouter with zero retention. No `phi` value itself is sent; if the question cannot be built safely, nothing is sent (design doc §5).

**What an agent may do**, exhaustively:

| May | May not |
| --- | --- |
| read records within its ceiling | approve anything, of either kind |
| query, subject to 155 and RLS | read a facet above its ceiling |
| create a content proposal (11.3) | write a version directly |
| create an action proposal (11.8) | execute an action |
| write to its own scratch space | change policy, a facet definition or a permission |

Enforced by what the agent's session is permitted to call, not by what the client shows it. An agent without the approve capability cannot approve by being asked a different way, and the approval routes take the owner's session or nothing.

**No standing site grants in v1.** The tool-call card ships with "Approve once" and "No". "Always this site" is left out deliberately: it is the single control that converts approve-each-time into approve-once, and to be safe it needs host and path scoping, a mode constraint, an expiry, a visible list of what has been granted and a revocation path — none of which is designed. With one owner there is no volume that justifies designing it now. It comes back when the clicking actually hurts, with the scope settled before the switch exists.

### 11.10 The proposal builder

Every writer reaches the database through one component: a form, an inline cell edit, a rule, an agent, an importer. Nothing else may produce a row in `proposals` or `proposal_items`. That is what makes the guarantees in 11.3 properties of the system rather than habits of its callers.

**What a caller sends is an intent, never a snapshot.**

```json
{
  "kind": "lab_result",
  "rationale": "flagged value needs review",
  "origin": "agent",
  "on_behalf_of": "hermes.triage",
  "items": [
    { "record_id": "…",
      "base_version_id": "…",
      "set":   { "status": "reviewed", "due": "2026-12-19" },
      "unset": ["flagged"],
      "body":  { "op": "replace", "text": "…" },
      "attachments": { "add": […], "remove": […] },
      "trashed": false }
  ]
}
```

`set` and `unset` are per facet. There is no way to send a whole `fields` object, and that absence is the design: an absent key means untouched, so a caller that cannot see a facet never has to say anything about it. “Send me the whole record back” is precisely what makes a partial reader destructive.

**Five steps, in this order, every time.**

| Step | What happens | Refuses when |
| --- | --- | --- |
| 1. Resolve base | read the base version named by `base_version_id` | the record is gone, or that version is not on this record's chain |
| 2. Merge | apply `set`, `unset`, body and attachment ops over the base; everything untouched carries through verbatim, `fields_enc` and the encrypted body included | an unknown facet key, or a key above the caller's ceiling appearing in `set` |
| 3. Validate | the Zod schema generated from the merged registry (11.6) | a type or constraint failure, with a code naming the facet |
| 4. Encrypt and hash | re-split `phi` facets into `fields_enc`, canonicalise with JCS, SHA-256 over `{record_id, kind, fields, phi, body, attachments, trashed}` | — |
| 5. Write | one `proposals` header, one `proposal_items` row per record | — |

Step 2 is the whole thing. **The builder merges over the base; it never assembles from the caller's view.** A builder that rebuilt `fields` out of what the caller sent would blank every facet the caller could not see, which is how a redaction ceiling turns into data loss. So preserving `phi` is the builder's duty, not the agent's — and an agent's blindness to a facet is therefore not a route to erasing it.

**A no-op is caught by the hash, not by a comparison.** If the resulting `content_hash` equals the base's, the builder refuses with `no_change` and writes nothing. Re-trashing an already-trashed record, re-applying a rule that has already fired, an agent proposing what someone else just approved — all one case, caught in one place.

**The diff is computed, never sent.** The review card shows a field-level diff the builder derives by comparing the merged snapshot against the base.

| Facet | Shown as |
| --- | --- |
| unchanged | not shown at all — a diff that lists everything is not read |
| changed, within the viewer's ceiling | old → new, drawn by the facet's own renderer |
| changed, `phi`, owner reviewing | old → new, always, whoever proposed it |
| body | a text diff, not a whole-document replace |
| attachments | added and removed, by name |

Because the diff is derived from the same bytes the hash covers, what the owner reads and what the owner approves cannot drift apart. This is S7 at the surface rather than in the database.

**The write ceiling is the read ceiling.** A caller that may not read a facet may not `set` or `unset` it either — step 2 refuses the key outright. So there is no such thing as a proposal that changes a `phi` facet its proposer never read: a cloud agent cannot write one, and a local agent that can write one has read the values. The approval card therefore never has to show “changed” without values.

It must not, either. Approving “Diagnosis: changed” is approving bytes you did not read, which is the one thing S7 exists to prevent. The owner's card shows old → new for every changed facet, `phi` included.

**`phi` is withheld in exactly three places**, and the approval card is not one of them.

| Withheld from | Why |
| --- | --- |
| a prompt sent to a model off the owner's server | 11.9's ceiling, enforced as the prompt is assembled |
| `audit_events` — `reason`, `receipt`, every field of the event | the audit trail is append-only and never encrypted, so a value written there can never be taken back |
| logs, metrics and error reports | they leave the machine and nobody reads them before they do |

Everywhere else — the record panel, the diff, the review queue, an export the owner asked for — a `phi` value is shown to a viewer whose ceiling admits it. Redaction protects the places a value escapes to, not the owner's own eyes.

**Multi-record proposals are grouped by what makes them one decision.**

| Case | Built as | Previewed as | Committed as |
| --- | --- | --- | --- |
| bulk edit from a selection | one header, one item per record, the same `set` | “47 records · status → reviewed”, expandable to per-record rows | one transaction, all or nothing |
| a rule firing across records | the same, `origin: rule` | grouped by the change, not by the record | the same |
| unrelated edits batched for convenience | refused — the builder will not group items whose `set` differs in shape | — | — |

That refusal is the rule behind the table: **a proposal is one decision.** If the items do not share a change shape, approving them together is no longer a single judgement, and all-or-nothing stops being a guarantee and becomes a trap. Different shapes become separate proposals, which the review queue may still show side by side.

There is no partial success. If any item's guards fail, the whole transaction rolls back and the refusal names which items failed and why, so the owner re-proposes against fresh bases instead of discovering that half a change landed.

**Inline editing: one gesture, one version.**

| Granularity | Why not |
| --- | --- |
| per keystroke | a version per character |
| per row, on leaving the row | two unrelated facets in one version, and the diff stops being readable |
| per session, on an explicit save | the save button again, which is the thing we removed |

So the unit is the gesture: one facet on one record, committed on save or blur (158). The builder creates it and the owner's own session approves it inside one transaction, so an inline edit is still a proposal and still produces exactly one version and one audit event. Successive edits to the same field do not coalesce — coalescing needs a window, and a version chain that is sometimes coalesced cannot be reasoned about afterwards.

A form that changes several facets at once is one intent with several `set` keys, and therefore one version. The unit is the gesture, not the field count: one submit, one version.

**Who may call it, and with what.**

| Caller | Origin | Base | May approve in the same transaction |
| --- | --- | --- | --- |
| owner session | owner | explicit, always — the version the UI rendered | yes |
| agent session | agent, with `on_behalf_of` | explicit only | never |
| rule engine | rule | explicit only | never |

**No caller says “latest”, the owner's own browser included.** A client that asks the server to write against whatever is current is asking it to write against something the client never read — which destroys exactly the binding 11.3 exists to provide. The owner's two open tabs, or a background sync landing between render and save, are the ordinary case, not the exotic one: whichever tab saves second must get a clean 409 and a re-read, and it only can if it sent the `base_version_id` it drew on screen. `POST /records/:id/edit` carries it like every other write (158). The affordance survives only for a non-interactive single-owner script or CLI call, where there is no rendered state to bind to and the operator is the owner by construction.

**A bulk import is not a proposal, and the importer is not a caller of this builder.** Four hundred imported rows are not one decision, they are not reviewable in one diff card, and 163's all-or-nothing would throw away 399 good rows because row 317 carries a bad date. So `origin: import` leaves `proposals` entirely. `proposals` stays what it is: the record of decisions a person read and approved.

| Stage | What happens |
| --- | --- |
| 1. Parse once | the source is read exactly once, into staging rows outside the record tables |
| 2. Validate every row | each row through the same generated Zod schema the builder uses (11.6), so an import cannot carry a shape a form would have rejected |
| 3. Report, then approve | a dry-run report — what will land, what will be skipped, each by row number and failing facet — and one approval of the job: source, column-to-facet mapping, target kind, counts |
| 4. Commit in chunks | records and `record_versions` in batches, one `audit_events` row per chunk carrying the job id, the chunk's row range and its counts |
| 5. Keep the report | the committed report stays with the job: what landed, what was skipped, and why |

**The job is bound like any other approval.** The dry run hashes the staged rows together with the mapping into a `job_hash`; the owner approves that hash; the commit reads the staged rows and never touches the source again. Re-reading the file at commit time would mean approving one import and running another — the same mistake `action_hash` exists to prevent in 11.8.

Four rules keep the path inside the invariants:

- **Creates only in v1.** A row that matches an existing record is skipped and reported, never merged. Matching is a decision, and decisions go through the builder.
- **Every version it writes carries the job id**, so the import is revertible as a unit: one action trashes the job's records in one transaction with one audit event.
- **Same validator, same hash formula, same version shape.** Afterwards an imported record is indistinguishable from a typed one except by its `source` and its job id.
- **A failed row is a line in the report, not an error state.** The job finishes.

**Staging, settled.** Chunks of 100 rows. Staged rows live 24 hours and share that window with the job: an unapproved job expires and its staging is discarded together, so there is never an approved job whose rows have already been swept. Staging is a tenant-scoped table under the same `FORCE ROW LEVEL SECURITY` as everything else, and a column mapped to a `phi` facet is encrypted at parse time — before the dry run, not at commit — because staging is where imported values sit longest and least watched.

That last point changes what `job_hash` covers. A content hash in 11.1 is over plaintext, so that identical content yields an identical hash and a no-op is detectable. A `job_hash` has a different job: it binds the commit to the bytes the owner approved. So it is taken over the staged rows **as stored**, ciphertext included, plus the mapping. Two different purposes, two different rules, each stated where it applies.

### 11.11 Projection rules

A view is not a screen, it is a projection of one query. Table, board, calendar, timeline and page share the filter, the sort, the grouping and the editing; they differ only in how the result is drawn. What makes a projection legal is a property of facet types, so these rules belong with the registry (11.6), not inside the components.

**What each view type needs before it can be drawn.**

| View | Requires | Optionally uses | Illegal when |
| --- | --- | --- | --- |
| table | nothing | grouping by any groupable facet | never |
| board | one groupable facet as its column axis | a sort within each column, a card-face facet list | the kind has no groupable facet |
| calendar | one `date` or `datetime` facet | a second as an end, a colour facet | the kind has no date facet |
| timeline | two date facets, start and end | a groupable facet as the lane | only one date facet exists, or end sorts before start |
| page | nothing — one record | — | never |

**The capability table is the actual contract.** The requirements above are read off it rather than written twice.

| Facet type | Filter | Sort | Group | As a column |
| --- | --- | --- | --- | --- |
| `text` | yes | yes | no — one group per row | yes |
| `long_text` | contains only | no | no | truncated |
| `select` | yes | yes | yes — the board's natural axis | yes |
| `multi_select` | yes, contains | no | yes, fanned out and declared | yes |
| `number` | yes | yes | buckets only | yes |
| `date`, `datetime` | yes | yes | by day, week or month | yes |
| `bool` | yes | yes | yes | yes |
| `ref` | yes, by id | by the target's label | yes | yes |
| any facet at `phi` | **no** | **no** | **no** | yes, within the viewer's ceiling |

**Why `phi` is barred from filtering and sorting rather than merely hidden.** A filter is an oracle. `diagnosis contains “x”` returning three rows tells you those three records' `phi` without ever drawing the value, and the predicate itself would then be stored in a saved view, put in a shared link and read back by whoever can see the view. Sorting leaks the ordering of values nobody was shown. So at `phi` a facet is something you may read in a column and nothing else.

This is a real cost, not a free win: searching by diagnosis is a thing a clinician actually needs. The v1 answer is that they cannot, and the later answer is a server-side search that takes the term, audits the search, and returns ids without ever storing or echoing the term. Still open, and worth building before the clinical packs rather than after.

**`multi_select` fan-out is declared, not discovered.** Grouping by a multi-select puts a record in every group it belongs to, so the column counts add up to more than the row count. That grouping is legal only when the view carries `fanout: true`, and the UI then prints the true row count beside the sum. Without the flag it is refused — which is how nobody ever ships a board whose totals quietly disagree with reality.

**Degradation: a saved view never crashes, and never silently means something new.** Facets move — retired, promoted, raised to `phi` (157) — and views that reference them must survive it.

| What happened to the facet | Its filter | Its sort | Its group or board axis | Its column |
| --- | --- | --- | --- | --- |
| retired (11.6) | disabled, kept visible, named in the banner | dropped to the default sort | the view falls back to table | dropped |
| raised to `phi` (157) | **removed, not disabled** | dropped | falls back to table | kept, masked by ceiling |
| lowered in sensitivity | unchanged | unchanged | unchanged | unchanged |
| promoted custom → pack | repointed through the migration's key map, else disabled | the same | the same | the same |
| deleted outright | disabled, showing the raw key | dropped | falls back | dropped |

Two rules sit behind that table.

**Disabled, not deleted.** The broken clause stays in the definition so the owner can see what the view used to mean and fix it. A view that silently repairs itself returns a different row set under the same name, and a saved view whose meaning drifts without saying so is worse than one that shows an error.

**A raise to `phi` is the exception, and it must strip.** A disabled filter still *stores* its predicate, so `diagnosis = “…”` would be sitting in a saved-view row — plaintext `phi` in a table with no `fields_enc` and no encryption at all. That clause has to go, immediately, not at the owner's next save. **So 157's two-phase sensitivity change gains a third thing to sweep:** record versions, the facet definition, and now every saved view's stored filters and sorts. The banner says a filter was removed for sensitivity and does not repeat it.

**The banner contract.** One banner per degraded view, listing what changed and why, with a fix that opens the view editor at the broken clause. Nothing is auto-saved: the view renders degraded and its stored definition is rewritten only when the owner saves it — except the `phi` strip, where leaving it stored is itself the harm.

**Where the rules live.** One module, derived from the merged registry at startup, with three callers: the view editor, which offers only legal choices; the saved-view validator, which runs on save *and* on load, because a view legal last month may not be legal now; and the query compiler, which refuses an illegal clause that arrived some other way. The same shape as 11.6's one validator and three callers, for the same reason.

**Deferred past v1, both of them deliberately.** Audited `phi` search — the server-side term that is logged as a search and returns ids without being stored — is the right answer and it is not a v1 answer; until it exists, a clinician cannot search by diagnosis, and that is a known cost rather than an oversight. A `ref` facet as a board axis waits with it, and when it comes it needs a cap or an allowlist on which refs may resolve their target's labels: a ref column draws a label per row, under RLS, so an uncapped board of ref columns is an unbounded fan of lookups behind one innocent-looking column choice.

### 11.12 Saved views

A saved view is a stored query plus a projection, with a name. Once 11.11 says which projections are legal and how an illegal one degrades, this is mostly bookkeeping — which is the point of having done them in that order.

| Column on saved\_views | Holds |
| --- | --- |
| `id` | uuid v7 |
| `tenant_id` | RLS scope |
| `kind` | the record kind it projects — one kind in v1 |
| `name` | what the owner called it |
| `view_type` | table, board, calendar, timeline, page |
| `definition` | jsonb: filter, sort, group, columns, per-view bindings, disabled clauses |
| `owner_id` | who made it |
| `visibility` | `private` in v1; the column exists for the day it does not |
| `position` | where it sits in the sidebar |
| `created_at`, `updated_at` | provenance |

**A saved view is not a record, and this is the one write that does not go through the builder.** It holds no facts about the world, it produces no diff worth reading, and nobody needs to approve a choice of column order. So: no version chain, no proposal, no audit event. An ordinary row with ordinary updates.

An exception like that needs a boundary, and it has exactly one: **a saved view may hold facet references and literal filter values, and nothing else.** Literal filter values are the reason 169 strips predicates when a facet is raised to `phi` — the exception and the strip are the same rule seen from two sides. The day `visibility` becomes `shared` is the day changing a view's definition changes what someone else sees, and that is when it earns an audit event; not before.

**The definition is the query grammar, not a second grammar.**

```json
{
  "filter": { "op": "and", "clauses": [
      { "facet": "status", "op": "in",  "value": ["open", "waiting"] },
      { "facet": "due",    "op": "lte", "value": "2026-12-31" } ] },
  "sort":    [ { "facet": "due", "dir": "asc" } ],
  "group":   { "facet": "status", "fanout": false },
  "columns": [ "title", "status", "due", "owner" ],
  "bindings": {
    "board":    { "axis": "status" },
    "calendar": { "date": "due" },
    "timeline": { "start": "starts", "end": "ends" } },
  "disabled": [ { "facet": "legacy_stage", "was": "filter", "reason": "facet_retired" } ]
}
```

What a saved view stores is exactly what `POST /records/query` accepts (11.7). Compiling a view into a query is therefore a projection of fields, not a translation between two shapes — which removes the whole class of bugs where a view means one thing and the query it produces means another.

**Bindings for every view type travel together.** One definition carries the board's axis, the calendar's date and the timeline's pair at once, so switching table → board → back does not lose what you chose. Switching to a type with no binding yet asks once and stores the answer. The five views are one engine (147), so the state that engine holds should survive a change of drawing.

**Three gates, and only one of them is about legality.**

| Gate | Runs | On failure |
| --- | --- | --- |
| capability check (11.11) | on save **and** on every load | the clause is disabled and recorded, or stripped where sensitivity demands it |
| RLS | every query, without exception | rows outside the tenant are simply not there |
| total order | at compile | — |

That third one is a requirement, not a check: **every compiled sort ends with `id`**, whether the owner asked for it or not. Keyset pagination over a non-unique sort key repeats or skips rows at every page boundary, and “sorted by due date” is never unique. The tiebreak is appended by the compiler so no saved view can be stored without one.

**Saved views are RLS'd like everything else**: `tenant_id`, `FORCE ROW LEVEL SECURITY`, the policy keyed on `app_tenant()`. A view referencing a core or pack facet needs no foreign key, because those keys live in code rather than in rows. A view referencing a **custom** facet does — those are rows per tenant (11.6), so the reference takes the composite `(id, tenant_id)` key like every other cross-table reference in 11.5.

**Every kind has a view before anyone saves one.** The default table view is computed from the registry — the facets flagged for list display, sorted by `updated_at` descending — and is not a row in `saved_views`. So a kind works the moment it exists, and a kind whose facets change gets a default that follows along instead of a stale saved row.

Still open: cross-kind views, which need an answer to what a shared facet name means across two kinds before they mean anything; and whether `visibility: shared` arrives with multi-user or earlier.

## 12. Screens

The mockups live on their own canvas: [NamBox — UI mockups](https://claude.ai/artifact/X9Utxp9mktJTDtqv3b5ttR). Twenty artboards, drawn from the decisions above. Nothing in them is a decision until it appears in a table in section 4; they are there to show what a decision looks like when a person has to use it. Every personal value is a bracketed placeholder.

| Screen | What it settles | Frames drawn |
| --- | --- | --- |
| Today | One hero approval at a time, three counters, and a "This item" panel that names where it came from and the undo window | light, dark, tablet, phone |
| Inbox triage | Five view tabs over one record set; six columns; a batch bar that says three selected items become one revertible commit | light, dark |
| Board | Five columns, and the line that a drag writes a proposal rather than moving anything | light, dark |
| Record page | The plain-word fields in two columns, body, related, activity; Delete marks first | light, dark |
| Outbox | A channel queue beside the exact bytes with their fingerprint, and what approving does, listed before the button | light, dark |
| Life map | Eight areas as registry tags, with the line that they are not folders and not places on disk | light, dark |
| Settings | Theme, accent palette, keys and connections, account, kill switch | light, dark |
| AI panel | A collapsible right rail; a tool call shows its url, its mode, what it sends, and waits for approval | light, dark, phone sheet |

The visual language is one accent over a soft blue-white ground, with pill buttons and small-caps labels. The accent is swappable from eight swatches in Settings, so none of the layout depends on the blue.

| Token | Light | Dark |
| --- | --- | --- |
| ground | `#EEF3FA` | `#0C121C` |
| window | `#FFFFFF` | `#141C28` |
| rail | `#F7FAFE` | `#111823` |
| inner card | `#F8FAFE` | `#19212E` |
| hairline | `#E8EEF7` | `#242F3F` |
| primary text | `#102A43` | `#E9EEF6` |
| accent | `#1E63E9` | `#6CA6FF` |

In dark mode the accent is bright enough that labels on an accent fill are dark (`#0C121C`), not white, which white would fail for contrast.

What is not drawn, so it is not mistaken for settled: the calendar, timeline and gallery tabs are tabs with nothing behind them; phone frames exist only for Today and the AI sheet, and the inbox at phone width needs a different answer than a narrowed table.

**Where the mockups now drift from section 11.** The canvas was drawn before the data model was settled, so four things in it are wrong rather than merely unfinished. They are recorded here, not silently redrawn, because the drawings are the record of what was agreed about the surface.

| In the mockups | What 11 settled | What the screen becomes |
| --- | --- | --- |
| A record-level **Privacy** control in the detail panel | Sensitivity is a property of a facet in the registry (11.6), not a switch on a record | Drop it from the record panel. Sensitivity is shown per field, as the field's own badge, and changed only in the facet registry — which is a policy change, not an edit |
| “Approving this makes one revertible commit” | There is no commit. Approval writes one immutable version per item and one audit event; revert is a new version, and an outside action is not revertible at all (11.8) | Copy becomes “Approving writes a new version you can revert” for content, and for an action, what the receipt will say |
| Theme, accent and density sitting with record settings | These are not records and never enter a version chain | Move them to UI preferences, stored per user per device, outside the record tables and outside the audit trail |
| An Activity feed with no stated source | Activity is `record_versions` joined to `audit_events` on `audit_event_id` — the version says what changed, the event says who and why | Keep the feed, but it reads from those two. If it should also show refused attempts, it unions `proposals` joined to `proposal_items`, which is exactly why 11.3 put the records on the items |
| “Always this site” as the middle button on the tool-call card | 161 ships the tool-call card without it | Two buttons: Approve once and No. Nothing grants a site standing permission |
| Record-level sensitivity reaching past the detail panel: a Sensitive / Normal column on every inbox row, “PRIVACY Sensitive” on the Today card, and the saved view “Sensitive only” | Sensitivity is a property of a facet in the registry (11.6), and a phi facet is barred from filter, sort and group (155, 168) | The column and that saved view go with the privacy switch in row 1. Sensitivity shows only where a field carries its own badge |
| Saved views that span kinds — “Needs a kind”, “Open matters”, “This week” | A view projects one kind in v1; cross-kind views wait (175), and a view holds facet references and non-phi literals only (172) | Each saved view names its kind or is marked post-v1. “Needs a kind” has no kind to project, so it becomes a filter inside the inbox view, not a saved view |

The first and third are the same mistake twice: the mockup treated a setting as something that belongs to the thing on screen. A sensitivity level belongs to the registry, and a theme belongs to the person looking.

Redrawn on 2026-12-08, on the owner's instruction. Every row above is now fixed on the canvas except the third, which was never a drawing fault: theme, accent and density stay under Settings · Appearance and only their storage moves. The rows stay as the record of what was drawn, what the model settled, and what changed.

Five screens were drawn on 2026-12-13, in a new canvas row headed "Week zero — what section 11 now needs": **Proposal — review** (11.10, 162–165) shows three items of one change shape, the five build steps with the write still waiting, the three guards checked at approval, both content hashes, and a fourth item split off as a no-op; **Action receipts** (11.8, 159) shows a done receipt with its action hash and provider reply, a failure recorded as an outcome with its approval spent, a read whose page then asked for a payment, and the line that sending cannot be reverted; **Refused write · conflict** (11.7, 166, 153) shows v6 against v8 with what changed between them, the held edit with rebuild, compare and discard, all five refusal codes, and the 30 minute / 24 hour / 7 day windows; **Saved view · editor** (11.12, 168–175) shows one kind fixed, a sensitive facet barred from a condition while readable as a column, id pinned last in the sort, declared fan-out on a multi-select group, the five view bindings, and a disabled clause where a facet went away; **Bulk import · staging** (167, 171) shows 463 of 482 rows ready with the 19 listed by fault, one approval bound by a job fingerprint, chunked writing, revert by job id, and the file left where it was. Nothing is drawn yet for the facet registry, the degraded view, Trash and three-way delete, audit verification, learned rules, the AI touch rate, or tablet and phone past Today. The screens keep the Inbox / Record / Outbox naming, since round 68's eight boxes are still Proposed and unreconciled with section 12.

**Naming rule (owner, 2026-12-13):** artboard file names and placeholder values are always human readable. Nine boards were renamed to match what they show (Today, Inbox board, Saved view editor, Proposal review, Action receipts, Refused write, Bulk import, and the dark twins), and the machine-style ids on the new screens now read "Proposal 214 · built 09:04" and "Import 12 · supplier invoices". Content hashes stay as hashes, since they are the bytes being approved.

**NamBox V2 Core screens (2026-12-19, round 128).** Six new synthetic artboards sit in a new canvas section headed "NamBox V2 — Core" (existing V1 boards remain untouched for history): **`V2Inbox`** (1440×960: refactored `V2-33` left rail, `Primary | Promotions` & `All mail | Bin | Spam` tabs + 1-level filter chips, `Refresh` + muted `Last pulled 02:47 AM`, inline accordion with PDF thumbnail & `.exe` quarantine, right sticky 3-engine randomized `Option A/B/C` cards + 5-step `V2-36` Proposal Command Center + red `Patient / Classified` toggle), **`V2Outbox`** (1360×980: `Scheduled | Queue | Done / History` with editable summary, rule tweak, and content-free audit-only ephemeral entry), **`V2MyBox`** (1360×1020: `LifeMap | Everything | Notes` with 4 live `security_invoker` view cards including Money/UPI, Subscriptions, Open Loops, and Zoho 4-stage deal tracker), **`V2NewModal`** (1360×920: `+ New` modal with `Email / Capture / Note` tabs, retention choices & Shortcut preview), **`V2TabletInbox`** (834×1120: icon rail + slide-over Proposal drawer), and **`V2PhoneInbox`** (390×844: compact list + raised bottom sheet + 4-item bottom nav). Every person, email, and company label is invented (`Dr. Meera Nair`, `Dr. Arun Kumar`, `owner@example.test`, `clinic@example.test`, `billing@example.test`, `referral-desk@example.test`, `Rakesh Verma`, `Apex Diagnostics`, `Apex Pension`, `Snack Corner`, `Coastal Utility`, `VendorOne`, `example-domain.test`, `Ref 4471`).

**The sidebar was never designed — Open.** Nothing in this doc settles it; its three groups were drawn, not decided, and the owner found them redundant. As drawn, WORKSPACE picks whose life you are in (the tenant scope), PACKS lists feature bundles, and SAVED VIEWS lists filtered lists. The redundancy is real: "Clinic" is both the workspace and a pack, a pack is a capability that is switched on rather than a place you go, and the packs system is out of the first release entirely. Proposed: workspace switcher at the top; places (Today, Inbox, Outbox, Life map, Search); then the kinds that exist in this workspace, each opening its default table view (175), with that kind's saved views nested under it, since a view projects one kind; packs move to Settings, and v1 has none.

**View controls on the Inbox table.** The strip already had the five layouts and Filter, Sort, Group; it had no field visibility and no state. Each control now shows what is applied (Filter 2, Sort Arrived, Group none), a Fields control shows 7 of 9 with its panel open — order, show and hide, row height — and a sensitive field appears there as a column you may show but never in Filter, Sort or Group (168). The applied filters show as chips with the count of items they leave.

**Inbox UI review, 2026-12-13 — suggestions only, nothing redrawn, all Proposed.** Checked against Linear, Slack, Notion, Attio, Front, Missive, Spark and Superhuman.

- *Workspace switcher.* List each workspace with a colour dot and its count; put **All workspaces** first and **New workspace** last (Notion and Slack put create and join in the switcher). All behaves like Spark's unified inbox: each row carries its workspace colour. Approvals still act in the item's own workspace, and a batch never spans two, since one proposal is one decision. If a workspace is its own tenant (11.5), All is several scoped reads merged in the UI, never one query. Installing a pack belongs in the switcher's per-workspace menu, later, because the packs system is out of the first release.
- *Utilities instead of Packs.* Packs should leave the sidebar. "Utilities" is the wrong replacement: calendar, tasks and notes are not utilities here — they are the Action, Knowledge and Memory boxes (round 68). Showing the boxes in the sidebar would settle the open question of whether the box names replace the section 12 screen names. Under each box sit its kinds, and under each kind its saved views.
- *Today.* The first-release core lists a Today screen, so removing it is a decision change. Inbox and Today answer different questions: what arrived and needs deciding, versus what is due now. Something decided has left the inbox, but its reminder or deadline still lands today. Proposed: fold Today into the Action box as its default view, so the top-level item goes and the capability stays.
- *Chats, agents, skills.* No Chats section anywhere in the doc. The principle is that chat AI is used sparingly; conversations with people belong to the People box, and talking to the AI happens in the right-hand panel. Agents are in the doc: 7 (Decided) and 58–60 (Proposed) describe agents as members you assign work to, whose results come back as proposals and who never hold approval authority. Skills exist only inside an agent's job description (59) or a pack's manifest, and Q53 is open. So: an Agents section once 58 is accepted, skills inside each agent's page, no Chats section.
- *Sidebar behaviour.* Every item can be reordered by drag, hidden behind More, pinned to Favourites, and grouped into collapsible sections. Badges show as a count or a dot. The layout is a per-person UI preference, like theme and density, so it never becomes a proposal.
- *Row to panel.* The selected row takes an accent bar, a tint and a notch that joins it to the right panel, so the two read as one shape. The panel header repeats the row's title, source and position (3 of 18). J and K move the selection and the panel follows, as in Linear's peek. Multi-select numbers the rows, and the panel lists them by those numbers.

**Inbox to Outbox flow, as the owner described it versus now.** Four claims, checked in turn:

1. *Every arrival is proposed upon.* Mostly. An engine may abstain (three rows read "Needs a kind"), and C6 recommends that rules and trained models tag, sort and file without a proposal. C6 is still a recommendation, and Q52 is open.
2. *Having a proposal means it has been acted upon.* No. The sequence is Received, Processed, Organised, You decide, Acted upon. A proposal is not an action until you decide.
3. *The choices are send, reject or edit.* Close: owner\_decisions records approved, edited and rejected. Send is approval of an outgoing item; most proposals file, tag or schedule.
4. *The decision happens in the Outbox.* Not today. The canvas approves internal changes in the Inbox and outgoing ones in the Outbox's Waiting state, while the doc says an object reaches the Outbox only after approval. The canvas and doc disagree here, and it is the owner's call.

**The owner's "Browser use" sketch, 2026-12-13 — read and Proposed, nothing drawn.** It shows Gmail and WhatsApp as tabs, each with a panel docked to its right. On Gmail the panel is labelled Action, grows out of the selected row like a tab, is resizable and draggable, and is driven by human, ML and AI. On WhatsApp the panel is labelled AI Box, and a bracketed run of messages is sent to #patient, #clinic and #PaMo. Work can be assigned to agents such as @contentmaster and @PA.

What matches the doc: the panel growing out of its row is the row-to-panel link proposed in round 80; human over ML and AI is Cascade Learning (CL) with approval on top; and assigning to an @agent is decision 58, with the result returning as a proposal.

What it changes or collides with:

- The sketch puts NamBox beside the source apps rather than pulling their items into one NamBox inbox, which is the doc's thesis. Which of the two it means is a product decision.
- Gmail and WhatsApp Web refuse to be framed inside another page, so docking a panel beside them is a browser extension's side panel or a remote browser (44), not tabs inside NamBox.
- WhatsApp has no authorized connector, and driving WhatsApp Web automatically risks the owner's account under WhatsApp's terms.
- \#patient makes the selection phi: decision 44 says the browser agent never touches phi, and round 72 keeps the learning engine away from it.
- "Send to" with a hashtag mixes filing into a record with sending a message, and #clinic is a workspace rather than a tag.
- "Action Box" is already the name of the box that holds tasks and reminders.

**Owner's decisions on the sketch, 2026-12-13.**

1. Today and Life map stay in the sidebar. This withdraws round 80's proposal to fold Today into the Action box.
2. The inbox flow follows the doc. You decide in the Inbox with the item in front of you, and the Outbox shows only what leaves after approval. The canvas Outbox's Waiting state is therefore drift.
3. NamBox lives beside the user's apps, not as a place everything is pulled into. Each app (Gmail, WhatsApp, Telegram, Notion, Slack and any other) opens in a browser tab inside NamBox. The user signs in themselves, the session is remembered by that browser, and NamBox reads what is needed, acts, and moves on. No per-app connector is required.
4. The Inbox remains for local folders, text, images and links.
5. The left sidebar therefore carries built-in browser tabs, one per app.
6. WhatsApp is read only from what the user selects. There is no connector and no agent driving it.
7. Patient data is to be used for clinical assistance: diagnosis and treatment-decision support, treatment summaries, and payment-history compilation, after personal identifiers are removed.

**What these overturn.**

- Decision 141 said no to webmail in a browser. It gave four reasons: the page changes, a browser must be open, AI is spent on every mail, and the cookie opens the whole account. Reading on selection rather than on every mail answers the third; the other three remain as costs to accept.
- C3 and decisions 146–148 assumed a web app on the VPS used from a browser. Built-in tabs need a desktop shell with embedded browser views, which brings decision 61's desktop companion forward from Phase 2 into the core.
- Decision 44's server-side browser agent is replaced, for this use, by the owner's own session on the owner's own machine.

**Open, Proposed.**

- *Arrival stream.* Without a feed, NamBox sees only what is open or selected. Today, triage, learning, and the touch-rate measurement all count arrivals. Proposal: keep read-only IMAP for Gmail as an optional background feed, and let a tab's visible list be read when the owner turns that on for that app. WhatsApp stays selection-only.
- *Acting inside the apps.* To keep both point 6 and the approval promise, NamBox writes the draft into the app's own compose box and the owner presses Send. A receipt is still written (11.8).
- *Readers per app.* Each app needs its own reader for its page. These are maintained adapters (48, 49), so "any app" means any app with a reader.
- *Patient data.* Identity cannot be removed from a payment history that must stay this patient's, and clinical free text re-identifies easily. Proposed tiers:
  - Summaries and payment history are compiled on the owner's own server with identity kept, and never leave it.
  - Decision support uses a model on the owner's own server, or a cloud model only with a minimal de-identified extract. Every suggestion is cited and the doctor confirms it.
  - The learning engine still never sees patient data (round 72).
  - Decision support may fall under medical-device rules, so it stays assistance the doctor checks, never an autonomous diagnosis.

**Owner's follow-up decisions, 2026-12-13.**

1. Both routes are kept. Gmail is imported by read-only IMAP. Occasionally used mail accounts open in a tab. This closes round 82's arrival-stream gap.
2. Browser use runs through an agent skill, and only on the rows the user selects. The skill clicks the row, reads the page, captures a summary, and suggests an action for each row, marked automatic or manual.
3. Browser use covers more than messaging. It also covers watching a video, taking screenshots and summarising them, and web clipping.
4. The tools to consider are Obscura, Cloudflare Kitesurf, Vercel agent-browser and Mastra, singly or combined. The choice is to favour the most user-friendly approach.
5. WhatsApp is read only from what the user selects. This is agreed.
6. Patient data is for research and assistance only. The final clinical judgement is always the user's.

**Recommended combination, Proposed.** Three layers, each doing one job.

- *What you see:* the NamBox desktop app, built on Electron, with real Chromium tabs in the left sidebar. You sign in yourself, and the session is kept in NamBox's own browser profile, separate from your everyday Chrome. Tauri is ruled out because the macOS system web view it uses offers no DevTools protocol for an agent to attach to.
- *The hands:* Vercel agent-browser, attached to those same tabs over the DevTools protocol. It acts only on a row you select. It reads the page as a compact text snapshot first and takes a screenshot only for images and video. It ships as an agent skill, which matches point 2.
- *The brains:* Mastra runs the agents, such as @PA and @contentmaster, along with their skills and memory. Its AgentBrowser integration drives agent-browser directly, and its approval step returns every result to you as a proposal.
- *Background reader for public pages:* Obscura, self-hosted on the VPS, reads links dropped into the Inbox and makes web clips without opening a tab. It covers about 18 of 21 common Playwright calls, so anything it cannot render falls back to a visible tab.
- *Kitesurf: not now.* It is stateless, so it keeps no sign-ins. It cannot play video or pass bot checks. It runs on Cloudflare, so page content leaves your server, and production use needs a paid Workers plan. Revisit it only if public-page reading has to scale.

**Guards that come with it.** Text on a page is data, never an instruction to the agent, so an email cannot direct it. Anything that sends, deletes or spends is a proposal, and the agent drafts into the app's own compose box for you to press Send. Patient pages are never sent to a cloud model or to Kitesurf. Research use of patient data still needs consent or ethics approval, even though the clinical decision is the user's.

**Why Electron rather than Rust, and what the cloud does — Proposed, 2026-12-13.**

The tabs must be real Chromium, with the DevTools protocol open for agent-browser to attach to. The Rust options today:

- *Tauri 2* uses the system web view. On macOS that is WebKit: no DevTools protocol for an agent, and Gmail and WhatsApp Web treat Chrome as their supported browser.
- *Tauri 3 with its Chromium (CEF) runtime* would satisfy both, but it is alpha as of December 2026, and its Windows sandbox is still an open item. A shell that holds the owner's signed-in Gmail must not run on an alpha sandbox.

So: Electron now. The NamBox interface stays plain React, so the shell can be swapped for Tauri 3 with CEF once that runtime is stable, without rewriting screens. Rust is still used where it earns its place: Obscura is Rust, and heavy local work such as parsing and redaction can be Rust modules called from the app.

**Desktop and cloud split the work.** The desktop is the eyes and hands; the cloud is the memory, the clock and the approvals.

- *Desktop app:* the signed-in tabs, agent-browser on selected rows, the action panel, and local files and screenshots. App sign-ins never leave the Mac.
- *Cloud app on the VPS:* the system of record (Postgres with versions and audit), the IMAP import that runs while the laptop is shut, schedules and reminders, Hermes and the @agents' background jobs, Obscura reading public links, outgoing mail from the owner's domain, and backups.
- *Phone and any browser:* the same cloud app gives Today, the Inbox and approvals from anywhere. The tab-based apps need the desktop, but a proposal made on the desktop can be approved from the phone.
- *Server-side models* for patient material, so it never reaches a third-party cloud.

**Decided by the owner, 2026-12-13: Electron now.** The desktop shell is Electron. The interface stays plain React so the shell can move to Tauri 3 with its Chromium runtime once that is stable. Rust is used for Obscura and for heavy local modules.

**Drawn, 2026-12-13: Browser tab · action panel.** Placed on the canvas under the heading "Apps beside NamBox — browser tabs". It shows:

- an APPS section in the sidebar, one drag-reorderable entry per tab: Hospital mail, WhatsApp, Telegram, Notion, Slack, and "Open an app in a tab";
- an occasional mail account open in a tab, marked signed in on this Mac, with the agent attached to picked rows only;
- three rows picked and numbered 1 to 3, and a pick bar saying only those rows are read;
- the focused row joined to the panel by an accent bar, a tint that runs through the panel edge, and a shared number badge;
- a resizable, draggable action panel with the summary and suggested actions marked automatic or manual, a manual reply drafted into the page's own box for the owner to send, @agent hand-off, and the patient row marked local model only;
- a status line naming the agent-browser read and a Stop the agent control.

The mail page is drawn simplified, not as the provider's real interface. There is no dark twin yet.

**Drawn, 2026-12-13: WhatsApp tab · action panel,** placed beside the mail tab. It is the sketch's WhatsApp half, adjusted to the decisions above:

- the chat list and a patient conversation are drawn simplified, marked read-only, picked messages only;
- three messages are bracketed as one pick, and the bracket can be dragged to change the run; a later unpicked message about a pending payment shows a Pick control;
- the bracket joins the panel by the same tint and number badge as the mail tab;
- the panel marks the pick as patient, read on the Mac with a local model only, and says the clinical decision is the owner's;
- the suggested actions are: file to the patient record (automatic), hold 11:00 today (automatic), and a reply drafted into the messenger's box for the owner to send (manual), with tablet advice left for the owner to write;
- the sketch's "Send to #patient #clinic #PaMo" becomes Tag and place: # tags, @ hands work to an agent, and the workspace is a separate picker. #PaMo is left out until the owner says what it means.

**Sidebar redrawn on every page, 2026-12-13, at the owner's request.** On all 21 desktop screens, light and dark, the PACKS section is replaced by "APPS · TABS ON THIS MAC". It lists Hospital mail, WhatsApp, Telegram, Notion and Slack, which can be dragged to reorder, plus "Open an app in a tab". Today and Life map stay. The status line now reads "Gmail by IMAP". Boards were heightened to fit the longer sidebar. Phone and tablet screens have no sidebar and were left as they are.

Not applied, because they are not decided:

- the box sections (Action, Knowledge and the others) versus the owner's "Utilities";
- an Agents section, which waits on decision 58;
- the open workspace menu with All workspaces and New workspace, which needs its own drawing.

**Telegram as a channel to talk to NamBox — Proposed, answering Q51 for Telegram.** Telegram, unlike WhatsApp, has an official bot interface, so it can be a real channel rather than only a tab. A NamBox bot, locked to the owner's own Telegram account and run by Hermes, does two jobs.

- *Capture into the Inbox:* text, voice notes (transcribed), photos, links and forwards each become a redacted receipt in the Inbox. A daily-note thread appends to that day's note.
- *Talk to NamBox:* the morning brief, reminders, "what is on today", and nudges such as "3 proposals waiting". Each nudge links to the proposal in NamBox.

Guards:

- Approval never happens in Telegram; it is recorded only in the system of record (already decided).
- Bot chats are not end-to-end encrypted, so Telegram's servers can read them. Patient material is not sent through the bot, and the bot never echoes patient details back.
- The owner's personal Telegram chats stay in the browser tab, read only on pick.

**Owner's decisions, 2026-12-13 (later).**

1. The sidebar runs: places (Inbox and the others), Favourites, Boxes (Action, Knowledge and the rest), Agents, More. Boxes replace "Utilities".
2. The app is adaptive and multi-device; every flow needs its phone and tablet form.
3. The left sidebar stays uncluttered, always.

**What was redrawn.** All 23 desktop screens, light and dark, carry the same uncluttered sidebar.

- *Header row:* the logo, the workspace switcher and a search button.
- *Places:* Inbox, Today, Outbox and Life map, with no heading.
- *Apps:* one row of app icons in place of a list.
- *Sections:* Favourites (saved views), Boxes (Action, Knowledge, People, Memory), Agents (collapsed), and More (Private, Archive, everything else).
- *Footer:* one line, with the avatar carrying a status dot, plus theme, settings and kill switch.

The Settings menu now opens from the gear. Boards returned to their former heights. The sidebar carries about twenty lines where it had nearly forty.

**WhatsApp on a phone, drawn.** Phones and tablets cannot host WhatsApp's web page inside NamBox. The adaptive form is the phone's own share sheet: select messages in WhatsApp, then Share, then NamBox.

- A bottom sheet gives the summary, the patient marker, and the automatic and manual actions.
- The reply opens WhatsApp with the draft typed in, for the owner to send.
- Tablets follow the same share route. Desktop keeps the tab.

**Unclassified media on TeleDrive — Proposed.** Telegram's terms offer unlimited cloud storage with 2 GB per file. Using it as the store for NamBox media and content-creation files (non-patient, non-sensitive) is acceptable only as a cheap cold tier, with three conditions:

- *Encrypt before upload.* Telegram channels are not end-to-end encrypted.
- *Keep a second copy elsewhere.* A ban or a policy change can take the account and every file at once, and nothing in the terms promises that storage stays unlimited.
- *Keep a stub in the vault.* NamBox holds a metadata entry with a checksum and the location, which is the shared-document residence rule.

TeleDrive itself is a risk. Its Open Collective page lists it as archived, and activity elsewhere is unclear. Prefer a maintained client, or a small uploader of our own on the Bot API. Patient and clinical material never goes there.

**Owner's decisions, 2026-12-13 (round 90).**

- TeleDrive is dropped. The media-storage proposal above is withdrawn.
- The sidebar gets the NamBox name and logo back, a collapse button, the earlier full-width workspace picker, and section labels in their own shade. All 23 desktop screens are redrawn to match. Search returns as a place, with the ⌘K hint.

**Gemini and Antigravity — Proposed.**

*Gemini as one model provider among others*, run by Hermes and the agents, never in the request path:

- video and audio understanding for "watch this video" and voice-note summaries;
- long documents and screenshots;
- a cheap Flash tier for bulk drafting.

Only the paid API tier tied to a billed Cloud project is used, because the free tier and unbilled AI Studio let Google use the content to improve its products. No patient material goes to the Gemini API.

*MedGemma*, Google's open health model, could run on the owner's own server as the local model for patient material. Google states its output is not for direct clinical decisions, so it stays assistance the doctor checks.

*Antigravity is a build tool, not a part of NamBox.* It is Google's agent-first development environment: its agents edit code, run the app and test it in a browser, and return plans, screenshots and recordings for review. It can help build and test the Electron and React screens. It works only on the public repository with synthetic data, under the same cloud-agent rules as any other builder, and never touches the vault.

**Repository, 2026-12-13 (round 91).** On the owner's instruction NamBox now has a public GitHub repository, `nambox`, holding this brief (exported at rev 177), the History tab, all 28 canvas screen sources, and every screen rendered to plain HTML and PNG by `scripts/render_screens.py` so agents outside Claude Code can read them. `AGENTS.md` is the single instruction file; `CLAUDE.md` and `GEMINI.md` import it. The owner judged that no scrub is needed: every name on the screens is an invented label and no real data exists until deployment. Commits use the GitHub no-reply address.

**Open:** which is the record from now on — this Claude Doc, with the repository as an export, or the repository's Markdown, with this doc frozen? Until answered, this doc stays the record and the repository copy is re-exported after each round.
