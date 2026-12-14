# Web client — setup, frame and stand-in: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The first client pull request (spec "Screens, in pull-request order", item 1): the `web/` app builds and is checked in CI, has the canvas look in light and dark, the app frame and router, and a typed client answered by an in-browser stand-in that enforces the approval guards, idempotency and the kill switch.

**Architecture:** Screens never touch data directly. They call `NamBoxApi` (`web/src/api/contract.ts`), whose methods copy §11.7. `StandInApi` implements it in memory over synthetic fixtures. It runs the §11.3 content guards, the §11.8 action guards and decision 178's kill switch, and stores the first response for each `Idempotency-Key`. React gets the api from a context, so a later HTTP implementation swaps in without screen changes.

**Tech Stack:** Node 22, npm, React, TypeScript (strict), Vite, Vitest, jsdom, Testing Library. No other runtime dependency.

**Spec:** `docs/superpowers/specs/2026-12-13-web-client-design.md`. Read it before Task 1. This plan implements its "Setup and frame" item. Today, Outbox and Settings get their own plans.

## Global Constraints

- **Dependencies:** exactly the spec's list: `react`, `react-dom`, `vite`, `@vitejs/plugin-react`, `typescript`, `@types/react`, `@types/react-dom`, `vitest`, `jsdom`, `@testing-library/react`. The only addition is `@testing-library/dom`, which `@testing-library/react` requires as a peer. Add nothing else, and stop and ask if anything else seems needed.
- **Node:** `22` in `web/.nvmrc`, and `"engines": { "node": ">=22" }`.
- **Location:** everything under `web/`. The only change outside it is `.github/workflows/checks.yml` plus one `.gitignore` line.
- **No direct writes:** no method on `NamBoxApi` changes a record without a proposal (158).
- **Writes carry a key:** every write method takes `idempotencyKey: string` as its last argument.
- **Field names:** wire field names follow the brief exactly, in snake_case (`base_version_id`, `content_hash`, `expires_at`). The future HTTP client then maps nothing.
- **Data:** synthetic data only. Personal values are bracketed placeholders (`[YOUR NAME]`, `[LAB ADDRESS]`). No real names, the canvas's included. The account shows as `[YOUR NAME]` with initials `YN`.
- **Error codes:** the five 409 codes, verbatim: `proposal_not_pending`, `base_moved`, `record_moved`, `already_created`, `proposal_expired`. There is no sixth 409. A shown hash that differs from the stored one is `422 hash_mismatch`, provisional. A build-time no-op is `422 no_change`. A kill-switch refusal is `423 kill_switch`, provisional.
- **Expiry windows (153):** `revert` 30 minutes; action proposals 24 hours; `rule`, `agent` and `import` 7 days.
- **Kill switch (178):** while it is on, only `approveAction` is refused. Everything else works. Each flip writes one audit event.
- **Light tokens:** ground `#EEF3FA`, window `#FFFFFF`, rail `#F7FAFE`, inner card `#F8FAFE`, hairline `#E8EEF7`, text `#102A43`, accent `#1E63E9`.
- **Dark tokens:** ground `#0C121C`, window `#141C28`, rail `#111823`, inner card `#19212E`, hairline `#242F3F`, text `#E9EEF6`, accent `#6CA6FF`.
- **Text on the accent:** `#FFFFFF` in light, `#0C121C` in dark.
- **Accent swatches:** Harbour blue `#1E63E9`, Deep teal `#0F766E`, Violet `#7C3AED`, Burnt orange `#C2410C`, Forest `#15803D`, Claret `#9F1239`, Slate `#334155`. Custom colour comes with Settings.
- **Fonts:** `Inter, system-ui, sans-serif`; hashes in `ui-monospace, monospace`.
- **Provisional code:** every provisional shape carries a `// PROVISIONAL:` comment naming the open item. That covers the action and kill-switch methods, `423 kill_switch`, the refusal reason codes and the hash canonicalisation.

## Review Focus

