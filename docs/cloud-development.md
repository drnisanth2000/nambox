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
