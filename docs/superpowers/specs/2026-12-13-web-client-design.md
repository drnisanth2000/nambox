# Web client — design

Status: **draft for the owner's approval.** Nothing here is built until the
owner approves this document in its pull request. Phase: the first Phase 1
code, started by the owner's decision of 2026-12-13 (see "Phase").

## Intent

Start the real NamBox client: the React app that Phase 1 ships, not a
throwaway prototype. The finished canvas screens become real components. They
run on synthetic placeholder data today and later talk to Postgres and the
approval rules without the screens being rewritten.

The why, in the owner's words: this is the *real start of the Phase 1 app,
which later connects to Postgres and the approval rules.* Work happens on
GitHub (issue, branch, pull request, CI), not as local-only changes. Screens
and functions not yet settled are settled as they come up, one at a time.

## Goals

- A React + TypeScript + Vite client (decision 147) in this repository, built
  and checked by CI on every pull request.
- Screens talk to the server only through one typed client whose methods copy
  the §11.7 API shape. Until a server exists, an in-browser **stand-in**
  answers those calls from synthetic data.
- The stand-in enforces the same rules the server will: every write is a
  proposal (158), approvals run the guards of §11.3 and §11.8, and conflicts
  come back as the five 409 codes. A screen cannot be built that writes
  around them, because the client has no such call.
- Content proposals (`proposals`, §11.3) and action proposals
  (`action_proposals`, §11.8, decision 159) are modelled separately from the
  first commit. A screen always knows which of the two it is holding.
- The canvas's visual language: the §12 tokens, light and dark, the swappable
  accent.

## Non-goals

- No server, no Postgres, no login, no network calls. Passkey login is Phase 1
  work, but it is a server feature; it gets its own design.
- No Inbox table, board, Record page, Life map or saved views. Those are
  Phase 2 email work and come with their tickets.
- No Electron shell in the first pull requests. It is Phase 1 scope and is
  designed when the screens it wraps exist.
- No real data of any kind. Fixtures are synthetic, with bracketed
  placeholders where a personal value would sit (AGENTS.md rule 1).

## Anti-goals — failure even if it works

- A button that changes a record without going through a proposal.
- A content approval and an action approval rendered as the same thing, so
  the owner cannot tell "writes a version you can revert" from "goes out and
  cannot be reverted".
- An approval that does not carry the hash of what the owner was shown.
- A record-level privacy switch, a Sensitive column, or "Always this site".
  These are the §12 drift rows, already settled against the canvas.
- A screen that has to be redrawn when the stand-in is replaced by the real
  API.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Typed client copying the §11.7 API, answered by an in-browser stand-in | Slower to the first screen; nothing is rewritten later, and the write rules hold from day one | **Chosen by the owner, 2026-12-13** |
| B | Each component holds its own placeholder data | Fastest to match the canvas; every screen is rewired later, and nothing stops a direct write | Rejected: the code would not be the code that ships |
| C | A real Node server and Postgres first | The truest data; rests on decisions 17, 18 and 68, still Proposed, and specs #2–#6 not yet written | Rejected for now |

## Phase

AGENTS.md puts Phase 0 (design document, §11 contracts, telemetry, build
plan) ahead of Phase 1. The owner chose on 2026-12-13 to start the Phase 1
client now, in parallel with the open Phase 0 issues. This document is the
Phase 0 design step for the client only. It does not replace issue #15
(build plan and Phase 1 tickets), the server design, or the §11 spec issues.
The decision is recorded in the brief's Updates log in this pull request.

## Constraints

- **Stack:** decision 147 (React, TypeScript, Vite, served same-origin) and
  148 (cookie session, no tokens in the browser). Electron later, with the UI
  kept portable to Tauri (round 85).
- **No dependency the brief does not name** without the owner's approval.
  The list below is that request; approving this document approves exactly
  that list and nothing more.
- **Every write is a proposal** (158, AGENTS.md rule 3). No AI call in the
  request path of an approval.
- **Human-readable names** in anything a person reads (rule 4). Hashes stay
  hashes; ids are never shown.
- **Later rounds beat the canvas** (AGENTS.md): where a round in the Updates
  log changed what a screen shows, the round wins and the drawing is drift.