1. **Lost response, then retry.** A write succeeds but its response is lost, so the caller retries. The retry must return the first result, and nothing is written twice. Tested in Task 5.
2. **A proposal that looks alive but has expired.** Its `state` still reads `pending`, but `expires_at` has passed. It must not show in `listProposals` and must not approve (`proposal_expired`). Tested in Tasks 3 and 4.
3. **A batch where one record moved.** A three-item proposal has one item whose record moved. The approval must commit nothing and return `record_moved` naming that record. Tested in Task 4.
4. **Corrupt saved preferences.** Hand-edited or old preferences in localStorage must fall back to the defaults, not blank the app. Tested in Task 6.
5. **Kill switch on, refuse still works.** Refusing an action while the switch is on must succeed. Only approving is blocked. Tested in Task 5.

---

### Task 1: Scaffold `web/` with CI

**Files:**
- Create: `web/package.json`, `web/.nvmrc`, `web/tsconfig.json`, `web/vite.config.ts`, `web/index.html`, `web/src/main.tsx`, `web/src/test/setup.ts`, `web/src/smoke.test.ts`
- Modify: `.github/workflows/checks.yml` (new job `web`), `.gitignore` (add `web/dist/`)

**Interfaces:**
- Produces: the npm scripts `dev` (`vite`), `typecheck` (`tsc --noEmit`), `test` (`vitest run`) and `build` (`vite build`). The Vitest default environment is `node`. React test files opt in with `// @vitest-environment jsdom`. `src/test/setup.ts` installs `node:crypto`'s `webcrypto` as `globalThis.crypto` when `crypto.subtle` is missing, which happens under jsdom.

- [ ] **Step 1:** Run `npm init -y` in `web/`, then `npm install react react-dom` and `npm install -D vite @vitejs/plugin-react typescript @types/react @types/react-dom vitest jsdom @testing-library/react @testing-library/dom`. Commit `package-lock.json`.
- [ ] **Step 2:** Write `tsconfig.json` with `strict`, `noUncheckedIndexedAccess`, `"jsx": "react-jsx"`, `"moduleResolution": "bundler"`, `"target": "ES2022"`, `"types": ["vite/client"]`, and `include: ["src"]`. In `vite.config.ts`, use the react plugin and set `test: { environment: 'node', setupFiles: ['src/test/setup.ts'] }`.
- [ ] **Step 3:** Write `src/smoke.test.ts`. It asserts `typeof globalThis.crypto.subtle.digest === 'function'`. Run `npm test`. Expected: 1 passed.
- [ ] **Step 4:** Make `index.html` (`<title>NamBox</title>`, `<div id="root">`) and `main.tsx` render `<p>NamBox</p>`. Run `npm run typecheck && npm run build`. Expected: both exit 0.
- [ ] **Step 5:** Add the `web` job to `checks.yml`:
  - `actions/setup-node@v4` with `node-version-file: web/.nvmrc`, `cache: npm`, `cache-dependency-path: web/package-lock.json`;
  - `defaults.run.working-directory: web`;
  - the steps `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
- [ ] **Step 6:** Commit with the message `Scaffold the web client with CI`.

### Task 2: The contract, errors and hashing

**Files:**
- Create: `web/src/api/contract.ts`, `web/src/api/errors.ts`, `web/src/api/hash.ts`, `web/src/api/clock.ts`
- Test: `web/src/api/contract.test.ts`, `web/src/api/hash.test.ts`

**Interfaces:**
- Produces: every type below, `API_METHODS`, `ApiError`, `NetworkError`, `canonicalJson`, `sha256Hex`, `contentHash`, `actionHash`, `Clock`, `systemClock`, `fixedClock`.

```ts
// contract.ts — the decisions; bodies are types only
export type Sensitivity = 'normal' | 'sensitive' | 'phi';
export type FacetType = 'text' | 'long_text' | 'number' | 'money' | 'date' | 'datetime' | 'bool'
  | 'select' | 'multi_select' | 'person' | 'relation' | 'url' | 'email' | 'phone' | 'file' | 'duration';
