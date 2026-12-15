# NamBox first release (MVP) — design

Status: **draft for the owner's approval.** Nothing here is built until the
owner approves this document in its pull request. It comes out of a
29-round grill with the owner on 2026-12-14 (brief round 96). Every owner
answer is recorded in `docs/product-notes-brief.md` §4.K in the same pull
request.

## Intent

NamBox's first release is the owner's own daily tool: one place where the
owner's personal Gmail arrives, is sorted into the owner's workspaces, gets
suggested actions, and leaves only after the owner approves. PDFs from mail are
filed where they belong instead of piling up in Downloads.

Why now, in the owner's words and choices:

- **Success in three months:** the ~400 unread mails sorted within a week of
  switching NamBox on, and no PDFs landing in Downloads.
- **Two papers:** the *codebook* (the AI learns only the role someone plays,
  never who they are) and *Cascade Learning* (work moving from AI to a learned
  model to rules over time). Both need clean measurement from the first day.
- **Selling is a real goal, other doctors first.** The first release is built
  for one person but on foundations that serve many: tenant scoping from day
  one, a licence chosen, a clean ownership record.

## Goals

1. Gmail in: unread mail first, then everything new, read continuously.
2. One inbox, "All workspaces"; NamBox proposes workspace tags; one mail can
   carry several tags; workspaces are views filtered by tag.
3. Suggestions from day one, in a fixed order of authority: the owner's rules,
   then learned rules the owner approved, then suggestions (pattern code and
   AI). The owner's choice always wins and is remembered.
4. AI from day one through the **codebook**: identities never leave the
   server; the AI sees roles and facts and answers closed questions.
5. Nine mail actions, each only after approval: reply, archive, add or remove
   a label, mark read or unread, save a draft to Gmail Drafts, new mail,
   forward, move to Trash, delete forever.
6. PDF filing: NamBox proposes a folder by rule (a Mac folder or a Google
   Drive folder), parses the PDF with plain code for a short summary, files on
   approval, and applies a "keep N financial years" clean-up rule.
7. Hand filed bank statements and invoices to the owner's Agent project
   without a terminal command.
8. A minimal Mac app (unsigned) and the same screens on phone and laptop
   browsers.
9. Measurement for both papers from the first mail.

## Non-goals (this release)

- Browser tabs inside the Mac app. The sidebar's app tabs stay greyed
  placeholders marked "Later".
- Other users, shared workspaces, billing, the clinic pack beyond the
  first-run setup.
- Alerts or notifications of any kind (owner: none).
- A private AI on the server or the Mac. All AI goes through OpenRouter.
- Parsing PDFs on the server overnight (next step, see "After the first
  release").
- Sending anything to Zoho directly. NamBox hands PDFs to the Agent project;
  the owner still uploads to Zoho.
- Old mail beyond the starting unread set (later, in steps).
- A signed or notarised Mac app, a Windows app, a native phone app.
- OAuth for Gmail (before selling, not now).

## Anti-goals — failure even if it works

- Anything reaches Gmail, a folder or a person without the owner's approval
  (the only exception: tag changes the owner makes by hand, which are instant).
- A name, email address, phone number, account number or other identifier
  leaves the server inside an AI request.
- An email's text is ever treated as an instruction to NamBox.
- The Gmail app password is readable by Hermes, n8n, the website or any other
  program on the shared server, or appears in a log or a backup in the clear.
- A suggestion silently overrules a rule the owner set.
- A file is deleted, or a mail deleted forever, without one explicit approval
  that names it.
- Day-one data that the papers cannot use because it was not recorded.

## Approaches considered

**How the server is built** (owner chose A):

| | Approach | Trade-off |
| --- | --- | --- |
| **A** | One server program in sections (mail in, mail out, codebook and AI, rules and learning, records and approvals), in Docker beside its database and the Cloudflare tunnel, same language as the web client | Simplest to build, run, back up and debug; four agents work on separate sections; any section can be split out later. A bad crash restarts the whole program for a few seconds; nothing is lost because work waits in the database. Matches decision 18 |
| B | Several small programs talking to each other | Each fails and scales alone, but far more to set up, watch and secure for one mailbox |
| C | n8n does the mail work, NamBox only screens and approvals | Fastest demo, but n8n would hold the Gmail password, approval checks would live outside NamBox, and n8n's licence conflicts with AGPL |

**How NamBox logs in to Gmail** (owner chose A):

| | Approach | Trade-off |
| --- | --- | --- |
| **A** | Gmail app password, stored encrypted with its key in Oracle's key vault; the mail-login section is swappable; OAuth with Google's review before the first paying doctor | Set once, works quietly; full mailbox access, so "approval only" is NamBox's promise, not Google's |
| B | OAuth in Google's testing mode | No stored password, revocable, but the owner signs in every 7 days |
| C | OAuth with Google's review now | Proper, but weeks and a yearly paid security assessment before first use |
| D | Composio or a similar middleman | No review, no weekly sign-in, but mail passes through a third party outside India; free self-hosted tools (Nango) do not remove the review |

## Constraints

- Everything in AGENTS.md: synthetic data only in the repository, no secrets
  in tracked files, nothing sends without an approved proposal, no AI call in
  the request path of an approval, tenant scoping and row-level security on
  every table, every write through versions and the audit log.
- The week-zero contracts of brief §11 (versions, proposals, audit, RLS,
  registry, API, action proposals, builder) are the data contract. The web
  client already built (PR 34) copies §11.7 and is the client for this server.
- Server: the owner's Oracle Cloud server (pay-as-you-go, India region, 2 Arm
  cores, 12 GB memory or possibly as little as 5 GB) already runs the owner's website, Hermes, n8n and
  agentes.chat, managed with CloudPanel. NamBox must not disturb them.
