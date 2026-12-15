# ai-review-routine

A skill that teaches an AI coding agent a low-cost way to get pull requests
reviewed: free reviewers first, then one CodeRabbit review per pull request.
It suits teams on CodeRabbit's free plan, which allows only a few pull request
reviews an hour.

Licence: CC BY 4.0 (see `LICENSE.md`).

This is a copy. The skill's home is https://github.com/drnisanth2000/ai-review-routine;
change it there first, then copy it here.

## What is in this folder

| File | What it is |
|---|---|
| `SKILL.md` | The routine the agent follows |
| `coderabbit.sample.yaml` | A starting `.coderabbit.yaml`: drafts skipped, no re-review on every push |
| `LICENSE.md` | Licence and how to give credit |

## Use it in your repository

1. Copy this folder to `.claude/skills/ai-review-routine/` in your repository.
   Claude Code finds it there. For other agents, add a line to your
   `AGENTS.md`: "Follow `.claude/skills/ai-review-routine/SKILL.md` for pull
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
   If your main branch is not `main`, set it once with
   `coderabbit --base <branch>`.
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
