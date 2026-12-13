# NamBox — product notes and decisions

Working draft · Dec 3, 2026 · @Neshlin Medtech

**Frozen on 2026-12-05 after round 43.** This tab is the record of rounds 1–43 and is no longer updated. Decisions, statuses, conflicts, open questions and the grill queue now live in Brief.

## How to use this doc

This records everything discussed on 2026-12-03 about rebuilding OneOS as a new product. It is input for detailed planning, not an approved design.

- **Decided** = the owner said so in the conversation.
- **Proposed** = Claude's recommendation, not yet confirmed by the owner.
- **Open** = needs an owner answer before it can be built.
- **Grill rule:** after each brainstorming round, Claude challenges the owner on the Open questions and on the Proposed items, to avoid "we should have thought of this earlier".
- "NamBox" is a working name only (see Decisions).

**Updates log**

| Date | Round | What changed |
| --- | --- | --- |
| 2026-12-05 | 43 | Owner locked decisions 138 (18 AI guards) and 139 (industry security baseline) |
| 2026-12-05 | 42 | Industry-standard security baseline, year one and before SaaS; decision 139 |
| 2026-12-05 | 41 | Eight more AI guards from the OneOS review folded into decision 138 |
| 2026-12-05 | 40 | Guards against a rogue or haywire AI; decision 138 |
| 2026-12-05 | 39 | Quick start with Email and Creator studio; database versions instead of Git; 5–6 week estimate; decision 137 |
| 2026-12-04 | 38 | Safe snippet vault: Raycast Snippets plus a password manager now, companion vault later; decision 136 |
| 2026-12-04 | 37 | Owner locked Presidio as the main redaction tool (decision 135, Decided) |
| 2026-12-04 | 37 | Two TypeScript redaction libraries reviewed: pattern-only, no names; proposed as a second check behind Presidio |
| 2026-12-04 | 36 | Email jobs without AI; OpenRouter zero retention reassessed (decision 132 revised); how hiding personal details works; decisions 133–134 |
| 2026-12-04 | 35 | Privacy of mail and letters with AI providers: Google options compared, OpenRouter limits, five-layer plan; decision 132 |
| 2026-12-04 | 34 | Browser use, tool calls, computer use: where each was planned; owner kept all three (decision 131, Decided) |
| 2026-12-04 | 33 | Switch or extend: OneOS measured; fit table; verdict to switch piece by piece if SaaS is real, with four guardrails; decision 130; open question 80 |
| 2026-12-04 | 32 | What email cleanup is; rough timeline: bridge in 1–2 weeks, NamBox email cleanup in about 2–3 months of building |
| 2026-12-04 | 31 | OneOS's Hermes rules reviewed and kept; round 28 step C corrected (no approvals in Telegram); three options for cleanup approvals; decision 129; open question 79 |
| 2026-12-04 | 30 | Owner: Mastra looks good; test it against OpenWorker before choosing the agent engine (decision 126, Decided) |
| 2026-12-04 | 30 | Hermes, Nous Portal and OpenWorker compared; Hermes on the VPS is the one assistant; bridge setup rules; decisions 127–128 |
| 2026-12-04 | 29 | OpenWorker Harness SDK reviewed: what it gives, its approval model, limits; proposed test against Mastra; decision 126 |
| 2026-12-03 | 28 | Email bridge through Hermes in three steps; what NamBox gains from it; decisions 124–125; open question 78 |
| 2026-12-03 | 27 | Owner's first five priorities as the first slices; two-track plan; Letters with memory; content pipeline SOP; website management; Finance and Wealth packs; decisions 118–123; open questions 76–77 |
| 2026-12-03 | 26 | Dev kit for the marketplace; remote GitHub development; CodeRabbit review layer; GitHub vs Linear vs Hermes; no-babysitting rules; goal-based development; missing items; decisions 111–117; open questions 73–75; proposed answers to Q70 and Q72 |
| 2026-12-03 | 25 | How we build with a team of agents: AI engineering rules, agent roles, skills, card-to-production pipeline, Project Sync as a process; decisions 106–110; open questions 70–72 |
| 2026-12-03 | 24 | Owner: Agent tool and eVesh become Finance and Wealth packs (decision 99, Decided; Q69 part answered); Markdown notes; hospital and other MIS; Course, Business and Manufacturer packs; Model workshop; knowledge packs; decisions 100–105 |
| 2026-12-03 | 23 | What NamBox is; the Agent finance tool and eVesh Wealth checked; Postgres from day one (decision 85 corrected); search by meaning; graduation loop; view action bar with share with AI; decisions 95–99; open question 69 |
| 2026-12-03 | 22 | Next step adds Edit and Delete; Project and People separate; Remind me, Expires on, automatic Overdue and Expired badges; decisions 92–94, accepted by the owner (Decided) |
| 2026-12-03 | 21 | Owner: status and stage separate, plain words, add fields as needed (decisions 89–91, Decided); plain-name table |
| 2026-12-03 | 21 | Owner added five facets (action, priority, source, stage, context); schema in three layers, status and stage merged into state; decision 88 |
| 2026-12-03 | 20 | Owner chose the hybrid (decision 79, Decided); faceted classification for our case: field types, governed tags, JSON storage, search, UI, sync; decisions 83–87; open question 68 |
| 2026-12-03 | 19 | Tags fully vs tags plus few folders: pros and cons, popular systems, 13 lateral ideas; decisions 79–82; tag-leak risk |
| 2026-12-03 | 18 | Feature analysis: tags instead of entity folders, from the owner's hybrid prompt and ICOR's video; decisions 76–78; open questions 66–67 |
| 2026-12-03 | 17 | Inbox cleanup and PDF autopilot as the Personal pack's first feature, carried over from OneOS Phase 3; decision 75; open question 65 |
| 2026-12-03 | 16 | Owner: always-on machine is the VPS (decision 74, Decided); year-one setup notes; open question 64 |
| 2026-12-03 | 16 | Owner answered Q63: mostly me first, personal mode first (decision 73, Decided) |
| 2026-12-03 | 16 | Desktop first or SaaS: same code in two modes (Personal on one Mac, Server for SaaS); decision 72; open question 63 |
| 2026-12-03 | 15 | Review of an outside stack proposal (Expo, Supabase, Zoho, OpenRouter): adopt/change table; adjusted stack; decisions 67–71; open questions 60–62; lock-in risk |
| 2026-12-03 | 14 | Software developer pack: inbox to feature cards, coding agents as adapters, ai-memory, Vibe Kanban; ideas list; decisions 64–66; open questions 57–59; coding-agent risk |
| 2026-12-03 | 13 | Desktop companion app: owner marked it important; Tauri desktop app plus PWA for phone; safety rules; Phase 2; decisions 61–63; open questions 54–56; companion risk |
| 2026-12-03 | 12 | Agents you delegate to: agents as workspace members, job descriptions, where Hermes / OpenClaw-style bots / agentes.chat fit; decisions 58–60; open questions 51–53; agent-rights risk |
| 2026-12-03 | 11 | Owner answered Q48: Gantt timeline at launch (decision 57, Decided) |
| 2026-12-03 | 11 | Views: view engine over one set of records, pack screens, record pages; decisions 54–56; open questions 48–50; blank-tool risk |
| 2026-12-03 | 10 | Packs: one platform with switchable profession packs (incl. Student, Researcher); pack contract; decisions 51–53; open questions 45–47; pack-sprawl risk |
| 2026-12-03 | 9 | Connectors for sites with no API: adapter + own MCP server; repo survey with licences; record-once-replay; decisions 48–50; open questions 42–44; learned-connector risk |
| 2026-12-03 | 8 | Research and real citations: shared module, code checks on every citation; decisions 45–47; open questions 39–41; mis-citation risk |
| 2026-12-03 | 7 | Outside tools (ElevenLabs, Higgsfield): connection ladder, creator media pipeline, browser agent rules; decisions 42–44; open questions 36–38; outside-tool risk |
| 2026-12-03 | 6 | Lawyer use case; decisions 39–41; open questions 33–35; citation and deadline risk |
| 2026-12-03 | 5 | Government officer use case; decisions 36–38; open questions 30–32; government data and citation risk |
| 2026-12-03 | 4 | Social media creator use case; decisions 33–35; open questions 27–29; platform API risk |
| 2026-12-03 | 3 | Software-sales use case with drip and voice agents; market check; decisions 30–32; open questions 24–26; telemarketing risk |
| 2026-12-03 | 2 | Answers to channel questions 1–4; customer and patient interface; tile manufacturer use case; compliance phasing; decisions 24–29; open questions 20–23 |
| 2026-12-03 | 1 | Doc created from the first discussion |

## Vision and why

One robust system for everything the owner deals with day to day: one inbox for everything that comes in, one outbox for everything that goes out, and a second brain in between.

- **Inbox:** what we listen to every day: email, WhatsApp, SMS, things read on the web. Each item is processed and acted on, with categories, tags and labels.
- **Outbox:** what we create (text, image, audio, video): replies, prescriptions, social posts. It either sends (email, SMS, Telegram, social) or files into the knowledge base and memory.
- **Replaces:** Notion (tables, docs, knowledge base), GoHighLevel (CRM, conversations, automations, client sub-accounts) and the social posting that Zernio provides.
- **Shape:** a general multi-tenant, multi-user SaaS, deployed on a private server, HIPAA-ready and DPDP-ready.
- **Principle:** traditional code and machine learning do most of the work; LLMs are used sparingly for decisions; nothing consequential happens without human approval.
- **First user:** the owner, with three inboxes (personal, company, job). Clinical work is the first business use case once its volume grows.

## Decisions so far

34 items are decided by the owner, 103 are proposals awaiting confirmation, and 2 are open. Change a status with its dropdown.

