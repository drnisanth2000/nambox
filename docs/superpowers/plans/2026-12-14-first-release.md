# First release — build plan and tickets

> **For agentic workers:** this is the *master* plan. It cuts the first
> release into tickets. Each ticket becomes one GitHub issue (Task contract
> template), one branch and one pull request. Before building a ticket, write
> its own step-by-step plan in `docs/superpowers/plans/` (superpowers
> writing-plans), then build it with superpowers subagent-driven-development
> or executing-plans.

**Goal:** build what `docs/superpowers/specs/2026-12-14-mvp-design.md`
describes: the owner's personal Gmail is read into NamBox, sorted into
workspaces by tag, suggestions come from rules and the codebook AI side by
side, nothing leaves without approval, and PDFs are filed by the Mac app.

**Spec:** `docs/superpowers/specs/2026-12-14-mvp-design.md` (read first).
Data contract: brief §11. Decisions: brief §4.K, rows 179–229.

**Success test (from the spec):** the ~400 unread mails sorted within a week
of switching NamBox on, and no new PDFs in Downloads.

## How this plan is used

- **42 tickets:** Start (S1–S2) plus six build streams (A1–A7, B1–B6,
  C1–C9, D1–D6, E1–E8, F1–F4).

- **One ticket = one issue = one branch = one pull request.** The issue copies
  the ticket below into the Task contract template.
- **Every ticket has a concrete check.** The check is a command that must pass
  (`npm test`, a named test file, `docker compose config`, …) or, for owner
  tasks, a thing the owner can see. The owner can run `/goal` on a ticket
  with its check as the goal.
- **Streams run in parallel.** Up to four agents at once, one ticket each,
  in different folders. A ticket starts only when everything in its
  *Depends on* line has merged.
- **The order is not fixed** (decision 219). The owner may move a ticket
  earlier or later; the *Depends on* lines are the only hard order.

## Rules for every ticket

These repeat AGENTS.md and the spec; a reviewer checks each one.

- **Synthetic data only.** Test mails, names, addresses and PDFs are made up
  (`[CLINIC NAME]`, `vendor@example.test`). No real mail, ever, including
  in a cloud agent or a test log.
- **No secrets in the repository.** Real passwords and keys exist only on the
  server and in the Mac Keychain. Tests use fake values.
- **Nothing leaves without an approved proposal.** Every Gmail change, send,
  file save, file delete and hand-off is an action proposal (§11.8). No AI
  call sits in the path of an approval.
- **Every table:** tenant id, row-level security, writes through versions and
  the audit log (§11.1, §11.4, §11.5).
- **Packages:** only those in the spec's "Dependencies requested" table,
  plus `typescript` and `vitest` on the server (row 232). Anything else: stop
  and ask in the pull request.
- **Provisional shapes** keep a `// PROVISIONAL:` comment naming the open item.
- **Tests:** a weakened test is never the fix. Postgres tests run against a
  real Postgres (Testcontainers).
- **Stop and ask** on a schema or security change outside the ticket, anything
  destructive, deployment, or an Open item in the brief.

## Folders

| Folder | What lives there | Created by |
| --- | --- | --- |
| `web/` | the React client (exists) | PR 34 |
| `server/` | the NamBox server: one TypeScript program in sections | A1 |
| `server/src/db/` | schema, migrations, RLS | A2 |
| `server/src/records/` | versions, proposals, approvals, audit | A3 |
| `server/src/mail/` | mail in and mail out | B1 |
| `server/src/ai/` | gate, codebook, leak check, OpenRouter | C1 |
| `server/src/rules/` | rules, patterns, learning | C6 |
| `server/src/study/` | the side-by-side study and budgets | C7 |
| `server/src/pdf/` | PDF proposals and parsing on the server | D3 |
| `presidio/` | the Presidio container and Indian ID detectors | C2 |
| `mac/` | the Electron app and its local helper | D1 |
| `deploy/` | Docker compose, backup scripts, runbook | F1 |

## The streams at a glance

| Stream | Tickets | First ticket that can start |
| --- | --- | --- |
| 0 — Start | S1, S2 | now |
| A — Server core and records | A1–A7 | A1 now |
| B — Mail in and out | B1–B6 | after A3 |
| C — Codebook, AI and the study | C1–C9 | C1 after A1 |
| D — Mac app and PDFs | D1–D6 | D1 now |
| E — Screens | E1–E8 | E1 after A7 |
| F — Hosting | F1–F4 | F1 after A1 (owner measures now) |

