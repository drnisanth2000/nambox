# D3 — PDF proposals and server-side parsing

**Issue:** #66 (`D3 · PDF proposals and server-side parsing`)
**Branch:** `d3-pdf-proposals` (stacked on `origin/b1-mail-import`)

## Steps
1. Add `pdfjs-dist` to `server/package.json` (approved dependency for D3).
2. Implement `server/src/pdf/parse.ts`:
   - Parse PDF bytes in memory with `pdfjs-dist/legacy/build/pdf.mjs`.
   - Catch `PasswordException` and return `{ passwordProtected: true }` so locked PDFs get `file_name: null` and `"date set after unlock"`.
   - For unlocked PDFs, extract text across pages, find the document's own date (`yyyy-mm-dd`), derive a clean content slug (`yyyy-mm-dd_content-name.pdf`), and produce a short summary.
3. Implement `server/src/pdf/rules.ts`:
   - Match PDF filing rules to a target folder; hard-reject `Downloads` and `Desktop` (including `~/Downloads`, `~/Desktop`, etc.).
4. Implement `server/src/pdf/propose.ts`:
   - Fetch raw attachment bytes from Gmail read-only via `MailClient` (`simpleParser`) only for that single parse, compute `attachment_hash` (`sha256`), build a `pdf.file` action proposal via `ServerApi.createActionProposal`, and discard raw bytes without writing them to disk or Postgres.
5. Add synthetic PDF fixtures (`server/src/pdf/fixtures/syntheticPdfs.ts`, excluded from `dist/` by `tsconfig.build.json`) and tests (`server/src/pdf/pdf.test.ts`).
6. Run `cd server && npm run typecheck && npm test && npm run build`, push `d3-pdf-proposals`, and open a draft PR (`--base b1-mail-import`, `Closes #66`).