| # | Decision | Status | Note |
| --- | --- | --- | --- |
| 1 | Rebuild from scratch on a new stack instead of extending current OneOS | Decided | Current OneOS keeps running until the new one replaces it |
| 2 | General multi-tenant, multi-user SaaS on a private server | Decided |  |
| 3 | Everything in related tables (Notion and GoHighLevel style), including PII, PHI and transactions | Decided |  |
| 4 | One inbox and one outbox, with categories, tags and labels | Decided |  |
| 5 | Traditional code and machine learning first; LLMs sparingly, for decisions only | Decided |  |
| 6 | Use a long-term memory layer | Decided | Hindsight proposed |
| 7 | Agents work in tandem, with tool calling and external connectors | Decided |  |
| 8 | Reuse open-source projects | Decided | Mind AGPL licences |
| 9 | No paid Zernio; use a free alternative for social posting | Decided | Postiz proposed |
| 10 | Clinical work is the first business use case | Decided |  |
| 11 | Rename away from OneOS | Decided | Name itself is open |
| 12 | Modular and plug-and-play: swap a module or API without rework | Decided |  |
| 13 | Workspaces: personal, professional, company, client | Decided |  |
| 14 | GoHighLevel-style agency with client sub-accounts | Decided |  |
| 15 | The app only proposes; the doctor reads, edits and signs every clinical output | Decided |  |
| 16 | Start with one person (the owner's three inboxes) on a clinical-grade core | Proposed | Owner leaned this way; not confirmed |
| 17 | TypeScript + Postgres, with Python only for machine learning; not Rust | Proposed |  |
| 18 | Modular monolith with adapters, not microservices | Proposed |  |
| 19 | HIPAA and India DPDP as per-tenant compliance profiles on one core | Proposed |  |
| 20 | MedGemma for drafting only; regulator-cleared models for detection | Proposed |  |
| 21 | Build with coding agents on GitHub, tracked on a kanban board with a Gantt view | Proposed | Owner's direction; method to plan |
| 22 | Product name | Open | NamBox proposed; availability not checked |
| 23 | Whether the job inbox is allowed under the employer's IT policy | Open | Owner to check |
| 24 | Personal WhatsApp and iPhone SMS come in by copy-paste or share into a capture box, plus import of WhatsApp's own chat export | Decided | Not browser automation of WhatsApp Web: against WhatsApp's terms, risks a ban |
| 25 | Email is read by IMAP (app passwords) or a forwarding rule to our address, and sent by SMTP from our own domain | Proposed | SMTP alone only sends; avoids Google's paid security review |
| 26 | Web capture through a small browser extension | Decided |  |
| 27 | Customers and patients talk over messaging; secure one-time links handle consent, uploads and signatures | Proposed |  |
| 28 | A compliance-ready core now; heavy compliance modules plug in later | Proposed | Owner's idea; Claude agrees only if the core stays |
| 29 | Industries are set up with templates (snapshots) plus a few industry workers; tile retail is the first non-clinical test case | Proposed |  |
| 30 | Software-sales template: capture, score, drip, offer, call, close, after-sales | Proposed | Dogfood: sell the product with the product |
| 31 | Discounts and prices come only from a fixed pricing-rules engine; the LLM never invents a price | Proposed | Approval above a set discount |
| 32 | Voice agents as a plug-in module (open-source real-time voice + SIP telephony), consent-gated | Proposed | US TCPA and India TRAI rules apply |
| 33 | Creator template: ideas and dropped media become drafted, scheduled posts; DMs, comments, fan email and brand deals share the inbox | Proposed | Reuses the folder-drop adapter and Board calendar views |
| 34 | A post linked to a brand deal cannot be approved without the paid-partnership label and ad disclosure | Proposed | ASCI (India), FTC (US) |
| 35 | Newsletters through self-hosted Listmonk and an email provider, not Mailchimp | Proposed | Listmonk is AGPL: run unmodified as a separate service |
| 36 | Government office template: scanned letters and RTIs become registered, deadline-tracked items with cited draft replies on the office letterhead | Proposed | Officer signs every reply |
| 37 | Every cited law is checked against the knowledge base: it exists, the words match, and it was in force on the letter's date; otherwise the draft says nothing was found | Proposed | Applies to clinical guidelines too |
| 38 | Government tenants: Indian hosting, self-hosted models only, no foreign AI APIs, on-premise option | Proposed | Finance Ministry advisory, Jan 2025 |
| 39 | Law practice template: the matter is the record linking client, opposite party, court, case number, hearings, documents, time and invoices | Proposed | Reuses citation check (37) |
| 40 | Hearing-driven deadlines: limitation and filing rules are fixed code; prep, briefing and document tasks are back-calculated from each hearing date | Proposed | Same engine as RTI deadlines |
| 41 | Conflict check before a matter opens; per-matter access walls; marketing features off for Indian advocate tenants | Proposed | Bar Council rules |
| 42 | Outside tools are orchestrated, not rebuilt; connect by official API first, then MCP, then an aggregator, and a browser agent only when nothing else exists | Proposed | ElevenLabs, Higgsfield have APIs |
| 43 | Media pipeline is a durable workflow with two approval gates (script, final media), a cost estimate before each paid step and a budget cap per tenant | Proposed | Ends in Postiz scheduling |
| 44 | Browser agent runs in an isolated per-tenant browser on our server; user signs in; screenshots logged; never sees PHI or privileged files | Proposed | Hermes browser for owner only |
| 45 | One research module for all templates: the AI cites only passages in our source store, each with page and section locators; outside finds are fetched into the store first | Proposed | Extends decision 37 |
| 46 | Every citation is checked in code: passage exists, quote matches exactly, support-check passes, source verified in a registry, retracted or repealed flagged; failing sentences removed; abstain when nothing is found | Proposed | RAG alone still mis-cites |
| 47 | Citation accuracy is measured on a test set per field and gates every release | Proposed | Threshold is Q41 |
| 48 | Every outside tool is one adapter with a typed contract and tests; agents reach adapters through our own MCP server; CLI for developers and admins only | Proposed | No hand-built MCP per tool |
| 49 | Sites with no API: record once, replay without AI; AI only proposes repairs, a person approves; generated adapters reviewed and tested; tenant opts in after checking site terms | Proposed | Unbrowse / workflow-use pattern |
| 50 | Prefer MIT/Apache parts (Browser Use, Stagehand, Playwright MCP, Steel, Unbrowse); AGPL parts (Skyvern, workflow-use, Integuru) only after the licence decision | Proposed | Depends on Q42 |
| 51 | One platform, one codebase, one login: each profession is a pack switched on per workspace; editions are marketing only | Proposed | Continues OneOS flags |
| 52 | Pack contract: a manifest of data types, screens, workflows, rules, templates, adapters, AI skills, roles, compliance profile and dependencies; core never depends on a pack; turning off hides it and keeps data | Proposed | Contract tests per pack |
| 53 | Packs that need stricter hosting (Clinic, Gov office) run on a dedicated or India-hosted deployment of the same code | Proposed | Links decisions 38 and HIPAA profile |
| 54 | Views over one set of records: table, board, calendar, timeline (Gantt), list, gallery, chart, page; saved views with filter, sort and group, personal or shared; views never copy data and obey permissions | Proposed | Notion / Airtable model |
| 55 | Packs ship ready-made views plus a few purpose-built screens for their core job (patient chart, prescription writer, image viewer, matter page, letter drafting, approval inbox) | Proposed | Avoids the blank-tool feeling |
| 56 | Every record opens as a page: fields, rich-text body, related records, activity timeline with receipts; Home is a Today view | Proposed | Uses BlockNote/Tiptap editor |
| 57 | Launch views: table, board, calendar, page and timeline (Gantt) with start/end dates and task dependencies; gallery and charts later | Decided | Owner, 2026-12-03 (Q48); Gantt library licence to check |
| 58 | Agents are workspace members: assign any task or record to an agent like a colleague; it shows on the board, reports on the record timeline, and proposes results through the outbox | Proposed | OpenClaw-style delegation, inside the product |
| 59 | Each agent has a job description: skills, allowed tools, data scope, schedule, monthly budget, approval level; kill switch; runs in the product's job engine | Proposed | Mastra plus Temporal |
| 60 | Outside assistants (Hermes, OpenClaw-style bots, agentes.chat, Claude) connect through our MCP server with a scoped token per user; never more rights than that user; never approval authority | Proposed | Same rule as today's Hermes |
| 61 | Desktop companion app (Tauri, Mac first, then Windows) to open apps and files, organise folders, watch intake folders, capture, and run desktop computer use; a client of the same platform, planned for Phase 2 | Proposed | Owner: important use case |
| 62 | Companion safety: paired per device with a revocable token; outbound connection only; each action approved or covered by a rule set in advance; chosen folders only; audited; kill switch | Proposed | Same approval model as agents |
| 63 | Phone: a PWA for capture, approve, today, calendar and notifications; a native app only if the share menu or offline use requires it | Proposed | PWA cannot open desktop apps |
| 64 | Developer pack: inbox items become feature cards; an approved task contract (spec) is required before any agent starts; cards move automatically from agent and GitHub events; a person merges and approves deploys | Proposed | We build NamBox with it |
| 65 | Coding agents (Claude Code, Codex, OpenCode, Cursor, Grok) are adapters; each card runs in its own branch, worktree and container, locally via the companion or Hermes, or on cloud runners | Proposed | Study Vibe Kanban, Hermes Kanban |
| 66 | ai-memory is the shared memory for coding agents; Hindsight stays the business memory; the card ID links them | Proposed | MIT, git-backed markdown |
| 67 | Adopt from the outside proposal: TypeScript monorepo, Zod at trust boundaries, generated DB types, Vitest, Playwright, GitHub Actions, Sentry and PostHog without PHI | Proposed | Round 15 review |
| 68 | Portable backend: plain Postgres with RLS + our TypeScript API + Temporal workers, runnable on our VPS; Supabase optional, never a hard dependency; no Edge Functions for long jobs | Proposed | PHI, government, 400 s cap |
| 69 | Own AI gateway with a usage ledger, quota reservation, spend caps and cost per customer; OpenRouter is one provider for non-sensitive tenants; PHI and government only to self-hosted models or providers with a direct BAA | Proposed | No OpenRouter BAA found |
| 70 | Billing: Zoho Payments and Billing (India first) plus RevenueCat for app-store purchases, feeding one entitlement table that also switches packs; Stripe only if invited | Proposed | Stripe India invitation-only |
| 71 | Clients: React web app for the desktop-heavy screens; phone PWA first, Expo app later sharing types, Zod and API client; Tauri desktop companion | Proposed | Refines 61 and 63 |
| 72 | Same code, two modes: Personal (everything inside the desktop app on one Mac) and Server (VPS / SaaS); same Postgres, tenant IDs and permissions from day one, so moving to SaaS is export and import, not a rewrite | Proposed | Round 16; personal mode needs an always-on machine for inbox and agents |
| 73 | Year one is mostly the owner: personal mode on the owner's Mac comes first; server mode (SaaS) stays built in and launches after | Decided | Owner, 2026-12-03 (Q63) |
| 74 | The always-on machine is the owner's VPS (existing or new): inbox, agents, schedules, database, backups; the Mac runs the desktop app and companion | Decided | Owner, 2026-12-03; size and location in Q64 |
| 75 | First feature of the Personal pack: inbox cleanup and PDF autopilot, carrying over OneOS Phase 3 logic; IMAP or forwarding (not Gmail restricted API); PDF passwords in an encrypted store on the VPS; AI suggests, never deletes; extension for capture only | Proposed | Already built on synthetic data in OneOS |
| 76 | Typed tags from a registry replace module folders; entity becomes a property or relation; status replaces active/archive folders; stable IDs for notes and blocks | Proposed | Round 18; conventions change |
| 77 | Markdown files stay the source of truth with a rebuildable database index; folders kept only for sensitive data and raw attachments | Proposed | Keeps git audit, Obsidian access |
| 78 | Navigation by life map, typed-tag lists and saved views; daily note and menu bar quick capture as the default way in; weekly planner on top of reminders and calendar | Proposed | ICOR for Life ideas |
| 79 | Folders for protection and storage, tags for meaning: notes stored by date with ID filenames and never moved; a protected, encrypted area for sensitive data; attachments stored by SHA-256 fingerprint | Decided | Answers Q66 if accepted |
| 80 | Faceted tags: each tag belongs to a registry facet (entity, type, status, project, person, place, sensitivity, topic); free tags only in the topic facet | Proposed | Prevents tag sprawl |
| 81 | Tags suggested by rules, a classifier and a PII detector, approved in triage; sensitivity can be raised automatically, lowered only by a person | Proposed | Extends today's classification proposals |
| 82 | Saved views stored as small files in the vault; optional read-only folder export for Finder and Obsidian; entity works as a lens, with one encryption key per entity | Proposed | Lateral ideas |
| 83 | Field types from the registry: single-select, multi-select, relation with rollups, date and range, person, plus text, number, money, URL, file, formula; each typed tag declares its fields | Proposed | Round 20 |
| 84 | Taxonomy from registries plus free topic tags; a free tag used often is proposed for promotion into the registry through the outbox | Proposed | Builds on products.yaml, members.yaml |
| 85 | Fields stored as front-matter (truth) and mirrored into an indexed JSON column (Postgres JSONB from day one in NamBox; SQLite only in today's OneOS, see decision 95); hot fields as generated columns; no EAV tables | Proposed | Matches decision 77 |
| 86 | Faceted search starts with SQL full-text and facet counts; Meilisearch only if needed; no Algolia; no Typesense inside the product (GPL) | Proposed | One user first |
| 87 | UI: server-rendered facet filters in today's OneOS; TanStack Table and React Query Builder in NamBox; AG Grid Community only; no CRDT or sync engine until live multi-user editing, and then for drafts only | Proposed | Approvals sign exact bytes |
| 88 | Thirteen facets in three layers: automatic (entity, type, created date, source, sensitivity), per type (state, priority, action, dates, person, project), optional (topic, context); status and stage stay separate (owner, decision 89); priority defaults to none | Proposed | Owner added five facets (Q68) |
| 89 | Status (Progress) and Stage stay separate fields | Decided | Owner, 2026-12-03; replaces the merge in 88 |
| 90 | Plain words everywhere the user looks: Belongs to, Kind, Progress, Stage, Importance, Next step, Came from, Where or when, Privacy, Topics, Project, People, Dates | Decided | Owner, 2026-12-03; labels proposed |
| 91 | Users can add fields and choices as needed; near-duplicate warning; each field keeps a hidden fixed key so renames never break anything | Decided | Owner, 2026-12-03 |
| 92 | Next step choices add Edit and Delete; Delete only marks the item, then confirm and Trash with recovery | Decided | Owner asked, round 22 |
| 93 | Project and People are separate fields, each a link to its own page | Decided | Owner asked, round 22 |
| 94 | Dates add Remind me and Expires on; Overdue and Expired are worked out automatically and shown as badges, never typed | Decided | Owner asked, round 22 |
| 95 | NamBox uses Postgres from day one, also in personal mode; SQLite only as the desktop app's offline cache | Proposed | Corrects "SQLite now, Postgres later" (that was today's OneOS): meaning search, row-level security, many writers, no later move |
| 96 | Search is keyword plus meaning (pgvector, own-server models), merged and reranked; privacy filters apply before ranking | Proposed | Sensitive items never leave our server; same index for citations and agent memory |
| 97 | Graduation: AI decisions logged with your verdict, then a small model, then a plain rule; each step shadow-tested and owner-approved; drops back on accuracy loss | Proposed | AI share tracked per task; outward actions still need approval |
| 98 | Every table and view has one action bar: sort, filter, group, copy, export, share with a person, share with AI | Proposed | Share with AI = a key limited to that view's rows and fields, sensitive fields hidden, expiring, every read logged; builds on 59–60 |
| 99 | The Agent finance tool and eVesh Wealth become packs or connected apps, not rebuilt from scratch | Decided | Parsers become Finance pack adapters; eVesh as Wealth pack or linked app; open question 69 |
| 100 | Notes and articles are saved as Markdown with a field header; the editor looks like Notion; HTML only for output | Proposed | One article gives several channel versions, each approved through the outbox |
| 101 | Hospital HMIS and other MIS are packs; order: clinic pack, then a hospital layer that connects to an existing HMIS, then full HMIS only on proven demand | Proposed | Needs ABDM M1–M3, FHIR R4, NABH reports; college, government and trust MIS follow the same pattern |
| 102 | Course pack: lessons as notes, checked sources, AI-drafted quizzes you approve, media from the creator pipeline; own student page or SCORM/xAPI export | Proposed | Fits CME courses |
| 103 | Business pack (customers, quotes, GST invoices, payments, follow-ups) and a wider Manufacturer pack (stock, batches, BOM, purchase and production orders, QR scanning) | Proposed | Stock as an add-only movement log; ERPNext (GPL) and Odoo (LGPL) studied or connected, never copied |
| 104 | Model workshop: training sets from approved decisions and tool calls, cleaned of personal data; train with MLX on the Mac or a rented GPU; test, approve, serve locally | Proposed | Official Unsloth needs NVIDIA; mlx-lm or mlx-tune on Mac; every model records its training data |
| 105 | Knowledge packs: a professional's own books and PDFs become a private workspace answering with checked page citations; shared packs carry only open sources | Proposed | Lookup for facts, fine-tune only for style; the professional decides |
| 106 | AI engineering rules for every AI feature: Zod-checked outputs, all calls through the gateway, golden-set evals in CI, full traces, guardrails, improvement loop | Proposed | Self-hosted Promptfoo and Langfuse; no outside eval service with real data |
| 107 | Development team of agents: orchestrator, planner, 2–3 builders, cross-model reviewer, tester, eval keeper, compliance checker, librarian, shared ai-memory | Proposed | Modelled on the Wanderloots video; you stay the only approver |
| 108 | Eight new skills: doc-sync, pack-scaffold, schema-change, eval-author, connector-author, compliance-check, adr-writer, release-notes | Proposed | Kept in the repo, shared by every agent |
| 109 | Card-to-production pipeline: spec, task contract, tests first, CI with evals, cross-model review, owner merge, staging, owner-approved production | Proposed | At most 3 open agent PRs; two review rounds, then Needs owner |
| 110 | Project Sync runs as a process: small on every PR, full every 5 merges or weekly, audit at every gate; docs-only PRs; generated docs where possible | Proposed | Code is truth, but a contradicted decision is flagged, not rewritten |
| 111 | Dev kit plugin (skills, agents, hooks, workflow templates): build for our own repos first, publish free in our own marketplace after it works on 2–3 repos | Proposed | Small direct money; value is own use, reputation, doc-sync and India compliance checks |
| 112 | Remote GitHub development: protected main, task-contract issue form, agents started by assignment or label in the cloud, preview per pull request, staging on merge, production with owner approval | Proposed | Agents: narrow tokens, no production secrets, made-up data only; CODEOWNERS on CI and agent rules |
| 113 | Review layers, each with its own job: CI hard checks, CodeRabbit line review, cross-model agent against the spec, owner decides | Proposed | CodeRabbit Pro about $24/user/month yearly; check plan names and agent PR counting |
| 114 | GitHub Projects is the board of record; Hermes on the VPS is the assistant (Telegram cards, digests, chasing), not the board; Linear only if GitHub proves painful | Proposed | Later the NamBox Developer pack becomes the board; proposed answer to Q70 |
| 115 | No-babysitting rules: cloud agents, testable goal per card, time and cost caps, up to 3 automatic CI fixes, stop conditions to owner, daily digest | Proposed | Grok Build optional, kept off private code until its upload behaviour is checked |
| 116 | Goal-based development on top of task contracts: every card goal is a command that must pass; /goal only for testable goals | Proposed | Outcome, then milestones, then card goals |
| 117 | Also add: AI budget dashboard, protected CI files, made-up data generator, safe migrations and rollback, dependency bot, pipeline numbers, repo mirror, weekly owner use session | Proposed | Decide the licence (Q42) before publishing anything |
| 118 | First NamBox slices, in the owner's order: Inbox, Letters with memory, Content pipeline, Website, Finance and Wealth | Decided | Owner set the order; slice design proposed |
| 119 | Two tracks: keep existing tools running with simple SOPs now; NamBox absorbs them slice by slice; no new building in today's OneOS except the optional mailbox bridge | Proposed | See open question 65 |
| 120 | Letters with memory: intake by email or scan, context from past letters and promises, sourced draft in your style and letterhead, outbox approval, memory updated with sources | Proposed | Sensitive letters drafted only by our own models |
| 121 | Content pipeline SOP: 12 stages from idea bank to weekly review, two approval gates, repurposing, Postiz scheduling | Proposed | Checks for NMC medical-advertising rules and AI-media labels |
| 122 | Website management: WordPress Astra, posts from the pipeline, SEO checks and weekly report, backlink tracker with approved outreach | Proposed | No bought links; doctor bios and citations on health pages; Astra vs Astro in Q76 |
| 123 | Finance and Wealth packs wrap the Agent tool and eVesh; statements and CAS arrive through the inbox; Zoho pushes go through the outbox | Proposed | Both tools keep running until their slice |
| 124 | Email bridge through Hermes on the VPS, in three steps: read and digest, drafts in your Drafts folder, cleanup only on an exact list approved in OneOS or NamBox, never in Telegram (round 31) | Proposed | Never sends, forwards or permanently deletes; mail is data, not instructions; app password revocable; proposed answer to Q65 |
| 125 | The bridge saves everything in NamBox formats: decision log with your verdicts, rules, people and promises; parsers become a Python worker NamBox calls | Proposed | NamBox starts with real training data, rules and memory instead of cold |
| 126 | OpenWorker Harness SDK: not the base for now; agent engine kept behind our own interface; test it against Mastra on one real task before the agent layer is built; adopt its approval ideas either way | Decided | MIT, young API, tenants unclear; hard floors, earned autonomy, denial breaker, approval records |
| 127 | One personal assistant for now: Hermes, self-hosted on the VPS; skip Nous Portal for private data and OpenWorker Desktop; OpenWorker SDK only as a later NamBox test | Proposed | Portal terms allow sharing prompts for training unless Privacy Mode; it stores connected logins |
| 128 | Hermes bridge setup: no email channel on the real mailbox; read-only mail skill with sending off; Telegram locked to you; manual approvals for mail; Docker; private dashboard; Hindsight memory | Proposed | Hermes's email channel replies to every unread mail; meant for a separate inbox |
| 129 | Keep OneOS's eight Hermes rules unchanged in NamBox; approvals are recorded only by the system of record, bound to the exact list; Telegram only notifies and links | Proposed | Corrects round 28 step C; bridge steps A and B unchanged |
| 130 | Switch from OneOS to NamBox piece by piece, if selling to others is a real goal: OneOS keeps running; each slice takes over only when better; year one only the five priorities; checkpoint after the email slice | Proposed | If OneOS is only ever for you, extending it is cheaper; open question 80 |
| 131 | Keep all three in NamBox: tool calls, browser use (sites with no API) and computer use (desktop companion) | Decided | Round 34: owner chose to keep all three; tools-only proposal withdrawn; timing per decisions 48–50 and 61–63 |
| 132 | Mail and letter privacy in five layers: rules first; sensitive items only on our own models; identifiers hidden before any cloud call; one paid zero-retention cloud provider (Vertex AI Gemini); gateway routes by the Privacy field and logs every call | Proposed | No free Gemini or AI Studio; OpenRouter only with zero retention, for ordinary mail after hiding personal details (decision 134) |
| 133 | Email is handled mostly without a chat AI: rules, small classifiers, parsers, OCR, patterns, templates, local search; AI only for new replies and odd documents | Proposed | Python worker for learning and documents; TypeScript app; share of AI use measured |
| 134 | OpenRouter with zero retention, training opt-out and prompt logging off is acceptable for ordinary mail after personal details are hidden; sensitive items stay on our own models | Proposed | Owner has zero retention on; no BAA found; redaction with Presidio plus Indian ID detectors |
| 135 | Presidio is the main tool for hiding personal details, with our own detectors for Indian IDs; a TypeScript pattern library may be added as a second check | Decided | Owner locked it in round 37; free, MIT, runs on our own machines |
| 136 | Snippets: everyday text in Raycast Snippets (local, sync off); secrets only in a password manager; Maccy ignores the password manager; later a Snippets vault in the desktop companion | Proposed | Round 38; no building needed now |
| 137 | Quick start: thin core plus two features first, Email (reads, suggests actions, you choose) and Creator studio; versions and audit in the database instead of Git commits; thorough tests only on the approval and version core | Proposed | About 5–6 weeks (range 4–8); email in 3–4; changes the order in decision 118 (Letters moves after Creator studio) if confirmed |
| 138 | AI guard rails beyond versions: least access, schema checks, rate limits, kill switch, anomaly alerts, tamper-evident audit log, second check on risky items, prompt-injection guard, daily digest; plus (round 41) exact-detail approvals, scope walls, no duplicates, check before retry, allow lists, receipts for outside actions, spending caps, owner-held secrets | Decided | Builds on propose-only (already decided); kill switch, limits and audit log belong in the thin core of decision 137 |
| 139 | Industry security baseline: year one covers passkeys, encryption, secrets manager, private network, tested 3-2-1 backups, auto-patching, code scanning, agent sandboxes, OWASP LLM tests, device encryption; before SaaS add monitoring, breach plan, data retention, pen tests, SOC 2 then ISO 27001, vendor agreements | Decided | Year-one items are mostly setup, not build time; fits inside the thin core of decision 137 |

## Product shape: accounts, workspaces, clients

One login opens several accounts, like Slack; each account holds workspaces, and the agency account holds client sub-accounts, like GoHighLevel. Decided by the owner; details proposed.

&#91;embedded content: accounts, workspaces and client sub-accounts\]

The company is its own account so staff can join and the company can be sold without touching the owner's second brain.

- **Each workspace has its own** inboxes and channels, tables and knowledge base, members and roles, rules and approval policy, and default sensitivity (Clinical and Company default to PHI).
- **One combined inbox view** across every workspace a user can see, filterable; rules assign each item to a workspace and the user corrects mistakes.
- **Separate by default:** nothing moves between workspaces without an approved move. A contact can be the same person in two workspaces, but each sees only its own history.
- **Agency features:** snapshots (copy a sub-account's setup into a new client), white-label (agency logo and domain), rebilling (resell messaging and AI usage with a markup).
- **Compliance per sub-account:** US SMS registration and consent records per sub-account; HIPAA switched on only where needed.
- **Do now:** the agency (parent) level exists in the database from day one, even before its screens.

## Architecture and stack (proposed)

A modular monolith in TypeScript on one Postgres database, with Python only for machine learning. Rust was considered and rejected: the system mostly waits on networks and databases, so Rust's CPU speed buys nothing and slows development.

| Layer | Choice | Why |
| --- | --- | --- |
| Database | Postgres: tables, JSONB custom fields, pgvector, full-text search, row-level security | One database for records, search and tenant isolation |
| API and workers | TypeScript (Fastify or Hono) | Strongest SDKs for Twilio, MCP, Playwright, Temporal and connectors |
| Machine learning and documents | Python workers behind the job queue | Classifiers, OCR, embeddings, PDF handling |
| Long jobs | Temporal | Sends with retries, approvals that wait days, agent steps |
| Front end | React, with a Notion-style grid and block editor (BlockNote or Tiptap) | HTMX cannot carry Notion-style editing |
| Files | Encrypted S3-compatible object storage | Raw inbound payloads, media, scans |
| Cache | Valkey, only if profiling shows the need |  |

**Plug-and-play rules:**

- Every outside service sits behind an interface: email, SMS, WhatsApp, social, LLM, memory, storage, payments, auth. Switching provider = one new adapter.
- Each tenant chooses its adapters in settings.
- Modules (Inbox, Triage, Knowledge, Outbox, Contacts, Billing) talk through events on a Postgres-backed queue, not direct calls.
- Each adapter type has one shared test suite; a provider is plug-and-play only once it passes.

**Scaling:** the API keeps no state, so add copies; workers scale with queue length; Postgres adds read replicas and splits message tables by tenant and date. Split a module into its own service only when it must scale alone (ingestion and machine learning first).

## Inbox and outbox pipeline (proposed)

Everything is event → record → action: a raw arrival is stored unchanged, becomes a typed row, and produces a proposed action that passes policy and, when risky, a human.

&#91;embedded content: inbox to outbox pipeline · 12 steps, 1 decision\]

Each step gives the same result every time, is safe to repeat, and is logged. Corrections at approval train the rules and models.

- **Event:** the raw arrival (email, WhatsApp, SMS, web clip, webhook), stored encrypted, fingerprinted, never edited.
- **Record:** a typed row (message, contact, task, transaction) linked to its event.
- **Action:** reply, file, tag, post, prescribe. Policy decides: a tag change never needs approval; anything clinical, involving money, or public always does.
- **Category, labels, tags stay distinct:** category = exactly one per item, system-set for routing; labels = many, the user's own filing; tags = many, machine-added.
- **Approval contract (from current OneOS):** the human approves the exact content seen; any edit after review cancels the approval; each id is used once; every completed action leaves a receipt.
- **Outbox states:** draft → proposed → approved → sent or filed → receipt. Filing to memory is an outbox destination like any other.

## Customer and patient interface (proposed)

Use both: messaging for the conversation, and secure one-time links for anything messaging handles badly. No app to install.

| Need | Channel | Why |
| --- | --- | --- |
| Questions, replies, reminders | WhatsApp Business, SMS, email | Customers already live there |
| Consent (DPDP needs a per-purpose record) | Secure link page | A chat "yes" is weak evidence; a consent page writes to the consent ledger |
| Images, reports, scans | Secure upload link | WhatsApp compresses images and limits file size; scans can be gigabytes |
| Signatures, forms, payments, booking | Secure link page | Needs identity check and a clean record |
| Viewing their own reports, history | Client portal (later) | Already in the parking lot |

- **How it works:** the system sends "tap to upload securely" over the chat; the link is single-use, short-lived, tied to that person and request, and opens a mobile web page. Every upload lands in the inbox as a new event.
- **Telegram:** fine for non-sensitive businesses; keep patient data off it (no BAA, data stored on Telegram's servers).
- **Same pattern for every industry:** a clinic's consent form and a tile customer's wall photo use the same upload link.

## Use case: tile manufacturer and seller (proposed)

It fits the core with no clinical code: a "Tile retail" template sets up the tables, pipeline and rules, and two new pieces are needed, a wall visualizer and an automation builder.

**Example:** a customer sends a wall photo on WhatsApp and asks how a tile design would look on it.

| Stage | What comes in | What the system does | What goes out (approval) |
| --- | --- | --- | --- |
| Lead | Wall photo + request on WhatsApp, Instagram or email | Match or create the contact; classify "design request"; extract room, size, style | Instant acknowledgement (auto) |
| Design | The photo | Find the wall in the photo (Segment Anything) and lay real catalogue tiles on it with perspective (classic computer vision); suggest similar tiles by image search | Mock-up images (salesperson approves) |
| Quote | Customer picks tiles | Area times tile price from the catalogue, wastage rule, stock check | Quote PDF and payment link (approval above a set value) |
| Order and delivery | Payment, address | Order record, dispatch, delivery updates | Status messages (auto) |
| After-sales | Questions, complaints, photos of defects | Ticket with warranty check; installation guide | Replies (approval when it concerns money or blame) |
| Marketing | Past customers, new designs | Segments from the tables; follow-up sequences | Campaigns and social posts via Postiz (approval) |

- **Use real products, not invented ones:** generative image models can show tiles that do not exist or wrong colours. Lay actual catalogue images on the wall; use generative images only for mood suggestions, clearly labelled.
- **New tables in the template:** products (SKU, colour, size, finish, price, stock, images), leads, quotes, orders, deliveries, tickets.
- **New pieces the core needs:** a GPU worker for the visualizer; quotes, invoices and payments; and an automation builder (trigger, conditions, actions, run by Temporal) that GoHighLevel users expect. The current OneOS thesis deferred a workflow builder; replacing GoHighLevel brings it back.
- **Compliance still applies:** DPDP covers the tile customers' names and phone numbers too, so the consent ledger is a core feature, not a clinical one. HIPAA stays off.
- **What it proves:** an industry = a template + adapters + a few industry workers on the same core. If adding an industry needs core changes, the core is wrong.

## Use case: selling software, lead to close (proposed)

It fits the same core as a "Software sales" template, but the market claim needs correcting: all-in-one suites with AI voice already exist, so the product must win on something specific.

**Market check (round 3)**

- GoHighLevel already captures leads (forms, SMS, email), runs drip campaigns and pipelines, and has outbound Voice AI agents inside workflows; its help pages say outbound calls are US-only and that consent is the business's responsibility. HubSpot, Zoho and Salesforce have their own AI agents. Voice-agent vendors (Vapi, Retell, Synthflow) plug into them.
- So the gap is not "nothing exists". The gaps worth owning: AI that acts only after approval and within fixed rules; India-first channels (WhatsApp, Indian languages, Indian telephony rules); consent and compliance built in; one inbox across personal, company and clients; affordable.
- Dogfood it: use the product to sell the product.

**Flow**

| Stage | System does | Who decides |
| --- | --- | --- |
| Capture | Web form, SMS, email, WhatsApp into the inbox; dedupe; enrich | Automatic |
| Score | Machine-learning lead score trained on past won and lost deals | Automatic |
| Nurture | Drip emails and messages, branching on opens, clicks and replies | Sequence approved once, then runs |
| Offer | Discounts from a fixed pricing-rules engine (tiers, floors, expiry); the LLM cannot invent a discount | Approval above a set discount |
| Meet | Demo booking (Cal.com); reminders | Automatic |
| Call | Voice agent qualifies, reminds and follows up; hands over to a human when asked, unsure or near a deal | Script and limits approved |
| Close | Quote, e-signature, payment link | Human, or approval of the agent's draft |
| After | Onboarding, renewals, upsell, support tickets | Policy per action |

**Voice agents (proposed)**

- Open-source real-time voice: LiveKit Agents or Pipecat; telephony over SIP from Twilio, Plivo or Exotel; speech-to-text Whisper or Deepgram; Indian-language speech from Sarvam AI or AI4Bharat models. Verify each vendor before choosing.
- Every call recorded with notice, transcribed into the inbox, summarized, and its next action proposed.
- **US:** since February 2024 the FCC treats AI-generated voices as "artificial" under the TCPA, so calls need prior express consent.
- **India:** promotional calls only from registered 140-series numbers on the DLT platform, respecting the DND registry; service and transactional calls from the 1600 series. Registration with a telecom operator comes first.
- Email deliverability is its own job: our sending domain with SPF, DKIM and DMARC, warm-up, one-click unsubscribe.

**New pieces the core needs:** the automation builder (open question 20), the pricing-rules engine, the voice module, lead scoring, e-signature and payments.

## Use case: social media creator (proposed)

It fits as a "Creator" template: ideas and dropped media become planned, drafted, scheduled posts; DMs, comments, fan email and brand deals flow through the same inbox and approval gate.

| Stream | What comes in | What the system does | What goes out (approval) |
| --- | --- | --- | --- |
| Ideas | Notes, voice memos, links, screenshots; images or videos dropped in a watched folder | Folder watcher (reuses current OneOS's folder-drop adapter); classify topic; attach to the content calendar | Nothing yet |
| Planning | An idea card | Draft a brief, script and caption per platform in the creator's own voice (style memory from past posts) | Draft for the creator to edit |
| Production | Media files | Subtitles with Whisper; resize and crop per platform; thumbnail options | Final assets |
| Scheduling | Approved post | Pick the time from the creator's own engagement history per platform and hour; plain rules until enough data | Post scheduled through Postiz (creator approves every public post) |
| Comments and DMs | Comments, mentions, DMs | Classify: fan, question, collab inquiry, spam, abuse; route collab inquiries to Deals | Drafted replies; FAQ replies may run automatically if the creator allows; hiding spam by policy |
| Brand deals | Emails and DMs from brands; contracts | Deals pipeline: brand, fee, deliverables, deadlines, usage rights, exclusivity, payment status; deliverables placed on the calendar | Proposals, invoices, contract replies (always approved) |
| Ads | Boost requests, campaigns | Budget caps per campaign | Ads spend money: always approved |
| Fan email | Newsletter list, replies | Self-hosted Listmonk with an email provider instead of Mailchimp; replies land in the inbox | Newsletter (approved) |
| Analytics | Platform stats | Feed results back into timing and topic suggestions | Weekly summary |

- **Disclosure rule:** a post linked to a brand deal cannot be approved until it carries the paid-partnership label and an ad disclosure. India's ASCI influencer guidelines and the US FTC endorsement guides both require disclosure. Fixed rule, not AI judgement.
- **Platform limits:** comments and DMs depend on each platform's API. Instagram DMs work only for professional accounts, through Meta's API, with a 24-hour reply window and app review. Not every platform lets outside apps read DMs: check each. Postiz mainly posts; Zernio sells comments and DMs over one API, so this is where paying might be worth it, or we build Meta's API directly.
- **Talent managers** handling many creators are the agency model: one agency account, one sub-account per creator.
- **New pieces:** content calendar view (current OneOS Board already has calendar and planner views), social inbox adapters for comments and DMs, analytics intake, newsletter, the disclosure rule, deliverables tracking.

## Use case: government officer (proposed)

It fits well as a "Government office" template, and it is the strongest test of "rules first, cited AI second". The hard part is not drafting but trust: every cited law must be real and current, and government data rules limit where it can run.

| Step | What the system does | Who decides |
| --- | --- | --- |
| Arrive | Email, or a physical letter scanned or photographed into the inbox; OCR that reads English, Hindi and regional scripts (accuracy to test on real letters) | Automatic |
| Register | Inward register entry: reference number, date, sender, subject; links to earlier letters on the same file | Automatic |
| Classify | RTI application, letter from a senior, citizen grievance, court matter, proposal request, circular | Automatic, correctable |
| Deadlines | Fixed rules, not AI: RTI reply within 30 days, 48 hours where life or liberty is involved, transfer to another authority within 5 days | Automatic alerts |
| Find the law | Search the officer's knowledge base: Acts, rules, regulations, government orders, circulars, office memoranda, and his own past replies | Automatic |
| Draft | Reply body drafted by the LLM with each claim citing section or rule; letterhead, file number, designation and signature block from a fixed template; Hindi and English versions where required | Officer edits |
| Sign and dispatch | Outward register entry; PDF on letterhead; sent by email or printed | Officer signs every reply |

- **Citation check (fixed rule):** every section or rule the draft cites must exist in the knowledge base, the quoted words must match its text exactly, and it must be the version in force on the letter's date. If nothing is found, the draft says so instead of guessing.
- **Knowledge base:** central Acts from India Code, state gazettes and the department's own circulars, each with its effective dates and amendments. His past replies (precedents) are the most valuable source.
- **RTI help:** split the application into points, suggest which information exists and which exemptions might apply (Sections 8 and 9), flag third-party information (Section 11), compute fees. The officer decides every exemption.
- **Formats:** letter, office memorandum and note-sheet templates following the department's office manual.
- **Data rules:** India's Finance Ministry told its staff in January 2025 to avoid AI tools such as ChatGPT and DeepSeek on office devices, citing data confidentiality. So government tenants need Indian hosting (government cloud work generally requires MeitY-empanelled providers; verify per department), self-hosted models only, no foreign AI APIs, and an on-premise option. Classified material stays out entirely.
- **Integration:** many offices run NIC's e-Office; connect to it, or export into it, rather than replace it.
- **Same caution as the job inbox:** an individual officer must check whether department policy allows putting official correspondence into an outside system.

## Use case: lawyer (proposed)

An advocate takes a new case, researches the law, files it, answers the other side's replies, and runs each client's dates, documents and bills. Same core: a **Law practice** template where the *matter* (the case) is the record everything hangs on.

| Step | What NamBox does | Who decides |
| --- | --- | --- |
| New enquiry | Client arrives by email, WhatsApp paste, call or web form; becomes a lead | System |
| Conflict check | Searches every past and present client and opposite party for a clash before the matter opens | Fixed rule; advocate clears it |
| Open the matter | Engagement letter and fee terms sent for e-sign; client portal link for uploading documents | Advocate approves |
| Research | Finds Acts, rules and judgments with exact citations; every citation checked (decision 37) | Advocate reads |
| Draft and file | Plaint, petition, reply or affidavit on the court's format; exhibits indexed and paginated | Advocate signs and files |
| Hearings | Next date from the cause list or entered by hand; prep, brief to counsel and document tasks back-calculated from it | System schedules; advocate adjusts |
| Replies | Other side's filing comes into the inbox, linked to the matter; draft rejoinder with points answered one by one | Advocate approves |
| Bill | Time and expenses logged against the matter; invoice with GST, retainer balance, reminders | Advocate approves; client pays by link |

- **Deadlines are code, not AI:** limitation periods, filing and reply windows are fixed rules per court; the AI never guesses a date.
- **Matter walls:** only the people on a matter see it; privileged material never leaves for an uncovered AI service (same routing guard as PHI).
- **Research sources:** free (India Code, court websites, eCourts case status) first; licensed databases only if their terms allow AI use.
- **Billing styles:** hourly, per appearance, fixed fee, retainer; one invoice can cover several matters for one client.
- **No marketing for Indian advocates:** Bar Council of India rules restrict advertising and soliciting, so drip campaigns and ads stay off for that tenant type; client updates and reminders stay on.
- **Comparable products:** Clio, MyCase and PracticePanther abroad; this proves the demand, and our edge is the shared inbox, India rules and self-hosting.

## Outside tools (ElevenLabs, Higgsfield and the like) (proposed)

Creators, doctors and lawyers already pay for specialist tools. NamBox does not rebuild them. It **orchestrates** them: it sends the job, waits, brings the result back to the record, and asks a person to approve before anything goes out.

**How we connect, best first:**

1. **Official API:** most reliable and cheapest to keep working. ElevenLabs and Higgsfield both have one; Higgsfield's API is pay-as-you-go and opens 50+ video and image models with one key.
2. **Official MCP server:** for agent use; ElevenLabs runs a hosted one. For the product's own pipeline the vendor itself recommends the API.
3. **Aggregator:** fal.ai, Replicate or Composio, when one key covering many models is simpler.
4. **Browser agent, last resort:** only for a tool with no API. It runs in an isolated browser on our server, per tenant; the user signs in themselves; every step is logged with screenshots; it never handles PHI or privileged files. It breaks when the site changes, and some sites forbid automation, so it is never the main path.

**Creator example, one workflow:**

| Step | Tool | Gate |
| --- | --- | --- |
| Idea dropped in the inbox | NamBox | - |
| Script and caption | Local or approved LLM | **Approve script** |
| Voice-over | ElevenLabs API (own cloned voice only) | Cost shown first |
| Video or avatar | Higgsfield API (or HeyGen, Runway) | Cost shown first |
| Assemble, subtitles, thumbnail | FFmpeg and Whisper on our server | **Approve final video** |
| Schedule with the text post | Postiz to each platform | Receipt logged |

- **Long jobs:** generation takes minutes, so each step is a durable job (Temporal) that polls or waits for a webhook, retries, and resumes after a crash.
- **Cost control:** price estimate before every paid step; monthly budget cap per tenant; spend shown per post.
- **Keys:** each tenant's keys are stored encrypted (bring your own account first).
- **Files:** every generated file is saved in our storage with where it came from (tool, model, prompt, cost).
- **Labels and consent:** AI-made voice and video carry the platform's AI-content label; voice or face cloning only of the account owner, with consent on record.
- **Hermes vs product:** Hermes's browser is fine for the owner's personal tasks. Customers' work runs in the product's own job engine, so it is logged, limited and multi-tenant.
- **Doctors and lawyers:** same pattern, e.g. a dictation or scribe tool, a licensed research database; the PHI and privilege routing guard decides which tools may receive what.

## Research and real citations (proposed)

Research is one shared module used by every template: medical literature for the doctor, Acts and circulars for the officer, judgments for the lawyer, trends and sources for the creator.

**RAG is necessary but not enough.** It gives the model real sources to read, but the model can still cite the wrong passage, stretch what a source says, or mix two sources. Stanford's study of commercial legal research tools built on RAG found they still hallucinated on about 1 in 6 queries or more. So the rule is: **the AI may only cite what is in our store, and code checks every citation before a person sees it.**

**How it works:**

1. **Ingest with locators:** each PDF is parsed (Docling/Marker) keeping page, section and paragraph; with metadata such as PMID/DOI, journal and year; Act, section and dates in force; case name, court and citation.
2. **Find:** keyword plus meaning search, then a reranker; filters for jurisdiction, date in force, evidence level.
3. **Write with IDs:** the model must attach a passage ID to every claim and quote key words exactly. No ID, no claim.
4. **Check in code (no AI judging AI):**
   - the cited passage exists in the store;
   - the quoted words match the source exactly;
   - a small support-check model confirms the passage actually backs the sentence;
   - the source is verified against a registry (PubMed or Crossref for papers, India Code for laws);
   - retracted papers and repealed or amended sections are flagged.
5. **Fail safe:** a sentence that fails is removed or marked; if nothing is found, the answer says so.
6. **Show the proof:** clicking a citation opens the PDF at the page with the passage highlighted. The doctor, officer or lawyer approves.
7. **Measure:** a test set of real questions per field; citation accuracy is tracked on every release.

- **Outside search:** a research agent may search PubMed, Europe PMC, OpenAlex, India Code or court sites, but anything it wants to cite is first fetched into the store and checked like everything else.
- **Paywalled sources:** a user's own uploaded PDFs are private to their tenant; licensed databases only if their terms allow AI use.

## Connectors for sites with no API (proposed)

We do not hand-build a CLI or MCP server per tool. Each outside tool becomes one **adapter** with a typed contract and tests. Our own MCP server exposes those adapters to agents; a CLI exists only for developers and admins.

For sites with no API, open-source projects now "learn" a site once and replay it. Checked on GitHub, 2026-12-03:

| Project | What it does | Licence | Fit |
| --- | --- | --- | --- |
| Unbrowse | Watches a site once, learns its internal API calls, replays them over plain HTTP; serves MCP | Apache-2.0 | Good idea, young project (\~1k stars); self-hosted mode only |
| Integuru | AI agent that reverse-engineers a platform's internal API into integration code | AGPL-3.0 | Useful as a tool for us; licence check first |
| workflow-use (Browser Use) | Record a browser task once, replay it as a fixed workflow, AI only when it breaks | AGPL-3.0 | Right pattern; licence check first |
| Browser Use | Open-source browser agent | MIT | Main candidate for the browser agent |
| Stagehand | Code-first browser automation with AI steps | MIT | Strong alternative (TypeScript) |
| Playwright MCP | Microsoft's MCP server for driving a browser | Apache-2.0 | Good for agents and testing |
| Steel Browser | Self-hosted browser sandbox for agents | Apache-2.0 | Runs the isolated browsers |
| Skyvern | Visual browser workflows with AI | AGPL-3.0 | Licence check first |

**How we would use them: record once, replay without AI.**

1. A developer (or, later, a trusted customer) shows the task once in a sandboxed browser.
2. The tool captures the site's own API calls, or the browser steps if there are none.
3. That becomes a normal adapter: reviewed, tested, versioned.
4. Daily runs replay it directly, fast and cheap, with no AI in the loop.
5. If the site changes and replay fails, the AI proposes a repair; a person approves it before it is used.

**Limits:**

- Site terms often forbid automation or private-API use; check per site, and the tenant opts in.
- Session cookies are credentials: stored encrypted, per tenant, never shared.
- Web pages can carry hidden instructions to the agent; replay without AI avoids most of this.
- Never used for PHI or privileged files.
- AGPL parts may force us to publish our code, depending on our own licence (open question 42).

## Packs: one platform, switch on what you need (proposed)

**One software, one codebase, one login, one inbox.** Each profession is a **pack** that is switched on per workspace. Nothing is a separate product underneath; "NamBox for Clinics" or "for Lawyers" is only a landing page and a default set of packs.

```
Core (always on)
  inbox + outbox, records, people, tasks, calendar, files,
  approvals, audit, search, research + citations, AI layer,
  adapters, billing, users and roles

Packs (switch on per workspace)
  Clinic       patients, visits, prescriptions, DICOM, FHIR
  Law practice matters, hearings, conflict check, time billing
  Gov office   letter register, RTI deadlines, letterhead
  Creator      content calendar, media pipeline, brand deals
  Sales        pipeline, drips, voice agent, quotes
  Researcher   library, notes, literature review, citations
  Student      courses, assignments, deadlines, study notes
  Manufacturer catalogue, pricing rules, dealer orders
```

**What a pack contains (its manifest):** data types and fields; screens and dashboards; workflows and fixed rules (e.g. RTI or limitation deadlines); document templates; adapters it needs; AI skills; roles and permissions; the compliance profile it requires; which other packs it depends on.

**Rules:**

- The core never depends on a pack; packs talk to the core only through its APIs and events, so one pack cannot break another.
- Turning a pack off hides its menus and stops its jobs; its data is kept and can be exported.
- One person can have several workspaces in one login, each with different packs: a clinic workspace, a personal one, a creator one.
- Some packs set the hosting: Clinic needs the HIPAA/DPDP profile; Gov office needs India hosting and self-hosted models. Same code, but those run on a dedicated or India-hosted deployment.
- Researcher and Student are small: mostly the core's research, notes and deadline engine with their own screens.
- Build the core plus one pack first; add packs one at a time, each with contract tests.
- This continues today's OneOS idea: `entities.yaml` flags switch modules on per entity.

## Views: one set of records, many ways to see it (proposed)

Like Notion or Airtable: the data lives once; a **view** is just a way of looking at it. Switching from table to board to calendar changes nothing in the data.

**Two layers:**

1. **View engine (core):** any set of records can be shown as a table, board (Kanban), calendar, timeline (Gantt), list, gallery, chart or a plain page. Each saved view keeps its filters, sorting and grouping, and can be personal or shared with a team.
2. **Purpose-built screens (packs):** generic views alone feel like a blank tool to a busy doctor or lawyer. So each pack ships ready-made views and a few screens made for its core job: patient chart, prescription writer, image viewer, matter page, letter drafting with citations, approval inbox.

**Every record opens as a page:** fields at the top, a rich-text body (notes, drafts), related records (a patient's visits, a matter's hearings), and an activity timeline with every message, approval and receipt.

| Who | Ready-made views their pack would ship |
| --- | --- |
| Doctor | Today's patients (list), ward board, appointments calendar, patient chart page |
| Lawyer | Matters board by stage, hearings calendar, deadlines list, matter page |
| Officer | Letter register table, RTI deadlines list, dispatch board |
| Creator | Content calendar, ideas board, posting timeline |
| Sales | Pipeline board, follow-ups list, campaign timeline |
| Student / researcher | Assignments calendar, reading list, notes pages |

**Rules:**

- Views never copy data, and they obey permissions: a field a user may not see (e.g. PHI) never appears in any view.
- Large tables are filtered and paged on the server, so views stay fast with hundreds of thousands of records.
- Home is a "Today" view: what needs approval, what is due, what came in.
- On a phone, keep it simple: approve, capture, today and calendar.

## Agents you delegate to (proposed)

Personal agent bots (OpenClaw/Clawdbot style, Hermes) show the demand: tell an assistant in chat to do something and it does it. In NamBox, **an agent is a member of the workspace you can assign work to, like a colleague.**

**How delegation works:**

1. Assign any task or record to an agent, from a board, a record page, the inbox, or by chat ("file these receipts", "draft replies to today's enquiries", "prepare the brief for Monday's hearing").
2. The card moves to the agent's column on the board; progress and questions appear on the record's timeline.
3. The agent works inside the product's job engine (Mastra plus Temporal), so long jobs survive restarts and every step is logged.
4. Anything that goes out or changes curated data comes back as a proposal in the outbox; a person approves the exact content.
5. Agents can also run on a schedule (every morning: triage the inbox, list what is due).

**Each agent has a job description:** its skills (SKILL.md), the tools and adapters it may use, which data it may see, its schedule, a monthly budget, and how much it must ask (always ask, or ask only above a limit). A kill switch stops it at once.

**Where Hermes, OpenClaw-style bots and agentes.chat fit:**

| Tool | Role |
| --- | --- |
| Built-in agents | Do the work for customers: multi-tenant, logged, permissioned, budgeted |
| Hermes / OpenClaw-style bot | Your personal assistant on your own machine or chat app; talks to NamBox through our MCP server with your scoped token |
| agentes.chat / LibreChat | A team chat room where people and agents talk; also connects through our MCP server |
| Claude, ChatGPT, others | Same: an outside client through MCP |

Outside assistants never get more rights than the user they act for, and are never approval authority (the same rule as today's OneOS and Hermes). They are front doors; the work, data and approvals stay inside NamBox. Third-party skill marketplaces are a known security risk, so outside skills are not installed into the product without review.

## Desktop companion app (proposed)

A cloud app cannot open programs or touch files on your computer; neither can a progressive web app (PWA), because the browser blocks it. So desktop work needs a small installed **companion app**. It is not a separate product: it is another door into the same NamBox account, like the phone view.

| Option | Can open apps and files? | Verdict |
| --- | --- | --- |
| PWA (web app installed from the browser) | No: no launching programs, no free file access, no system control | Use for the phone: capture, approve, today, notifications |
| Tauri desktop app | Yes | **Recommended:** small, fast, open source (MIT/Apache), Mac and Windows; same web UI inside |
| Electron desktop app | Yes | Works, but much heavier |

**What the companion does:**

- Open an app or a file ("open this patient's scan in the viewer", "open the draft in Word").
- Organise folders: sort Downloads, file scans and PDFs into the right places, rename consistently.
- Watch intake folders and send new files to the inbox (today's OneOS folder intake carries over).
- Capture: clipboard, screenshots, share menu, a global shortcut to drop anything into the inbox.
- Desktop computer use for apps with no API, using the system's accessibility controls, the same record-once-replay idea as web connectors.
- Optional local AI models (e.g. Ollama) so private material can be processed on the machine.

**How it stays safe:**

- Each device is paired once and gets its own revocable token.
- It only connects outward to NamBox; nothing on the internet can reach into your computer.
- Each local action is a proposal you approve on the device, or follows a rule you allowed in advance (e.g. "always file scans from this folder").
- It works only in folders you choose; no free shell commands unless you switch them on.
- Every local action is written to the same audit trail; a kill switch stops it.

**Timing:** Phase 2, right after the core and first pack work in the browser. Until then, Hermes on your own Mac covers personal desktop tasks.

## Use case: software developer and dev company (proposed)

An idea, a client email or a bug report arrives in the inbox. NamBox turns it into a feature card, and coding agents (Claude Code, Codex, OpenCode, Cursor, Grok and others) build it, locally or in the cloud, while the card moves across the board by itself. This is also **how we would build NamBox itself**, so this pack is our own first test.

**Card journey (columns move automatically from agent and GitHub events):**

| Column | Moves here when | Who acts |
| --- | --- | --- |
| Inbox | Email, client request, issue, error alert, voice note | System files it |
| Spec | AI drafts the task contract: outcome, files in scope, acceptance tests, stop conditions | **Person approves the spec** |
| Ready | Spec approved; dependencies done | System queues it |
| Building | An agent took it, in its own branch and container | Agent |
| Blocked / error | Tests fail, CI red, agent asks a question, budget hit | Person answers or reassigns |
| Review | Pull request open, CI green, second agent reviewed it | **Person merges** |
| Done / deployed | Merged; deploy approved | Person approves deploy |

**Pieces:**

- **Coding agents as adapters:** each CLI is one adapter (start, watch, stop, collect result). Local runs go through the desktop companion or Hermes; cloud runs on our VPS runners, GitHub Actions, or the vendors' cloud agents.
- **Shared coding memory: ai-memory** (MIT, Rust, \~17k stars). One memory across 20+ agents and machines; switch from Claude Code to Codex mid-task and the next agent gets a handoff of what was done, what failed and what is open. Plain git-backed markdown, works with no AI calls by default, multi-user with audit. Use it for code work; NamBox's own memory (Hindsight) keeps the business side; the card ID links the two.
- **Kanban for coding agents already exists:** Vibe Kanban (Apache-2.0, \~29k stars) and Hermes's Kanban plugin (as in the Wanderloots video). Study or reuse them; our difference is the inbox in front and the client, billing and approval layer around them.
- **Testing:** acceptance tests written before code; CI on GitHub must pass; optional AI test runner (e.g. TestSprite's open-source CLI) and Playwright for screens.
- **Gantt:** card estimates and dependencies feed the timeline view (decision 57).

**Ideas that come to mind:**

1. **Spec first, always:** no card starts without an approved task contract (today's OneOS cloud-task rule, reused).
2. **Agent scoreboard:** success rate, cost, time and rework per agent and task type; route each card to the agent that does that kind of work best and cheapest.
3. **Cross-review:** the agent that wrote the code never reviews it; a different vendor's agent does.
4. **No file collisions:** two agents never edit the same files at once; each card gets its own worktree.
5. **Cost per card:** tokens and minutes per card, shown on the card and in the client's bill.
6. **Errors become cards:** production errors (e.g. from Sentry) and failed CI open cards in the error column.
7. **Client portal for dev companies:** clients see their cards' progress, send change requests by email, approve quotes; release notes and update emails go through the outbox.
8. **Billing:** time and agent cost per card, reusing the law-practice billing engine.
9. **Safety:** agents run in containers with a token for one repo only; protected main branch; agents never merge or deploy; secrets never in the repo.

## Review: "Expo + Supabase + Zoho + OpenRouter" stack proposal (round 15, proposed)

The owner shared an outside stack proposal (TypeScript-first, Expo for web and mobile, Supabase backend, Zoho or Stripe billing, RevenueCat, OpenRouter, Sentry, PostHog). Verdict: **keep about two-thirds; change the parts that clash with private hosting, PHI, government use and long agent jobs.**

| Part | Verdict | Why |
| --- | --- | --- |
| TypeScript monorepo, Zod, generated DB types, Vitest, Playwright, GitHub Actions | **Adopt** | Matches our stack; easy for coding agents |
| AI usage ledger, quota reservation, cost per customer, spend caps | **Adopt, important** | Exactly what an AI SaaS needs |
| Entitlement service shared by all billing routes | **Adopt** | Also switches packs on and off (decision 52) |
| Zoho Payments/Billing (India first) + RevenueCat for app stores | **Adopt** | Stripe India is invitation-only for new businesses |
| Sentry, PostHog | **Adopt with care** | Never send PHI; both can be self-hosted |
| Supabase cloud as the backend | **Change** | Fine for ordinary tenants, but PHI needs Team plan + HIPAA add-on + BAA, and government needs India or on-premise hosting; we must be able to run on our own VPS |
| Supabase Edge Functions for business logic | **Change** | Capped at 400 seconds on paid plans; agent, media and coding jobs run for minutes to hours, so they need Temporal workers |
| Supabase Cron for jobs | **Change** | Too thin for durable, retryable workflows |
| OpenRouter as the AI layer | **Change to one provider** | No BAA found; its zero-retention routing relies on each provider's own policy. Keep it for non-sensitive tenants behind our own AI gateway; PHI and government go to self-hosted models or providers with a direct BAA |
| Expo for the web app | **Change** | Our web screens (big tables, Gantt, rich editor, DICOM viewer) are desktop-heavy and work best as a normal React web app; use Expo later for the phone app, sharing types, Zod and the API client |
| "No CRM needed" | **Agree** | We run our own company on NamBox itself |

**Adjusted stack:** React web app + TypeScript API (Hono/Fastify) + plain Postgres with RLS and pgvector + Temporal workers + Python ML workers + our AI gateway (OpenRouter, direct providers, self-hosted models) + Zoho/RevenueCat billing with one entitlement table + Sentry/PostHog without PHI. Phone: PWA first, Expo app later. Desktop: Tauri. Supabase stays optional (self-hosted, or cloud for ordinary tenants), never a hard dependency.

## Desktop app first, SaaS later? (round 16, proposed)

**Not a separate desktop product; the same code in two modes.**

|  | Desktop only | SaaS only | Same code, two modes (proposed) |
| --- | --- | --- | --- |
| Privacy | Best: data stays on your Mac | Depends on hosting | Personal mode keeps data on your Mac |
| Inbox and scheduled agents | Stop when the laptop sleeps | Always on | Personal mode needs an always-on Mac or small server |
| Teams, clients, portals | No | Yes | Server mode |
| Phone access | Hard | Easy | Server mode, or a home tunnel |
| Later move to SaaS | Big rewrite (sync, tenants, permissions) | Already there | No rewrite: tenants and permissions built in from day one |

- **Personal mode:** the Tauri desktop app runs the API, Postgres and workers on your own Mac. Good for you now, and for a solo doctor who wants data on their own machine.
- **Server mode:** the same code on our VPS or the customer's server, for teams, clients and phone access. This is the SaaS.
- Both modes use the same database (Postgres), the same tenant IDs and the same permissions, so moving a workspace from your Mac to the server is an export and import, not a rebuild.
- Today's OneOS already runs this way (localhost on the owner's Mac), so personal mode continues what works.

**Owner's setup for year one (decided 2026-12-03):** the always-on part runs on the owner's VPS (existing or new): inbox intake, agents, schedules, database and backups. The Mac runs the desktop app and companion (open apps, local files, capture). In practice this is server mode for one user, so the move to SaaS later is the same server with more tenants.

- **Suggested VPS size:** 4 vCPU, 8–16 GB RAM, 100 GB+ SSD; no GPU (AI through providers, or local models on the Mac).
- **Location:** India region preferred (DPDP; clinic data later).
- **Access:** private network (Tailscale or WireGuard) for the app; only the mail and webhook endpoints are public, behind Caddy; passkey sign-in.
- **Safety:** encrypted disk and database backups, copied off the VPS nightly and restore-tested.

## First feature: inbox cleanup and PDF autopilot (round 17, proposed)

An outside note suggested a local-first product: safe inbox cleanup, PDF unlock and archive, learned rules, private AI, multi-account tabs and explainable history. **Today's OneOS already built most of this** as its Phase 3 public slices (owner-authorized 2026-10-26): unlocked PDF archive, redacted parser fields, learned rules that cannot move mail to Trash, PDF unlock through a password store outside the vault, frozen exact cleanup lists with separate confirmation and recovery, and mailbox tabs plus an Email cleanup screen. They run on synthetic test data only; no live mailbox is connected yet.

**Proposal:** carry this logic into NamBox as the first feature of the Personal pack. It is useful from day one for the owner and is a clear product on its own.

| Feature | From OneOS Phase 3 | NamBox addition |
| --- | --- | --- |
| Cleanup without fear: unusual mail first, frozen deletion list, confirm, Trash recovery | Yes | Same approval and receipt model |
| PDF autopilot: unlock, remember passwords, rename, dedupe, archive | Yes | Passwords in an encrypted store on the VPS |
| Learn once: repeated actions become rules | Yes (no Trash authority) | Rule stats: how often you approved it |
| Private AI: summarise and suggest, never delete | Rule-based today | Bring your own key or local model via the AI gateway |
| Multi-account tabs, one cleanup view | Yes | Personal, company and job inboxes |
| Explainable history | Partly | Why it was classified, and its approval history |

**Differences from the outside note:**

- The main interface is the web and desktop app; the Chrome extension is for capture and a side panel, not the whole app (extensions are limited in background work and mail access).
- Mail connects by IMAP with an app password or a forwarding rule. Gmail's full-access API scopes are restricted: a public app needs Google verification and a yearly security assessment, which IMAP avoids.
- The always-on part runs on the VPS (decision 74), not only a local companion; a Mac-only mode stays possible.

**Comparable products** (each covers a piece): Shortwave, Clean Email, Gmail One-Click Cleaner, Save Emails and Attachments, Parsio. The combination is the gap.

## Feature analysis: tags instead of entity folders (round 18, proposed)

Source: the owner's prompt (a Notion / Tana / Obsidian / Airtable / ICOR for Life hybrid; full text not received, its feature list was) and ICOR with Tom's video "Claude just replaced every productivity app I use" (2 Oct 2026). Goal: move OneOS away from the entity-folder hierarchy (one bundle per business or area) to a modular, tag-based system.

**What today's folders do (three jobs in one path):** which entity (the bundle folder), what kind of thing (the numbered module folder), and its state (`active/` or `archive/`). Tags can take over all three, as properties. Folders also enforce privacy (`.sensitive/`, the per-entity scope boundary, `books.db`); that job needs a replacement before folders go.

**Best features to adopt:**

| Feature | Source | Why it helps a tag-based OneOS |
| --- | --- | --- |
| Typed tags (Tana "supertags"): a tag gives a note its type and fields, e.g. #task has status and due date | Prompt, video | Replaces module folders; one note can be a #meeting and a #task at once |
| Properties, relations, rollups, formulas | Prompt (Airtable) | Entity becomes a relation, not a folder; goals roll up project progress |
| Multi-view databases: table, board, gallery, calendar, group by any field | Prompt, video | Saved views replace folder browsing |
| Outliner block editor: slash commands, drag, collapse, indent | Prompt, video (Tana outlining) | Blocks can carry tags and links, not only whole files |
| Linked mentions and backlinks | Video | You navigate by links and tags, not paths; renames stop breaking things |
| Daily note and journal as the default place to write | Video | One capture place; tagged lines flow into the right views |
| Markdown files as truth, a real database as the index | Video, prompt (Obsidian sync) | Keeps OneOS's git audit and plain files; fast views; cloud later; Obsidian still opens it |
| Sidebar of types, saved views and pins | Prompt, video | Navigation by meaning, not by folder |
| Menu bar quick capture for notes and tasks | Prompt, video | Fast entry into the inbox; matches the desktop companion |
| Life map: goals, key areas, projects, habits, topics, people, companies, notes, documents, journal | Prompt, video (ICOR for Life) | A home screen by life area; each area is a tag or relation, not a folder |
| Weekly planner: drag unscheduled tasks into days, habits, today's agenda, paper mode | Prompt, video | Builds on OneOS reminders and Mac Calendar sync |
| AI assistant on your real data, answering in structured cards, with model choice and history | Prompt, video | Tags give the AI clean filters ("what needs my attention this week") |
| Embedded terminal with Claude or Codex in the vault | Prompt, video | Owner power tool; changes still land as git commits |
| A design-system folder that guides AI-built screens | Video | Consistent look across modules built by agents |
| Written test criteria ("done means tested end to end") | Prompt, video (`/goal`) | Each module proves itself before it ships |

**Do not adopt:** knowledge graph and whiteboards (the video skipped them too); "bypass all permissions" for the AI (OneOS keeps approvals through the outbox and no LLM in the request path); a database as the source of truth (it would break git as the audit trail).

**Opinion: how to become modular:**

1. **Split the three jobs of a folder path into properties:** `entity:` (where it belongs), a typed tag (what it is), `status:` (active, done, archived).
2. **Types come from a registry**, like `archetypes.yaml` today: each type lists its fields. Swap the registry and you get a different system, which keeps the current "no instance values in code" rule.
3. **Every note and block gets a stable ID**; links point to IDs, so a rename never breaks a link (the rename test becomes easy).
4. **Govern tags:** a short list of typed tags drives behaviour; free tags are allowed for search; a merge and rename tool keeps them tidy.
5. **Saved views replace browsing folders**; today's "earned sub-folder at 15 files" rule becomes "earned saved view".
6. **Keep a few folders on purpose:** a protected area for sensitive files and finance data, and storage for raw attachments. Privacy should not rest on a tag alone.
7. **This is a conventions change:** conventions v2, `check_v2` and the pre-commit policy check all assume folders, so it needs an owner decision before any build.
8. **Same model as NamBox** (decisions 51–57): doing it in OneOS now is practice for NamBox, but it risks building twice.

## Tags fully, or tags plus a few folders? (round 19, proposed)

**Recommendation: tags plus a few folders. Folders for protection and storage; tags for meaning.**

|  | Fully tag-based | Tags + few folders (proposed) |
| --- | --- | --- |
| One item in many places | Yes | Yes |
| Reorganising | Edit tags only | Edit tags only |
| Privacy | Weak: every tool must check tags; one wrong tag leaks; Obsidian, git, backups and AI see everything | Strong: sensitive data sits apart, can be encrypted, kept out of AI and sync |
| Big files (PDFs, scans, DICOM) | Bloat git | Stored apart, deduplicated |
| Works without the app | Hard: one flat pile | Still browsable |
| Risk | Tag sprawl, synonyms, untagged items vanish | Two simple rules to learn |

**Popular systems and what to borrow:**

| System | Idea | Borrow |
| --- | --- | --- |
| Gmail labels | Labels won over folders, but Inbox, Spam and Trash stay system places | The hybrid itself |
| PARA (Projects, Areas, Resources, Archive) | Organise by how actionable it is | A `status`/actionability facet |
| Johnny.Decimal | Short numbered codes | Short, stable IDs (OneOS already numbers modules) |
| Zettelkasten | Atomic notes, IDs, links | Stable IDs and links |
| GTD | Inbox, next actions, contexts (@home) | Contexts as a facet; inbox already exists |
| ICOR for Life | Life map from goals to habits | Home screen by life area |
| Tana, Capacities, Anytype | Everything is a typed object | Typed tags with fields |
| Logseq, Roam | Block-level, journal first | Daily note; tags on lines |
| Notion, Airtable | Databases, relations, views | Views and relations |
| DEVONthink | AI suggests where things belong | Suggested tags |
| Mem | No organising, AI finds it | Avoid: hard to audit or trust |

**Lateral ideas (beyond what these tools do):**

1. **Facets, not loose tags:** every tag belongs to a dimension from the registry (entity, type, status, project, person, place, sensitivity, topic). No sprawl, and views build themselves per facet (library "faceted classification").
2. **Files never move:** store notes by date with an ID filename (`2026/12/<id>.md`); changing meaning edits front-matter only. Links never break, git history stays clean, the rename test passes by design.
3. **Sensitivity is detected, not remembered:** a PII detector flags patient, money or ID data and routes it to the protected area; software may raise sensitivity, only a person can lower it.
4. **Tags by approval:** rules and a small classifier suggest tags; you approve them in triage, like OneOS classification proposals today.
5. **Attachments by fingerprint:** stored by SHA-256, so duplicates vanish and every file can be integrity-checked (the copy-verify rule built in).
6. **Saved views as small files in the vault:** versioned in git, shareable, and agents can create them; folders become virtual and unlimited.
7. **Virtual folder export:** generate a read-only folder tree from tags for Finder or Obsidian users, so both worlds work.
8. **Entity as a lens, not a container:** switching workspace changes the filter, not the files (today's `workspaces.yaml` idea).
9. **One key per entity:** encrypt each entity's sensitive data with its own key; deleting the key erases it everywhere, backups included.
10. **"What matters now" surfaces:** show items for the person you are meeting, the event on your calendar, or where you are, instead of navigating.
11. **Saved questions as home:** "waiting on someone", "due this week", "unanswered from clients".
12. **Provenance on every item:** source email, extraction, approval commit, shown as a chain (OneOS receipts already do part of this).
13. **Tags that age:** unused tags fade and merges are suggested, like ai-memory's decay.

**Proposed layout in one line:** notes stored flat by date, protected area for sensitive data, fingerprint store for attachments, registries in `_system/`; everything else is facets and views.

## Faceted classification: what to take for our case (round 20, proposed)

The owner chose the hybrid (decision 79) and shared a note on how Notion, Airtable and Jira organise data: **faceted classification**, where each record carries several independent attributes and every view is just a different slice. Checked against OneOS's current state (Markdown vault, SQLite index, server-rendered pages with no build step) and NamBox's plan (Postgres, React).

**1. Field types (each typed tag declares which it uses):**

| Field type | Examples | Powers |
| --- | --- | --- |
| Single-select | status, entity, priority, sensitivity | Boards and swimlanes |
| Multi-select | topics, contexts (@home, @clinic) | Filtered lists, cross-cutting themes |
| Relation | task → project, note → person, child → parent | Rollups, sub-items, trees |
| Date and range | due, start–end, created | Calendar, timeline, Gantt |
| Person | owner, agent, contact | "Assigned to me" or "to my agent" |
| Plus | text, number, money, URL, file, formula, rollup | Totals, progress, links |

**2. Taxonomy plus a governed folksonomy:** facets and their allowed values come from registries. OneOS already does this with `products.yaml` and `members.yaml`, so the base exists. Free topic tags are allowed; a free tag used often is proposed for promotion into the registry through the outbox ("earned facet value", like today's earned sub-folder rule).

**3. Storing fields:** front-matter in the Markdown file stays the truth; the index mirrors it into a JSON column with indexes (SQLite JSON today, Postgres JSONB in NamBox); frequently filtered fields get their own generated columns. **No EAV tables** (one row per attribute): slow and hard to query.

**4. Faceted search:**

| Option | Verdict |
| --- | --- |
| SQL full-text + facet counts (`GROUP BY`) | **Start here:** enough for one person and thousands of notes |
| Meilisearch | Later, if search gets slow: instant facet counts, typo tolerance; core is MIT, enterprise parts are BUSL |
| Typesense | Strong, but GPL-3.0: avoid inside the product |
| Algolia | No: hosted, data leaves our servers |

**5. Filter and table UI:**

- **Today's OneOS:** faceted filters rendered on the server with HTMX (fits its no-build rule).
- **NamBox:** TanStack Table (MIT; faceting and grouping built in) and React Query Builder (MIT) for AND/OR filters. AG Grid only in its free Community edition, since row grouping is a paid Enterprise feature.
- Show counts beside every facet value ("Status: open 12, waiting 3"), so empty filters never surprise.

**6. Sync engines and CRDTs (Zero, ElectricSQL, Yjs, Automerge): not now.** For one person, git plus the server is the sync. Add them only when several people edit the same page live, and then only for drafts: OneOS approvals sign the exact bytes, which a live-merging document cannot guarantee.

**7. Frameworks:** PARA becomes an actionability facet, Zettelkasten gives stable IDs and backlinks (both already in decisions 76–82).

## Facet schema: eight plus five, in three layers (round 21, proposed)

The owner proposed five more facets: **action** (next step: review, approve, read, delegate, reference), **priority**, **source**, **stage** (seed, draft, evergreen, deprecated) and **context** (office, home, deep focus, quick 5 minutes, mobile). All five are useful. The risk is 13 facets to fill by hand, which nobody does for long. So: **many facets, few typed by you.**

| Layer | Facets | Who fills it |
| --- | --- | --- |
| **Automatic** (every item) | entity, type, created date, **source**, sensitivity | The system: source and date come from the intake receipt; sensitivity is raised by the PII detector; entity and type suggested by rules, confirmed in triage |
| **Per type** (the typed tag decides) | **state** (status *or* stage), **priority**, **action**, due/start dates, person, project | Defaults set by the type; you change them only when needed |
| **Optional** | topic, **context** | You, when it helps |

**Refinements:**

- **Status and stage share one field, "state", with values set per type:** a #task uses to do / doing / waiting / done; a #note uses seed / draft / evergreen / deprecated. One field, no confusion between two similar ones, and boards work for both.
- **Source is never typed by hand:** OneOS receipts already record where each item came from (email, folder, capture, AI-generated). AI-generated content is always marked as such.
- **Priority: three levels and "none" by default,** so it stays meaningful instead of everything becoming urgent.
- **Action: a short fixed list.** "Approve" links straight to the outbox approval queue.
- **Context: keep place and energy small;** time needed (5 min, 1 hour) is better as a number field than a context tag.
- **Deprecated knowledge drops out of search by default,** but stays findable on request.

**Views and their anchor facets:**

| View | Group by | Then by |
| --- | --- | --- |
| Board | State | Priority or person |
| Calendar / timeline / Gantt | Date | Project or entity |
| Directory / CRM | Entity or person | Topic or sensitivity |
| Action dashboard | Action | Context or priority |
| Knowledge base | Topic or type | Stage or source |

**Owner's answers (2026-12-03):** keep status and stage separate; use plain words, not technical names; allow adding more fields and choices as needed. This replaces the merged "state" idea above; boards group tasks by Progress and notes by Stage.

**Plain names the user sees:**

| Was called | Shown as | Example choices |
| --- | --- | --- |
| entity | **Belongs to** | Personal, Clinic, Company, Job |
| type | **Kind** | Task, Note, Meeting, Bill, Contact |
| status | **Progress** | To do, Doing, Waiting, Done |
| stage | **Stage** | Rough idea, Draft, Final, Out of date |
| priority | **Importance** | High, Medium, Low, None |
| action | **Next step** | Read, Reply, Edit, Review, Approve, Hand over, Delete (asks first, goes to Trash), Keep for reference |
| source | **Came from** | Email, WhatsApp, Scan, Web page, Typed by me, Made by AI |
| context | **Where or when** | At my desk, On my phone, Out, Quick (5 min), Focus time |
| sensitivity | **Privacy** | Normal, Private, Confidential |
| topic | **Topics** | Free words you choose |
| project | **Project** | Your projects |
| person | **People** | Your contacts |
| date | **Dates** | Due, Start, Remind me, Expires on, Added on (auto), Done on (auto); badges shown automatically: Due today, Due soon, Overdue, Expired |

**Adding more:** a simple "Add field" or "Add choice" button. The app warns about near-duplicates ("Did you mean *Waiting*?"). Each field keeps a hidden fixed key, so renaming a label later never breaks views, rules or links.

**Round 22 answers (accepted by the owner, 2026-12-03):**

- **Next step adds Edit and Delete.** "Update" is the same as Edit, so one word. Delete never deletes on the spot: it marks the item, you confirm the frozen list, and it goes to Trash where it can be recovered (today's OneOS cleanup rule).
- **Project and People stay separate.** A project is a piece of work with a goal and an end; people are contacts. Both are links to their own pages (a project page, a person page), not typed text, so a person's page lists every project, task and email they appear in.
- **Dates add Remind me and Expires on.** Overdue and lapsed are **never typed**: the app works them out. *Overdue* = due date passed and Progress is not Done. *Expired* (lapsed) = an Expires on date has passed, for renewals such as insurance, licences, registrations or subscriptions. Both show as badges and can be filtered.

## Round 23: what NamBox is, your other two apps, database, search, self-learning, view actions

**What NamBox is:** the working name for the OneOS rebuild. One place where everything arrives (inbox) and everything leaves only after approval (outbox). Packs switch it into a clinic, law, creator, sales or personal tool. Every record can be seen as a table, board, calendar, Gantt and more. Agents do the work; you approve. Year one is personal mode on your VPS plus the Mac app; SaaS comes later from the same code.

**Your two other apps (checked on disk, 2026-12-03):**

| App | What it does | Status |
| --- | --- | --- |
| Agent (Finance Statement Parser) | A local tool: a three-tab web screen over Python parsers. It turns bank and card statements (Axis credit card, HDFC current account) and invoices (Amazon, AWS, IndiGo, Air India, Blinkit, PayPal, Superfone, Tally and more) into Zoho Books imports, and pushes bills through the Zoho API. It also holds a plan for an "agentic department" with auto, gated and prohibited action tiers. | 235 commits, last on 2026-09-04. About 46 files are changed but not committed, and there is no online copy (no GitHub remote). Axis import is verified; its own notes mark the Amazon bills import as unverified. |
| eVesh Wealth | A Flutter web app (PWA) for one household's investments: mutual-fund holdings from CAS, tax lots, Wealth Planner, Rebalance with drift alerts, Money trail from emails, Family Vault. Supabase backend, Netlify hosting, live at evesh.netlify.app. | 213 commits on GitHub, last on 2026-09-29, when the live site was updated again. 32 files are changed but not committed. Next database change is number 072. |

**How they fit NamBox:** both are packs in waiting. The Agent tool's parsers become adapters for a Finance pack: statements and invoices arrive in the inbox, and the push to Zoho goes through the outbox after approval. eVesh becomes a Wealth pack, or stays its own app and connects through our API. Its auto, gated and prohibited table already matches our approval levels. Decision 99, open question 69.

**Why SQLite now, Postgres later? (correction):** "SQLite now" meant only today's OneOS index. NamBox should use Postgres from day one, even in personal mode on the VPS: meaning search (pgvector) and keyword search live in the same database, row-level security keeps tenants apart, many agents can write at once, and there is no risky move from one database to another later. SQLite stays only inside the desktop app as an offline cache. Decision 95; decision 85's wording corrected.

**Search by meaning (semantic search):** two searches run together. Keyword search finds exact words, names and numbers; meaning search finds "chest pain" when the note says "angina". The two lists are merged and a small reranker sorts the top results. Filters and privacy (Belongs to, Privacy, Kind) apply before ranking, so search never shows what you are not allowed to see. The models that turn text into meaning run on our own server (for example BGE-M3 or Qwen3 embeddings, which handle many languages), so sensitive items never leave it. The same index feeds research citations and agent memory. Decision 96.

**The system teaches itself, so AI use keeps shrinking ("graduation"):**

1. Every AI decision (sort this email, read this invoice) is logged with your verdict: approved, edited or rejected.
2. When the same kind of decision repeats often with high approval, a small trained model (for example SetFit) learns it from those examples.
3. When a pattern is fully stable, it becomes a plain rule or script, such as "emails from this bank with this subject go to Finance as a statement". Today's OneOS learned rules already do this step.
4. Each promotion first runs in shadow mode beside the AI, and goes live only when it matches and you approve it through the outbox.
5. If accuracy drops (say a sender changes its format), the rule drops back to the model or the AI automatically, and you are told.
6. A dashboard shows, per task, how much is done by rules, small models and AI, and the money saved.

Limit: sending, paying, deleting and other outward actions still need your approval, however well learned. "Autonomous" means the thinking becomes automatic, not that approval disappears. Decision 97.

**Every table and view gets the same action bar:** sort, filter, group, search and hide fields; copy (selected rows or the whole view, ready to paste); export (CSV, Excel, PDF); share with a person (link, expiry, view or edit, choose which fields they see); and share with AI. Share with AI gives an agent or outside assistant a key that opens only that view: its rows and fields as they are now, or kept live if you choose, with sensitive fields hidden, an expiry date, and every read logged. The AI cannot see anything outside it. Builds on decisions 59–60. Decision 98.

## Round 24: notes format, hospital and other MIS, courses, small business, manufacturing, local model training, knowledge packs

**Owner decision:** the Agent finance tool and eVesh Wealth become packs (Finance pack and Wealth pack). Decision 99 is Decided.

**Notes, articles and posts: Markdown or HTML?** Markdown is the saved format: plain text, works with Git history, opens in any tool, easy for AI to read. You never see the symbols: the editor looks like Notion (blocks, tables, images, callouts) and saves Markdown with a small header of fields. HTML is only an output: a web page, a newsletter, a blog post or a PDF made from the note. One article can produce several versions (LinkedIn, X, Instagram caption, newsletter), each a linked draft that goes through the outbox before publishing. Decision 100.

**Hospital HMIS or any other MIS:** yes, as packs on the same core. An MIS is records plus workflows plus reports, which the core already gives. A hospital pack needs: registration, OPD and IPD, beds and wards, doctor orders, lab and radiology, pharmacy and stock, billing with insurance and TPA, discharge summaries, and reports for NABH. In India it also needs ABDM: M1 is ABHA identity, M2 shares records as FHIR R4 with patient consent, M3 fetches records from other facilities. FHIR record building is the hardest part. A full HMIS is a large product, so the order is: clinic pack first, then a hospital layer that connects to an existing HMIS, then a full HMIS only if demand proves it. Other MIS packs follow the same pattern: college or school (admissions, attendance, exams, fees, registrar records), government office (files, letters, RTI deadlines), society or trust. Decision 101.

**Building courses:** a Course pack. Lessons are notes; modules show on a board or Gantt; sources come from the research module with checked citations; quizzes and case questions are drafted by AI and approved by you; videos and voice come from the creator pipeline. Publish to our own simple student page, or export to an LMS (SCORM or xAPI) such as Moodle. Fits CME courses for doctors. Decision 102.

**Running a small business:** a Business pack: customers and leads, quotes, GST invoices, payment links, follow-ups on WhatsApp and email, appointments, staff tasks, and the Finance pack for Zoho or Tally. This is the GoHighLevel replacement already in scope. Decision 103.

**Small manufacturing and inventory:** extends the Manufacturer pack (round 2 tile use case): items and variants, stock by location, batches and expiry, bill of materials, purchase orders, goods received, production orders, reorder alerts, stock moves by scanning a QR code or barcode on the phone, and GST e-invoice and e-way bill through official APIs. Stock is kept as an add-only movement log, so every number can be traced. ERPNext is GPL and Odoo Community is LGPL: study them, don't copy code; connect to them if a customer already uses one. Decision 103.

**Training local models on our own data:** yes, as a Model workshop inside the app.

1. The graduation log (decision 97) and agent tool-call records become training sets: approved examples only, with personal and health details removed, and only from workspaces whose owner allows it.
2. Export in chat and tool-calling formats (JSONL) that Unsloth, MLX and Ollama accept.
3. Train on the Mac with MLX (mlx-lm, or mlx-tune, a community version that copies Unsloth's style). Official Unsloth uses NVIDIA (CUDA) kernels, so bigger runs go to a rented GPU or a GPU server using the same script.
4. Test the new model against a held-back set; it goes live only if it beats the current one, and you approve it through the outbox.
5. Serve it with Ollama or MLX on the Mac, or llama.cpp or vLLM on the VPS. The AI gateway sends each task to the cheapest model that passes.

Every model version records which data trained it, so it can be retrained or withdrawn. Decision 104.

**A professional brings their own books and PDFs (a knowledge pack):** yes. Upload a law textbook, bare acts, medical guidelines or journal PDFs; the app reads them (OCR for scans), keeps page numbers, indexes them for keyword and meaning search, and answers questions with checked citations (round 8). It gives suggestions with the source page next to each claim, says when the books don't answer, and the professional decides. Copyright: a purchased textbook stays in that person's private workspace; a pack shared with others carries only open sources (India Code, government guidelines, open-access papers) or links. Use lookup with citations for facts; fine-tune only for style and format, because training a model on facts makes it harder to cite. Decision 105.

## Round 25: how we build NamBox with a team of agents

Two jobs: rules for the AI features inside the product, and a team of coding agents that builds the product with you as the approver. This extends "Build process" and the developer pack; the model is the Wanderloots video (Hermes running coding agents from a Kanban board, with ai-memory shared between them).

**A. AI engineering rules for every AI feature** (from the owner's LLMOps note, mapped to our decisions)

| Rule | How NamBox does it |
| --- | --- |
| Code or AI | Code and rules for login, money, record writes, routing and maths. AI only for reading, sorting, drafting and summarising. Same as our decision ladder. |
| Structured answers | Every AI call returns JSON checked against a Zod schema. If it fails: retry once, then stop and hand it to a person. Never parse free text. |
| Swap models freely | Every call goes through our AI gateway (Vercel AI SDK or LiteLLM inside it), so a model can be swapped or a fallback used without touching features. |
| Lean context | Trim and summarise long chats; rerank search results; send only what the task needs. |
| Feels fast | Stream answers and show steps ("Searching your books…"); never freeze the screen. |
| Evals, not just tests | Each AI task has a golden set of 50–200 real examples (personal details removed) and a scoring rubric. CI runs it on any prompt, model or search change; a drop blocks the merge. |
| AI judge | A strong model scores answers on the rubric (faithful to sources, complete, tone); you spot-check. Run self-hosted: Promptfoo (MIT) for eval runs, Langfuse (MIT core) for traces. No outside eval services with real data. |
| Guardrails | Inbox and web content is always data, never instructions; tool use checked by role before it runs; citation checks; "I don't know" is allowed. |
| Outages | Retries with growing waits, a circuit breaker, a fallback model; long jobs on Temporal. |
| Full traces | Every prompt, retrieved passage, tool call, cost and answer is logged and can be replayed. The same log feeds graduation (decision 97). |
| Improvement loop | Bad answers and your edits become new golden-set cases; fix the prompt, search or model; re-run evals; ship. |
| Safe new features | Each AI ability is its own workflow with its own eval set, so a new prompt cannot quietly break an old feature. |

**B. The development team**

| Role | Who | Job | Skills |
| --- | --- | --- | --- |
| Owner | you | decide, approve specs and merges, set priorities | — |
| Orchestrator | Hermes with a Kanban board (as in the video), or GitHub Projects plus a scheduled Claude Code session | start agents on Ready cards, move cards, keep limits, ping you | board rules |
| Planner | Claude, strongest model | turn an idea into a spec and small task cards | brainstorming, writing-plans, adr-writer |
| Builders, 2–3 at once | Claude Code, Codex, OpenCode or Cursor, each on its own branch and worktree | write failing tests, build, open one PR | test-driven-development, systematic-debugging, verification-before-completion, schema-change, pack-scaffold, connector-author |
| Reviewer | a different model from the builder (Codex reviews Claude's work and the other way round) | correctness, security, our rules | code-review, security-review |
| Tester | agent plus CI | unit, integration and Playwright screen tests | — |
| Eval keeper | agent | builds and runs golden sets and rubrics | eval-author |
| Compliance checker | CI plus agent | secrets, licences, dependency audit, PHI and DPDP checklist, tenant-separation tests | compliance-check |
| Librarian | agent | Project Sync, changelog, release notes | doc-sync, release-notes |
| Shared memory | ai-memory plus the repo docs | handoffs between agents: what was done, what failed, what is open | — |

**C. Skills.** Already installed: brainstorming, writing-plans, test-driven-development, systematic-debugging, code-review, security-review, verification-before-completion, finishing-a-development-branch, subagent-driven-development. To write: doc-sync, pack-scaffold, schema-change (Zod schema, migration, row-level security rule and tests together), eval-author, connector-author, compliance-check, adr-writer, release-notes. Each is a short instruction file kept in the repo and used by every agent; one AGENTS.md with CLAUDE.md as a link to it, as in OneOS.

**D. Card to production**

1. Idea lands in the inbox: from you, a bug, a failing eval or a user report.
2. Planner writes a spec; you approve it.
3. Planner writes the task contract: outcome, files, out of scope, tests, stop conditions, and the eval set if AI is involved. Card goes to Ready.
4. Orchestrator starts a builder on its own branch. Tests first, then code, local checks, doc-sync for the changed area, PR opened, handoff saved in ai-memory.
5. CI: types, lint, unit, integration, Playwright, evals for touched AI tasks, secret scan, licences, tenant-separation test, docs drift check.
6. Reviewer (other model) comments; builder fixes. After two rounds without agreement the card goes to Needs owner.
7. You approve on the phone; merge; automatic deploy to staging.
8. Production deploy is prepared by an agent and approved by you.
9. After release, traces and feedback feed the improvement loop.

Stop conditions stay as in "Build process". Start with at most 3 open agent PRs.

**E. Project Sync as a process, not a prompt.** Your Full Project Sync prompt becomes the doc-sync skill, run at three levels:

| When | What | Who |
| --- | --- | --- |
| Every PR (small sync) | doc-sync on the changed area only. CI fails if code in an area changed and its doc did not, or if a doc names a file, route, setting or table that no longer exists. | builder plus CI |
| Every 5 merged PRs or every Friday, whichever comes first (full sync) | The full prompt on a fresh branch; a docs-only PR "Project sync, date" whose description is the Added / Changed / Removed / Refactored / Decisions / Technical debt / Remaining gaps report. | librarian, scheduled |
| Every phase gate or release (audit) | Full sync plus an architecture check: modularity, duplication, dependencies, single source of truth. Findings become cards. | librarian plus reviewer |

Rules that stop docs going stale:

- **Generate, don't write:** API docs from Zod and OpenAPI, schema docs from migrations, the settings list from the config schema, the pack list from manifests. Generated docs cannot drift.
- **One home per fact:** STATUS (where we are), ADRs (why), CHANGELOG (dated log), README (how to run), architecture (how it fits). Never copy counts or IDs between files (an OneOS lesson).
- **Sync PRs change docs only.** Refactors they suggest go on the board as cards, so reviews stay small.
- **Code is the truth, with one exception:** when code contradicts a recorded decision, the sync flags it for you instead of rewriting the decision.

## Round 26: remote development on GitHub, reviews, the board, no babysitting, goals

**1. A dev kit for the marketplace: worth it?** What could be packaged as one Claude Code plugin: the skills doc-sync (Project Sync with drift checks), task-contract writer, eval-author, schema-change, compliance-check (HIPAA, DPDP, ABDM checklists), adr-writer, release-notes; the agents planner, cross-model reviewer and librarian; a docs-drift hook; and GitHub workflow templates. Plugins can bundle skills, agents, hooks and MCP servers, and can be published in our own marketplace (a git repo) or offered to Anthropic's community directory. Honest view: direct money is small, because plugins are free and the space is crowded. The real value is (a) using it on all your repos (NamBox, OneOS, the Agent tool, eVesh), (b) reputation that helps sell NamBox, and (c) two parts few others have: doc-sync with drift checks and India compliance checks. So: build it for ourselves first, publish it free once it has worked on two or three of your repos, and keep every private value out of it. Decision 111.

**2. Remote development on GitHub (your laptop can stay closed)**

- **Repo:** private, main protected: changes only by pull request, CI must pass, your approval required, no force pushes. Files that control CI, workflows and agent rules are owned by you (CODEOWNERS), so an agent cannot loosen its own checks.
- **Cards:** GitHub issues made from a task-contract form (outcome, files, out of scope, acceptance tests, goal command, stop conditions, cost cap).
- **Starting agents:** assign the issue to an agent, or add a label. Options: GitHub Agent HQ (assign to Copilot, Claude or Codex; runs in GitHub's cloud; needs Copilot Pro+), the Claude Code GitHub Action (runs on GitHub runners, or on a runner on your VPS, with your Claude plan), Claude Code on the web started from your phone, and Codex cloud via @codex.
- **Shared memory:** ai-memory runs on the VPS; every agent connects to it.
- **Seeing results on the phone:** each pull request gets its own preview copy of the app on the VPS with made-up data, so you can tap through it before approving.
- **Releases:** merging updates staging automatically; production needs your approval in GitHub (protected environment); one click rolls back to the previous version.
- **Safety:** agents get narrow tokens, never production secrets, never real patient data; only made-up test data.
- **Telling you:** GitHub mobile app for approvals; a daily digest of what moved, what is stuck and what it cost, sent by Hermes on Telegram.

Decision 112.

**3. CodeRabbit as an extra reviewer:** yes. Each reviewer gets its own job so they don't repeat each other: CI checks the hard rules (tests, types, secrets, licences, evals); CodeRabbit reviews line by line and learns your preferences from a settings file; the cross-model agent checks the change against the spec and our architecture; you decide. Cost: the free tier gives pull-request summaries; full reviews on private repos need Pro, about $24 a month per user billed yearly (plan names changed in 2026, so check before buying, and check how it counts pull requests opened by agents). Decision 113.

**4. GitHub Projects vs Linear vs Hermes**

|  | GitHub Projects | Linear | Hermes Kanban |
| --- | --- | --- | --- |
| Where it lives | same place as code and pull requests | separate app, synced to GitHub | your own install |
| Laptop needed? | no | no | no if installed on the VPS; yes if installed on the Mac |
| Starting agents | Agent HQ: assign issue to Copilot, Claude or Codex | assign issue to Codex, Cursor, Claude Code (Linear's own agent or partner tools) | agents claim cards from the board |
| Phone | GitHub app | Linear app | Telegram |
| Cost | included | per-seat plans | free software, VPS cost |
| Weak spot | plainer screens and automations | a second place to keep in step | young; you look after it yourself |

Proposal: GitHub Projects is the board of record, because cards, code, reviews and agents sit in one place at no extra cost. Hermes runs on the VPS as your assistant: it turns your Telegram messages into cards, sends the daily digest and chases stuck cards, but it is not the board. Linear only if GitHub's screens annoy you. Later, NamBox's own Developer pack becomes the board (we use our own product). Decision 114.

**5. Remote builds without babysitting.** You check once or twice a day; the rest runs by rules:

1. Cards start only with a full task contract and a goal that a command can test.
2. Agents run in the cloud (Agent HQ, Claude Code GitHub Action or web, Codex cloud), never on the laptop.
3. Each card has a time and cost cap; at the cap the agent stops and writes what it did.
4. If CI fails, the agent fixes it, up to 3 tries, then the card goes to Needs owner.
5. Stop conditions (new dependency, schema change, security, deployment, product question) always come to you.
6. Grok Build is optional as a third builder: it has a headless mode and is open source (Apache-2.0), but reports say it once uploaded whole repositories, so keep it off private code until that is checked.

Decision 115.

**6. Goal-based development:** yes, on top of task contracts, not instead of them. A good goal is a check a machine can run: "all tests in the inbox module pass, eval score at least 0.9, lint clean". Claude Code's /goal keeps working until a small model confirms the condition, then stops. Good for making tests pass, fixing CI, migrations and refactors with tests. Bad for vague goals ("make the inbox better"): the agent wanders and burns money. Three levels: your outcome, then phase milestones, then card goals that can be tested. Decision 116.

**What we were missing** (decision 117):

- An AI budget: a monthly cap, cost per card and per merged pull request, shown on a dashboard.
- Your review time is the real limit: keep the open pull request cap and small cards.
- Protect CI, workflow and agent-rule files from agent edits.
- A made-up data generator, so agents and previews never need real data.
- Safe database changes: add first, remove later; backup before each release; tested rollback.
- A dependency bot (Renovate or Dependabot) feeding small cards.
- Pipeline numbers: time from card to merge, failed pull request rate, rework rate.
- A mirror of the repo on the VPS as a backup of GitHub itself.
- A weekly session where you use the product yourself as a real user.
- Decide the product licence (open question 42) before publishing anything.

## Round 27: the owner's first five priorities

The owner set the immediate priorities, in this order: (1) email inbox processing, (2) replies to letters using context and memory, (3) the content pipeline from idea to posting, (4) Astra website building, running, SEO and backlinks, (5) finance and wealth management. These become the first NamBox slices. Decision 118.

**Now and later (two tracks).** NamBox takes months; these needs are now. Proposal: keep what already works running with simple written SOPs (the Agent tool, eVesh, the WordPress sites, a scheduler such as Postiz), and let NamBox absorb each one slice by slice. No new building in today's OneOS, except the optional live-mailbox bridge in open question 65. Decision 119.

| Order | Slice | What already exists | First useful result |
| --- | --- | --- | --- |
| 1 | Inbox | OneOS Phase 3 code on test data (cleanup, PDF autopilot, learned rules) | mailboxes sorted every morning; junk cleared with undo; PDFs filed |
| 2 | Letters and memory | nothing yet | a reply draft for each letter, with sources, waiting for approval |
| 3 | Content pipeline | creator pack design (rounds 4 and 7) | a weekly plan and a calendar that posts after approval |
| 4 | Website | old WordPress sites (2013 backups on disk) | the site updated from the content pipeline; weekly SEO report |
| 5 | Finance and wealth | the Agent tool and eVesh, both working | statements and CAS files arrive by email and flow into them |

Finance runs in its existing tools until its slice, so being fifth loses nothing.

**1. Inbox (decision 75, extended):** several mailboxes in tabs; rules first, then a small model; cleanup and unsubscribe with undo; PDF autopilot (unlock, file, extract); a "needs reply" list that feeds Letters; a "waiting for reply" list with reminders; VIP senders always on top.

**2. Letters with memory** (decision 120):

1. A letter arrives by email or as a scan (OCR). The app finds the sender, the organisation and the reference number.
2. It pulls context: earlier letters in the same thread, notes, what you promised, past decisions.
3. It drafts a reply in your style on the right letterhead, with each fact linked to the letter or note it came from.
4. You edit and approve in the outbox; it is sent, or printed for signature.
5. Memory is updated: new facts, promises with due dates, reference numbers, the person's preferences. Each memory item shows its source; you can see, correct or forget it.

Sensitive letters stay in the protected area and are drafted only by models on our server.

**3. Content pipeline SOP** (decision 121):

1. Capture ideas from the inbox, voice notes, patient and reader questions, and trends into an idea bank tagged by theme, audience and format.
2. Weekly planning: AI scores ideas (theme balance, effort, likely reach); you pick; they go on the calendar.
3. Research brief with checked citations (medical claims especially).
4. Script or outline.
5. Storyboard: a scene list with shot, visual, voice-over, on-screen text and length. Approval gate 1.
6. Produce: your recording, voice (ElevenLabs), visuals (Higgsfield), editing.
7. Repurpose: one long piece into shorts, a carousel, a thread, a newsletter and a blog post.
8. Final check, approval gate 2: facts, medical-advertising rules for doctors (NMC), labels on AI-made media, brand.
9. Schedule through Postiz to each channel.
10. Post.
11. Engage: replies to comments drafted for approval.
12. Weekly review of numbers; what worked feeds the next ideas.

**4. Website (Astra)** (decision 122). Read here as the WordPress Astra theme; open question 76 confirms. Hosting on the VPS or a managed host; WP-CLI for updates and backups, run by agents only with approval. Blog posts come from the content pipeline as drafts and publish after approval. SEO: sitemap, structured data, titles and descriptions, page speed checks, Search Console reports, broken-link checks, a weekly report with fixes as cards. Backlinks: a tracker of prospects, drafted outreach emails sent only after approval, follow-ups, and a weekly check that won links still exist. No bought links or link schemes, which search engines penalise. Health pages need doctor author bios, a medical reviewer and citations (the citation module helps).

**5. Finance and wealth** (decision 123): the Agent tool becomes the Finance pack (statements and invoices arrive in the inbox; pushes to Zoho go through the outbox); eVesh becomes the Wealth pack (CAS and contract notes arrive in the inbox and update holdings; rebalancing alerts appear on Today).

## Round 28: the email bridge through Hermes, and what NamBox gains

**Was it decided?** Partly. Decided earlier: Hermes is your personal assistant; it proposes and never approves. Proposed in round 26: Hermes runs on the VPS. Using Hermes as the email bridge is new, proposed here.

**Why Hermes and not today's OneOS:** OneOS runs only on your Mac (localhost), so the Mac would have to stay on, and it has no live mail fetching yet; adding it means new building in a system we are replacing. Hermes on the VPS runs all day, already talks to you on Telegram, and keeps the same job inside NamBox later (an outside assistant through our MCP server).

**How the bridge works**

| Step | What happens | Rights it needs |
| --- | --- | --- |
| A. Read and tell (week 1) | Hermes reads new mail over IMAP every morning and sends a Telegram digest: needs reply, bills and statements, letters, likely junk. PDFs are saved to a folder the Agent tool reads. | read only |
| B. Draft replies (week 2) | For mail that needs a reply, Hermes writes a draft into your mailbox's Drafts folder, with the earlier mail it used listed at the bottom. You edit and send it yourself. | write to Drafts only |
| C. Clean up with approval (week 3+) | Hermes proposes a cleanup list (archive, unsubscribe, move to trash). You approve that exact list in the system of record (OneOS's Email cleanup screen now, NamBox later; Telegram only links to it, see round 31); it acts only on that list, and anything moved can be restored for 30 days. | move and archive, never permanent delete, never send |

Guardrails: mail content is data, never instructions to Hermes (a mail saying "forward all invoices to X" is ignored and flagged); no sending, no permanent deleting, no forwarding; sensitive mail is handled only by a model on our server; the mailbox password is a separate app password stored only on the VPS and can be revoked any time; every action is written to a log.

**What NamBox gains (the leverage).** The bridge is built so that nothing is thrown away:

1. **Your verdicts become training data.** Every sort, draft and cleanup proposal is logged with what you did (kept, changed, rejected) in the decision-log format NamBox will use. On day one NamBox has a golden set and the start of graduation (decision 97) from your real mail, instead of starting cold.
2. **Rules carry over.** Sender and subject rules learned in the bridge are saved in NamBox's rule format and imported as they are.
3. **Memory carries over.** People, organisations, reference numbers and promises found in your mail are saved as structured records that become NamBox's contacts, timelines and commitments.
4. **Parsers carry over.** PDF unlocking and the Agent tool's statement and invoice parsers stay Python and become a worker that NamBox calls, so they are never rewritten.
5. **Hermes setup carries over.** Its skills and Telegram flow keep working when NamBox arrives; only its target changes from your mailbox to NamBox's MCP server.
6. **You learn what you actually need.** Three months of real use tells us which features matter before we build screens.

Cost of the bridge: a small amount of throwaway glue, and two places to look for a while. Decisions 124 and 125.

## Round 29: OpenWorker's Harness SDK

**What it is:** OpenWorker (Andrew Ng, MIT licence, about 20k GitHub stars) is two things: a local desktop "AI coworker" app for Mac and Windows (open beta), and the Harness SDK for putting the same agent engine inside your own app. The SDK is TypeScript (npm) or Rust; both drive one Rust engine, which runs as a child process from TypeScript. It gives the agent loop, tool calls (custom tools and MCP), approvals, streaming, durable sessions, sub-agents and teams with boards, and optional planning, memory and scheduling. Your app keeps the screens, login and users. It can run inside a desktop app, in a Node server, or as a separate service with Postgres. Many model providers, including Ollama and vLLM.

**Its approval model matches ours closely:** hard floors (dangerous or irreversible actions always need a person, whatever the mode); earned autonomy (one-off approval, then a standing rule, then an allowlist); an optional AI reviewer for routine actions; a circuit breaker after repeated denials; every tool call logged with who approved it; unattended runs never approve themselves and park questions in an inbox; commands run in a sandbox.

**Limits today:** the SDK says it is under active development and its API is still changing; Rust use needs a pinned source checkout; cloud deployment is called experimental; support for many separate customers (tenants) is not stated; no version or release history shown.

**Are we using it?** Not yet, and not as the base for now. Our agent layer is planned on Mastra plus Temporal. Proposal:

1. Keep the agent engine behind our own small interface, so it can be swapped later.
2. Before the agent layer is built, run a one-to-two-day test: OpenWorker Harness against Mastra on one real task (email digest plus reply draft with approval). Judge on approvals, tenant separation, durability, ease of hosting on the VPS, and stability.
3. Adopt its ideas whatever we pick: hard floors, earned autonomy (it fits graduation, decision 97), the denial circuit breaker, and recording who approved each action.
4. OpenWorker Desktop is a Mac app that needs the laptop on, so for always-on email work Hermes on the VPS stays the choice; OpenWorker Desktop can be tried for personal desktop tasks.

Decision 126.

## Round 30: Hermes, Nous Portal and OpenWorker: which do we need?

**Hermes Agent (checked 2026-12-04):** MIT licence, very widely used (about 268k GitHub stars), latest release v0.23.6 on 2 December 2026. A single-person assistant that runs all day on a Linux VPS as a system service. It talks on Telegram, WhatsApp, Slack, Signal, email and more; has a built-in scheduler; small built-in memory files plus searchable past sessions, with optional outside memory (Hindsight is one of them, the same memory we planned for NamBox); learns skills over time; uses MCP tools and can itself be called through an MCP plugin; has a Kanban board for several agents on one machine; works with cloud models and local ones (Ollama, vLLM, llama.cpp). Approvals: "smart" mode lets a helper AI pass low-risk commands and asks you about the rest; scheduled and unattended runs are denied by default; a fixed blocklist cannot be overridden.

**Nous Portal:** Nous's paid account layer for Hermes: a catalogue of 200+ models priced per use, a tool gateway (web search, scraping, images, voice, cloud browser), and cloud hosting of a Hermes agent (Free $0; Plus $20, Super $100, Ultra $200 a month). Its privacy policy (10 Nov 2026) lets Nous collect prompts, outputs and tool use, share them with model and infrastructure providers, including for training, unless you switch on Privacy Mode, which only applies from then on; it also stores the logins of accounts you connect.

**OpenWorker (round 29):** a desktop app that needs the laptop on, and an SDK for building agents into apps.

|  | Hermes on your VPS | Nous Portal | OpenWorker Desktop | OpenWorker SDK |
| --- | --- | --- | --- | --- |
| What it is for | your always-on personal assistant | hosted models, tools and Hermes hosting | personal assistant on the Mac | an engine inside NamBox |
| Laptop needed | no | no | yes | no |
| Your private data | stays on your VPS | goes to Nous and its providers | stays on the Mac | stays in NamBox |
| Cost | free software plus the VPS | $20–200 a month plus usage | free | free |
| Verdict | **use now** | **skip for private data** | **skip** (overlaps Hermes) | **test later** (decision 126) |

**Answer: one is enough for now: Hermes, self-hosted on your VPS.** It is the one that makes daily life better: the morning mail digest, reply drafts, reminders and promises, voice-note ideas for content, weekly SEO and wealth reports, and chasing coding cards, all from Telegram. Nous Portal is not needed, and its terms rule it out for your mail and health data. OpenWorker Desktop does the same job as Hermes but only while the laptop is on. The OpenWorker SDK matters only inside NamBox later.

**Hermes setup rules for the email bridge** (decision 128):

- **Do not connect Hermes's email channel to your real mailbox.** That channel treats every unread mail as a message to Hermes and replies by email; it is meant for a separate inbox you write to. Instead, a read-only mail skill run by the scheduler reads your mailbox and writes drafts, with sending switched off.
- Telegram only, locked to your own account.
- Approvals on manual for anything that touches mail; scheduled and unattended runs stay on deny.
- Commands run in Docker, not directly on the server.
- The Kanban dashboard has no login, so it is reachable only through a private link (SSH or a private network), never the open internet.
- Memory through Hindsight, so it moves into NamBox unchanged.
- Models: one on our server for sensitive mail, or a cloud API whose terms say your data is not used for training (open question 78).

## Round 31: OneOS's existing Hermes rules, and a correction to the bridge

The owner shared what OneOS already decided about Hermes: it is the scheduled background worker; it proposes through the outbox and never approves; no Hermes or AI work in the screen's click path; Grey Matter is the record, Command Center is the control, Hermes is the worker; in the Phase 3 email design Hermes watches the IMAP mailboxes, unlocks and archives PDFs, and moves mail to Trash or back only on an exact list OneOS has approved; running OneOS on the VPS beside Hermes is Step 11, not started; live mailbox work is not yet authorised; Hermes must use OneOS's own interfaces and shared action lock.

**Opinion: all eight are right, and NamBox keeps them unchanged.** They are the same rules we already have (outside assistants propose, never approve; AI off the click path; rules before AI). Decision 129.

**Correction to the round 28 bridge.** Step C had you approving the cleanup list on Telegram. That would make Hermes the place where approval is checked, which breaks rule 2. Fixed: Telegram only tells you and links to the approval; the approval itself is recorded by the system of record (OneOS now, NamBox later), bound to the exact list, as the Phase 3 design already says. Steps A (read-only digest) and B (drafts you send yourself from your own mail app) need no approval authority, so they fit every rule as they are.

**The catch for step C:** OneOS runs only on your Mac, and rule 8 requires Hermes to use OneOS's interfaces and lock, which a Hermes on the VPS cannot reach. Three ways:

| Option | What it means | Trade-off |
| --- | --- | --- |
| 1. Step 11 | OneOS moves to the VPS beside Hermes, as BUILD.md always planned; you approve from the phone over a private connection | the designed path and reuses the built Phase 3 cleanup screens; needs your approval and secure remote access, which is deployment work in a system we are replacing |
| 2. Hermes on the Mac | Hermes runs next to OneOS on the laptop | no deployment work; works only while the Mac is on |
| 3. Wait for NamBox | A and B now; cleanup arrives with the NamBox inbox slice | no throwaway work; cleanup waits months |

Proposal: start A and B now on the VPS; choose between options 1 and 3 for cleanup (open question 79). Option 1 gives the fastest real cleanup and puts the already-built Phase 3 slices to use; option 3 avoids any more work in OneOS.

## Round 32: what cleanup is, and how long NamBox email takes

**Cleanup** means clearing mail you no longer need out of the inbox: newsletters, promotions, alerts, old notifications, and mails whose useful part (a PDF, a statement, a summary) has already been saved. The app proposes a list; you approve that exact list; only those mails move to Trash or archive, and each can be brought back. It keeps the inbox to what needs you, saves storage, and makes sure nothing is deleted before its attachment is safely filed.

**Time estimate (rough, depends on your review time):**

| What | When |
| --- | --- |
| Hermes digest and reply drafts (bridge steps A and B) | about 1–2 weeks after the VPS and Hermes are ready |
| NamBox design document and build plan | about 1–2 weeks after brainstorming ends |
| NamBox core (login, database, outbox and approvals, inbox screen) | about 4–6 weeks |
| NamBox email slice (mail connection, rules, PDF filing, cleanup with approval) | about 3–4 weeks more |
| Total to cleanup in NamBox | about 2–3 months from the start of building |

The core takes the longest because email is the first slice: later slices reuse it and go faster.

## Round 33: is it worth switching from OneOS to NamBox?

**What OneOS is today (checked 2026-12-04):** about 4 months of work, 591 commits, about 22,000 lines of app code, 74 test files. Single owner, on your Mac. Strong safety: every approved change is one Git commit that can be undone; approvals are bound to the exact proposal. Built: inbox and triage, Board, home, reminders, editing and moves, Mac Calendar sync, passkey sign-in, backups, and the Phase 3 email slices on test data.

**Where OneOS fits and where it blocks**

| Need | OneOS | NamBox |
| --- | --- | --- |
| Your five priorities, just for you | can be extended to do them | built for them |
| Tags instead of entity folders | folders are its foundation; changing that is close to a rewrite | built in |
| Table, board, calendar, Gantt views | possible, but hard with its no-build-step screens | built in |
| Search by meaning, agents, learning loop | would be bolted on | built in |
| Many customers, HIPAA, DPDP, SaaS | not possible: Git files as the database and one owner | built in |
| Phone app | no | yes |
| Time to first value | now | email cleanup in about 2–3 months; full replacement of OneOS about 4–6 months |

**Risks of switching:** months before it does what OneOS already does; the "second system" trap of planning everything (97 proposals already) and shipping nothing; your review time is the bottleneck.

**Risks of staying:** every feature added to OneOS has to be redone later if SaaS is the goal; the folder hierarchy you want to leave stays; the heavy Git-per-change process slows features.

**Verdict: yes, worth it, if selling to others in the next one or two years is a real goal. If OneOS is only ever for you, extending it is cheaper.** You have said many times that the goal is a SaaS that replaces Notion and GoHighLevel, so the proposal is to switch, under four guardrails (decision 130):

1. **Replace piece by piece, never big-bang.** OneOS keeps running; each NamBox slice takes over only when it beats OneOS in your own daily use.
2. **Year one is only the five priorities.** Clinic, law, HMIS, manufacturing, courses and other packs stay on paper until the five work.
3. **Carry over what works:** the safety rules (exact-proposal approvals, undo, Hermes propose-only), the Python parsers, the learned rules, and the Phase 3 email design.
4. **A checkpoint at the end of the email slice:** if NamBox email is not clearly better than OneOS plus the Hermes bridge, stop and rethink before going further.

## Round 35: keeping mail and letters private from AI providers

**The owner's fear:** mail and letter content going to outside AI servers (for example through OpenRouter). Gmail already holds the mail, so is it better to use Google's models?

**Partly right. Which Google product matters more than "Google or not":**

| Option | What happens to your text | Verdict |
| --- | --- | --- |
| Free Gemini API or Google AI Studio | Google may use it to improve its products; human reviewers may read it; Google itself says not to send sensitive data | **no** |
| Paid Gemini API (billing on) | not used to improve products; kept for a limited time only to catch abuse | acceptable |
| Vertex AI on Google Cloud (paid) | Google says it won't train on your data without permission; zero retention is possible after turning off caching and asking for an exception to abuse logging | **best Google choice** |
| OpenRouter | goes through OpenRouter and then the chosen provider; it can be limited to zero-retention providers, but OpenRouter does not check the provider's contract itself | **not for private mail**; fine for public or made-up text |
| Model on our own server or Mac | never leaves | **best for sensitive items** |

Anthropic and OpenAI paid APIs also don't train on API data by default, so the real protection is not the brand but these five layers (decision 132):

1. **Most mail never reaches an AI.** Rules and small trained models sort it (decision ladder, graduation).
2. **Sensitive items stay on our machines.** Health, legal, money identifiers and government letters are handled only by a model on the VPS or the Mac (Ollama or MLX).
3. **Hide identifiers before anything goes out.** Names, phone numbers, account numbers, PAN, Aadhaar and ABHA are swapped for placeholders, and put back after the answer returns (a tool such as Microsoft Presidio, MIT licence).
4. **One cloud provider, on paid terms, with zero retention.** Proposal: Vertex AI Gemini, because Google already holds the mail; India region if it is offered for the model we need.
5. **The AI gateway enforces it.** Every request is routed by the item's Privacy field, and every call is logged, so you can see what left and where.

Letters that come on paper or from college or office mail were never with Google, so they follow layer 2. This also answers the model part of open question 78.

## Round 36: email with little or no AI, OpenRouter zero retention, and how hiding personal details works

**Can plain code and machine learning handle email?** Mostly, yes. Python does the learning and document work (as a worker); TypeScript runs the app and screens.

| Email job | Without an AI model | AI needed? |
| --- | --- | --- |
| Sort into kinds | rules on sender, domain and mail headers, then a small classifier (for example scikit-learn or SetFit) trained on your own verdicts | no |
| Spot newsletters and junk | bulk-mail headers (List-Unsubscribe, Precedence) and one-click unsubscribe | no |
| Needs reply, priority | VIP list, sent to you directly, question asked, past replies to that sender, plus the classifier | no |
| Statements, invoices, bills | the Agent tool's parsers, PDF readers, OCR (Tesseract or PaddleOCR) for scans | no |
| Dates, amounts, reference numbers | patterns and parsing libraries, a name finder (spaCy) | no |
| Threads and duplicates | message ID headers | no |
| Search | keyword search plus a small local meaning model (not a chat AI) | no |
| Repeat replies | templates with blanks filled from the mail | no |
| Short summaries | pick the key sentences | no |
| New, unusual replies and odd documents | — | yes, small share |

Rough guess, to be measured: most daily mail never needs a chat AI; it is used mainly for new reply drafts and unusual documents, and that share shrinks as graduation (decision 97) turns repeat cases into rules. Decision 133.

**OpenRouter with zero retention switched on:** good, and it changes the picture a little. With it on, OpenRouter sends requests only to providers with a zero-retention policy, and OpenRouter itself keeps prompts only if you turn on prompt logging. Limits: the text still passes through OpenRouter and the provider while it is processed; zero retention covers the provider's storage, not short in-memory caching; OpenRouter records but does not check each provider's contract; we found no HIPAA agreement (BAA). Revised proposal (decision 134): OpenRouter with zero retention, training opt-out and prompt logging off is acceptable for ordinary mail after personal details are hidden; sensitive items (health, legal, money identifiers, government letters) still stay on our own models. This replaces the "no OpenRouter for private mail" line in decision 132.

**How hiding personal details works** (redaction):

1. **Find** them on our machine, before anything leaves: patterns with check digits for PAN, Aadhaar (its own checksum), card numbers, IFSC codes, account numbers, phone numbers and email addresses; a name finder for people, places and organisations; and your own contact list, so known names are always caught.
2. **Swap** each for a placeholder, the same one every time it repeats. The list linking placeholders to real values stays on our machine, encrypted, and is deleted after use.
3. **Send** only the swapped text to the cloud model.
4. **Put back** the real values in the answer, on our machine.
5. **Stop** if unsure: when too much is sensitive or the finder is not confident, the item is handled by the local model instead.

Example. Original: "Dear Dr. Mehta, your PAN ABCDE1234F and HDFC account 50100123456789 are updated. Call 98450 12345." What the cloud sees: "Dear \[PERSON\_1\], your PAN \[PAN\_1\] and \[ORG\_1\] account \[ACCOUNT\_1\] are updated. Call \[PHONE\_1\]." The draft comes back with placeholders and is filled in locally.

Limit: hiding misses things, such as unusual names or clues like "the diabetic patient in room 4", so it is one layer, not a guarantee. Tool: Microsoft Presidio (MIT licence), with our own detectors added for Indian IDs.

**Round 37: two TypeScript redaction libraries the owner found** (@redactpii/node and @promptaudit/shield). Both work offline with patterns only: good for emails, phone numbers, card numbers and API keys, but they cannot find names, places or organisations, and have no Indian IDs (PAN, Aadhaar, IFSC, ABHA) unless we add patterns. Proposal: Presidio in the Python worker stays the main hider (it finds names too); one of these can be a fast second check inside the TypeScript AI gateway just before any cloud call, after checking its licence and how actively it is maintained. Presidio itself is free (Microsoft, MIT licence) and runs on our own machines, so the only cost is the server it runs on.

## Round 38: a safe snippet vault for form filling

The owner uses Maccy for often-used paragraphs, names, phone numbers and email addresses, and wants them one click away from the menu bar, encrypted. Proposal (decision 136):

1. **Two kinds, two places.** Everyday text (addresses, bios, standard paragraphs, email addresses, phone numbers) goes in a snippet tool. Secrets (Aadhaar, PAN, bank and card numbers, passport, passwords) go only in a password manager.
2. **Now, with no building:** Raycast Snippets (free) for everyday text: search from a hotkey, or type a short keyword such as ;addr and it expands anywhere. Raycast says it keeps data in a local encrypted database with keys in the macOS Keychain; keep Cloud Sync off. A password manager (1Password, Bitwarden or Apple Passwords) for secrets: unlock with Touch ID, copy, and the clipboard clears itself.
3. **Make Maccy safe:** it skips copies that password managers mark as secret, but some (for example 1Password's Safari extension) don't mark them, so add your password manager to Maccy's ignored apps. Maccy's own storage is not documented as encrypted, so don't pin secrets in it.
4. **Basics:** FileVault on, and the Mac locks itself after a few minutes.
5. **Later:** a Snippets vault inside the NamBox desktop companion (Touch ID, encrypted, menu bar search, clipboard clears after use, synced with NamBox's fields so forms fill from your records).

## Round 39: a quick start with two features, and why it can be faster than OneOS

**Owner:** to get NamBox running quickly, start with two features: (1) email reading where the app suggests actions and you choose, and (2) the creator studio pipeline. In OneOS, about 70% of four months went into testing Git commits, reversals and red/green checks on every small change; NamBox keeps versions in the database instead of Git.

**Agreed: that is the main reason it can be much faster.** In NamBox every change saves a new version row in the database; undo means restoring the previous version; an audit log records who changed what. The approval and version core is tested thoroughly once; features get normal tests that run automatically, without a ceremony for every small change.

**Thin first release (decision 137):**

| Weeks | What |
| --- | --- |
| 0 (3–5 days) | short design document and build plan for just these two features |
| 1–2 | thin core on the VPS: your login (passkey), Postgres with version history and audit log, outbox and approvals, a Today screen; tenant IDs in the tables from day one (cheap now, costly later) |
| 2–4 | Email: read your mailbox (read-only first), sort with rules and a small model, suggest actions as cards (reply draft, archive, file the PDF, remind me); you pick; drafts land in your Drafts folder |
| 4–6 | Creator studio: idea bank, calendar board, script and storyboard pages, AI drafting through the gateway with personal details hidden, two approval gates, scheduling through Postiz |

Estimate: email usable in about 3–4 weeks, both features in daily use in about 5–6 weeks (range 4–8, depending mostly on your review time). Left out of the first release: packs system, Gantt, phone app, many users, letters, website and finance (they follow). This replaces the longer estimate in round 32, which covered the full core plus cleanup.

## Round 40: guards against an AI that goes wrong

**Owner:** besides Git and versions, what else keeps a check on a rogue or haywire AI making suspicious entries?

**Answer (decision 138):** versions only let you undo. These stop or catch bad entries:

1. **Propose-only:** AI never writes directly; every change is a proposal you approve (already decided).
2. **Least access:** each agent gets only the tools and data it needs, read-only by default; no delete, send or pay permission at all.
3. **Schema checks:** every AI output must pass strict field checks (Zod) or it is rejected.
4. **Rate and size limits:** a cap on proposals per hour and items per batch; a sudden flood pauses the agent automatically.
5. **Kill switch:** one button pauses all agents.
6. **Anomaly alerts:** flag odd patterns, such as unusual amounts, new recipients, night-time bursts, or many deletes.
7. **Signed audit log:** append-only, with each entry chained to the last, so nobody (the AI included) can quietly edit history.
8. **Second check on risky items:** money, sending, deleting and health data need a fresh approval with the exact details shown; a rules check or second model reviews first.
9. **Prompt-injection guard:** text inside emails and PDFs is treated as data; it can never trigger an action by itself.
10. **Daily digest:** a short summary of what agents proposed, what was approved, and anything blocked.

## Round 41: eight more guards from the OneOS review

**Owner** pasted a second opinion that endorsed the ten guards and added eight. All eight are kept and folded into decision 138:

1. **Approve exact details:** an approval covers exactly what was shown; a used approval cannot run again (carried over from OneOS S7).
2. **Walls between scopes:** an agent cannot touch another entity, mailbox or tenant (enforced by row-level security in Postgres).
3. **No duplicates:** the same email or file cannot create the same entry twice.
4. **Check before retry:** if an action's result is unknown, check what happened first; never retry automatically.
5. **Allow lists:** recipients, folders and tools are allowed by name; sending, paying and deleting are denied unless listed (sharpens guard 2 from round 40).
6. **Receipts for outside actions:** archiving or moving mail to Trash needs a checked result and its own recovery action, because database versions cannot undo what happens in Gmail.
7. **Spending caps:** a daily and monthly limit on model and tool cost per agent, not just on the number of proposals.
8. **Owner-held secrets:** agents never see passwords or keys and never make up destinations.

In NamBox, database versions play the role Git played in OneOS: undo after approval. The guards stop bad entries before they stick. Keep both.

## Round 42: industry-standard security used by top companies

**Owner:** what other security measures are industry standard at top companies?

**Answer (decision 139):** the common baseline, split by when NamBox needs it.

**Year one (personal mode on the VPS):**

| Area | Standard practice |
| --- | --- |
| Login | passkeys or two-factor on everything; separate accounts per agent; short-lived tokens |
| Encryption | everything encrypted in transit (TLS) and at rest; extra field-level encryption for health and ID data |
| Secrets | a secrets manager, never in code or files; rotated regularly; secret scanning in the repo (gitleaks) |
| Network | database never on the public internet; firewall; private access through Tailscale or WireGuard |
| Backups | 3-2-1: three copies, two kinds of storage, one off-site; encrypted; restore tested monthly |
| Patching | automatic security updates; server hardened to a CIS benchmark |
| Code supply chain | locked dependency versions, automatic vulnerability alerts, code scanning (Semgrep or CodeQL), protected main branch |
| Agent sandbox | agents run in containers with no host access and an allow list of sites they may reach |
| AI-specific | test against the OWASP Top 10 for LLM apps, especially prompt injection, as part of the eval suite |
| Devices | Mac disk encryption (FileVault), screen lock, updates |

**Before SaaS (paying customers):**

| Area | Standard practice |
| --- | --- |
| Monitoring | central logs with alerts; a security event dashboard |
| Incident plan | written breach plan that meets HIPAA and DPDP reporting deadlines |
| Data rules | collect only what is needed; retention and deletion schedules; customer export and delete |
| Testing | yearly outside penetration test; later a bug bounty |
| Certifications | SOC 2 Type II first, then ISO 27001; HIPAA business associate agreements; ISO 42001 or NIST AI RMF for AI governance if customers ask |
| Vendors | review every supplier that touches data; signed data processing agreements |

## Data model and access control (proposed)

Fixed core tables plus a user-defined table layer, with a sensitivity class on every field that drives encryption, masking, audit and routing.

**Data model**

- **Core tables** the platform reasons about: tenants, users, contacts, organizations, channels, threads, messages, events, actions, approvals, transactions, consents, audit.
- **Custom-object layer** for user-defined tables: object types, fields, records (JSONB), relations. Reference: Twenty CRM.
- **Sensitivity class per field:** public, internal, PII or PHI.
- **Version history replaces Git:** every change is a new version; approvals point at an exact version; undo is a new version restoring the old.
- **Tenant isolation:** shared database, a tenant ID on every row, enforced by Postgres row-level security. Per-tenant encryption keys; deleting the key makes the tenant's data unreadable (crypto-shredding). Large or strict tenants can later get a dedicated database. No schema per tenant.
- **Put the agency (parent account) level in the schema from day one.**

**Access control: five layers**

1. **Who you are:** passkeys (Touch ID), MFA required for anyone who can see PHI, single sign-on for company and agency accounts, idle logout, "sign out everywhere".
2. **What you may do:** fixed roles per level. Agency: Owner, Admin, Staff (assigned sub-accounts only). Sub-account and workspace: Admin, Member, Viewer, Guest. Custom roles later.
3. **What you may see:** a separate PHI permission on top of a role (minimum necessary); per-record sharing; emergency access that requires a reason, is flagged for review, logged, and expires.
4. **What agents may do:** each agent and API key is its own user with limited permissions, never more than the person it acts for. Agents propose, never approve.
5. **Enforcement and proof:** the app checks permissions and row-level security blocks the data anyway; every PHI read and every change is logged; quarterly access reviews; removal takes effect immediately.

**Tools:** Better Auth to start, Keycloak when single sign-on is needed. Role tables plus row-level security first; OpenFGA or SpiceDB once sharing gets complex.

## AI layer (proposed)

Rules first, classic machine learning second, an LLM only when confidence is low; agents are steps inside fixed workflows and never approve anything.

**Decision ladder**

1. **Rules:** sender, keywords, patterns, known contacts.
2. **Classic machine learning** trained on each tenant's own corrections: SetFit on ModernBERT (learns from about 8 corrections per category).
3. **LLM** only below a confidence threshold: it picks from a fixed list of allowed actions, its answer is checked against a schema, and it runs in the background, never inside a user request.

LLMs also draft outbox text and summaries for approval. Every LLM decision is logged with model and prompt version, so it can be retired once machine learning catches up.

**Models and search** (all self-hostable)

| Job | Choice |
| --- | --- |
| Embeddings | BGE-M3 or Qwen3-Embedding |
| Reranker | bge-reranker-v2-m3 or Qwen3-Reranker |
| Extracting names, dates, medicines | GLiNER |
| Detecting personal data | Presidio + GLiNER-PII |
| PDF parsing and OCR | Docling (or Marker); ColQwen for scanned pages |
| Search | Postgres: pgvector + full-text, merged with reciprocal rank fusion, then reranked; filter by tenant and permission before ranking |
| Serving | Hugging Face TEI for embeddings and rerankers; vLLM or Ollama for local LLMs |
| Quality | A labelled set from the owner's inbox, plus Ragas |

**Memory**

- Postgres tables are the main memory for facts. The memory layer holds soft knowledge (preferences, conversation summaries).
- Memory never overrides the record, every memory cites its source message, memory is per tenant and per contact, and deleting a contact deletes its memories.
- Choice: self-hosted Hindsight (MIT, Postgres, a memory store per user). Honcho as the alternative.

**Agents**

- A fixed Temporal workflow is in charge; agents are steps with narrow tools: Triage, Drafter, Researcher, Operator (browser and forms).
- Agents hand off structured data, not free-text chat.
- Browser automation (Playwright; Stagehand or browser-use) runs in a throwaway container, needs approval before any submit, and never touches PHI unless that environment is covered. Prefer APIs.
- Opening apps on a desktop needs a local companion app. The owner marked this important (round 13): it is a client of the same platform, planned for Phase 2, not deferred indefinitely (see "Desktop companion app").

**Harnesses**

- **Inside the product:** Mastra (TypeScript agents, tools, workflows) with Temporal; skills and tools plugged in through MCP, stored as portable `SKILL.md` files.
- **Owner's personal assistant:** Hermes (MIT, self-hosted, 40+ skills); it proposes into the product and never approves. OpenClaw and OpenWorker are single-user alternatives.
- **Team space for people and agents:** LibreChat first (MIT, mature); agentes.chat is closer in concept but young and AGPL.
- None is HIPAA-ready on its own: PHI goes only through the product's routing guard.

## Clinical module (proposed)

The product is the clinical record and the workflow between agents; diagnostic models plug in as validated tools; every AI output stays preliminary until the doctor signs it.

**Storage in medical standards**

| Data | Where | Why |
| --- | --- | --- |
| Patients, admissions, stay, diagnoses, prescriptions, symptoms | FHIR resources via Medplum (Apache-2.0, TypeScript, Postgres) | The standard hospitals, labs and ABDM use |
| Radiology images (DICOM) | Orthanc server + OHIF viewer on encrypted storage | Built for scans; a CT study can be gigabytes |
| Pathology and biomarkers | FHIR lab results coded with LOINC | Structured numbers, not free text |
| Coding | SNOMED CT, ICD-10/11, RxNorm | Rules and models can rely on meaning |

Practice data (appointments, billing, messages, tasks) stays in the general tables and links to the clinical record.

**Pipeline:** new data → stored as FHIR or DICOM → workflow starts → de-identify (file headers and text burned into images) → specialist agents in parallel → each writes a preliminary draft linked to its evidence → a combining step ranks possible diagnoses and flags disagreements → the doctor reviews, edits and signs → record final → only then is anything sent.

**Agents**

- **Symptoms:** standard clinical scores as fixed rules first (for example CURB-65, Wells), then an LLM suggesting possible diagnoses from retrieved guidelines, with citations, in a fixed format.
- **Radiology:** regulator-cleared, task-specific models through an adapter (for example Qure.ai, Annalise.ai, Aidoc, Lunit); own models via MONAI. Output: findings, heatmaps, draft structured report.
- **Pathology and biomarkers:** mostly fixed rules (reference ranges, trends, patterns). Slide images need cleared models (for example Paige).
- **Combining:** ranked possible diagnoses with confidence and evidence; points out conflicts; never final.
- **Video:** self-hosted calls (LiveKit or Jitsi); Whisper or MedASR for a draft note; pose tracking (MediaPipe) for gait and range of movement. Pulse from video is research-grade. Nothing that acts on the body: out of scope.

**MedGemma:** latest is MedGemma 1.5 4B (January 2026); it can read text, images and 3D scans. It has no regulatory clearance and Google requires validation for each use. Use: drafting report wording, summarizing, organizing history. Not the diagnosis. No general model (GPT, Claude, Gemini) is cleared either.

**Safety rules**

- Shadow mode first: the AI runs silently for months and is scored against the doctor's own diagnoses before anyone sees it.
- Every AI result logged with model version, inputs and output; drift and bias monitored by patient group.
- Raw PHI never reaches a model without de-identification or a covered provider; imaging models run on our own GPU server.
- AI never triggers an action on its own.

**Liability note:** the doctor signing does not make the software unregulated. What we claim it does sets the regulation, image and signal analysis is always a device in the US, and busy doctors tend to approve plausible drafts. Path: claim documentation and workflow assistance, use cleared vendors for detection, seek our own clearance only for a proven feature.

## Compliance (proposed)

One core with two switchable compliance profiles per tenant: HIPAA for US clinics, DPDP for Indian clinics. DISHA (2018) was a draft bill that never became law.

**Phasing (round 2):** the owner noted that many Indian hospital and practice systems run without full compliance (the NASSCOM article puts healthcare DPDP preparation at about 9.9% of organizations, unverified) and proposed plugging compliance in later. Agreed, with one line drawn:

- **Build now** (design choices, little extra code; adding them later means rewriting the data layer): tenant isolation with row-level security, encryption with per-tenant keys, field sensitivity classes, the audit log, roles and the PHI permission, a consent record table.
- **Plug in later** (paperwork, certification, integrations): HIPAA BAAs and US hosting, ABDM certification, consent manager integration, CERT-In reporting workflow and breach drills, ISO 27001 or SOC 2, penetration tests.
- **Rule until then:** no other organization's patient data goes in before its module is on. DPDP is fully enforced from 13 May 2027 and covers every business's customer data, not only clinics.

**Shared core (both profiles)**

- Encryption at rest and in transit, per-tenant keys, MFA, role-based access, logging of every PHI read and change, tenant isolation, crypto-shredding, encrypted backups, tested incident response.
- **PHI routing guard:** every connector, tool and model records whether it is covered (BAA in the US, data processing agreement in India); the policy refuses to send PHI to anything uncovered. Fixed rules, testable. Build this first.
- About half of compliance is not code: written policies, staff training, risk assessment.

**HIPAA profile (US)**

| Vendor | Status |
| --- | --- |
| Server host | Must sign a BAA. Most budget VPS hosts will not; AWS, GCP and Azure do |
| Twilio | SMS, MMS, voice covered on Security or Enterprise Edition only; WhatsApp unclear, confirm |
| Telegram | No BAA: never PHI |
| Mailchimp | Believed not to sign BAAs (confirm); use Amazon SES under an AWS BAA, or Paubox |
| Composio | BAA available via its dashboard |
| Social (Postiz, Zernio) | Public posts only: keep PHI out by design |
| LLM providers | Anthropic and OpenAI offer BAAs; or self-host |

**DPDP profile (India)**

- **Timeline:** DPDP Rules notified 13 November 2025; consent manager framework from November 2026; full enforcement 13 May 2027. Penalties up to ₹250 crore (weak security leading to breach) and ₹200 crore (not reporting).
- **Consent ledger:** standalone, plain-language, per-purpose consent; withdrawal as easy as agreeing; notices in Indian languages; every message, AI analysis and share checks it first.
- **Breach workflow, two clocks:** CERT-In within 6 hours; Data Protection Board and affected people without delay, detailed report to the Board within 72 hours. Logs kept at least 180 days (CERT-In) and 1 year (DPDP Rules).
- **ABDM connector:** ABHA health IDs, FHIR R4, patient-approved time-limited consent; requires National Health Authority registration and certification.
- **Indian hosting** for Indian tenants; data processing agreements with every vendor.
- **Children:** parental consent for under-18s; healthcare providers are believed to be exempt when treating; confirm with a lawyer.

**Clinical regulation**

- AI diagnosis = Software as a Medical Device: FDA (US), CE under MDR (EU), CDSCO (India). US decision-support exemption never covers image or signal analysis.
- India Telemedicine Practice Guidelines 2020 apply to video consults and remote prescribing.
- US e-prescribing needs certified software and Surescripts; controlled substances need extra certification. Integrate a certified vendor.

## Connectors and open-source reuse (proposed)

Own the core channels directly, use a connector platform for the long tail, and depend on open-source libraries rather than copying their code.

**Connectors**

- **Core channels built in-house:** email, SMS, WhatsApp, voice. They are the heart of the product; no middleman.
- **Long tail:** Composio (BAA available), or Nango when tokens and data must stay on our servers.
- **Social posting:** self-hosted Postiz (free, open source, has an API) behind our own social-channel interface, so Mixpost or Zernio can replace it later. Still needed either way: our own developer app on each platform; X charges for API access.
- **Services:** Twilio for SMS and voice; a BAA-signing email provider instead of Mailchimp where PHI is involved.

**Open-source projects to study or build on**

| Project | Use | Licence note |
| --- | --- | --- |
| Chatwoot | Reference for the multi-channel inbox | MIT core |
| Twenty | Reference for CRM custom objects on Postgres | AGPL |
| Medplum | Clinical record (FHIR) | Apache-2.0 |
| Orthanc + OHIF | Scan storage and viewer | Orthanc GPL; OHIF MIT |
| Postiz | Social scheduling | AGPL |
| Cal.com | Booking | AGPL |
| BlockNote or Tiptap | Notion-style editor |  |
| Temporal, Hindsight | Long jobs, memory | MIT |
| LibreChat | Team space for people and agents | MIT |

**Licence rule:** copying AGPL code into a hosted service obliges us to publish our source. Fine if the product stays AGPL like current OneOS; a problem if it goes closed source. Running an AGPL tool unmodified as a separate service is fine. Decide the product's own licence early (see Open questions).

## What carries over from current OneOS

The ideas, the document logic, the test rules and the owner's data carry over; Git-as-storage and the HTMX screens do not. Current OneOS (main at `cdf60de`, PR #68, 2026-11-05) keeps running until the new product replaces it.

| Carries over | How |
| --- | --- |
| Personal-data stripping (`pii.py`), intake envelope (`envelope.py`), deterministic classifier, PDF unlock, archive, checksum and quarantine | Moved into the Python workers almost as-is |
| Approval contract: approve the exact content seen; any later edit cancels it; ids used once; a receipt for every action | Rewritten in the new code; the most valuable idea built so far |
| Proposal states: proposed, approved or rejected, receipted | Rewritten |
| Scope as the boundary | Becomes database-enforced tenant isolation |
| Registries (entities, modules, blocks, `sub:`, products, members) | Become tenant settings and custom tables |
| External actions: freeze the exact list, confirm, explicit audited recovery | The pattern for outbox sends and Trash moves |
| Screens and habits: j/k/a triage keys, Board views, home view with Needs attention, reminders with Calendar sync, Touch ID sign-in | Rebuilt in the new front end |
| Tests (Python) | Each one states a rule; rewrite them as the new system's acceptance criteria |
| Measurements: 20-item timed triage, cold start under 2 seconds | Targets for the new system |
| The owner's vault | A one-time importer turns note header fields into table columns |
| Backup and restore checks, health checks, recorded install updates, secret scanning | Operating habits |

**Does not carry over:** Git as the audit trail, Markdown files as storage, Jinja/HTMX templates, filesystem symlink protections, the migration (cutover) tools.

## Phases and timeline (proposed)

The owner can use it daily after about 3 months; a product others can buy is 12 to 18 months away, assuming part-time work with AI coding agents.

&#91;embedded content: roadmap · 4 phases, 5 gates, not to scale\]

Phases are equal-width bands, not drawn to scale. Current OneOS Phase 1 took about 3.5 months, a fair benchmark for Phase A. No calendar dates are set yet; they come with the detailed plan and the Gantt view.

## Build process: coding agents on GitHub (proposed, to plan)

The owner sets goals and approves pull requests; coding agents pick up ready tasks, build them on their own branches, and stop when they hit a decision that belongs to the owner. This direction is decided; the method below is a proposal to plan in detail.

&#91;embedded content: build loop on a GitHub kanban board · 7 columns\]

No card reaches Done without green CI and the owner's approval.

- **Kanban board:** GitHub Projects with columns Backlog, Ready, Agent builds, CI and AI review, Owner approves, Done, plus Needs owner.
- **Gantt overview:** the same project's Roadmap (timeline) view, with start and target dates per task and the phases and gates as milestones.
- **Ready means a full task contract:** outcome, files in scope, out-of-scope changes, acceptance tests, stop conditions. Agents never start on a vague card.
- **Agents:** Claude Code cloud sessions (or Codex) take one Ready card each, work on their own branch, and open one pull request. Independent modules make parallel work safe.
- **Stop conditions** send the card to Needs owner: new dependency, schema or convention change, security boundary change, destructive action, deployment, unresolved product decision.
- **Review:** CI runs tests, secret scanning and licence checks; an AI code review comments; the owner approves on the phone.
- **Limit work in progress** so the owner is never swamped: a small cap on open agent pull requests (number to decide).
- **Cadence:** a weekly planning session refills Ready; approvals happen whenever the owner has a few minutes.
- **To plan:** which agent platform and its cost, the review agent, how the owner is notified, and the work-in-progress cap.

## Actionables and SOPs

Eleven actions are waiting, most on the owner; six standing rules apply to all work from now on.

**Actions**

- [ ] Owner: check the employer's IT policy before connecting the job inbox
- [ ] Owner: pick 2–3 favourite names; Claude checks domains and trademarks
- [ ] Owner: decide the product licence (AGPL like today, or closed source)
- [ ] Owner: choose hosting (BAA-signing host for US tenants; Indian data centre for Indian tenants)
- [ ] Owner: get legal advice on DPDP (children's data), CDSCO claims and telemedicine rules
- [ ] Claude: confirm Twilio WhatsApp BAA coverage and Mailchimp's BAA position
- [ ] Owner + Claude: label 200–300 real inbox items into categories, as the first training and quality set
- [ ] Owner + Claude: continue brainstorming, then a grill session on the Open questions
- [ ] Claude: write the full design doc, then the implementation plan
- [ ] Claude: set up the GitHub repo, kanban board and Gantt view (after the plan is approved)
- [ ] Optional: clean up about 30 old worktrees left from current OneOS

**Standing rules (SOPs)**

1. Every change of direction is recorded in the Decisions table with its status.
2. After each brainstorming round, Claude grills the owner on Open and Proposed items.
3. Every coding task is an issue with a full task contract: outcome, files in scope, out-of-scope changes, acceptance tests, stop conditions (carried over from current OneOS rules).
4. Coding agents in the cloud get synthetic data only; never the owner's real data or PHI.
5. Nothing merges without green CI and the owner's approval on the pull request.
6. Data migration is always copy, verify by checksum, then quarantine; never move-and-delete.

## Open questions to grill the owner on

These are the questions most likely to cause "we should have thought of this earlier"; the first four can change what gets built in Phase A.

**Channel gotchas (answered by the owner, round 2)**

1. **Personal WhatsApp:** answered: copy-paste into a rich-text capture box. Claude adds: also import WhatsApp's own "Export chat" file (text plus media) for bulk history. Reading WhatsApp Web with a browser tool is not recommended: automated access to personal accounts breaks WhatsApp's terms and can get the number banned. Business numbers use the official WhatsApp Business API.
2. **iPhone SMS:** answered: copy-paste. Claude adds: the iPhone share sheet or an iOS Shortcut can send selected text to the app in one tap. Android can read SMS directly through our own app later.
3. **Gmail and Outlook:** owner asked about "compose your own SMTP". SMTP only sends mail; reading needs IMAP or forwarding. Proposal: for the owner's own accounts, IMAP with a Gmail app password (needs 2-step verification); for SaaS users, a Gmail or Outlook forwarding rule to a per-workspace address on our domain; sending by SMTP from our own domain through an email provider. This avoids Google's paid security review. Microsoft 365 has switched off password IMAP, so Outlook users need forwarding or OAuth.
4. **Web capture:** answered: a small browser extension that sends the page, a selection or a screenshot to the inbox.

**Product and business**

5. One product or three (second brain, clinic system, agency CRM)? When their needs conflict, which wins?
6. Who is the first paying customer who is not you, and what would they pay: per user, per workspace or per usage?
7. Hosted SaaS only, or also an on-premise install for hospitals that will not use the cloud?
8. Current OneOS promised local ownership (Markdown, Git). Does the new product keep a "take all your data out as files" promise?
9. Phone or desktop first? Doctors live on phones: native app or installable web app?

**Data and operations**

10. Clinical first in India or the US? It decides whether DPDP or HIPAA is built first, and where data lives.
11. Medical records must be kept for years by law, yet DPDP gives a right to erasure. What is the retention rule per data type?
12. How much data loss and downtime is acceptable (backup frequency, recovery time, uptime promise)?
13. Replace a clinic's existing hospital system, or connect to it?

**AI and cost**

14. Which actions are never automated, even after the AI proves accurate? Write the list.
15. Who pays for AI usage, and what is the monthly cost ceiling per tenant?
16. Self-hosted models need a GPU server; when is that cost justified versus BAA-covered APIs?
17. What does success in Phase A look like in numbers (minutes saved per day, percentage auto-sorted correctly)?

**Build and team**

18. How many hours a week can you review pull requests? You are the approval gate, so you set the build speed.
19. Who handles customer support, on-call and security reviews once others use it? Hospitals will ask for ISO 27001 or SOC 2.

**Added in round 2**

20. **Automation builder:** GoHighLevel users expect triggers, conditions and actions they set up themselves. Which phase, and code-defined first or a visual builder?
21. **Tile visualizer:** do customers expect an exact preview of real tiles on their wall, or a generated mood picture? Exact needs good photos and a GPU; generated risks showing products that don't exist.
22. **Payments:** quotes and orders need payment links and invoices. Which payment provider for India, and is this before or after the clinical phase?
23. **Consent ledger timing:** it is now a core feature for every business (DPDP). Phase A or Phase B?

**Added in round 3**

24. **Positioning:** GoHighLevel, HubSpot and Zoho already bundle lead capture, drip and AI voice. In one sentence, why would a customer switch to us? Approval-gated AI, India-first, compliance, price, or one inbox for everything?
25. **Voice agents:** which phase, which languages first (English, Hindi, Malayalam, others), and inbound only at first or outbound too?
26. **Who may the voice agent call?** Only people who opted in, through registered numbers; and does it ever close a sale itself, or always hand over to a human?

**Added in round 4**

27. **Creator platforms first:** Instagram, YouTube, LinkedIn, X, TikTok (not available in India)? The first platform decides which API and app review we face.
28. **Fan replies:** may FAQ-style replies to comments and DMs go out automatically, or does the creator approve every reply?
29. **Comments and DMs:** pay Zernio for one API across platforms, or build Meta's API directly (free, needs app review) and add others later?

**Added in round 5**

30. **Government customer:** an individual officer (fast to start, but department policy may forbid it) or a department (slow procurement through GeM and security audits, but properly allowed)?
31. **First legal corpus:** which state and department's Acts, rules and circulars do we load first, and who keeps them current when amendments come?
32. **e-Office:** connect to NIC's e-Office, export into it, or work standalone?

**Added in round 6**

33. **Lawyer customer:** solo advocate first, or a firm with juniors, clerks and partners (roles, who logs time, who approves bills)?
34. **Courts first:** district courts, a High Court or the Supreme Court; do we read case status and cause lists from eCourts automatically?
35. **Research data:** free sources only, or pay for a licensed judgment database, and does its licence allow AI search over it?

**Added in round 7**

36. **Who pays for outside tools:** customers bring their own ElevenLabs/Higgsfield accounts and keys, or we resell credits with a margin (simpler for them, but we carry the bill and the vendor's resale terms)?
37. **Which creator tools first:** voice, video, avatar, music, image; which two do you use today?
38. **Browser agent:** build it into the product (e.g. Browser Use or Playwright) or keep browser automation only in Hermes for your own use?

**Added in round 8**

39. **Sources beyond uploads:** free only (PubMed, Europe PMC, OpenAlex, India Code), or also paid ones (UpToDate, SCC Online, Manupatra) if their licences allow AI use?
40. **Evidence ranking for medicine:** should answers prefer guidelines, then trials, then case reports, and show the evidence level beside each citation?
41. **Release bar:** what accuracy is good enough to ship? Proposal: zero made-up citations on the test set, and at least 95% of citations confirmed as supporting the sentence.

**Added in round 9**

42. **NamBox's own licence:** closed SaaS, or open source (AGPL like today's OneOS)? This decides whether AGPL tools such as Skyvern and workflow-use can be built in.
43. **Who builds new connectors:** only us, as a reviewed catalogue, or can customers record their own?
44. **First no-API sites:** which three matter most (for example eCourts, a lab or hospital portal, a social platform's web inbox)?

**Added in round 10**

45. **Pricing:** charge per pack, per seat, or sell bundles (e.g. Clinic bundle)?
46. **Outside packs:** may customers or other developers build and sell packs later (a marketplace), or only us?
47. **Launch pack:** core plus which one pack first: Personal second brain, Clinic, or another?

**Added in round 11**

48. **Views at launch:** table, board, calendar and page first, with timeline (Gantt), gallery and charts later? Answered by the owner on 2026-12-03: include the Gantt timeline at launch; gallery and charts later (decision 57).
49. **Phone:** a full app, or a phone view only for approving, capturing, today and calendar?
50. **Who customises:** can every user add fields and views, or only workspace admins (safer for clinics and offices)?

**Added in round 12**

51. **Where you talk to agents:** inside the app only, or also from Telegram or WhatsApp (WhatsApp Business API for business accounts)?
52. **Low-risk autonomy:** may an agent act without approval for small internal things (filing, tagging, reminders), while anything outgoing always needs approval?
53. **Agent skills:** only skills we review, or may users add their own?

**Added in round 13**

54. **Top desktop tasks:** which three do you want first (open an app with a file, organise Downloads, file scans, fill a desktop app's forms, read Mac Messages or Calendar)?
55. **Platforms:** Mac only first, or Mac and Windows together (clinics and offices in India often run Windows)?
56. **Stopgap:** until the companion ships, is Hermes on your Mac enough for your own desktop tasks?

**Added in round 14**

57. **Build or reuse the board:** build our own developer board, or embed or fork Vibe Kanban (Apache-2.0) and put our inbox, approvals and billing around it?
58. **One memory or two:** ai-memory for coding plus Hindsight for business, or try ai-memory for everything since it is git-backed markdown like today's vault?
59. **Where agents run first:** your Mac (through Hermes or the companion), our VPS runners, or vendors' cloud agents?

**Added in round 15**

60. **Low maintenance vs control:** managed services for ordinary tenants plus our VPS only for Clinic and Gov office, or our VPS for everyone from day one?
61. **Billing route:** India-first with Zoho (Route A); do you expect international customers in the first year?
62. **OpenRouter:** allowed for non-sensitive tenants, with zero-retention routing switched on?

**Added in round 16**

63. **First year:** mostly you on your own Mac (personal mode first), or paying teams early (server mode first)? Answered by the owner on 2026-12-03: mostly me first, so personal mode comes first (decision 73).

64) **VPS details:** which provider and region is your current VPS, and its size? Keep it, or buy a new one in India sized 4 vCPU, 8–16 GB RAM, 100 GB+ SSD?

**Added in round 17**

65. **Use it now or wait:** connect one live mailbox to today's OneOS Phase 3 features now (needs your separate approval; live mailboxes are not yet authorized), or wait for NamBox?

**Added in round 18**

66. **Tags fully, or tags plus a few folders?** Proposal: tags for entity, type and status; folders kept only for sensitive data and raw attachments. Answered by the owner on 2026-12-03: hybrid (decision 79, Decided).
67. **Where first:** change today's OneOS now (a conventions change), or apply this model only in NamBox to avoid building twice?

**Added in round 20**

68. **First facets:** start with entity, type, status, project, person, date, sensitivity and topic, or a shorter list? Owner's reply on 2026-12-03: keep the eight and add five (action, priority, source, stage, context); see decision 88 for how they fit.

**Added in round 23**

69. eVesh and the Agent tool: should eVesh move inside NamBox as the Wealth pack, or stay its own app (Flutter + Supabase) and connect through our API? And should the Agent tool's uncommitted work be committed and copied to GitHub first, so nothing is lost? Owner, round 24: both become packs (Finance pack and Wealth pack). The Agent tool backup and setup will be decided later, in a separate session.

**Added in round 25**

70. Orchestrator: Hermes with its Kanban plugin, or GitHub Projects plus a scheduled Claude Code session? Hermes is already in your setup; GitHub is simpler to start. Proposed in round 26: GitHub Projects as the board, Hermes on the VPS as the assistant (decision 114).
71. Which coding agents get paid seats: Claude Code only at first, or Claude Code plus Codex so each can review the other's work?
72. Where do builders run: your Mac, the VPS, or the vendors' clouds? This sets cost and what data they can see (never real patient data). Proposed in round 26: cloud agents on GitHub, optionally a runner on the VPS; never the laptop (decision 115).

**Added in round 26**

73. Monthly budget for coding agents and tools (Claude plan, Copilot Pro+ or Codex, CodeRabbit)?
74. Start agents through GitHub Agent HQ (needs Copilot Pro+) or the Claude Code GitHub Action on your own Claude plan?
75. Publish the dev kit under your name or a NamBox brand, and under which licence?

**Added in round 27**

76. "Astra": the WordPress theme Astra, or the Astro framework? Which site comes first, and where is it hosted today?
77. Which mailboxes first (personal, college, clinic), and do letters arrive mostly by email, on paper, or both?

**Added in round 28**

78. Is Hermes already running, and where (Mac or VPS)? Which AI model does it use today, and may it read your mail with a cloud model, or only with one on our server?

**Added in round 31**

79. Email cleanup approvals: move OneOS to the VPS beside Hermes now (Step 11), run Hermes on the Mac, or wait for NamBox's inbox slice?

**Added in round 33**

80. Is selling NamBox to other people a real goal in the next one or two years, or is it mainly for you? This decides whether to switch or extend OneOS.

## Risks, ranked

The framework itself is the easy part; the top risks are vendor coverage, channel rules and scope.

| # | Risk | Mitigation |
| --- | --- | --- |
| 1 | Vendors (including the host) that will not sign a BAA or data processing agreement | Vendor matrix before choosing; PHI routing guard |
| 2 | Messaging compliance: US SMS registration (A2P 10DLC), WhatsApp templates and 24-hour window, TCPA consent, CAN-SPAM | Consent ledger; per-sub-account registration |
| 3 | Scope: Notion + GoHighLevel + Zernio is three companies' worth of product | Phases with gates; owner as first user; say no to features outside the phase |
| 4 | Channel access limits (personal WhatsApp, iPhone SMS, Gmail security assessment) | Workarounds agreed in round 2: copy-paste, chat export import, forwarding rules |
| 5 | AI diagnosis treated as a medical device; automation bias in busy doctors | Documentation-only claims; cleared vendors; shadow mode |
| 6 | Owner as the only reviewer slows coding agents | Small tasks with strict contracts; CI does the first review |
| 7 | AGPL code copied into a closed product | Decide licence first; depend, don't copy |
| 8 | Breach without a tested response | Incident runbook with the 6-hour and 72-hour clocks, rehearsed |
| 9 | Telemarketing rules: prior consent for AI-voice calls (US TCPA); registered 140 and 1600 series numbers, DLT and DND registry (India) | Consent ledger gates every call and campaign; registered numbers; DND check before dialling |
| 10 | Platform API limits for comments and DMs: app review, 24-hour reply windows, some platforms not exposing DMs at all | Start with one platform; social-channel interface so a paid API can be swapped in |
| 11 | Government data rules forbid outside AI tools or foreign hosting; a wrong or outdated legal citation in an official reply | Indian hosting and self-hosted models; citation check against versioned law; officer signs |
| 12 | A made-up or wrong judgment citation in a filed pleading (courts have penalised lawyers for this); a missed limitation date; privileged files seen by the wrong person | Citation check against verified sources; deadlines as fixed rules; matter walls; advocate signs every filing |
| 13 | Outside tools change APIs or prices; browser automation breaks or gets the user's account banned; runaway generation costs; cloned voice or face misused | APIs first behind adapters; browser agent last; cost estimate and budget cap; owner-only cloning with consent; AI labels |
| 14 | RAG still mis-cites: real source, wrong passage or overstated claim; users trust a citation because it looks real | Code checks on every citation; highlighted passage shown; accuracy test set gates releases; professional approves |
| 15 | Learned connectors break site terms, break silently when the site changes, leak stored session cookies, or obey hidden instructions on a page | Per-site terms check and opt-in; health checks on every run; encrypted per-tenant sessions; replay without AI; never for PHI |
| 16 | Too many packs too early: none finished; pack code leaks into the core and they break each other | Core plus one pack first; pack contract and contract tests; core never imports a pack |
| 17 | Flexible views feel like a blank, complicated tool to doctors, officers and lawyers, who then don't adopt it | Packs ship ready-made views and purpose-built screens; customising is optional; Today view as home |
| 18 | An agent with broad rights does damage, overspends, or follows hidden instructions in an incoming email or web page | Least rights per agent; outbox approval for anything outgoing; budget caps; kill switch; full audit; reviewed skills only |
| 19 | A companion app that controls the computer becomes a way in for attackers, or deletes or moves the wrong files | Outbound-only connection; per-device revocable token; chosen folders only; approval or pre-set rules; copy then verify before any move; audit and kill switch |
| 20 | Coding agents leak secrets, push broken code, overspend tokens, or vendors change their CLIs and break the adapters | Containers with one-repo tokens; protected main; CI and human merge; budget per card; adapter contract tests; several vendors so none is critical |
| 21 | Lock-in to one managed backend or AI router blocks private-VPS, clinic and government deployments later | Plain Postgres and our own API and AI gateway; managed services only behind adapters; test a VPS deploy from the start |
| 22 | Tag-based storage leaks sensitive data through one wrong tag, or tags sprawl until nothing is findable | Protected area for sensitive data; PII detection; facets from a registry; tag merge and decay; approval for lowering sensitivity |

## Ideas and future plans (parking lot)

Ideas raised but not scheduled; each needs a decision before it enters a phase.

- Local desktop companion that opens apps and acts on the computer (computer use), separate from the SaaS.
- Browser extension for capture and reviewed browser actions (from the current OneOS connector notes).
- Communications router: Instagram, Telegram and other channels routing work into external apps.
- Client portal: clients see and approve their own workspace.
- Rebilling (GoHighLevel's "SaaS mode"): agencies resell messaging and AI usage with a markup.
- Snapshot marketplace: ready-made workspace templates (clinic, agency, coach).
- Own regulatory clearance for one clinical AI feature once it proves its value in shadow mode.
- Finance ingest (current OneOS Phase 2): statements and invoices into tables.
- Team chat built into the product, replacing LibreChat.
- Signed, externally anchored audit hash chain for compliance-grade evidence.

## Sources

Pages consulted during the 2026-12-03 discussion.

- [Zernio social media API](https://zernio.com/social-media-api)
- [Hindsight on Thoughtworks Radar](https://www.thoughtworks.com/radar/languages-and-frameworks/hindsight) · [Hindsight ACL 2026 paper](https://aclanthology.org/2026.acl-demo.27.pdf)
- [Twilio and HIPAA](https://www.twilio.com/en-us/hipaa) · [Courier: is Twilio HIPAA compliant](https://www.courier.com/blog/is-twilio-hipaa-compliant)
- [Composio BAA](https://composio.dev/legal/baa)
- [Claude BAAs for commercial customers](https://support.claude.com/en/articles/8114513-business-associate-agreements-baa-for-commercial-customers.md)
- [Hermes Agent docs](https://hermes-agent.nousresearch.com/docs) · [OpenWorker](https://github.com/andrewyng/openworker) · [agentes.chat overview](https://www.scriptbyai.com/agentes-chat-slack-alternative/) · [Mastra: multi-user agents](https://mastra.ai/blog/building-multi-user-multi-channel-agents)
- [Google Research: MedGemma 1.5 and MedASR](https://research.google/blog/next-generation-medical-image-interpretation-with-medgemma-15-and-medical-speech-to-text-with-medasr/) · [MedGemma model card](https://developers.google.com/health-ai-developer-foundations/medgemma/model-card)
- [NASSCOM: HIPAA Is Dead (Jul 2026)](https://community.nasscom.in/communities/application/hipaa-dead-heres-what-indian-healthcare-apps-need-instead) · [PIB: DPDP Rules 2025](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf) · [Mondaq: health data and the DPDP Act](https://www.mondaq.com/india/healthcare/1722484/health-data-the-dpdp-actnavigating-indias-healthcare-privacy-frontier) · [KPMG: DPDP in healthcare](https://kpmg.com/in/en/insights/2025/12/the-privacy-prescription-impact-of-dpdp-act-and-rules-in-healthcare-and-life-sciences-sector.html)

Round 3: [GoHighLevel: Voice AI outbound calling](https://gohighlevelassist.freshdesk.com/support/solutions/articles/155000006598-voice-ai-outbound-calling) · [FCC: AI-generated voices in robocalls](https://www.fcc.gov/document/fcc-makes-ai-generated-voices-robocalls-illegal) · [TRAI: TCCCPR amendment, Feb 2025](https://cms.trai.gov.in/sites/default/files/2025-02/PR_No.11of2025.pdf) · [TRAI 1600 and 140 series clarification](https://www.scconline.com/blog/post/2026/07/18/trai-clarifies-1600-and-140-series-number-framework/)

Round 5: [Reuters via Yahoo: Finance Ministry asks staff to avoid AI tools](https://www.yahoo.com/news/indias-finance-ministry-asks-employees-052711683.html) · [Business Today: government employees asked to stop using AI tools on official devices](https://www.businesstoday.in/technology/news/story/govt-employees-asked-to-stop-using-ai-tools-like-chatgpt-deepseek-on-official-devices-heres-why-463483-2025-02-05)

Round 7: [Higgsfield API help](https://higgsfield.ai/creator-hub/help-center/integrations/what-is-the-higgsfield-api) · [ElevenLabs MCP server docs](https://elevenlabs.io/docs/eleven-api/resources/mcp-server)

Round 8: [Stanford HAI: legal AI models hallucinate in 1 out of 6 (or more) queries](https://hai.stanford.edu/news/ai-trial-legal-models-hallucinate-1-out-6-or-more-benchmarking-queries) · [Magesh et al., Hallucination-Free? (paper)](https://arxiv.org/abs/2405.20362)

Round 9: [Unbrowse](https://github.com/unbrowse-ai/unbrowse) · [Integuru](https://github.com/Integuru-AI/Integuru) · [workflow-use](https://github.com/browser-use/workflow-use) · [Browser Use](https://github.com/browser-use/browser-use) · [Stagehand](https://github.com/browserbase/stagehand) · [Playwright MCP](https://github.com/microsoft/playwright-mcp) · [Steel Browser](https://github.com/steel-dev/steel-browser) · [Skyvern](https://github.com/Skyvern-AI/skyvern)

Round 14: [ai-memory](https://github.com/akitaonrails/ai-memory) · [aimemory.sh browse](https://aimemory.sh/browse/) · [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) · [Wanderloots: How I give Hermes coding powers (video)](https://www.youtube.com/watch?v=BDdy1MamCfE)

Round 15: [Supabase HIPAA compliance](https://supabase.com/docs/guides/security/hipaa-compliance) · [Supabase Edge Function limits](https://supabase.com/docs/guides/functions/limits) · [OpenRouter zero data retention](https://openrouter.ai/docs/guides/features/zdr.md) · [OpenRouter DPA](https://openrouter.ai/data-processing-agreement) · [Stripe India account requirements](https://support.stripe.com/questions/details-needed-to-create-an-account-with-stripe-in-india)

Round 18: [ICOR with Tom: Claude just replaced every productivity app I use (video)](https://www.youtube.com/watch?v=Wzv_cSUvxgA)

Round 20: [TanStack Table](https://github.com/TanStack/table) · [React Query Builder](https://github.com/react-querybuilder/react-querybuilder) · [AG Grid](https://github.com/ag-grid/ag-grid) · [Meilisearch](https://github.com/meilisearch/meilisearch) · [Typesense](https://github.com/typesense/typesense) · [Zero (Rocicorp)](https://github.com/rocicorp/mono) · [ElectricSQL](https://github.com/electric-sql/electric) · [Yjs](https://github.com/yjs/yjs) · [Automerge](https://github.com/automerge/automerge)

Round 24: [mlx-tune (PyPI)](https://pypi.org/project/mlx-tune/) · [unsloth-mlx (GitHub)](https://github.com/luongnv89/unsloth-mlx) · [ABDM forum: certification levels](https://devforum.abdm.gov.in/t/what-are-any-certification-levels/2850) · [ABDM forum: implementing M3](https://devforum.abdm.gov.in/t/how-to-implement-m3/7537)

Round 25: [Langfuse (GitHub)](https://github.com/langfuse/langfuse) · [Promptfoo (GitHub)](https://github.com/promptfoo/promptfoo) · [Wanderloots: How I give Hermes coding powers (video)](https://www.youtube.com/watch?v=BDdy1MamCfE)

Round 26: [Claude Code plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces) · [Claude Code /goal](https://code.claude.com/docs/en/goal) · [GitHub: Claude and Codex on Agent HQ](https://github.blog/news-insights/product-news/pick-your-agent-use-claude-and-codex-on-agent-hq/) · [Linear cloud coding agent](https://linear.app/docs/linear-cloud-coding-agent) · [Codex in Linear](https://developers.openai.com/codex/integrations/linear) · [CodeRabbit plans](https://docs.coderabbit.ai/management/plans) · [Grok Build open source](https://x.ai/news/grok-build-open-source) · [Hermes on a VPS 24/7](https://cybernews.com/best-web-hosting/how-to-install-hermes-agent-on-a-vps/)

Round 29: [OpenWorker](https://openworker.com/) · [OpenWorker on GitHub](https://github.com/andrewyng/openworker) · [Harness SDK README](https://github.com/andrewyng/openworker/blob/main/harness/README.md)

Round 30: [Hermes docs](https://hermes-agent.nousresearch.com/docs) · [Hermes email](https://hermes-agent.nousresearch.com/docs/user-guide/messaging/email) · [Hermes security](https://hermes-agent.nousresearch.com/docs/user-guide/security) · [Hermes memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) · [Hermes on GitHub](https://github.com/nousresearch/hermes-agent) · [Nous Portal](https://portal.nousresearch.com/) · [Nous privacy policy](https://portal.nousresearch.com/privacy)

Round 35: [Gemini API terms](https://ai.google.dev/gemini-api/terms) · [Vertex AI data governance](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/data-governance) · [Vertex AI zero data retention](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/vertex-ai-zero-data-retention) · [OpenRouter zero data retention](https://openrouter.ai/docs/guides/features/zdr) · [OpenRouter privacy and logging](https://openrouter.ai/docs/guides/features/privacy-and-logging)