- Domains on Cloudflare.
- Owner review time: 10+ hours a week. Builders: Claude and Codex; reviewers
  include CodeRabbit on its free plan (233, replacing a paid seat).
- Licence: AGPL, plus a paid commercial licence, plus the NamBox trademark.

## The design

### 1. Shape

Three parts:

- **NamBox server** (approach A): one TypeScript program on Node 22 with five
  sections — *mail in*, *mail out*, *codebook and AI*, *rules and learning*,
  *records and approvals* — plus a small web layer that serves the existing
  React client and the §11.7 API at one address (147). Runs in Docker with
  Postgres and `cloudflared`, as one compose project beside CloudPanel.
  CloudPanel keeps managing the other sites and MySQL; it does not manage
  NamBox.
- **Web client:** the React app from PR 34, now talking to the real server
  instead of the stand-in. Same screens on laptop and phone (adaptive, round
  89).
- **Mac app:** Electron (round 85), unsigned. It shows the same web client
  and adds a **local helper** that does what only the Mac can: save PDFs into
  Mac and Drive-for-desktop folders, keep PDF passwords in the Keychain, start
  the owner's Agent project, and count new PDFs in Downloads.

### 2. Records, workspaces and tags

- Every mail is a record in the tenant's database (§11.1 versions, §11.4
  audit). One tenant for now; tenant id on every row from day one.
- **"All workspaces"** holds everything. A workspace (Company, College,
  Clinic, …; decision 13) is a **view filtered by tag**. A mail with one tag
  shows in that workspace and in All; with two tags, in both and in All; with
  none, only in All. One record, never copies.
- Work done inside a workspace (a reply, a filed PDF) is saved with that
  workspace's tag. A reply takes the tags of the mail it answers, wherever it
  was written.
- **Tag changes by the owner are instant**: one click to add, remove or swap,
  no approval screen. They are still versioned and audited, and they teach
  the rules (§4). The click follows the owner-edit pattern of decision 158,
  in two separate steps:
  1. The tag edit commits on its own: an `owner_edit` content proposal,
     created and committed by the click. The kill switch never blocks it
     (178).
  2. The matching Gmail label change is created as an action proposal. With
     the kill switch off, the same click approves it, so nothing reaches
     Gmail without the person (AGENTS rule 3) — the click is the approval.
     With the kill switch on, it stays **pending** in the action queue,
     marked "waiting: kill switch". After the switch is turned off, the
     owner approves it there, or refuses it. It is never approved
     automatically when the switch flips back.
- A view is a filter, not a lock. Sharing a workspace with another person is
  out of scope and needs its own rule before it exists.

