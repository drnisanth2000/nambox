# NamBox — instructions for every agent

This is the one instruction file for all agents working here: Claude Code,
Codex, Cursor, Gemini CLI, Antigravity, Jules, Copilot and any other.
`CLAUDE.md` and `GEMINI.md` only import this file. Edit this file, not those.

## What NamBox is

One inbox, one outbox, nothing leaves without you. NamBox sits beside the apps
a person already uses (mail, WhatsApp, Telegram, Notion, Slack) in built-in
browser tabs, reads only what the person picks, proposes what to do, and acts
only after approval. The full product thinking is in
[`docs/product-notes-brief.md`](docs/product-notes-brief.md).

## State of the repository

Design and decisions only. **No product code exists yet.** Do not start
building until the owner says which slice comes first (brief §2 and §8).

## Where things are

| Path | What it is |
|---|---|
| `docs/product-notes-brief.md` | The live brief: philosophy, decision register (§4), open questions (§5), week-zero specs (§11), screens (§12), updates log |
| `docs/product-notes-history.md` | Rounds 1–43, frozen. Read only for background |
| `docs/cloud-development.md` | How agents work on this repo in the cloud |
| `design/canvas/*.dc.html` | Screen sources, one file per screen |
| `design/canvas/canvas.json` | Where each screen sits on the canvas, and section titles |
| `design/screens/` | Generated: plain HTML and PNG of every screen, with an index |
| `scripts/render_screens.py` | Regenerates `design/screens/` from `design/canvas/` |

## How to read a decision

The brief marks every item **Decided**, **Proposed** or **Open**.

- **Decided** — build to it.
- **Proposed** — a recommendation the owner has not confirmed. Do not build
  on it; flag it.
- **Open** — needs the owner. Stop and ask.

Where two parts of the brief disagree, the later round in the Updates log
wins, and a Decided item beats a Proposed one. Report the conflict; do not
resolve it yourself.

## Decided stack (brief §4.H)

- Web client: React + TypeScript + Vite, served same-origin (147).
- Record: Postgres; note bodies are Markdown text; folder export is a
  projection, never the truth (146).
- Desktop: Electron, with the React UI kept portable to Tauri 3 once its
  Chromium runtime is stable (round 85).
- Do not add a framework, service or dependency the brief does not name.
  Propose it instead.

## Rules

1. **No real data, ever.** Only synthetic fixtures. Names on the screens
   (people, patients, clinics) are invented labels. Patient or clinical data
   never enters this repository, a cloud agent, or a test.
2. **No secrets.** No keys, tokens, passwords, cookies or real email
   addresses in tracked files. `.env` files stay untracked.
3. **Nothing leaves without the person.** Any feature that sends, deletes,
   pays or posts goes through a proposal the person approves (brief §11.3,
   §11.8). No AI call sits in the request path of an approval.
4. **Human-readable names.** File names, screen names and placeholder values
   say what they are. No machine ids in anything a person reads.
5. **One task, one branch, one pull request.** Branch from the latest
   `origin/main`. Never push to `main`. Never merge your own pull request.
6. **Stop and ask** on: a dependency or stack change, a schema or security
   boundary change, anything destructive, deployment, or a product question
   the brief leaves Open.

## Working with the screens

- Edit the `.dc.html` source in `design/canvas/`, never the generated files.
- After any change, run `python3 scripts/render_screens.py` and commit the
  regenerated `design/screens/` with it. It needs Chrome, Edge or Chromium
  for the PNGs; `--no-png` writes HTML only.
- `{{accent}}` in a source file is the accent colour; the renderer fills it.
- The canvas is also kept as a Claude Design artifact. The repository copy is
  what agents read; tell the owner when you change a screen here so the
  canvas can be updated to match.

## Recording decisions

A new owner decision goes into the brief: the register row in §4, and a new
row at the top of the Updates log with the date and round number. Mark it
Decided only if the owner said so in their own words.
