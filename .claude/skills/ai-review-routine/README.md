# ai-review-routine

A skill that teaches an AI coding agent a low-cost way to get pull requests
reviewed: free reviewers first, then one CodeRabbit review per pull request.
It suits teams on CodeRabbit's free plan, which allows only a few pull request
reviews an hour.

Licensed under the [MIT License](./LICENSE).

This is a copy. The skill's home is
https://github.com/drnisanth2000/drnambison-skills (folder `ai-review-routine`);
change it there first, then copy it here.

## What is in this folder

| File | What it is |
|---|---|
| `SKILL.md` | The routine the agent follows |
| `coderabbit.sample.yaml` | A starting `.coderabbit.yaml`: drafts skipped, no re-review on every push |
| `README.md` | Setup instructions and local CodeRabbit CLI / IDE steps |

## Use it in your repository

1. Install this skill into `.agents/skills/ai-review-routine/` (for Antigravity,
   Codex and other `.agents`-compatible agents) or `.claude/skills/ai-review-routine/`
   (for Claude Code):
   ```sh
   npx skills add drnisanth2000/drnambison-skills --skill ai-review-routine
   ```
   Or copy the folder manually:
   ```sh
   git clone --depth 1 https://github.com/drnisanth2000/drnambison-skills /tmp/drnambison-skills
   mkdir -p .agents/skills
   cp -R /tmp/drnambison-skills/ai-review-routine .agents/skills/
   rm -rf /tmp/drnambison-skills
   ```
   For agents that do not auto-discover `.agents/skills/`, add a line to your
   `AGENTS.md`: "Follow `.agents/skills/ai-review-routine/SKILL.md` for pull
   request reviews."
2. Copy `coderabbit.sample.yaml` to the repository root as `.coderabbit.yaml`,
   or add its `auto_review` settings to the one you have.
3. Install the CodeRabbit GitHub app on the repository.

## Review on your Mac before pushing (optional, free)

CodeRabbit's CLI and VS Code extension review changes on your own computer,
before they reach GitHub. On the free plan each allows a few reviews an hour.
Use them on your own computer, not in a cloud agent session.

### CodeRabbit CLI

1. Open Terminal and install it:
   ```sh
   curl -fsSL https://cli.coderabbit.ai/install.sh | sh
   ```
   or, with Homebrew: `brew install coderabbit`.
   If `coderabbit` is not found afterwards, open a new Terminal window.
2. Sign in (a browser window opens): `coderabbit auth login`
3. In your repository folder, review your changes:
   ```sh
   coderabbit review                  # your changes
   coderabbit review --uncommitted    # only changes not yet committed
   coderabbit review --committed      # only committed changes
   ```
   If your main branch is not `main`, pass `--base <branch>` on your first
   review (`coderabbit review --base <branch>`); the CLI remembers it for
   that repository.
4. Fix what it finds, then push.
5. Something wrong? Run `coderabbit doctor`.

### CodeRabbit VS Code extension

1. In VS Code, open Extensions (Cmd+Shift+X) and search "CodeRabbit". Check
   the publisher is CodeRabbit (`coderabbit.coderabbit-vscode`), then click
   Install.
2. Click the CodeRabbit icon in the left bar, then "Sign in with browser".
3. In the Review view, pick "Uncommitted changes", "Committed changes" or
   "All changes", and start the review. Or run "CodeRabbit: Start Review" from
   the Command Palette (Cmd+Shift+P).
4. Fix what it finds, then push.

Commands and limits change; CodeRabbit's current docs are at
https://docs.coderabbit.ai/cli/overview and https://docs.coderabbit.ai/ide/install.
