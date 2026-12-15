---
name: ai-review-routine
description: Low-cost pull request review routine for repositories that use AI reviewers (CodeRabbit on its free plan, plus free reviewers such as Codex, Gemini and the agent's own review). Use when opening, updating, marking ready or answering reviews on a pull request, or when several pull requests wait for review.
---

# AI review routine

Paid-per-review or rate-limited reviewers (CodeRabbit's free plan allows only
a few pull request reviews an hour) are the scarce resource. Free reviewers go
first, and the scarce one reviews each pull request once.

This skill adds to the repository's own rules; it does not replace them. If the
repository has an `AGENTS.md`, `CLAUDE.md` or review guidelines, read them
first. Where they disagree with this skill, they win.

## The routine

1. **Open as a draft.** Every pull request starts as a draft. CodeRabbit skips
   drafts (`reviews.auto_review.drafts: false`), so pushes while building cost
   nothing.
2. **Free checks first**, before marking it ready:
   - tests, type checks, lint and build pass;
   - your own review of the diff (for example `/code-review` or an equivalent
     agent diff-review command);
   - free pull request reviewers the repository has turned on, such as Codex
     (`@codex review`) or Gemini Code Assist (`/gemini review`);
   - optionally, the CodeRabbit CLI or VS Code extension on the owner's own
     computer (see `README.md`). Do not install it in a cloud session: its
     login key would have to live inside the session.
   Fix what they find before going on.
3. **Batch the tiny ones.** Tiny, related tickets (short notes, decision
   records, small doc fixes) may share one pull request that closes each
   issue. Larger work stays one ticket per pull request. Follow the
   repository's rule if it says otherwise.
4. **Mark ready once.** Confirm `.coderabbit.yaml` disables automatic
   re-reviews (`auto_incremental_review: false` in V2, or
   `incremental_review: false` in V3; CodeRabbit defaults this to `true` when
   omitted). When the free checks are clean, mark the pull request ready for
   review so CodeRabbit reviews it once.
5. **All fixes in one push.** Read every comment from every reviewer, fix or
   answer each one, then push all fixes together. Many small pushes waste
   reviews on reviewers that run on every push.
6. **Re-review only after a Major or Critical finding.** Ask
   `@coderabbitai review` again only when CodeRabbit marked a finding Major or
   Critical. For smaller findings, your own review or a free reviewer checks
   the fix.
7. **Answer and resolve every comment.** Each comment gets a fix or a short
   reply saying why not. Resolve the conversation once handled.
8. **Oldest first.** When several pull requests wait, the oldest ready one is
   reviewed first. Do not mark a newer one ready, or ask for a re-review on
   it, while an older one still waits.
9. **Only the owner merges.** Never merge your own pull request. The owner
   merges after the latest CodeRabbit review is handled.

## Reading CodeRabbit's rate-limit messages

- When the limit is reached, CodeRabbit posts a comment on the pull request
  saying the review was rate limited, often with how long to wait, and adds
  a passing check named like "Review rate limited". The passing check does
  **not** mean it was reviewed: the comment is what counts.
- Check how many reviews are left without spending a review using
  `@coderabbitai reviews remaining?`.
- Do not request `@coderabbitai review` again while limited: each review
  request can consume a review once the window resets. Wait the time it gives,
  then ask once with `@coderabbitai review`.
- Tell the owner how long the wait is, in one line.

## When to consider paying

Paying per review is worth raising with the owner when:

- pull requests regularly wait more than a working day for their review; or
- reviews keep being rate limited, even with batching and one push per round.

Raise it as a proposal with the numbers (how many pull requests waited, how
long). Do not turn on a paid plan yourself.

## Sample configuration

`coderabbit.sample.yaml` in this folder is a starting `.coderabbit.yaml`:
drafts skipped and no re-review on every push. Copy it to the repository root
and add the repository's own path rules.