### Suggested waves (four agents)

| Wave | Agent 1 | Agent 2 | Agent 3 | Agent 4 |
| --- | --- | --- | --- | --- |
| 1 | A1 server scaffold | A7 contract extension (web) | D1 Mac shell | S1 + S2 |
| 2 | A2 database | C1 gate | C2 Presidio + encoder | F1 compose file |
| 3 | A3 proposals | A6 secrets | C3 leak check | E1 Today |
| 4 | A4 HTTP API | C4 patient case question | E3 approval cards | E2 Inbox |
| 5 | A5 passkey login | B1 mail import | C5 OpenRouter | C6 rules |
| 6 | D2 pairing | B2 live mail | C7 study | B3 Gmail changes |
| 7 | D3 PDF proposals | B4 sending | C8 budgets | E4 Outbox |
| 8 | D4 filing | B5 clean-up | C9 model test | B6 tag ↔ label |
| 9 | D5 folder clean-up | F2 tunnel + Arm64 images | F3 backups | E5 Clean-up list |
| 10 | D6 hand-off | E6 Rules | E7 Settings | E8 First-run setup |
| 11 | F4 go-live (owner) | | | |

Every ticket in a wave has all of its *Depends on* tickets in earlier waves.
If a dependency has not merged yet, the ticket waits; the table is a guide,
the *Depends on* line is the rule.

---

## Stream 0 — Start

### S1. Licence and contributing note
- **Outcome:** `LICENSE` holds the AGPL-3.0 text; `CONTRIBUTING.md` says
  contributions need a signed contributor agreement, and names the paid
  licence and the NamBox trademark.
- **Size:** Tiny. **Depends on:** nothing.
- **In scope:** `LICENSE`, `CONTRIBUTING.md`, one line in `README.md`.
- **Check:** `test -f LICENSE && grep -q "GNU AFFERO GENERAL PUBLIC LICENSE" LICENSE && test -f CONTRIBUTING.md`.
- **Brief:** licence decision (round 96).

### S2. Telemetry STATUS.md entry
- **Outcome:** `STATUS.md` names telemetry's scope and the owner's
  authorization (rounds 76–77, amended by 222–225 and 228–229), so the first telemetry
  row may be written.
- **Size:** Tiny. **Depends on:** nothing.
- **In scope:** `STATUS.md` only.
- **Also states the analysis rule:** results are read as a series by
  blocks of 100 mails, and no curve is fitted until there are five blocks.
- **Must merge before A2:** the brief puts this entry between the telemetry
  schema and week zero.
- **Check:** `grep -q "Telemetry" STATUS.md && grep -q "blocks of 100" STATUS.md`;
  the owner reads it and agrees in the pull request.
- **Brief:** telemetry schema, "Still owed before the first row".

---

## Stream A — Server core and records

### A1. Server scaffold with CI
- **Outcome:** `server/` is a Node 22 TypeScript program on Hono with a
  `/health` route, its own tests, and a `server` job in CI.
- **Size:** One session. **Depends on:** nothing.
- **In scope:** `server/` (new), `.github/workflows/checks.yml`.
- **Must not change:** `web/`.
- **Check:** in `server/`: `npm run typecheck && npm test` passes; a test
  calls `/health` and gets `200 {"ok":true}`; the CI `server` job is green.
