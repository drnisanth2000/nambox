# Working on NamBox in the cloud

Agents may work on this repository from the cloud. They get this repository
and synthetic data only — never a live NamBox install, a database, a mailbox,
a browser profile or any credential.

## Setup

| Piece | Use |
|---|---|
| Claude Code on the web | Start a task on this repository from claude.ai/code or the phone app; it works on its own branch and opens a pull request |
| Remote Control | Drive a Claude Code session running on the owner's Mac from the phone, for work that needs the local machine (signed-in browser tabs, local files) |
| Codex, Jules, Copilot coding agent | Optional extra agents; they read `AGENTS.md` natively |
| Gemini CLI, Antigravity | Read `GEMINI.md`, which imports `AGENTS.md` |

## Rules for cloud work

- Every task starts from a written contract: outcome, files in scope, what
  must not change, how to check it, and when to stop.
- One task, one branch, one pull request. In interactive mode, only the owner
  merges (or an agent runs `gh pr merge` only after explicit owner approval per
  `AGENTS.md` Step 7 and Decision 249); during an owner-authorized autonomous
  wave (Decision 250), agents may squash-merge once every gate in `AGENTS.md`
  Step 7 passes.
- Branch protection on `main`: pull request required, no force-push.
- Secrets, if ever needed for CI, live in GitHub Actions secrets, never in
  the repository.
- Work that needs the owner's real apps, data or signed-in browser stays on
  the Mac (Remote Control), not in a cloud sandbox.
- **V2 Core delivery (`V2-14`, `V2-23`, round 128):** Work ships as ~10
  vertical Goal-Block issues in the **`V2 Core`** Milestone linked via
  `Closes #N` (skipping manual GitHub Projects v2 board dragging). Every Draft
  PR runs synthetic seed data + Playwright Desktop/Tablet/Phone viewport E2E
  checks (no local preview workflow; docs-only PRs skip E2E/staging per
  `AGENTS.md` Step 4). Cloud agents never deploy directly to the Oracle VM:
  in interactive sessions, hand the owner the 1-command staging step before
  marking Ready; during an owner-authorized autonomous wave (Decision 250),
  Oracle VM `staging` verification is batched into one combined wave-end check
  on `main` (`AGENTS.md` Step 4).

## AI reviewers on every pull request

Every pull request gets several independent reviews. Their comments are
advice: the builder answers each one, and merges follow `AGENTS.md` Step 7
(Decisions 249 & 250). Review rules for all of them are in `AGENTS.md` under
"Review guidelines".

| Reviewer | When it runs | Config in this repo | Owner sets up once |
|---|---|---|---|
| CodeRabbit | once, when a PR is marked ready; ask again with `@coderabbitai review` | `.coderabbit.yaml` | install the CodeRabbit GitHub app on `nambox` (free plan, 233) |
| Qodo (`qodo-code-review`) | on PRs or on `/review` comment (works on drafts) | GitHub app | install the Qodo Merge GitHub app on `nambox` |
| Greptile | on non-draft PRs or `@greptileai review` | GitHub app | install the Greptile GitHub app on `nambox` |
| Codex | when a PR opens; ask again with `@codex review` | reads `AGENTS.md` review guidelines | turn on code review for `nambox` in Codex settings |
| Cursor Bugbot | every push to a PR | `.cursor/BUGBOT.md` | turn on Bugbot for `nambox` in the Cursor dashboard (paid plan) |
| Gemini Code Assist | when a PR opens; ask again with `/gemini review` | `.gemini/config.yaml`, `.gemini/styleguide.md` | install the Gemini Code Assist GitHub app on `nambox` |
| Grok Build | by the builder, before opening a PR | reads `AGENTS.md` | none; it has no GitHub app, so it runs locally |
| Antigravity | as a builder + adversarial pre-review subagents (`.agents/agents/nambox-adversarial-reviewer/agent.md`) | reads `GEMINI.md` → `AGENTS.md` | none |

## Review routine (decisions 234 & 250)

CodeRabbit's free plan gives this repository about one pull request review an
hour (233), and every re-review uses one. So the free reviewers go first and
CodeRabbit is reserved for core/security-sensitive PRs via risk-tiered gating
(Decision 250).

