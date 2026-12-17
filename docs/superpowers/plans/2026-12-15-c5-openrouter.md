# C5 — OpenRouter: ask, validate, decode

**Issue:** #59 (`First release` milestone)
**Depends on:** C3 (#57, `c3-leak-check`), A6 (#47, on `main`), A4 (#45, `a4-http-api`)

## Plan

1. **Fixed-order request builder (`server/src/ai/ask/prompt.ts`):**
   - Builds every OpenRouter request in one deterministic order (decision 241): shared opening first (instructions, fixed answer lists, owner's general rules — never holding any real name or address), mail-specific encoded question last.
2. **Closed-question schema validation (`server/src/ai/ask/schema.ts`):**
   - Validates JSON responses with `zod` against the closed question shape (`tags`, `action`, `summary`).
   - Keeps tags outside the owner's list as `"new suggestion"` rather than dropping them; rejects malformed answers with no suggestion.
3. **OpenRouter transport with ZDR guard (`server/src/ai/ask/openrouter.ts`):**
   - Refuses to send any request unless `zeroDataRetention === true` (and sends `provider: { data_collection: 'deny', zdr: true }`).
   - Provides `HttpOpenRouterTransport` (reading `openrouter_api_key` from A6 `SecretStore`) and `FakeOpenRouterTransport` for tests (no test calls real OpenRouter).
4. **Per-tenant RLS exchange store (`server/src/ai/ask/store.ts`):**
   - Stores exact coded request and answer per tenant under RLS as versioned `records` (`kind = 'ai_exchange'`).
   - Encrypts patient (`phi = true`) exchanges with AES-256-GCM using the A6 `Keyring` and tenant/record AAD.
   - Never persists any code-to-real-name mapping.
5. **Server-side decoder & mismatch cards (`server/src/ai/decode/decoder.ts`, `server/src/ai/decode/mismatches.ts`):**
   - Decodes codes using the ephemeral in-memory `Codebook`, with optional spelling normalization (`org 1` -> `ORG_1`).
   - Creates an open `DecodeMismatch` owner card when the model emits an unknown code, and implements `listDecodeMismatches` / `resolveDecodeMismatch` (`map_to`, `made_up`, `retry_model`) without leaking real names into audit logs.
6. **Orchestrator (`server/src/ai/ask/ask.ts`) & HTTP wiring (`server/src/web/routes.ts`):**
   - Orchestrates budget stub -> C2 fresh encode -> C3 leak check -> ZDR -> OpenRouter -> store -> validate -> decode -> discard codebook.
   - Wires `GET /api/v1/decode-mismatches` and `POST /api/v1/decode-mismatches/:id/resolve` in `routes.ts`.
7. **Acceptance tests (`server/src/ai/ask/ask.test.ts`):**
   - Verified with `cd server && npm test -- ai/ask`.