### 3. Mail in

- IMAP over TLS to Gmail with an app password (approach A above).
- **Import order:** the current unread mail first (about 400), then
  everything new. Older mail later, in steps, never the whole 9.6 GB at once.
- Fetches never change Gmail: reading uses peek, so a mail stays unread in
  Gmail until an approved "mark read".
- New mail is picked up continuously (IMAP IDLE with a polling fallback),
  within about a minute.
- Attachments: name, size and type are recorded with the mail; the file stays
  in Gmail until a filing proposal is approved (§7).
- The mail-login section hides the method behind one interface so OAuth can
  replace the app password without touching anything else.

### 4. Sorting: rules, learning and suggestions

- **First-run setup** (owner's choice C): the owner names the workspaces and
  the email addresses that belong to each, and points to the main PDF folders
  (Mac or Drive) with each folder's "keep 1 or 2 financial years".
- **Order of authority, always:**
  1. a rule the owner set or confirmed;
  2. a learned rule the owner approved;
  3. a suggestion — from pattern code (sender, recipient address, subject
     words, attachment names) or from the AI (§5).
  A suggestion never overrules a rule. When the owner overrides a suggestion,
  the override is remembered and that suggestion is not offered again for
  that case.
- **Learning without hidden magic:** after the owner makes the same correction
  twice, NamBox offers "Always tag mail from this sender as Company?" A yes
  creates a visible rule. One **Rules** screen lists every rule, where it came
  from, and lets the owner edit, switch off or delete it.
- Each suggestion on screen says where it came from: your rule, learned rule,
  pattern, or AI.
- **Cascade Learning:** level 1 rules, level 2 a small model trained only on
  the owner's approved decisions (started after a few hundred decisions,
  roughly 3–6 weeks in; the training itself is the next step, the data
  collection starts now), level 3 the AI. Work graduates downward (97).

### 5. The codebook and the AI

The owner's invention and NamBox's headline feature. Pipeline, all on the
server except one step:

1. **Mail arrives — as data.** Its text is never an instruction. Even "delete
   all files" in a mail can at most become a suggestion awaiting approval.
2. **Gate.** Plain code classifies: ordinary mail, patient mail, or unsure.
   Unsure is treated as patient mail.
