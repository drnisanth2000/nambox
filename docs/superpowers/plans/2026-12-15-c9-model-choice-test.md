# C9 — Model choice test

**Issue:** #63 (`First release` milestone)
**Depends on:** C5 (#59, `c5-openrouter`)

## Plan

1. **Synthetic benchmark set (`server/scripts/model-test/fixtures.ts`):**
   - Made-up mails (`@example.test`, invented names) with ground-truth expected workspace tags and actions across Clinic, Company, Personal, College, and Clean-up cases.
2. **Comparison runner (`server/scripts/model-test/runner.ts`):**
   - Evaluates candidate OpenRouter models on both **coded** (C2 `encode()` + C3 `checkLeak()` + C5 `buildPromptMessages()`) and **real-name** (synthetic baseline) prompts.
   - Measures tag match, action match, schema validity, decode accuracy, and reported cached tokens.
   - Renders a concise Markdown report comparing coded vs real-name performance per model.
3. **CLI (`server/scripts/model-test/run.ts`) & npm script (`server/package.json`):**
   - `npm run model-test -- --dry-run` runs completely offline against `FakeOpenRouterTransport` (zero network, zero spend).
   - Live OpenRouter execution requires an explicit `--live` flag and `OPENROUTER_API_KEY` (owner-only).
4. **Report (`docs/superpowers/specs/2026-12-15-model-choice-report.md`):**
   - Initial dry-run report documenting the methodology, candidate models, and instructions for the owner's live run.
5. **Verification:**
   - `cd server && npm run typecheck && npm run model-test -- --dry-run && npm test -- model-test`.