1. **Build in draft.** Open every pull request as a draft. CodeRabbit skips
   drafts, so pushes while building cost nothing.
2. **Free checks first.** Tests, types, build, and Playwright viewport E2E
   pass (skip E2E and Oracle VM `staging` preview for docs-only PRs per
   `AGENTS.md` Step 4); then the mandatory v3 4-Pass adversarial review
   (`.agents/agents/nambox-adversarial-reviewer/agent.md`, on **every** PR
   including tiny docs-only PRs), Qodo (`/review`), Codex, and Gemini
   (`/gemini review`). On the owner's Mac the CodeRabbit CLI
   (`coderabbit review`) or VS Code extension may run too; it is not used in
   cloud sessions, because its key would have to live inside the session.
3. **Batch the tiny ones.** Tiny, related tickets (decision records, short
   notes, small doc fixes) share one pull request that closes each issue.
   Larger work stays one Goal Block / ticket per pull request.
4. **Risk-tiered CodeRabbit gating (Decision 250).**
   - **Docs-only / small / low-risk PRs** (no auth, DB, secrets, PHI/PII
     egress, or send/delete/pay paths): skip CodeRabbit's 1/hour queue once
     v3 4-Pass adversarial review is `CLEAN` (`0 Critical, 0 Major`), Qodo is
     handled, and all CI checks pass.
   - **Core / security-sensitive PRs:** promote **at most 1 Ready pull request
     per ~60 minutes** (oldest Ready PR first); CodeRabbit reviews it once.
     Later pushes are not reviewed automatically. If CodeRabbit does not review
     because of its rate limit, comment `@coderabbitai review` when capacity
     returns.
5. **Fixes in one push.** Answer every comment and push all fixes together.
   After fixing any Major or Critical finding, re-run v3 4-Pass adversarial
   review until `CLEAN`; if the PR is already **Ready** and CodeRabbit reported
   a Major or Critical finding, request `@coderabbitai review` once the next
   hourly slot opens (for Minor-only findings, fix, verify CI green, and do not
   spend a second CodeRabbit pass).
6. **Take turns & merge gating.** When several pull requests wait, the oldest
   ready one is reviewed first. Once Ready, CI green, required
   reviews/re-reviews clean (not merely rate-limited), staging verified where
   required, and zero threads unresolved, follow `AGENTS.md` Step 7: offer the
   one-click merge option in interactive mode (Decision 249), or squash-merge
   automatically when running inside a pre-authorized autonomous wave
   (Decision 250).

For the full standing workflow — docs-only gate, mandatory v3 4-Pass
adversarial review, risk-tiered CodeRabbit gating, `git merge-tree --write-tree`
dry-runs, parallel `git worktree` builds, Decisions 249 & 250 merge gating
(interactive one-click approval vs pre-authorized autonomous wave mode),
12-hour AM/PM IST timestamps in owner updates, and pinned `full-project-sync` —
see `AGENTS.md` (`## Workflow: milestone, branch, review`, Steps 4–8), which is
the single source of truth.

Paying per review (about $1 per 25 files) stays an option if waiting slows the
build (233).

The same routine, without NamBox names, is a reusable skill in the owner's
public skills repository, `drnisanth2000/drnambison-skills` (folder
`ai-review-routine`), for anyone to use (238). A copy sits in
`.claude/skills/ai-review-routine/` so agents here load it; change the skill in
that repository first, then copy it here. Its README explains how to run the
CodeRabbit CLI and VS Code extension on a Mac. The skill is licensed MIT; the
rest of this repository keeps its own licence.

CI (`.github/workflows/checks.yml` and `.github/workflows/mac-dmg.yml`) runs
secret scanning (`secrets`), screen-source verification (`screens match their
sources`), Python tests (`presidio checks`), TypeScript typecheck/build/vitest
(`server checks`, `web client checks`), Mac helper tests (`mac app checks`),
Arm64 Docker image builds + `deploy/compose.yml` validation (`arm64 image
builds`), and ad-hoc Apple-silicon DMG packaging (`unsigned dmg (Apple
silicon)`). It does **not** yet run `web`'s Playwright `test:e2e` or validate
`deploy/compose.staging.yml`.