3. **Encode.**
   - Every person and organisation becomes a fresh, meaningless code for that
     one request (`ORG_1`, `PERSON_2`); codes are never reused across
     requests, so no profile of a code can build up.
   - Roles travel in a separate field (director, vendor, professor, patient).
   - Facts replace text where possible: amount bands, "GST added since the
     agreement: yes", "due in 5 days". Exact amounts and dates are banded or
     made relative.
   - Quasi-identifiers are dropped: city, rare titles, unusual industries,
     family details.
   - **Patient mail is sent as a generic case question**, never as blinded
     mail: age band, sex, symptoms and durations, relevant history, and the
     question ("probable diagnoses, standard treatment, draft a reply advising
     next steps"). The full original mail stays recorded in NamBox.
   - **How the case question is built without an AI:** plain code fills age
     band and sex where it can find them; the clinical sentences of the body
     go in after Presidio has removed names and places and dates have been
     made relative ("2 days ago"). Signatures, greetings, quoted threads and
     anything outside the clinical sentences are dropped.
   - **Fail closed:** if plain code cannot isolate clinical sentences, or the
     strict leak check finds anything, nothing goes to OpenRouter; the mail
     goes to the doctor marked "no AI help: could not be made anonymous".
4. **Leak check (fails closed).** Before sending, plain code scans the
   outgoing request for every name and address in that request's codebook
   and for phone, email, PAN, GSTIN, Aadhaar and account-number patterns. A
   hit blocks the request; the mail goes to the owner without an AI
   suggestion, and the block is recorded. Patient requests use a stricter
   pattern set.
5. **Ask (the only step off the server).** OpenRouter, with the
   zero-data-retention requirement set on every request. If that setting
   cannot be confirmed, NamBox does not send. The request asks **closed
   questions** with a fixed list of answers: workspace tags from the owner's
   list, action (save, reply, archive, delete, …), folder from the owner's
   list, urgency, tone, spam or useful, and a confidence for each. For
   patient case questions and reply drafts, free text is allowed in a
   separate field.
6. **Validate.** Output is schema-checked (106). An answer outside the
   owner's lists (a new tag, a new folder) is **kept and shown** on the card
   as "new suggestion, not in your list". The owner may accept it, which adds
   it to the list, or ignore it. It never acts on its own: anything that
   sends, deletes or files still needs approval (owner, round 97).
7. **Decode.** Codes in the answer are turned back into names on the server.
   A code that does not match the request's codebook goes **to the owner**:
   the card shows what was sent (in codes), what came back, and the code
   that did not match. The owner either picks the name it should map to
   or marks it as made up by the AI, and may send the mail to a different
   model for a second try.
   - "Recorded, so matching improves" means the decoder learns formats and
     spellings (for example the AI writing `org 1` for `ORG_1`) and gets
     better at spotting made-up codes. It **never** stores a lasting link
     from a code to a real identity: codes stay fresh per request.
   - A second try is a new request: it re-runs encoding and the leak check,
     and its cost counts toward the AI budget (222). Each case is
   logged for the codebook paper (owner, round 97).
8. **Propose.** The suggestion joins the rules' and patterns' suggestions in
   the order of §4, and the owner decides.
9. **Record.** For every mail: the exact outgoing request, the AI's answer,
   which level decided, the owner's final choice, and timing.

Supporting rules:

- **Study design: side by side** (owner, round 97; 228, 229). During the
  study every mail gets two proposals: one from the AI and one from NamBox's
  own rules and learning (owner rules, learned rules, pattern code). Rules
  learn from day one; nothing is held back from learning.
  - The two are shown in **random order** (left or right, recorded), with
    neutral labels, so position does not nudge the owner.
  - On a **random 1 in 10 mails both stay hidden** until the owner has
    decided, then both are shown before anything acts. This measures each
    source's accuracy free of anchoring. It replaces the earlier "hide the
    AI on 1 in 10".
  - For each mail one of four outcomes is recorded: both agreed with the
    owner, only the rules did, only the AI did, or neither (the owner chose
    something else).
  - Read weekly, these give the learning curve (the rules' share rising from
    day 1 to day 90) and the number of AI calls the rules could have
    replaced, without switching the AI off.
- **Clinical text on screen** is labelled "AI suggestion, not a medical
  opinion". A reply to a patient is never sent without approval. The record
  marks which parts the AI wrote and which the owner wrote.
- **AI budgets** (222, 223): $50 a month for ordinary AI use, warning at
  80%. During the study the AI is asked about every mail; those calls are
  charged to a separate study budget of $50 a month, outside that cap. When either budget is reached, NamBox asks the owner whether to spend
  more and acts on the answer:
  - **only the budget that reached its limit pauses.** The other keeps
    running: a study budget at its limit never pauses ordinary AI, and an
    ordinary budget at its limit never pauses study calls;
  - while the question waits, the calls charged to that budget pause (rules
    and the owner carry on); paused study calls are each logged as "waiting
    for the budget answer";
  - if the owner declines, that budget stays paused until the next month.
    Each study call skipped is a protocol deviation, reported as it happened
    and never back-filled;
  - an unanswered question stays on Today. At the start of a new month the
    budget resets, the question closes, and paused calls run in the order
    they arrived. A study call still unsent when the study window ends is
    a protocol deviation, like a declined one.
  Both amounts are changeable in Settings. The procedure is part of the
  pre-registration's dated amendment of 2026-12-14.
- **Model choice** is the builder's, by a small test on synthetic mails; the
  AI section sits behind one interface so the model and provider can change.
- No AI call ever sits in the path of an approval (AGENTS rule 3): AI only
  produces suggestions before the owner acts.

### 6. Actions and approvals

- The nine actions are **action proposals** (§11.8, decision 159): each holds
  the exact action and its parameters and an action hash; approval checks the
  hash shown to the owner; a receipt records what was done, when, to which
  mail, and Gmail's response. Content changes to NamBox records stay content
  proposals (§11.3).
- **Replies** go from the address the mail was sent to, using Gmail's
  "send as" (set up by the owner, decision 183). If that address is not
  set up as a send-as in Gmail, NamBox **does not fall back on its own**:
  - the reply card cannot be approved as it stands;
  - it says the address is missing from Gmail's send-as list, and offers two
    choices: set it up in Gmail and try again, or explicitly switch this one
    reply to the personal address;
  - switching changes the action and therefore its action hash, so the owner
    approves the reply as it will really go out.
- **Sending** uses SMTP to Gmail; the sent copy is confirmed in Gmail's Sent
  folder and attached to the receipt.
- **Changing Gmail** (archive, labels, read state, drafts, Trash, delete
  forever) uses IMAP. NamBox tags and Gmail labels are kept matching for the
  workspace tags.
- **Trash and delete forever:** the approval card says plainly whether the
  mail can be recovered. Delete forever is never batched: one mail, one
  approval. A deleted mail leaves a tombstone record and an audit event
  without its content.
- **Clean-up list** (owner, round 97): one screen lists the mails NamBox
  proposes to bin — spam, newsletters, promotions, old notifications — with
  sender, subject, date and a tick box each, ticked by default.
  - One approval moves every ticked mail to **Gmail Trash, never deletes
    forever**. The approval binds exactly the list shown (its hash); mail
    that arrives meanwhile is not swept in.
  - The card says Trash keeps mail for 30 days. Each mail gets its own
    receipt, and the batch can be undone from NamBox while still in Trash.
  - **Undo is its own outside action:** moving mail back out of Gmail Trash
    is an action proposal that needs its own approval. The kill switch
    blocks approving both the clean-up and its undo.
  - Senders the owner keeps unticking stop being suggested; a sender always
    binned gets an "always clean up" rule offered.
- **Kill switch** (178) blocks approval of every action proposal; refusals and
  the owner's own edits keep working.

### 7. PDFs

- When a mail has a PDF, NamBox proposes a destination by rule: a Mac folder,
  or a folder inside the Google Drive folder that Drive for desktop keeps on
  the Mac. Never Downloads or the Desktop.
- **Plain-code parsing** writes a short summary (sender, document type,
  amount, dates, for example "Axis CC statement, Nov 2026, due 5 Dec") filed
  with the record. **Where parsing runs:** a PDF without a password is parsed
  on the server by plain code before approval, so its summary is on the
  approval card; this means the server reads the attachment bytes from Gmail
  before approval (they are not kept after the receipt). A password-protected
  PDF is parsed on the Mac helper after approval, reusing the owner's Agent
  project readers where they fit, because PDF passwords live only in the Mac
  Keychain.
- **On approval** the Mac helper saves the file, confirms it (the written
  file's hash matches the attachment's), and the receipt records the path.
- **Deleting the mail waits for the filing.** If the owner also chose "delete
  the mail from Gmail", that is a second action proposal in the same card,
  approved together but receipted separately, and **it depends on the
  filing**:
  - the delete runs only after the filing receipt confirms the save;
  - while the Mac is off, the delete waits with the filing;
  - if filing fails, the delete never runs; the card comes back as
    "filing failed — mail kept", and the attachment stays in Gmail for a
    retry.
- **Unlocking stays on the Mac for the first release** (owner, round 97).
  Unlocked PDFs are not sent to the server to be processed while the laptop
  is closed; that, and PDF passwords on the server, are later steps (192).
- **While the Mac is off** approved filings wait in a queue and run within a
  minute or two of the Mac waking. The server never writes to the Mac; the
  Mac helper connects out to the server with a paired device token, takes
  approved filing jobs, and reports back.
- **File names:** `yyyy-mm-dd_content-name.pdf` (ISO 8601 date), for
  example `2026-11-30_axis_statement.pdf`. The date is the document's own
  date (statement or invoice date) from the parsed summary, falling back to
  the mail's date.
- **What a filing approval binds.** For a PDF without a password, the card
  shows the full final path and the approval binds it. A password-protected
  PDF can only be read after approval, so for it:
  - the approval binds the **folder, the naming rule and the attachment's
    hash**, not the exact name;
  - the card shows the name the rule would give with the mail's date, marked
    "date set after unlock";
  - after unlocking, the Mac names the file by the same rule, using the
    document's own date. The receipt records the final name, and the card
    shows it once filed;
  - the folder can never change after approval. If the parsed document
    points to a different folder than the one approved, nothing is saved and
    a new proposal is made.
- **Clean-up rule:** each folder keeps one or two financial years (India's,
  April to March), counted from the date in the file name. **It only ever
  deletes files NamBox itself filed** (each tracked by its filing receipt);
  files already in the folder are never touched. NamBox proposes older files
  as one list that names every file; nothing is deleted until approved.
- **Hand-off to the Agent project:** for bank statements and invoices the card
  offers "Prepare the Zoho import". On approval the Mac helper starts the
  Agent project's local page if it is not running and opens it in the
  owner's browser with the PDF already loaded. This needs one small addition
  in the Agent project (accept a file from NamBox); that is a separate task in
  that private repository, done only with the owner's approval. Nothing from
  the Agent project is copied into this public repository.
- **Downloads counter:** the Mac helper counts new PDFs appearing in Downloads
  each week (count only — it never opens or moves them).

### 8. Mac app

- Electron, unsigned: the owner opens it the first time with right-click →
  Open.
- Loads the same web client from the NamBox address; the sidebar's app tabs
  are greyed placeholders marked "Later".
- The local helper (§7) runs inside the app, with the folder access the owner
  grants in the first-run setup.
- Pairing: the first-run setup pairs the Mac with the server once; the token
  is stored in the Keychain and can be revoked from Settings (62).
- **Getting past Cloudflare's login:** the helper does not use the owner's
  interactive Cloudflare login. It presents a **Cloudflare Access service
  token** (a non-interactive credential Cloudflare issues for machines),
  allowed only on the helper's own endpoints, and behind that its paired
  device token. Both live in the Keychain; revoking either cuts the helper
  off. The web client in the Mac app's window uses the owner's normal
  Cloudflare login and passkey.

### 9. Hosting and security

- **Docker compose project** on the Oracle server: NamBox server, Postgres 17,
  Presidio (its own Python container, reachable only from the NamBox server),
  `cloudflared`. Own network, own volumes, nothing on a public port.
- **Memory budget: as little as possible** (owner, round 97; the server may
  have 12 GB or as little as 5 GB, shared with CloudPanel, MySQL, Hermes,
  n8n and agentes.chat). Target about 2 GB for the whole set: NamBox server
  512 MB, Postgres 512 MB, Presidio about 700 MB with the small spaCy English
  model, `cloudflared` 64 MB. If memory is tight, Presidio starts on demand
  only when a mail needs it, under two guards: **one instance at most**, and
  **one queue** that mails wait in while it starts or works, so a burst of
  new mail never launches several copies. It stops again after a quiet spell.
  A cold start takes seconds; mails simply wait in the queue. Every image must be built for Arm64; the first
  hosting task checks that and measures the server's real memory and the
  other apps' use before setting the limits.
- **Access:** Cloudflare Tunnel to a NamBox subdomain, with a Cloudflare
  Access login in front. Behind it, NamBox's own login with a passkey (Touch
  ID, Face ID), per brief §2.
