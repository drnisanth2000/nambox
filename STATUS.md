# NamBox status

What is authorized to exist, and what is not yet. The brief
(`docs/product-notes-brief.md`) holds the reasoning; this file holds the
standing permissions a builder checks before writing a new kind of data.

## Telemetry

**Authorized by the owner on 2026-12-08** (brief rounds 76 and 77), **amended
on 2026-12-14** before any row was written (round 97: rows 222–225, 228 and
229). This entry is the last item the brief says is owed before the first
telemetry row is written ("Still owed before the first row is written").

### Scope: what telemetry may hold

- Three append-only tables, `engine_events`, `owner_decisions` and
  `sop_events`, plus one derived view, `monthly_touch_rate`, with the columns
  in the brief's "Telemetry schema" section.
- One plain table for the **kept monthly aggregates** that the retention rule
  below requires (a plain table, not a materialized view, because §11.5 bars
  materialized views over tenant tables). It holds the same columns as
  `monthly_touch_rate` plus `tenant_id`, with the same tenancy and row-level
  security, and it is append-only too. Nothing else.
- **No mail or record content of any kind:** no subject lines, no sender
  addresses, no names, no file names. `shape_id` is a hash over structure
  only (channel, object kind, facet shape, attachment presence and type).
- **No patient data.** `phi = false` is enforced by a CHECK constraint, and
  patient (phi) mails are kept out of the study's data (row 220).
- Outgoing AI requests are **not** telemetry; they are stored per-tenant in
  `records` (`kind = 'ai_exchange'`, under RLS and AES-256-GCM sealed when
  `phi = true`, `server/src/ai/ask/store.ts`; row 220).
- Cost is stored in integer micros, never as a float.

### Where it lives

The same Postgres and the same tenancy as everything else, in its own
`telemetry` schema, under the same role without RLS bypass and the same
per-transaction tenant setting. Every table has `tenant_id`, composite
foreign keys and row-level security (§11.5).

### Append-only, with one update exception and two named deletes

Rows are never updated or deleted except as below, enforced by revoked rights and a
trigger, as for `audit_events` (§11.4). The **only** update allowed anywhere
in the schema:
`object_id` may be set to NULL, and no other column changed, when its record
is erased or 13 months after the row's `arrived_at`, whichever comes first.
Each such update writes its own audit event.

Rows leave the tables in exactly two ways, both named in the brief, and
never by a manual delete:

1. **The retention purge** (below): only rows past 24 months, and only after
   that month's aggregates are written.
2. **The phi migration** (decision 157): if a facet is raised to phi after
   the fact, a named migration purges every affected row.

**Approved by the owner, 2026-12-15 (decision 235).** Only a separate purge
role may delete. The trigger allows a delete only for that role and only for
rows older than 24 months, or inside a named phi migration. The app's normal
role keeps no delete right.

**How the trigger holds every delete to that path** (so a direct delete by the
purge role cannot skip a step):