- **§12 drift rows** are rules, not suggestions: sensitivity is a per-facet
  badge driven by the registry; theme, accent and density are UI preferences
  per user per device, outside records and outside the audit trail; the
  tool-call card has "Approve once" and "No" only; approval copy reads
  "Approving writes a new version you can revert" for content and names the
  receipt for an action.

## Dependencies requested

| Package | Why | Kind |
|---|---|---|
| `react`, `react-dom` | decision 147 | runtime |
| `vite`, `@vitejs/plugin-react` | decision 147 | build |
| `typescript`, `@types/react`, `@types/react-dom` | decision 147 | build |
| `vitest`, `jsdom`, `@testing-library/react` | tests; Vitest is named in decision 67 (Proposed). Approving this list settles it for the client | test |

Deliberately left out, each as the builder's call: a router library (a small
router of our own covers four screens), a data-fetching library (one small
hook over the client), a CSS framework (plain CSS with variables and CSS
modules, which Vite supports without a dependency), a font package (the
stack names Inter first and falls back to the system font), Zod (decision 67
puts it at trust boundaries, and the browser stand-in is not one), and a
linter (TypeScript in strict mode is the first check; a linter is proposed
separately if wanted).

Node 22 LTS and npm, pinned in `.nvmrc` and `package.json` `engines`.

## The design

### Where it lives

`web/` at the repository root, with its own `package.json`. Not a monorepo
layout yet: decision 67's monorepo is Proposed, and one folder moves into
`apps/web/` in one commit if it is accepted. *Builder's call.*

```
web/
  index.html
  package.json, tsconfig.json, vite.config.ts, .nvmrc
  src/
    main.tsx               app entry
    app/                   frame: sidebar, top bar, router, preferences
    api/
      contract.ts          types and the NamBoxApi interface (§11.3, 11.6, 11.7, 11.8)
      errors.ts            the 409 codes and the error envelope
      standin/             in-browser implementation of NamBoxApi
        fixtures/          synthetic data, one file per kind of thing
    screens/
      today/  outbox/  settings/
    ui/                    shared pieces: button, pill, card, badge, hash
    theme/                 tokens.css, light and dark, accent
```

### The client contract

`contract.ts` holds the types and one interface. Method names follow the
§11.7 endpoints so the later HTTP implementation is a mechanical mapping.

| Method | Endpoint | Source |
|---|---|---|
| `getRegistry()` | `GET /registry` | 11.7, 11.6 |
| `queryRecords(query)` | `POST /records/query` | 11.7 (typed now, little used in Phase 1) |
| `getRecord(id)` | `GET /records/:id` | 11.7 |
| `getVersions(id)`, `getVersion(id, vid)` | `GET /records/:id/versions`, `/versions/:vid` | 11.7; Proposal review and Refused write draw diffs from these |
| `listProposals()` | `GET /proposals` | 11.7; filtered on `expires_at`, never on `state` alone |
| `createProposal(intent)` | `POST /proposals` | 11.7, 11.10 |
| `approveProposal(id, shownContentHashes)` | `POST /proposals/:id/approve` | 11.3 |
| `refuseProposal(id, reasonCode, note)` | `POST /proposals/:id/refuse` | 11.7 |
| `editRecord(id, baseVersionId, baseContentHash, intent)` | `POST /records/:id/edit` | 11.7, 166 |
| `listActionProposals()` | *not yet in 11.7* | 11.8 |
| `createActionProposal(actionType, params)` | *not yet in 11.7* | 11.8; editing an action's text makes a new one with a new hash |
| `approveAction(id, shownActionHash)` | *not yet in 11.7* | 11.8 |
| `refuseAction(id, reasonCode, note)` | *not yet in 11.7* | 11.8 |
| `getAudit()` | `GET /audit` | 11.7 |
| `getKillSwitch()`, `setKillSwitch(on)` | *not yet specified* | 138 |

The action-proposal methods and the kill switch have no endpoint in
§11.7. The client gives them provisional shapes, marked as such in the code,
and the server design fixes them. This is flagged, not decided.

There is no method that changes a record directly. That absence is the
point (158) and is checked by a test that lists the interface.

`approveProposal` sends the `content_hash` of every item the screen drew,
and `approveAction` sends the `action_hash` the screen drew. The stand-in
refuses if they differ from what it holds.