export interface FacetOption { key: string; label: string; position: number }
export interface FacetDef { key: string; label: string; type: FacetType; cardinality: 'one' | 'many';
  required: boolean; options?: FacetOption[]; ref_kinds?: string[]; sensitivity: Sensitivity;
  applies_to: string[]; origin: 'core' | 'pack' | 'custom'; retired_at: string | null }
export interface KindDef { key: string; label: string }
export interface Registry { kinds: KindDef[]; facets: FacetDef[]; packs: string[] }
export type Fields = Record<string, unknown>;
export interface Version { id: string; record_id: string; seq: number; parent_version_id: string | null;
  fields: Fields; body: string; trashed: boolean; content_hash: string; created_at: string;
  created_by: string; source: 'create' | 'approval' | 'owner_edit' }
export interface RecordView { id: string; kind: string; current: Version }
export type ProposalState = 'pending' | 'approved' | 'refused' | 'superseded' | 'expired';
export type ProposalOrigin = 'rule' | 'agent' | 'import' | 'owner_edit' | 'revert';
export interface FacetChange { facet: string; old: unknown; new: unknown }
export interface ProposalItem { record_id: string; kind: string; base_version_id: string | null;
  base_content_hash: string | null; fields: Fields; body: string; trashed: boolean;
  content_hash: string; changes: FacetChange[] }
export interface Proposal { id: string; state: ProposalState; origin: ProposalOrigin;
  on_behalf_of: string | null; rationale: string; expires_at: string; created_at: string;
  decided_at: string | null; items: ProposalItem[] }
export interface IntentItem { record_id: string | null; kind?: string; base_version_id: string | null;
  set?: Fields; unset?: string[]; body?: { op: 'replace'; text: string }; trashed?: boolean }
export interface ProposalIntent { origin: ProposalOrigin; on_behalf_of?: string; rationale: string;
  items: IntentItem[] }
export type ActionType = 'browser.open' | 'email.send' | 'archive.copy' | 'trash.move';
export interface ActionProposal { id: string; action_type: ActionType; params: Record<string, unknown>;
  action_hash: string; state: ProposalState; origin: 'rule' | 'agent' | 'owner';
  on_behalf_of: string | null; rationale: string; expires_at: string; about_record_id: string | null;
  created_at: string; decided_at: string | null; outcome: 'committed' | 'failed' | null;
  receipt: Record<string, unknown> | null }
export type RefusalReason = 'not_wanted' | 'wrong' | 'not_now'; // PROVISIONAL: #14
export interface AuditEvent { id: string; at: string; actor: string; action: string;
  proposal_id: string | null; action_proposal_id: string | null; record_ids: string[];
  outcome: 'committed' | 'failed' | 'refused'; content_hash: string | null; reason: string | null;
  receipt: Record<string, unknown> | null }
export interface Condition { facet: string; op: 'is' | 'on' | 'before' | 'is_empty'; value?: unknown }
export interface RecordQuery { kinds: [string]; where?: { all: Condition[] };
  sort?: { facet: string; dir: 'asc' | 'desc' }[]; select?: string[]; limit?: number }
export interface QueryPage { rows: RecordView[]; next_cursor: string | null }
export interface KillSwitchState { on: boolean; changed_at: string | null }
export interface Account { display_name: string; initials: string }

export const API_METHODS = [
  'getAccount', 'getRegistry', 'queryRecords', 'getRecord', 'getVersions', 'getVersion',
  'listProposals', 'createProposal', 'approveProposal', 'refuseProposal', 'editRecord',
  'listActionProposals', 'createActionProposal', 'approveAction', 'refuseAction',
  'getAudit', 'getKillSwitch', 'setKillSwitch',
] as const;