- Each purge run first writes its own audit event (`telemetry.purge`, with
  the number of rows it will remove, or the phi migration's name). The
  trigger refuses any delete in a transaction that has not named such an
  event, written in that same transaction: an earlier run's event cannot be
  reused.
- A retention delete is refused unless the kept aggregates for that tenant,
  month and arm already exist. A phi-migration delete needs no aggregate.
- Only the purge role writes the kept aggregates; the app reads them.
- A retention delete on `sop_events` is always refused (decision 236); only
  a named phi migration may remove them.

### Retention

The age each table is measured from:

| Table | Age taken from | Notes |
| --- | --- | --- |
| `engine_events` | its own `arrived_at` | |
| `owner_decisions` | the `arrived_at` of the engine event it decides | That event is purged in the same run, after its decisions, so the age is always readable. |
| `sop_events` | **not purged by retention** (decision 236, approved by the owner 2026-12-15) | The brief says the SOP list must be rebuildable from `sop_events` alone; purging an old `created` event would lose a live SOP. These rows hold no mail content, so keeping them is cheap. The phi migration can still remove them. Their `event_id` is kept as a plain reference, not a foreign key, so it may name an engine event that has since been purged: the purge is never blocked and no SOP event is deleted with it. |

Monthly aggregates are written to a plain table (not a materialized view)
before each purge and kept.

### The study it serves (as amended, round 97)

- **Side by side (228):** every study mail gets a rules proposal and an AI
  proposal, and the owner chooses. Rules learn from day one.
- **Safeguards (229):** random order with neutral labels; on a random 1 in 10
  mails both stay hidden until the owner decides; each mail is recorded as one
  of four outcomes: both agreed, only rules, only AI, neither.
- **Length (224, 225):** ends after 1,000 mails or 6 months, whichever comes
  first. Day 30, 60 and 90 are progress checks only, never a reason to stop
  early.
- **Budgets (222, 223):** study AI calls have their own $50 a month, separate
  from the $50 for ordinary AI use. At either limit NamBox asks the owner.
  While the question waits, affected study calls pause and are logged. A call
  skipped because the owner declined, or still unsent when the study ends, is
  a protocol deviation and is reported.

### Amendment, 2026-12-19 (round 128) — V2 3-way shadow study & Smart Router

Authorized by the owner on 2026-12-19 (brief round 128, `V2-01`, `V2-04`,
`V2-12`, `V2-15`, `V2-16`):

- **3-way shadow comparison (`V2-04`, `V2-15`):** Eligible non-PHI study mails
  (subject to the budget-pause rule below) receive proposals from **3 engines**
  — `Generative LLM` (Codebook + OpenRouter ZDR), `Decision Model` (Codebook +
  OpenRouter ZDR, pinned version), and `Local ML & Code` — displayed as 3
  compact engine cards above 1 shared Proposal Pipeline.
- **Hosted call allowance & budget pause (amends Decision 222 "one per mail"):**
  Each eligible study mail issues **up to 2 hosted Codebook calls** (1
  Generative LLM + 1 ZDR Decision Model), both billed in integer micros against
  the separate $50/month study budget. At the budget limit, affected study calls
  **pause** while waiting for the owner's answer, and any paused/declined or
  unsent call is logged as a **protocol deviation** (never skipped silently).
- **Blinding (`V2-04`):** Randomized card order, neutral labels
  (`Option A` / `Option B` / `Option C`), and a random 1-in-10 blind reveal
  where all 3 proposals stay hidden until the owner decides.
- **3-engine outcome taxonomy (replaces 2-engine "four outcomes" for V2):**
  Each study mail records nullable three-state per-engine match values
  (`generative_llm_matched`, `decision_model_matched`, `local_ml_rules_matched`:
  `true | false | null`, where `null` = `missing` when a hosted call was
  paused, declined, unsent, or errored — never coerced to `false`), the owner's
  final choice (`chosen_option`, `edited`, or `custom`), the randomized
  `Option A/B/C` → engine mapping, and per-engine latency and `cost_micros`.
  Incomplete comparisons (where any engine value is `null`) are excluded from
  the complete 3-way 8-subset denominator and reported separately alongside
  their protocol-deviation records and per-engine availability counts.
- **Shadow-mode Smart Router (`V2-16`):** During the 1,000-email window the
  router logs in shadow mode to empirically calibrate confidence thresholds
  (`τ_ml`, `τ_dm`) before live skipping begins; confidence never triggers
  silent execution.
- **Structural-only Tier 2 local ML (`V2-01`, `V2-12`):** Round 128 Q3
  (2026-12-19) explicitly supersedes round 72's blanket learning exclusion
  (`docs/product-notes-brief.md` line 213) strictly for **non-identifying
  structural features only** (`sender_domain`, `has_pdf`, `dept`,
  `subject_shape`) — zero PHI/patient free text enters model weights.
  Consistent with `phi = false` above and Decision 220, `phi = true`
  clinic/patient records remain strictly excluded from study telemetry, and
  potentially identifying specialty `sender_domain` values on `phi = true`
  records are bucketed/excluded pending pre-launch DPDP legal review.
- All storage invariants above remain unchanged: `phi = false` CHECK
  constraint, append-only + separate purge role, `sop_events` kept forever,
  and blocks-of-100 indexing.

### Analysis rule

Results are read as a series by **blocks of 100 mails** in arrival order, not
by calendar month. Per block: for the V1 2-engine study, the share of accepted
proposals from the rules, the share from the AI, the four two-engine outcomes,
and the AI touch rate; for the V2 3-engine shadow study (round 128 amendment
above), the per-engine acceptance share (`Generative LLM`, `Decision Model`,
`Local ML & Code`), complete 3-way 8-subset agreement counts (with incomplete
`null` comparisons reported separately beside protocol deviations and
per-engine availability), pairwise agreement, cost per mail in integer micros,
override rate, and AI touch rate. **No curve is fitted until there are at least
five blocks.** With fewer, the per-block series and outcome counts are reported
as they are, and the short window is stated as a limitation. Calendar months
are a secondary view only.
