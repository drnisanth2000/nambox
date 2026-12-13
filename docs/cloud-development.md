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
- One task, one branch, one pull request. The owner merges.
- Branch protection on `main`: pull request required, no force-push.
- Secrets, if ever needed for CI, live in GitHub Actions secrets, never in
  the repository.
- Work that needs the owner's real apps, data or signed-in browser stays on
  the Mac (Remote Control), not in a cloud sandbox.

## AI reviewers on every pull request

Every pull request gets several independent reviews. Their comments are
advice: the builder answers each one, and only the owner merges. Review rules
for all of them are in `AGENTS.md` under "Review guidelines".

| Reviewer | When it runs | Config in this repo | Owner sets up once |
|---|---|---|---|
| CodeRabbit | every push to a PR | `.coderabbit.yaml` | install the CodeRabbit GitHub app on `nambox` (free for public repos) |
| Codex | when a PR opens; ask again with `@codex review` | reads `AGENTS.md` review guidelines | turn on code review for `nambox` in Codex settings |
| Cursor Bugbot | every push to a PR | `.cursor/BUGBOT.md` | turn on Bugbot for `nambox` in the Cursor dashboard (paid plan) |
| Gemini Code Assist | when a PR opens; ask again with `/gemini review` | `.gemini/config.yaml`, `.gemini/styleguide.md` | install the Gemini Code Assist GitHub app on `nambox` |
| Grok Build | by the builder, before opening a PR | reads `AGENTS.md` | none; it has no GitHub app, so it runs locally |
| Antigravity | as a builder that applies review comments, not as a PR bot | reads `GEMINI.md` → `AGENTS.md` | none |

CI (`.github/workflows/checks.yml`) runs a secret scan and checks the
generated screens match their sources. Once product code exists it also runs
tests, types and lint, and those become required checks on `main`.