**Every write carries an `Idempotency-Key`** (§11.7). The rule covers
`createProposal`, `createActionProposal`, `approveProposal`,
`refuseProposal`, `editRecord`, `approveAction`, `refuseAction` and
`setKillSwitch`.

- **Who makes it:** the client, with `crypto.randomUUID()`, once per owner
  gesture (one click of Approve, one submitted edit). A screen never makes
  one.
- **Retries:** a retry of the same operation reuses the same key. That holds
  after a lost response, a timeout or a network failure. A new gesture gets
  a new key.
- **A repeated key** returns the first response, success or 409, without
  doing the operation again.
- **The interface:** each write method takes the key as a required
  argument. A small helper in `api/` makes the key and retries with it, so a
  key cannot be left out.

### The stand-in

A plain TypeScript class implementing `NamBoxApi`, holding synthetic data
in memory. A page reload resets it. *Builder's call:* in-memory is enough for
screens, and persistence would hide reset bugs.

It behaves like the server will, to the extent the screens can see:

- **Content approval** runs the three guards per item (`state` pending,
  `expires_at` in the future, base still current with the same hash), and
  either all items commit or none do. Success appends a version and an audit
  event; failure returns one of the five 409 codes (`proposal_not_pending`,
  `base_moved`, `record_moved`, `already_created`, `proposal_expired`) with
  `current_version_id` and `current_content_hash`.
- **Action approval** runs its three guards (`state`, `expires_at`,
  `action_hash` equals the shown hash), writes no version, and writes one
  audit event with a synthetic receipt and an outcome of `committed` or
  `failed`. A failed action stays `approved`.
- **Refusal** writes no version and one audit event.
- **Idempotency:** the stand-in keeps the first response for each key, and
  a repeat returns it unchanged. A test retries each write method with the
  same key and checks that nothing is written twice.
- **Hashes** are SHA-256 (Web Crypto) over JSON with sorted keys. This is
  close to JCS but not the real thing, and the code says so; the server owns
  canonicalisation.
- **Time** comes from an injectable clock, so expiry can be tested.
- **Latency and failure** can be simulated by a setting, so loading and
  error states get built.

Fixtures use bracketed placeholders (`[LAB ADDRESS]`, `[YOUR NAME]`) and
invented labels, never anything real.

### The kill switch

**Decided by the owner, 2026-12-13.** Decision 138 names it; this is what it
does.

| While the switch is on | |
|---|---|
| `approveAction` | **blocked**: sends, browser opens, archive copies. Refused with code `kill_switch`, nothing executed, one audit event |
| `approveProposal` | allowed: content changes write versions that can be reverted |
| `editRecord` | allowed |
| `refuseProposal`, `refuseAction` | allowed |
| `createProposal`, `createActionProposal` | allowed; items wait in their queues |

Turning it on or off is a plain toggle with no confirmation step, so it is
always one click away, and each flip writes one audit event. Once the server
and agents exist, the same switch also pauses every agent. In the client,
action cards show the switch's state and their Approve button is disabled
with the reason, while Refuse stays live.

### Screens, in pull-request order

Each is one issue and one pull request, sized One session unless noted.

1. **Setup and frame** (One session). `web/` scaffold, tokens, light and
   dark, accent, the app frame (sidebar and top bar), the router, the
   contract and the stand-in with its guard tests, and a CI job. The
   sidebar follows the order the owner decided in round 89 (workspace and
   search, the places, apps as one icon row, Favourites, Boxes, Agents
   collapsed, More, a one-line footer), as redrawn on the canvas. This
   supersedes §12's "the sidebar was never designed — Open". Only places
   that have a screen are live; the rest render as disabled entries.
2. **Today** (One session). One hero item at a time from the waiting queue,
   which merges both kinds of proposal in one list but draws each with its
   own card: a content card says "Approving writes a new version you can
   revert"; an action card names the action and its receipt and says it
   cannot be reverted. Approve, refuse with a reason, skip. Three counters.
   The "This item" panel shows where it came from, the decider (rule or AI),
   time in the queue, and sensitive fields as a count with per-field badges
   from the registry, never a record-level privacy line.