- **Secrets:** the Gmail app password and the OpenRouter key are stored
  encrypted in Postgres; the encryption key is held in Oracle's key vault
  (free tier) and read at start-up into memory only. Never in a tracked file,
  never in a log, never in a backup in the clear. Hermes, n8n and the other
  apps never receive the Gmail password; if they act on mail later, they go
  through NamBox's approvals (60).
- **Backups:** a nightly encrypted database dump to Oracle's free object
  storage, and a weekly automatic test that restores it into a scratch
  database and checks it. Retention: 14 nightly, 8 weekly.
- **Oracle free tier:** the account is pay-as-you-go so idle reclaim does not
  apply; the build stays inside the free limits.

### 10. Measurement

Recorded from the first mail, for both papers and for the success test:

- per mail: which level decided (rule, learned rule, pattern, AI, owner),
  the AI's proposal, the rules' proposal, their display order, whether both
  were hidden (the blind tenth), the owner's choice and which of the four
  outcomes it was, time to decision;
- per AI request: the exact outgoing payload, leak-check result, cost;
- on synthetic test mails only: accuracy with real names against accuracy
  with codes (the codebook paper's core comparison);
- Today shows "unread left of the starting 400";
- weekly count of new PDFs in Downloads.

The telemetry follows the brief's telemetry schema where it already defines
a field; anything new is added to that section in the same pull request that
builds it.

### 11. Build and delivery

- Four parallel streams, about three weeks with the owner's 10+ hours a week:
  1. **Server foundation:** database (tenants, versions, audit, RLS), API
     behind the existing client contract, passkey login, hosting.
  2. **Mail:** in (IMAP, import, IDLE) and out (SMTP, IMAP changes, receipts).
  3. **Codebook and AI:** gate, encode, leak check, OpenRouter, validate,
     decode, side-by-side study (random order, blind tenth), spend cap, recording.
  4. **Mac app and PDFs:** Electron shell, local helper, filing, clean-up,
     Agent hand-off, Downloads counter.
  Screens (Today, Inbox, Outbox, Proposal review, Rules, Settings, first-run
  setup) are built alongside, on the existing client.
- One issue, one branch, one pull request per piece; each plan names which
  stream it belongs to and what it depends on.

## Dependencies requested

Approving this document approves these packages for the server and Mac app
(all permissive licences, compatible with AGPL):

| Package | For | Licence |
| --- | --- | --- |
| Hono | the server's web layer | MIT |
| postgres (postgres.js) | the database driver | Unlicense |
| Drizzle ORM and drizzle-kit | typed queries and migrations | Apache-2.0 |
| Zod | checking data at every boundary (named in 67) | MIT |
| ImapFlow | reading and changing Gmail over IMAP | MIT |
| Nodemailer | sending over SMTP | MIT-0 |
| mailparser | turning raw mail into parts | MIT |
| @simplewebauthn/server and /browser | passkey login | MIT |
| Electron and electron-builder | the Mac app, unsigned | MIT |
| Testcontainers (dev only) | real Postgres in tests | MIT |
| Presidio (analyzer and anonymizer), in its own container | finding names in free text (decision 135) | MIT |
| pdfjs-dist | reading text from PDFs without a password on the server | Apache-2.0 |

Any other package is proposed in its own pull request first.

## Licence and name

- **Licence:** AGPL-3.0 for everyone, plus a paid commercial licence for
  companies that do not want to share their changes, plus "NamBox" as the
  owner's trademark. Outside contributors sign a contributor agreement before
  their first change is merged. A `LICENSE` file and a short `CONTRIBUTING`
  note are added when the build starts.
- **Name:** NamBox stays (*namma*: ours, mine — "my box"; a life has several
  boxes).

## After the first release

- Server-side PDF parsing overnight (1–2 weeks after daily use): the Agent
  project's readers in their own container on the server; PDF passwords would
  then live on the server, encrypted — the owner decides then.
- Level 2 of Cascade Learning: the first trained model.
- OAuth with Google's review before the first paying doctor; Composio may be
  offered later as an optional easy-connect.
- A private AI for patient mail (server CPU, RunPod or the Mac), if wanted.
- App tabs in the Mac app; older mail in steps; Zoho direct.
- A check with someone who knows India's data protection law (DPDP Act) on
  sending generic case questions, before anyone other than the owner uses
  NamBox.

## Calls made in the grill (approved by the owner in round 97)

Claude's calls from the grill, approved one by one by the owner in round 97 (brief §4.K rows 209–216), some with changes noted in the sections above. The main ones: unsure mail treated as
patient mail; codes fresh per request; facts instead of text; leak check fails
closed; reply takes the answered mail's tags; no automatic fallback to the personal
address without send-as (the owner chooses on the card); learned rule offered after two identical
corrections; Trash and delete-forever cards say if recoverable and delete
forever is never batched; Docker beside CloudPanel; encrypted secrets with
the key in Oracle's vault; nightly backups with a weekly restore test;
importing never marks mail read; India's financial year for clean-up;
deletion lists name every file; PDF passwords only in the Keychain; the Agent
page opens in the owner's browser; Cloudflare login plus a passkey; AI budgets of $50 plus
a separate $50 for the study (222, 223); the Today unread counter and the Downloads count; Netlify and Supabase
not used.

## Calls made after the builder review

A builder read this document cold and raised six points. They were settled
as Claude's calls and approved by the owner in round 97 (row 220);
the two that only the owner can answer are under "Owner answers after the
builder review".

1. **The study design.** First proposed as two holdouts (the
   pre-registered 10% of shapes kept away from rules, plus hiding the AI on
   1 in 10 mails). Replaced by the owner in round 97 with a side-by-side
   design: every study mail gets an AI proposal and a rules proposal, rules
   learn from day one, display order is random, and both are hidden on a
   random 1 in 10 mails (228, 229; see §5). The study runs for 1,000 mails
   or 6 months, whichever first (224, 225). The pre-registration carries this
   as a dated amendment, and the owed `STATUS.md` entry is committed before
   the first telemetry row.
2. **Where the outgoing AI request is kept.** Telemetry stays content-free
   with `phi = false`, as the schema says. The exact outgoing request and the
   AI's answer are kept in a separate per-tenant table beside the mail
   record, under row-level security, encrypted for patient mail, erased when
   the mail is erased. Telemetry holds only a reference to it.
3. **Body text and Presidio.** Some body text does leave the server, after
   redaction: the first lines for ordinary mail, and the generic case
   question for patient mail. Names inside free text (signatures, forwarded
   threads) are found with **Presidio plus our own Indian ID detectors**
   (decision 135, Decided), run as a small Python container in the same
   Docker set, reachable only from the NamBox server. The leak check runs
   after Presidio and still fails closed. Presidio is added to the requested
   dependencies below.
4. **Patient mail storage.** Patient mail is stored as `phi` (§11.6):
   encrypted, not filterable or sortable on those fields, and excluded from
   the papers' datasets, as the pre-registration already says. The generic
   case question is built by plain code from it; the round-96 decision (200)
   allows that question, and only that, to go to OpenRouter. §11.9 is read
   with that one exception. AGENTS rule 1 is about development (the
   repository, cloud coding agents and tests) and is unchanged: no real
   patient data in any of those.
5. **Changes made in Gmail itself.** Reads, archives, labels and deletions
   the owner makes in the Gmail app are imported as new versions with source
   `import`, no approval needed (CONDSTORE flag sync, with a polling
   fallback). Labels sync both ways for workspace tags only. A tag change the
   owner makes by hand in NamBox is the owner's own act, so it updates the
   Gmail label at once; an AI or pattern tag reaches Gmail only once the
   owner accepts it. After an approved action, the local record changes
   through an ordinary version carrying that action's audit event id
   (§11 rule table), never by the approval writing a record directly.
   "Unread left of the starting 400" counts mails not yet decided in
   NamBox, not Gmail's unread flag.
6. **PDF summary timing** (see §7, "Where parsing runs"). The approval card
   shows file name, sender, proposed folder and, when the PDF is not
   password-protected, a summary parsed on the server by plain code. Password-protected PDFs are summarised
   on the Mac after approval. Attachment bytes pass from Gmail through the
   server to the Mac helper over the paired, encrypted channel, and are not
   kept on the server after the receipt.

## Owner answers after the builder review

- The clean-up deletes only files NamBox itself filed (decision 218).
- PDFs are named `yyyy-mm-dd_content-name`, ISO dates with hyphens (decision 217).
- The "First release" milestone replaces Phases 1 and 2; the order stays
  open to change as needs move (decision 219). AGENTS.md is updated to match.

## Left to the builder

- Extending the client contract (`web/src/api/contract.ts`), whose
  `ActionType` today has four values, to the nine Gmail actions plus PDF
  filing, file clean-up and the Agent hand-off; the stand-in and its tests
  follow.
- A **batch Trash** action type for the Clean-up list (226): its action hash
  covers exactly the ticked mails, so newly arrived mail is never swept in;
  one receipt per mail; and partial failure handled mail by mail. A mail
  already moved or deleted in Gmail is recorded as "already gone" without
  failing the rest.

- Exact table layouts, following §11.
- The AI model on OpenRouter, chosen by test.
- Pattern-code details for the gate and the suggestions.
- Screen layouts for Rules, first-run setup and the receipt view, following
  the canvas style; new screens are drawn on the canvas first when the owner
  wants to see them.
