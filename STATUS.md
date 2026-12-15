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
- Outgoing AI requests are **not** telemetry; they live in their own
  per-tenant table (row 220).
- Cost is stored in integer micros, never as a float.

### Where it lives

The same Postgres and the same tenancy as everything else, in its own
`telemetry` schema, under the same role without RLS bypass and the same
per-transaction tenant setting. Every table has `tenant_id`, composite
foreign keys and row-level security (§11.5).

### Append-only, with one update exception and two named deletes

Rows are never updated or deleted by anyone, enforced by revoked rights and a
trigger, as for `audit_events` (§11.4). The **only** update allowed anywhere
in the schema:
`object_id` may be set to NULL, and no other column changed, when its record
is erased or 13 months after the row's `arrived_at`, whichever comes first.
Each such update writes its own audit event.

Rows leave the three tables in exactly two ways, both named in the brief, and
never by a manual delete:

1. **The retention purge** (below): only rows whose `arrived_at` is more than
   24 months old, and only after that month's aggregates are written.
2. **The phi migration** (decision 157): if a facet is raised to phi after
   the fact, a named migration purges every affected row.

Each run writes its own audit event with the count of rows removed. The
aggregates table is never purged.

**Owner check before A2 builds this.** The brief says these purges happen but
not how the trigger lets them through while blocking every other delete. The
proposed way: only a separate purge role may delete, the trigger allows a
delete only for that role and only for rows older than 24 months (or inside a
named phi migration), and the normal app role keeps no delete right. This is a
security boundary, so it waits for the owner's yes.

### Retention

Row-level telemetry is purged 24 months after `arrived_at`. Monthly
aggregates are written to a plain table (not a materialized view) before each
purge and kept.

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

### Analysis rule

Results are read as a series by **blocks of 100 mails** in arrival order, not
by calendar month. Per block: the share of accepted proposals from the rules,
the share from the AI, the four outcomes, and the AI touch rate. **No curve is
fitted until there are at least five blocks.** With fewer, the per-block
series and outcome counts are reported as they are, and the short window is
stated as a limitation. Calendar months are a secondary view only.