3. **Outbox and proposal review** (Several sessions). Round 82 settled that
   an item reaches the Outbox only after approval, so the canvas Outbox's
   Waiting state with its Approve button is drift and is not built. The
   Outbox shows what is approved and leaving: Scheduled, Sent and Failed,
   each beside the exact bytes, their fingerprint and the receipt. It is
   read-only in Phase 1 (see "Calls made after the builder review"). Approval itself happens on
   Today and on Proposal review, where "Edit text makes a new proposal with
   a new fingerprint" applies. Proposal review as drawn in
   `ProposalReview.dc.html`. Action receipts as drawn in
   `ActionReceipts.dc.html`. The 409 recovery screen as drawn in
   `RefusedWrite.dc.html`.
4. **Settings and kill switch** (One session). Appearance (theme, accent,
   density, stored in `localStorage` as UI preferences), keys and
   connections as read-only placeholders, and the kill switch as defined in
   "The kill switch" below.
5. **Electron shell** — designed separately once 1–4 exist.

The AI panel and the browser-tab screens come later. The tool-call card
will have exactly "Approve once" and "No" (161).

### Testing

Vitest, in CI on every pull request, with TypeScript strict and a
production build. Tests cover the stand-in's guards (each 409 code, each
action guard, all-or-nothing), the absence of a direct write method, and
each screen's approve, refuse and conflict paths through the stand-in.
Screens are checked by eye against the PNGs in `design/screens/png/`; no
pixel-diff tool.

### CI

A new `web` job in `.github/workflows/checks.yml`: `npm ci`, type check,
tests, `vite build`, run in `web/`. The owner makes it a required check on
`main` once it is green.

## Calls made after the builder review

A reviewer read this document as its builder would. These are the answers,
each the designer's call unless marked otherwise; the owner can overturn any.

- **The brief beats the canvas on numbers.** Expiry windows come from §11.3
  (decision 153): 30 minutes interactive, 24 hours external action, 7 days
  async rule or agent. Where `RefusedWrite.dc.html` or
  `ProposalReview.dc.html` show other windows, they are drift.
- **The 409 codes are the brief's five, and the client adds none.** A no-op
  is refused when the proposal is built, with `no_change` (§11.10), and never
  reaches the queue. If the record moves after the build so that the
  proposal would now change nothing, approval fails on the pointer guard as
  `record_moved` (§11.3), because the base is no longer current. §11.3 also
  says the no-op check runs "again at approval"; which code that returns is
  raised on issue #4, and the client follows #4's answer rather than
  inventing a sixth 409.
- **Refusal reasons.** The brief names no list, so `reasonCode` is
  provisional: `not_wanted`, `wrong`, `not_now`, plus the owner's free note.
  Marked provisional, raised on the telemetry issue (#14).
- **Outbox Hold and Scheduled.** The state machine has no hold, so the
  Phase 1 Outbox is read-only: Scheduled, Sent, Failed, each with exact
  bytes and receipt. Pulling an approved item before it leaves needs a state
  the brief does not have; it is flagged, not built. The canvas's "Hold
  everything" is not built either: the kill switch (178) blocks new
  outside-action approvals and does not hold items already approved, and a
  hold on approved items needs its own owner decision.
- **Reply drafts are not used as Phase 1 fixtures.** Whether writing to a
  provider's Drafts folder is a content or an action proposal is unsettled
  (it sits beside 11.8's open Trash question) and belongs to Phase 2 email.
  Phase 1 fixtures use unambiguous items: content proposals that set a
  record's facets, and action proposals of the 11.8 types `browser.open`,
  `archive.copy` and `email.send`.
- **Revert** is out of these pull requests. It reaches the screen with the
  Record page; the card copy "a new version you can revert" stays true
  because 11.2 defines it.
- **Today's counters.** "Waiting" counts both proposal queues.
  "To triage" and "Due today" come from `queryRecords` over fixture
  records; the stand-in implements only the operators those two need and
  answers anything else with a 422 saying so. "Next in triage" is drawn
  from the same query.
- **Phone and tablet.** The owner decided an adaptive app (round 89). Today
  follows its drawn tablet and phone frames; the other screens are built
  desktop-first with fluid widths, and get their phone form when it is
  drawn.

## Left to the builder

File and component names inside `web/src`, the router's exact shape,
CSS-module naming, fixture contents within the rules above, and the provisional
shapes of the action and kill-switch methods.

## Owner decisions

Recorded in the brief as 176 (start the client now), 177 (approach A) and
178 (the kill switch), round 95. No owner question is left open by this
design; the gaps it raises go to issues #4 and #14.
