# C4 (#58): Patient mail as a generic case question — plan

**Spec:** `docs/superpowers/specs/2026-12-14-mvp-design.md` (§5 patient mail as generic case question, `phi` storage)
**Master plan:** `docs/superpowers/plans/2026-12-14-first-release.md` (ticket C4, depends on C1 and C3)
**Stacked on:** PR #94 (`c3-leak-check`)

## In scope
- `server/src/ai/patient/` (`types.ts`, `scrub.ts`, `patient.ts`, `index.ts`, `patient.test.ts`)
- `server/src/ai/patient/fixtures/` (synthetic fixtures only, excluded from build via `server/tsconfig.build.json`)
- `server/tsconfig.build.json` (exclude `src/**/fixtures/**`)

## Steps
1. **Types & `phi` record contract (`types.ts`)**:
   - Define `PatientMailInput`, `AgeBand`, `BiologicalSex`, `GenericCaseQuestion`, `Deidentifier`, `PatientQuestionResult`, and `NO_AI_HELP_REASON` (`"no AI help: could not be made anonymous"`).
   - Define `PatientMailRecordContent` matching `VersionContent` (`server/src/db/records.ts`) with `sensitivity: 'phi'`, `telemetry_excluded: true`, empty plaintext `body: ''`, and raw mail stored only inside `phi`.
2. **Plain-code stripping, normalization, and clinical isolation (`scrub.ts`)**:
   - Strip quoted threads (`>`, `On ... wrote:`, `-----Original Message-----`, forwarded headers).
   - Strip greetings/salutations, self-introductions, and sign-offs/signatures/footers.
   - Parse and strip metadata lines (`Patient:`, `Age:`, `Sex:`, `DOB:`, `UHID:`, `MRN:`, `Phone:`, `Email:`, `Hospital:`, `Doctor:`), collecting any discovered names for strict leak checking.
   - Extract `AgeBand` (`infant`, `child`, `teens`, `20s`..`90+`, `unspecified`) and `BiologicalSex` (`male`, `female`, `unspecified`), scrubbing exact ages and DOBs from body text.
   - Convert absolute dates to relative dates (`today`, `yesterday`, `N days ago`, `about N weeks ago`, etc.) using the mail's reference date.
   - Split sentences safely around clinical abbreviations, drop non-clinical administrative/chatter sentences, and isolate clinical sentences. Fail closed if no clean clinical sentences can be isolated or residual identifiers/placeholders remain.
3. **Orchestration, strict leak check & `phi` helper (`patient.ts`, `index.ts`)**:
   - Run optional Presidio `Deidentifier` (failing closed on error), isolate clinical sentences, build `GenericCaseQuestion`, and verify with `checkLeak(..., { strict: true })` from `server/src/ai/leak/`.
   - Provide `sendPatientQuestionIfClean` backed by `sendIfClean(..., { strict: true })` so nothing leaves without passing the strict leak check and any block is logged.
   - Provide `toPhiRecordContent` to construct `phi`-typed record payloads.
4. **Synthetic fixtures & tests (`fixtures/patientMails.ts`, `patient.test.ts`)**:
   - Author synthetic-only patient mails (clean cases, mails with greetings/signatures/quoted threads, unclear/non-clinical mails, leaky mails).
   - Verify stripping, relative dates, age bands, Presidio hook & fail-closed behavior, `c3-leak-check` strict gating, and `phi` storage shape.
5. **Verify**:
   - Run `npm run typecheck`, `npm test -- ai/patient`, and `npm run build` in `server/`.