export interface NamBoxApi {
  getAccount(): Promise<Account>;
  getRegistry(): Promise<Registry>;
  queryRecords(q: RecordQuery): Promise<QueryPage>;
  getRecord(id: string): Promise<RecordView>;
  getVersions(id: string): Promise<Version[]>;          // oldest first
  getVersion(id: string, vid: string): Promise<Version>;
  listProposals(): Promise<Proposal[]>;                  // pending and expires_at > now
  createProposal(intent: ProposalIntent, idempotencyKey: string): Promise<Proposal>;
  approveProposal(id: string, shownContentHashes: string[], idempotencyKey: string): Promise<Version[]>;
  refuseProposal(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<Proposal>;
  editRecord(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, idempotencyKey: string): Promise<Version>;
  listActionProposals(): Promise<ActionProposal[]>;      // every state, newest first
  createActionProposal(actionType: ActionType, params: Record<string, unknown>, rationale: string,
    aboutRecordId: string | null, idempotencyKey: string): Promise<ActionProposal>;
  approveAction(id: string, shownActionHash: string, idempotencyKey: string): Promise<ActionProposal>;
  refuseAction(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<ActionProposal>;
  getAudit(): Promise<AuditEvent[]>;                     // newest first
  getKillSwitch(): Promise<KillSwitchState>;
  setKillSwitch(on: boolean, idempotencyKey: string): Promise<KillSwitchState>;
}
```

`getAccount` is a provisional read: the sidebar footer needs a name, and the login design will settle where the name comes from.

- **`errors.ts`:** `class ApiError extends Error`, with
  - `status: 404 | 409 | 422 | 423`;
  - `code: ConflictCode | 'no_change' | 'not_found' | 'unknown_facet' | 'hash_mismatch' | 'unsupported_query' | 'kill_switch'`;
  - `facet?: string`, `record_id?: string`, and `current?: { current_version_id: string; current_content_hash: string }`.

  `ConflictCode` is the union of the five codes. `hash_mismatch` (`422`, `// PROVISIONAL:` 11.8 names no code for its shown-hash guard) covers a shown hash that differs from the stored one, on both approvals. It is not a 409, so the five stay five. `class NetworkError extends Error` stands for a lost response.
- **`hash.ts`:**
  - `canonicalJson(v: unknown): string` gives sorted object keys at every depth, arrays in their given order, and no whitespace.
  - `sha256Hex(text: string): Promise<string>` uses `crypto.subtle`.
  - `contentHash(item: { record_id: string; kind: string; fields: Fields; body: string; trashed: boolean })` hashes the canonical JSON of exactly those five keys.
  - `actionHash(action_type, params)` hashes `{ action_type, params }`.
  - Header comment: `// PROVISIONAL: close to JCS, not JCS; the server owns canonicalisation (11.1)`.
- **`clock.ts`:** `interface Clock { now(): Date }`, `systemClock`, and `fixedClock(iso: string): Clock & { advance(ms: number): void }`.

- [ ] **Step 1: Write the failing tests.**
  - `contract.test.ts`:
    - `API_METHODS` has 18 entries.
    - No entry matches `/^(update|patch|put|save|write|delete|set(?!KillSwitch))/`.
  - `hash.test.ts`:
    - `canonicalJson({b:1,a:{d:[2,1],c:null}}) === '{"a":{"c":null,"d":[2,1]},"b":1}'`.
    - `sha256Hex('abc')` equals `'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'`.
    - The `contentHash` of two objects that differ only in key order is equal.
    - The `actionHash` changes when one param changes.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL with module not found.
- [ ] **Step 3:** Implement the four files as specified above.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `Add the client contract, errors and hashing`.

### Task 3: Fixtures and the stand-in's reads

**Files:**
- Create:
  - `web/src/api/standin/fixtures.ts`
  - `web/src/api/standin/store.ts`
  - `web/src/api/standin/StandInApi.ts`
  - `web/src/api/standin/query.ts`
- Test: `web/src/api/standin/reads.test.ts`

**Interfaces:**
- Consumes: Task 2's types, `Clock`, and the hash helpers.
- Produces:
  - `buildFixtures(now: Date): Promise<Store>`.
  - `class StandInApi implements NamBoxApi`, with the constructor `new StandInApi({ clock?: Clock; store?: Store; latencyMs?: number; loseResponseAfterWrite?: (method: string) => boolean })`.
  - `StandInApi.create(opts): Promise<StandInApi>`, which builds the fixtures when no store is given.
  - The stand-in keeps everything in memory, and a reload resets it.

**Fixtures, all synthetic:**
- **Account:** `{ display_name: '[YOUR NAME]', initials: 'YN' }`.
- **Kind `matter`** has these facets:
  - `title` (text);
  - `stage` (select: `drafting` 1, `sent` 2, `signed` 3);
  - `due` (date);
  - `next_step` (text);
  - `contact_note` (text, `sensitive`);
  - `clinical_note` (long_text, `phi`).
- **Kind `inbox_item`** has these facets:
  - `title` (text);
  - `source` (select: `email`, `file`, `link`, `text`);
  - `triage` (select: `untriaged` 1, `sorted` 2);
  - `arrived` (date).
- **Records:** six matters, two of them due today, and five inbox items, three of them `untriaged`. Each record has one or two versions, with real `content_hash` values.
- **Content proposals:**
  - two pending (`rule` sets `stage`; `agent`, on behalf of `hermes.triage`, sets `due`);
  - one three-item `rule` proposal over three matters;
  - one whose `state` is `pending` but whose `expires_at` has passed.
- **Action proposals:**
  - pending: `browser.open` (agent), `archive.copy` (rule) and `email.send` (rule, `to: '[LAB ADDRESS]'`);
  - one approved with outcome `committed` and a receipt;
  - one approved with outcome `failed` and a receipt.
- **Kill switch:** off.

**Query subset (`query.ts`):**
- `queryRecords` supports exactly the operators `is`, `on`, `before` and `is_empty`, a single sort facet, and `limit`.
- Anything else, and any `where` on a `phi` facet, is `ApiError(422, 'unsupported_query', facet)`.

- [ ] **Step 1: Write the failing tests** (`reads.test.ts`, with `fixedClock('2026-12-14T09:00:00Z')`).
  - `listProposals()` returns exactly the three live proposals and leaves out the expired one.
  - `getVersions(id)` comes back ordered by `seq`, and the last one equals `getRecord(id).current`.
  - Querying `{kinds:['inbox_item'], where:{all:[{facet:'triage',op:'is',value:'untriaged'}]}}` returns 3 rows.
  - Querying `{kinds:['matter'], where:{all:[{facet:'due',op:'on',value:'2026-12-14'}]}}` returns 2 rows.
  - A `where` on `clinical_note` rejects with code `unsupported_query`.
  - `getRecord('missing')` rejects with `not_found`.
  - No fixture string contains `@`, unless it is inside a bracketed placeholder.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement the store, the fixtures, the query and the read methods. Fixture dates are computed from `now`, so the tests stay true on any day. The write methods throw `Error('not yet')` until Tasks 4 and 5.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `Add stand-in fixtures and reads`.

### Task 4: Content writes and their guards

**Files:**
- Modify: `web/src/api/standin/StandInApi.ts`
- Create: `web/src/api/standin/builder.ts`
- Test: `web/src/api/standin/content-writes.test.ts`

**Interfaces:**
- Produces:
  - `buildProposal(store, intent, now): Promise<Proposal>` (11.10's five steps, minus encryption);
  - `createProposal`, `approveProposal`, `refuseProposal` and `editRecord` on `StandInApi`.

**Rules (from 11.3, 11.7 and 11.10):**
- **Merge.** `set` and `unset` merge over the base version's fields, and untouched facets carry through. An unknown key is `422 unknown_facet`. `changes` lists only the facets that changed.
- **No-op.** If an item's `content_hash` equals its `base_content_hash`, the build fails with `422 no_change` naming `record_id`.
- **Expiry.** `expires_at` is now plus the window for the origin (Global Constraints).
- **Approval.** Checks run in this order, and the first failure wins. Then all items commit, or none do.
  - **Per proposal:**
    1. `state === 'pending'`, else `409 proposal_not_pending`.
    2. `expires_at > now`, else `409 proposal_expired`.
    3. `shownContentHashes` equals the items' hashes in order, else `422 hash_mismatch`.
  - **Per item:**
    1. If the base version's stored hash ≠ `base_content_hash`, it is `409 base_moved`.
    2. If the record's current version id ≠ `base_version_id`, it is `409 record_moved`.
    3. For a create, if the id already exists, it is `409 already_created`.
  - **The error** carries `record_id` and `current`.
  - **On success:** one new version per item, with `seq + 1` and `source: 'approval'`; the state becomes `approved`; one audit event with `outcome: 'committed'` and `record_ids`.
- **Refuse.** No version. The state becomes `refused`, and one audit event with `outcome: 'refused'` and `reason` set to the reason code only. The owner's note never goes into the audit event; it is kept on the proposal row as `owner_note` (§11.4, round 57).
- **`editRecord`.** Builds a proposal with origin `owner_edit` and approves it in one step, with the same guards. It returns the new version, with `source: 'owner_edit'`.
- **Idempotency.** Every write method looks up `idempotencyKey` first. A seen key returns the stored result, or throws the stored `ApiError`, and does nothing. Store the outcome before returning it.

- [ ] **Step 1: Write the failing tests.** Each test names the rule it pins:
  - `merges over the base and keeps untouched facets`: after `set: {stage:'sent'}`, the item's `fields.clinical_note` equals the base's.
  - `refuses a no-op at build`: rejects with `no_change`.
  - `approves and appends one version per item`.
  - `second approval is proposal_not_pending`.
  - `expired pending proposal is proposal_expired`.
  - `shown hash mismatch is refused and writes nothing`.
  - `batch with one moved record commits nothing`: edit one of the three matters first, then approve the three-item proposal. It rejects with `record_moved`, its `record_id` is the edited one, and the other two records' `seq` is unchanged.
  - `refuse writes no version and one audit event`.
  - `editRecord with a stale base is record_moved`.
  - `same key twice returns the first result and writes once`, for `createProposal`: the proposal count goes up by 1.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement `builder.ts` and the four methods.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `Add content writes with the 11.3 guards`.

### Task 5: Action writes, the kill switch and retries

**Files:**
- Modify: `web/src/api/standin/StandInApi.ts`
- Create: `web/src/api/write.ts`
- Test: `web/src/api/standin/action-writes.test.ts`, `web/src/api/write.test.ts`

**Interfaces:**
- Produces:
  - `createActionProposal`, `approveAction`, `refuseAction` and `setKillSwitch` on `StandInApi`;
  - `callWrite<T>(op: (key: string) => Promise<T>, opts?: { retries?: number; newKey?: () => string }): Promise<T>`.

**`callWrite`** makes one key per call, with `crypto.randomUUID()` by default. It retries only on `NetworkError`, up to `retries` (default 2), and always with the same key. An `ApiError` is rethrown at once.

**Rules (11.8, 178):**
- **Creating.** `createActionProposal` computes `action_hash` and sets `expires_at` to now + 24 hours.
- **Approving.** `approveAction` checks, in this order:
  1. kill switch on → `423 kill_switch`, plus one audit event with `outcome: 'refused'` and `reason: 'kill_switch'`;
  2. `state` → `proposal_not_pending`;
  3. expiry → `proposal_expired`;
  4. `shownActionHash` → `422 hash_mismatch`.
- **On success.** The state becomes `approved` and the outcome `committed`, with the receipt `{ provider: 'stand-in', at }`. One audit event, whose `content_hash` is the `action_hash`. No version is written. Params with `fail: true` produce the outcome `failed`, with the state still `approved`.
- **Refusing.** `refuseAction` works whether the switch is on or off.
- **The switch.** `setKillSwitch` writes one audit event per flip, with action `kill_switch.on` or `kill_switch.off`. Setting the state it already has writes nothing.
- **Latency.** Every method waits `latencyMs` (default 0) before answering, so screens build their loading states.
- **Lost responses.** If `loseResponseAfterWrite(method)` returns true, the stand-in completes and stores the write, then throws `NetworkError`.

- [ ] **Step 1: Write the failing tests.**
  - `approve writes an audit event and no version`: the version counts are unchanged.
  - `edited params make a new hash`: approving with the old hash is `hash_mismatch`.
  - `failed action stays approved with outcome failed`.
  - `kill switch blocks approveAction only`: with the switch on, `approveAction` rejects with `kill_switch`, while `refuseAction`, `approveProposal`, `editRecord` and `refuseProposal` all succeed.
  - `each flip writes one audit event`: on, on, off gives 2 events.
  - `lost response then retry returns the first result` (`write.test.ts`): set `loseResponseAfterWrite = m => m === 'approveAction'` for the first call only, then `callWrite(key => api.approveAction(id, hash, key))`. The call resolves, the audit has exactly one approval event, and the op saw the same key twice.
  - `ApiError is not retried`: the op is called once.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `Add action writes, kill switch and retries`.

### Task 6: Theme and UI preferences

**Files:**
- Create: `web/src/theme/tokens.css`, `web/src/theme/accents.ts`, `web/src/app/preferences.ts`
- Test: `web/src/app/preferences.test.ts`

**Interfaces:**
- Produces:
  - `ACCENTS: { key: AccentKey; label: string; hex: string }[]`, the seven swatches in the Global Constraints;
  - `type UiPreferences = { theme: 'system' | 'light' | 'dark'; accent: AccentKey; density: 'comfortable' | 'compact'; sidebarCollapsed: boolean }`;
  - `DEFAULT_PREFERENCES` (`system`, `harbour_blue`, `comfortable`, `false`);
  - `loadPreferences(storage: Storage): UiPreferences`;
  - `savePreferences(storage, p)`;
  - `applyPreferences(p, root: HTMLElement, prefersDark: boolean)`.
  - The storage key is `nambox.ui-preferences`. These preferences never go through the api (§12 drift row 3).

**`tokens.css`:**
- Light values on `:root`, dark values on `[data-theme='dark']`, using the Global Constraints values.
- Variables: `--ground`, `--window`, `--rail`, `--card`, `--hairline`, `--text`, `--text-2` (`#44596F` / `#AFBDD0`), `--text-3` (`#7488A0` / `#8596AD`), `--accent`, `--on-accent`, `--accent-soft` (`#E8F0FE` / `#1B2C47`), `--label` (`#2F5FB3` / `#9DBEF2`), `--label-bg` (`#EAF1FC` / `#172338`), `--danger` (`#C62828` / `#F07B7B`), `--ok` (`#22A06B` / `#3CCB8C`).
- `applyPreferences` sets `data-theme`, `data-density` and `--accent`.
- In dark mode, Harbour blue uses `#6CA6FF`. Every other swatch uses `color-mix(in oklab, <hex> 65%, white)`, as the builder's call.

- [ ] **Step 1: Write the failing tests.**
  - `corrupt JSON falls back to defaults`: when storage holds `'{not json'`, load returns `DEFAULT_PREFERENCES`.
  - `unknown accent falls back field by field`: with `{"accent":"pink","theme":"dark"}`, load gives theme `dark` and accent `harbour_blue`.
  - `round trip`: a saved value loads back the same.
  - `system theme follows prefersDark`: `applyPreferences` sets `data-theme` to `dark` when `prefersDark` is true.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit with the message `Add theme tokens and UI preferences`.

### Task 7: Router, api context and the app frame

**Files:**
- Create:
  - `web/src/app/router.tsx`
  - `web/src/app/ApiContext.tsx`
  - `web/src/app/useApiData.ts`
  - `web/src/app/Sidebar.tsx`, `web/src/app/Sidebar.module.css`
  - `web/src/app/AppFrame.tsx`, `web/src/app/AppFrame.module.css`
  - `web/src/ui/ScreenHeader.tsx`
  - `web/src/screens/Placeholder.tsx`
- Modify: `web/src/main.tsx`
- Test: `web/src/app/AppFrame.test.tsx` (jsdom)

**Interfaces:**
- Consumes: `NamBoxApi`, `StandInApi.create`, and the preferences from Task 6.
- Produces:
  - `useRoute(): string`, `navigate(path: string): void` and `<Link to>`. The routes are `/today`, `/outbox` and `/settings`. `/` replaces the URL with `/today`, and anything else renders "Not found" with a link to Today.
  - `<ApiProvider api>` and `useApi(): NamBoxApi`.
  - `useApiData<T>(load: (api: NamBoxApi) => Promise<T>, deps: unknown[]): { status: 'loading' | 'ready' | 'error'; data?: T; error?: unknown; reload(): void }`.
  - `<ScreenHeader eyebrow title right?>`.
  - `<Placeholder name>` stands in for Today, Outbox and Settings until their plans land.

**The sidebar,** in round 89's order, as drawn in `design/tools/sidebar.py`:
- **Header:** logo tile and "NamBox / Clinic workspace", with the collapse button.
- **Workspace:** a WORKSPACE "Clinic" picker.
- **Places:** Inbox, Today, Outbox, Life map, and Search ⌘K.
- **APPS:** five tiles: Hospital mail, WhatsApp, Telegram, Notion, Slack.
- **FAVOURITES:** Invoices · unpaid, Matters · open.
- **BOXES:** Action, Knowledge, People, Memory.
- **AGENTS:** collapsed.
- **More.**
- **Footer:** initials, display name, theme, settings and kill switch.

**Sidebar behaviour:**
- **Live entries:** Today, Outbox, the Settings gear, and the theme button, which cycles light → dark → system.
- **The kill switch button** is a link to `/settings`. It shows a red dot when `getKillSwitch().on` is true, and the toggle itself comes with Settings.
- **Everything else** is shown but disabled (`aria-disabled="true"`, title "Not in this phase").
- **No counts yet:** the plans for the matching screens add the badges.
- **Collapsing** is stored in `sidebarCollapsed`, and the collapsed sidebar shows icons only. Below 900px wide it starts collapsed.

- [ ] **Step 1: Write the failing tests** (render `<App>` with a stand-in at a fixed clock).
  - `/ redirects to /today`.
  - `sidebar lists the round 89 places in order`: the accessible names are, in order, `Inbox, Today, Outbox, Life map, Search`.
  - `disabled entries do not navigate`: clicking Inbox leaves the path at `/today`.
  - `Outbox link navigates`.
  - `footer shows [YOUR NAME]`: the text "Nisanth" appears nowhere.
  - `kill switch dot appears when on`: call `setKillSwitch(true)` before rendering.
  - `unknown path shows Not found`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL.
- [ ] **Step 3:** Implement. Inline the SVG icons from `design/tools/sidebar.py` as small components. `main.tsx` loads the preferences, applies them, creates the stand-in with `systemClock`, and renders `<ApiProvider><AppFrame/></ApiProvider>`.
- [ ] **Step 4:** Run `npm test && npm run typecheck && npm run build`. Expected: PASS, and the build exits 0.
- [ ] **Step 5:** Check by eye: run `npm run dev` and compare the sidebar in light and dark against `design/screens/png/Today.png` and `TodayDark.png`. Note any visible differences in the PR.
- [ ] **Step 6:** Commit with the message `Add the router, api context and app frame`.

---

**Done when:** CI's `web` job is green. All tests in Tasks 1–7 pass. The PR says `Closes` the setup issue and lists every `PROVISIONAL:` marker with its open item.