- **Packages:** `hono`, `zod` (design's table); `typescript` and `vitest`,
  approved by the owner for the server (row 232).

### A2. Database: tenants, versions, audit, row-level security
- **Outcome:** migrations create the tenant, record, version and audit tables
  of §11.1, §11.4 and §11.5. The app connects as a role without RLS bypass and
  sets the tenant per transaction. The telemetry schema exists, append-only
  with its one allowed update (object id to null).
- **Size:** Several sessions. **Depends on:** A1, S2.
- **In scope:** `server/src/db/`, `server/drizzle/`.
- **Check:** `npm test -- db` passes, including:
  - tenant B cannot read or write tenant A's rows;
  - a record change without a version row fails;
  - every version row has an audit event;
  - updating any telemetry column other than object id fails.
- **Packages:** `postgres`, `drizzle-orm`, `drizzle-kit`, `testcontainers` (dev).
- **Stop and ask if:** §11 does not settle a column.

### A3. Proposals and approvals on the server
- **Outcome:** content proposals (§11.3) and action proposals (§11.8) work on
  the server exactly as in the stand-in: hash binding, the five 409 codes,
  expiry windows, idempotency keys, the kill switch (178), receipts.
- **Size:** Several sessions. **Depends on:** A2.
- **In scope:** `server/src/records/`; may move the stand-in's tests into a
  shared contract suite under `web/src/api/` that both run.
- **Check:** the shared contract suite passes against **both** the stand-in
  (`cd web && npm test`) and the server (`cd server && npm test -- contract`).
  Includes: lost response then retry writes once; expired-but-pending refused;
  one moved record fails a three-item batch; kill switch on still refuses.
- **Keep provisional:** the stand-in's `// PROVISIONAL:` comments carry over,
  including the five-key content hash, which the brief has not settled.

### A4. The §11.7 API over HTTP, and the web client on it
- **Outcome:** the server serves the §11.7 API and the built web client at one
  address (147). The web client has an `HttpApi` beside `StandInApi`; a build
  setting picks one. Every method A7 added has an HTTP route: A4 implements
  first-run setup itself; each other route answers `501 not_built` until its
  owning ticket implements it (rules C6, study C7, budgets C8, devices D2,
  tag click B6, decode card C5).
- **Size:** One session. **Depends on:** A3, A7.
- **In scope:** `server/src/web/`, `server/src/setup/`, `web/src/api/http/`.
- **Check:** the shared contract suite passes through `HttpApi` against a
  running test server, including first-run setup; every A7 method has a route
  (a test lists them); `cd web && npm run build` still passes with the stand-in.
- **Owning tickets:** C5, C6, C7, C8, D2 and B6 each replace their `501`
  routes and pass their methods' contract tests through `HttpApi`.

### A5. Passkey login
- **Outcome:** the owner signs in with a passkey (Touch ID, Face ID). Every
  API route except login needs a session. Devices can be revoked.
- **Size:** One session. **Depends on:** A4.
- **In scope:** `server/src/auth/`, `web/src/screens/Login*`.
- **Check:** `npm test -- auth` passes: no session → 401 on every route;
  a revoked session → 401; a test registers and signs in with a simulated
  authenticator.
- **Packages:** `@simplewebauthn/server`, `@simplewebauthn/browser`.
- **Stop and ask:** this is a security boundary; the owner reviews it.

### A6. Encrypted secrets
- **Outcome:** the Gmail app password and the OpenRouter key are stored
  encrypted in Postgres. The key comes from one place at start-up: Oracle's
  vault on the server, a fake key in tests. Secrets never reach a log.
- **Size:** One session. **Depends on:** A2.
- **In scope:** `server/src/secrets/`.
- **Check:** `npm test -- secrets` passes: the stored value is not the plain
  value; a test captures all log output while saving and using a secret and
  finds no trace of it; a wrong key fails to decrypt.
- **Stop and ask:** security boundary; how the vault is read is confirmed
  with the owner in F2.

### A7. Contract extension: actions, screen methods and routes
- **Outcome:** one ticket settles every shape the parallel work will share,
  so no two agents invent their own:
  - `ActionType` covers the nine Gmail actions (reply, archive, label
    add/remove, mark read/unread, draft, new mail, forward, Trash, delete
    forever), batch Trash and its undo, PDF filing, file clean-up and the
    Agent hand-off, each with typed parameters;
  - new `NamBoxApi` methods and types, marked `// PROVISIONAL:` where the
    brief has not settled them: rules (list, create, edit, switch off,
    delete); the side-by-side study (both proposals, display order, the
    blind-tenth flag); the decode-mismatch card (coded payload, the unmatched
    code, map it, mark made up, try another model); budgets and the budget
    question; first-run setup; paired devices and revoke; the tag click
    (the `owner_edit` plus its label action proposal, from one call);
  - the stand-in answers all of them with synthetic data;
  - `router.tsx` and `Sidebar.tsx` get one route and placeholder per new
    screen (Inbox, Approvals, Outbox, Clean-up, Rules, Settings, First-run
    setup), so the E tickets each change only their own screen folder.
- **Size:** Several sessions. **Depends on:** nothing (web only).
- **In scope:** `web/src/api/contract.ts`, `web/src/api/standin/`,
  `web/src/app/router.tsx`, `web/src/app/Sidebar.tsx`, placeholder screens.
- **Check:** `cd web && npm test` passes, with new tests: each action type's
  parameters are checked; batch Trash's hash covers exactly the ticked mails;
  delete forever refuses more than one mail; every new method has a stand-in
  test; every new route renders its placeholder.

---

## Stream B — Mail in and out

All mail tests run against a pretend IMAP/SMTP mailbox written in the tests
(owner, 2026-12-14), seeded with synthetic mails. No new package. A manual check against a real mailbox happens only in F4, by
the owner.

### B1. Mail import: unread first
- **Outcome:** NamBox logs in to Gmail through one mail-login interface (app
  password now, OAuth later), imports the unread mail first and then new
  mail, without marking anything read. Each mail is a record with versions;
  attachments are recorded by name, size and type only.
- **Size:** Several sessions. **Depends on:** A3, A6.
- **In scope:** `server/src/mail/in/`, `server/src/mail/login/`.
- **Check:** `npm test -- mail/in` passes: 400 synthetic unread mails import
  as 400 records; after import the fake mailbox still shows them unread;
  running import twice makes no duplicates, including after a folder move or
  a UIDVALIDITY change (matched by Message-ID); attachment bytes are not
  stored.
- **Packages:** `imapflow`, `mailparser`.

### B2. Live mail and changes made in Gmail
- **Outcome:** new mail arrives within about a minute (IMAP IDLE, polling
  fallback). Reads, archives, labels and deletions done in the Gmail app come
  in as new versions with source `import`.
- **Size:** One session. **Depends on:** B1.
- **Check:** `npm test -- mail/live` passes: a mail added to the fake box
  appears within the test's time limit with IDLE off (polling) and on; a flag
  changed in the fake box becomes an `import` version with an audit event; a
  label change marked in a test fixture as NamBox's own write is recognised as
  its own echo and makes no extra version (B6 tests the real write and echo).
- **In scope:** `server/src/mail/in/`.

### B3. Approved changes to Gmail
- **Outcome:** approved action proposals for archive, labels, read state,
  Trash and delete forever run against Gmail and write a receipt; the
  local record changes only through a version carrying that audit event id.
  Approval leaves the action approved with no outcome; the runner writes
  "done" or "failed" once Gmail answers (decision 245). Delete forever also
  empties the mail's older versions, the proposal snapshots and settled
  actions about it, and clears its telemetry link, through the one audited
  erasure path; audit_events is never touched (decision 246). Saving a draft
  moved to B4.
- **Size:** Several sessions. **Depends on:** B1, A7.
- **In scope:** `server/src/mail/out/`.
- **Check:** `npm test -- mail/out` passes: nothing reaches the fake box
  without an approved proposal; with the kill switch on, nothing runs; a
  failed IMAP call gives a failed receipt and no local change; delete forever
  leaves a tombstone and an audit event without content, and no older copy
  of the mail keeps its text; an ordinary update cannot change a version.

### B4. Sending: reply, new mail, forward
- **Outcome:** approved sends go out over SMTP from the address the mail was
  sent to (send-as). If that address is not a send-as in Gmail the card cannot
  be approved until the owner fixes it or switches this reply to the personal
  address (which changes the action hash). The sent copy is found in Sent and
  attached to the receipt. A reply takes the answered mail's tags. Saving a
  Gmail draft (`mail.save_draft`) is built here too, moved from B3, and stays
  its own approved action.
- **Size:** One session. **Depends on:** B3.
- **In scope:** `server/src/mail/out/`.
- **Packages:** `nodemailer`.
- **Check:** `npm test -- mail/send` passes: missing send-as → approval
  refused; switch → new hash; the receipt links the Sent copy; the reply
  carries the original's tags; a draft reaches Gmail only after its own
  approval.

### B5. Clean-up list: batch Trash and undo
- **Outcome:** one approval moves exactly the ticked mails to Gmail Trash,
  one receipt each; a mail already gone is recorded as "already gone"; undo is
  its own action proposal.
- **Size:** One session. **Depends on:** B3.
- **Check:** `npm test -- mail/cleanup` passes: a mail that arrives after the
  list was shown is not moved; one failure does not stop the rest; undo needs
  its own approval; the kill switch blocks both; a sender always left ticked
  gets an "always clean up" rule offered; a sender the owner keeps unticking
  stops being suggested; undo after a mail was purged from Gmail Trash
  records "already gone" for that mail and carries on with the rest.
- **In scope:** `server/src/mail/out/`, `server/src/rules/` (the offered rule).

### B6. Workspace tags and Gmail labels
- **Outcome:** the owner's tag click commits the tag at once (`owner_edit`)
  and creates the matching label change as an action proposal approved by the
  same click; with the kill switch on, it waits as "waiting: kill switch" and
  is never approved on its own later. Labels for workspace tags sync both ways.
- **Size:** One session. **Depends on:** B3, B2, A4.
- **Check:** `npm test -- mail/tags` passes, covering kill switch on and off,
  and a label added in Gmail becoming a tag; the label NamBox writes after a
  tag click comes back through B2's sync as an echo and makes no extra
  version.
- **In scope:** `server/src/mail/`, `server/src/records/` (the tag click).

---

## Stream C — Codebook, AI and the study

All tests use synthetic mails in `server/test/fixtures/mail/`, including
synthetic patient mails written for tests (no real case, ever).

### C1. The gate: ordinary, patient or unsure
- **Outcome:** plain code sorts each mail; unsure counts as patient.
- **Size:** One session. **Depends on:** A1.
- **In scope:** `server/src/ai/gate/`, test fixtures.
- **Check:** `npm test -- ai/gate` passes on at least 60 synthetic mails
  (20 each kind); every patient fixture is caught (no patient mail classed as
  ordinary), and every unsure fixture is treated as patient. One click marks
  a wrong guess either way (decision 210); a test shows the correction is
  recorded and the same mail shape is gated the owner's way next time.

### C2. Presidio and the encoder
- **Outcome:** a Presidio container with Indian ID detectors (PAN, GSTIN,
  Aadhaar, phone, account numbers) answers only the server. The encoder turns
  people and organisations into fresh codes per request, puts roles in their
  own field, bands amounts and dates, and drops quasi-identifiers.
- **Size:** Several sessions. **Depends on:** A1.
- **In scope:** `presidio/`, `server/src/ai/encode/`.
- **Check:** `npm test -- ai/encode` passes: two requests about the same
  sender get different codes; no fixture's name, address or number appears in
  the encoded request; the Presidio image builds for Arm64
  (`docker buildx build --platform linux/arm64 presidio/`).

### C3. Leak check (fails closed)
- **Outcome:** before anything leaves, plain code scans the request for every
  name and address in its codebook and the ID patterns; any hit blocks the
  request and records the block. Patient requests use the stricter set.
- **Size:** One session. **Depends on:** C2.
- **Check:** `npm test -- ai/leak` passes: a planted name, a planted phone, a
  name with odd spacing, all block; an error inside the checker blocks too.

### C4. Patient mail as a generic case question
- **Outcome:** plain code builds the case question (age band, sex, clinical
  sentences after Presidio, relative dates); if it cannot isolate the clinical
  sentences, nothing is sent and the mail is marked "no AI help: could not be
  made anonymous". Patient records are stored as `phi`.
- **Size:** One session. **Depends on:** C1, C3.
- **Check:** `npm test -- ai/patient` passes on synthetic patient mails:
  signatures, greetings and quoted threads never appear in the question;
  unclear mails fail closed.

### C5. OpenRouter: ask, validate, decode
- **Outcome:** requests go to OpenRouter only with zero data retention set
  (otherwise not sent), ask closed questions with fixed answer lists, and are
  schema-checked. Answers outside the owner's lists are kept and shown as "new
  suggestion". Codes are decoded on the server; an unmatched code goes to the
  owner with what was sent and what came back; a second try is a new request.
  The exact request and answer are stored per tenant under RLS (encrypted for
  patient mail).
- **Size:** Several sessions. **Depends on:** C3, A6, A4.
- **In scope:** `server/src/ai/ask/`, `server/src/ai/decode/`.
- **Check:** `npm test -- ai/ask` passes against a fake OpenRouter: no
  zero-retention flag → nothing sent; malformed answer → no suggestion;
  unknown code → owner card; a second try uses fresh codes, re-runs the leak
  check and goes through the budget (C8 adds the budget check; until then a
  stub that the test can switch to "refuse"). No test calls
  the real OpenRouter.
- **No lasting code map:** after a request ends, nothing stored maps a code
  to a real name. The decoder may remember spellings (`org 1` for `ORG_1`).
  A test checks the stored tables after a request for any code-to-name link.
- **Same request shape (decision 241):** every request is built in one fixed
  order, the parts that rarely change first (instructions, answer lists, the
  owner's general rules) and the mail's question last, so a model that caches
  can reuse that opening. The opening holds no name or address: a rule that
  names a sender is applied by NamBox before the call, or sent in the mail's
  own part under that request's fresh codes (C2, decision 198), never in the
  shared opening. A test checks two requests for different mails share the
  same opening, byte for byte, up to the mail's part; this proves the shape
  is consistent, not that the provider caches it. Whether a model caches
  (some need an explicit cache marker, some endpoints have none) is checked
  per model, and any saving is measured from the provider's reported cached
  tokens, not assumed.

### C6. Rules, patterns and learning
- **Outcome:** suggestions follow the order of authority (owner rule, learned
  rule, suggestion). After the same correction twice, NamBox offers "Always
  …?"; yes makes a visible rule. An overridden suggestion is not offered again
  for that case. Each suggestion says where it came from.
- **Size:** Several sessions. **Depends on:** A3, A4.
- **In scope:** `server/src/rules/`.
- **Check:** `npm test -- rules` passes: a suggestion never beats a rule; two
  identical corrections offer a rule, one does not; a switched-off rule stops
  applying.

### C7. The side-by-side study
- **Outcome:** each study mail gets an AI proposal and a rules proposal, shown
  in random recorded order with neutral labels; on a random 1 in 10 both stay
  hidden until the owner decides. One of the four outcomes is recorded per
  mail, with timing, in telemetry (content-free, `phi = false`). The study
  stops at 1,000 mails or 6 months.
- **Size:** Several sessions. **Depends on:** C5, C6, S2.
- **In scope:** `server/src/study/`, telemetry writes.
- **Check:** `npm test -- study` passes: over 10,000 simulated mails the
  hidden share is 10% ± 2% and left/right is 50% ± 2%; a hidden mail shows
  nothing before the decision; telemetry rows hold no mail text; mail 1,001
  is not in the study; a mail arriving after 6 months is not in the study;
  the day-30, day-60 and day-90 looks never end the study; patient (`phi`)
  mail is not counted toward the 1,000 and writes no telemetry row
  (decision 220).
  The share tests use a fixed random seed and a ±2% band, so they never fail
  by chance.

### C8. AI budgets
- **Outcome:** $50 ordinary and $50 study budgets, warning at 80%. Only the
  budget at its limit pauses; its calls wait, logged; the owner is asked on
  Today; declining pauses until next month; skipped study calls are protocol
  deviations; at month start paused calls run in arrival order. A second
  model try counts toward the budget. A study call still unsent when the
  study window ends is a protocol deviation, like a declined one.
- **In scope:** `server/src/study/`.
- **Size:** One session. **Depends on:** C7.
- **Check:** `npm test -- study/budget` passes, covering each bullet above.

### C9. Model choice test
- **Outcome:** a script runs the closed questions over the synthetic mail set
  with a few candidate models and with real-name versus coded text, and writes
  a short report. The builder picks the model; the report goes in
  `docs/superpowers/specs/`.
- **Size:** One session. **Depends on:** C5.
- **In scope:** `server/scripts/model-test/`, the report.
- **Check:** `npm run model-test -- --dry-run` passes in CI (no network); the
  owner runs it for real with the OpenRouter key and reads the report.
- **Stop and ask:** spending money on the real run.

---

## Stream D — Mac app and PDFs

### D1. Mac app shell
- **Outcome:** an unsigned Electron app that loads the NamBox web address;
  the sidebar's app tabs are greyed "Later" placeholders.
- **Size:** One session. **Depends on:** nothing.
- **In scope:** `mac/`.
- **Packages:** `electron`, `electron-builder`.
- **Check:** `cd mac && npm test` passes on Ubuntu CI. The unsigned `.dmg`
  for Apple silicon is built on a macOS runner (a separate CI job), or by the
  owner on the Mac; the owner opens it with right-click → Open.

### D2. Pairing and the helper's job channel
- **Outcome:** first-run pairs the Mac once; the device token and the
  Cloudflare Access service token live in the Keychain; the helper connects
  out to the server, takes approved jobs and reports back. Revoking either
  token cuts it off. The server never writes to the Mac.
- **Keychain:** use macOS's built-in `security` command (no new package);
  tests swap it for a fake. If that proves unworkable, stop and ask before
  any other route.
- **In scope:** `mac/src/helper/`, `server/src/devices/`.
- **Size:** Several sessions. **Depends on:** D1, A5.
- **Check:** `npm test -- pairing` (server) and `cd mac && npm test` pass: an
  unpaired helper gets nothing; a revoked token gets 401; a job is handed out
  once even with two helpers polling.
- **Stop and ask:** security boundary.

### D3. PDF proposals and server-side parsing
- **Outcome:** a mail with a PDF gets a filing proposal to a folder by rule
  (never Downloads or Desktop), named `yyyy-mm-dd_content-name.pdf`. A PDF
  without a password is parsed on the server by plain code into a short
  summary on the card; the bytes are not kept after the receipt.
- **Size:** Several sessions. **Depends on:** B1, A7.
- **In scope:** `server/src/pdf/`, synthetic PDFs in fixtures.
- **Packages:** `pdfjs-dist`.
- **Check:** `npm test -- pdf` passes: synthetic statements give the right
  date and name; Downloads is never proposed; a password PDF gets a card
  marked "date set after unlock"; import stores only the file's name, size
  and type; the summary step fetches the bytes from Gmail for that one parse
  and a test proves they are not kept.

### D4. Filing on the Mac
- **Outcome:** the helper saves the approved PDF, checks the written file's
  hash, and reports the path. Password PDFs are unlocked with the Keychain
  password, named by rule after unlocking, and refused if they point to a
  different folder. A delete-the-mail proposal runs only after a confirmed
  save; if filing fails, the mail is kept.
- **Size:** Several sessions. **Depends on:** D2, D3, B3.
- **Check:** tests in `mac/` and `server/` pass: hash mismatch → failed
  receipt and no delete; Mac offline → job waits; folder mismatch after
  unlock → nothing saved, new proposal; an unlocked PDF is never uploaded to
  the server (a test watches the helper's outgoing calls); two PDFs that
  would get the same name never overwrite each other or an existing file
  (the second gets a `-2` suffix, shown on the receipt).
- **Keychain:** PDF passwords are read with the same `security` command as
  D2.
- **In scope:** `mac/src/helper/`, `server/src/pdf/`.

### D5. Folder clean-up rule
- **Outcome:** each folder keeps one or two Indian financial years (April to
  March) by file-name date. NamBox proposes older files *it filed* as one list
  naming every file; nothing else is ever touched.
- **Size:** One session. **Depends on:** D4.
- **Check:** `npm test -- pdf/cleanup` passes: a file NamBox did not file is
  never listed; 31 March and 1 April fall in different years; nothing is
  deleted without approval.
- **In scope:** `server/src/pdf/`, `mac/src/helper/`.

### D6. Agent hand-off and Downloads counter
- **Outcome:** for statements and invoices, an approved "Prepare the Zoho
  import" starts the Agent project's local page if needed and opens it in the
  browser with the PDF. The helper counts new PDFs in Downloads each week,
  count only.
- **Size:** One session. **Depends on:** D4.
- **Check:** `cd mac && npm test` passes against a fake Agent page; the
  counter test proves it never opens or moves a file.
- **In scope:** `mac/src/helper/`, `server/src/pdf/`.
- **Note:** the matching change in the private Agent project is a separate
  task there, with the owner's approval. Nothing from it is copied here.

---

## Stream E — Screens

Built on the existing client. Each screen works on the stand-in first, so it
can start before the server is ready. New layouts are drawn on the canvas
first when the owner wants to see them.

| Ticket | Screen | Depends on | Check (`cd web && npm test` plus) |
| --- | --- | --- | --- |
| E1 | **Today:** unread left of the starting 400, waiting approvals, budget question, "waiting: kill switch" items | A7 | tests for each counter on stand-in data |
| E2 | **Inbox:** All workspaces and tag views, one mail in several views, suggestion card with its source, side-by-side display (hidden on the blind tenth) | A7 | a hidden study mail shows no proposal before the decision |
| E3 | **Approval cards:** every action type; Trash and delete forever say if recoverable; send-as warning; PDF card with path or "date set after unlock" | A7 | the shown hash is what is approved; delete forever has no batch control |
| E4 | **Outbox and receipts:** what was done, when, Gmail's answer | A7 | a failed receipt is shown as failed |
| E5 | **Clean-up list:** tick boxes, one approval, undo | A7 | unticking changes the hash |
| E6 | **Rules:** every rule, its source, edit, switch off, delete | A7 | a deleted rule asks for confirmation |
| E7 | **Settings:** kill switch, budgets, paired devices, accent | A7 | budget amounts are validated |
| E8 | **First-run setup:** workspaces and their addresses, PDF folders with years kept, Mac pairing | A7 | setup cannot finish without one workspace |

Each is **One session**. **In scope:** its own folder `web/src/screens/<Screen>/`
only; the route already exists from A7. **Must not change:** `contract.ts`
(a missing method goes back to a small contract pull request first). A screen
that needs a server method not yet built uses the stand-in until it is.

---

## Stream F — Hosting

Deployment is the owner's call (AGENTS rule 6). Agents write and test the
files; the owner runs them on the server.

### F1. Measure the server and write the compose file
- **Outcome (owner part):** the owner runs `free -h`, `nproc`, `uname -m` and
  `docker stats --no-stream` on the Oracle server and pastes the numbers into
  the issue (no secrets, no addresses).
- **Outcome (agent part):** `deploy/compose.yml` runs the NamBox server,
  Postgres 17, Presidio and `cloudflared` on their own network, no public
  ports, with memory limits summing to about 2 GB; Presidio starts on demand
  with one instance and one queue.
- **Size:** One session. **Depends on:** A1 (the owner's measuring can
  happen any time).
- **Check:** `docker compose -f deploy/compose.yml config` passes; a test
  proves two bursts of mail start only one Presidio. Building the images for
  Arm64 is checked in F2, once the server (A1) and Presidio (C2) images exist.

### F2. Cloudflare tunnel, Access and the vault key
- **Outcome:** a runbook in `deploy/README.md`: the tunnel to a NamBox
  subdomain, Cloudflare Access in front, a service token for the Mac helper
  only, and the encryption key read from Oracle's vault at start-up.
- **Size:** One session. **Depends on:** F1, A6, C2.
- **Check:** CI builds every image for `linux/arm64`; the owner follows the runbook; the NamBox address asks for the
  Cloudflare login and then the passkey; the helper's endpoints refuse a
  browser without the service token.
- **Stop and ask:** deployment and security; the owner does the server steps.

### F3. Backups and the weekly restore test
- **Outcome:** a nightly encrypted dump to Oracle object storage (14 nightly,
  8 weekly) and a weekly job that restores it into a scratch database and
  checks it.
- **Size:** One session. **Depends on:** F1.
- **Check:** `npm test -- backup` restores a dump into a test Postgres and
  finds the same row counts; the dump is unreadable without the key.

### F4. Go-live
- **Outcome:** the owner switches NamBox on with the real mailbox: first-run
  setup, import of the unread mail, first approvals.
- **Size:** One session. **Depends on:** everything above that the owner wants
  in the first day (at least A1–A6, B1–B4, C1–C8, D2–D4, E1–E3, E8, F1–F3). The
  study (C7, C8) is on from day one (row 228), so the starting unread pile
  enters it.
- **Check:** the owner sees the starting count on Today, approves one archive
  and sees it in Gmail, and one mail stays unread in Gmail until approved;
  the Mac pairs during first-run setup; one PDF from mail is approved and
  filed into its folder, and nothing new lands in Downloads. The folder
  clean-up rule (D5) is not needed on day one: it only removes old files.

---

## Questions for the owner (asked one at a time)

1. **Testing mail — decided (owner, 2026-12-14, row 230):** B-stream tests use a
   pretend mailbox written in the tests, with made-up mails. No new tool.
2. **Issues — decided (owner, 2026-12-14, row 231):** created after this plan is
   approved, in the First release milestone, 42 in all.
