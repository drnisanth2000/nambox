# C9 — Model choice test report

- **Mode:** `dry-run` (synthetic offline run using `FakeOpenRouterTransport`; no network calls, no spend)
- **Run at:** 2027-02-01T09:00:00.000Z
- **Synthetic mails:** 4 (all `@example.test`, no real mail)

| Model | Variant | Valid JSON | Tag match | Action match | Decoded | Leak blocks | Cached tokens |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `anthropic/claude-haiku-4.5` | coded | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |
| `anthropic/claude-haiku-4.5` | real_name | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |
| `google/gemini-2.5-flash` | coded | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |
| `google/gemini-2.5-flash` | real_name | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |
| `openai/gpt-4.1-mini` | coded | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |
| `openai/gpt-4.1-mini` | real_name | 4/4 | 4/4 | 4/4 | 4/4 | 0 | 640 |

## Running for real (owner only)

```bash
cd server
OPENROUTER_API_KEY=... npm run model-test -- --live --write-report
```

Every live request enforces `zeroDataRetention: true` (`provider: { data_collection: "deny", zdr: true }`).
