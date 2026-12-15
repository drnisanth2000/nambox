# A3: proposals and approvals on the server (#44)

Ticket A3 in `2026-12-14-first-release.md`. Size: several sessions, one branch
(`a3-proposals`), one pull request, built in the parts below. Each part leaves
every test passing.

## Goal

Content proposals (§11.3) and action proposals (§11.8) behave on the server
exactly as they do in the stand-in. One shared test suite proves it by running
against both.

## Design

1. **One contract suite, two backends.** The stand-in's tests move to
   `web/src/api/contract-suite/`. Each test file exports a function that takes a
   *harness*. A harness gives the suite:
   - `api`: a `NamBoxApi`;
   - `clock`: a fixed clock that can be advanced;
   - `id(name)`: the backend's id for a fixture's readable name, such as
     `id('proposal-1')`.
   The stand-in harness returns the names unchanged. The server harness maps each
   name to a UUID when it seeds the same synthetic fixtures.
   - `web` runs the suite with the stand-in harness (`cd web && npm test`).
   - `server` runs it with the server harness (`cd server && npm test -- contract`).
2. **Stand-in-only tests stay in `standin/`.** Examples are tests that read the
   store, and tests of the network simulation.
3. **Shared pure logic, not copied.** The proposal builder, the query runner and
   the action-parameter checks become pure functions that take a registry and
   plain data. They are not tied to the stand-in's `Store`. They live in
   `web/src/api/core/`, and the server imports them. Only the storage underneath
   differs.
4. **Server storage.** A new migration, `0001_proposals_actions.sql`, adds
   tenant-scoped tables, each with forced row-level security and composite
   tenant foreign keys (§11.5):
   - `proposals` and `proposal_items`;
   - `action_proposals`;
   - `idempotency_keys` (key, method, stored result);
   - `kill_switch`.
   Approvals write versions through A2's `changeRecord`, and the audit log through
   `appendAuditEvent`, so nothing bypasses versions or the audit log.
5. **Hashes.** Proposals keep the stand-in's five-key content hash, marked
   PROVISIONAL, because the brief has not settled it. The stored version keeps
   A2's §11.1 hash. The `// PROVISIONAL:` comments carry over unchanged.
6. **No AI call and no outside action.** Approving an action records the
   approval and its receipt only. The mail tickets (B3 onward) do the real work.

## Parts

1. Contract suite and harness. The stand-in tests move over, with no change to
   what they assert. The web tests still pass.
2. Pure logic moves to `core/`. The stand-in uses it, and the web tests still pass.
3. Server migration and the read methods (registry, records, versions, lists,
   audit, kill switch). The contract read tests pass on the server.
4. Content proposals: create, approve, refuse, edit, idempotency, expiry, the five
   409 codes. The contract content tests pass on the server.
5. Action proposals and the kill switch. The contract action tests pass on the
   server, including that the kill switch still refuses.

## Out of scope

The first-release screen methods (rules, study, decode, budgets, setup, devices,
tag click) belong to their own tickets. On the server they answer "not built
yet", and their contract tests run on the stand-in only, until those tickets
land.
