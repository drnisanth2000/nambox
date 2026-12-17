# B5 — Clean-up list: batch Trash and undo

**Issue:** #53 (`First release` milestone)
**Depends on:** B3 (#51, `b3-approved-gmail-changes`)

## Plan

1. **Deferred batch actions (`web/src/api/core/actions.ts`):**
   - Export `MAIL_CLEANUP_TYPES = ['mail.trash_batch', 'mail.untrash_batch']` and `isMailCleanup`.
   - Include `MAIL_CLEANUP_TYPES` in `isGmailChange` so `ServerApi` and `StandInApi` keep approved batch Trash and undo proposals waiting (`outcome = null`) for the runner instead of immediately committing them.
2. **Untrash support (`server/src/mail/out/writer.ts`, `server/src/mail/in/fixtures/pretendMailbox.ts`):**
   - Add `{ kind: 'untrash'; to?: string }` to `GmailChange`, moving a mail out of `[Gmail]/Trash` back to `INBOX` (or `[Gmail]/All Mail` if previously archived).
   - Mirror `untrash` in `PretendMailbox` (throwing `GmailRefused('not_found')` if the mail was purged from Trash) and add a per-mail failure hook for partial-failure tests.
3. **Batch runner (`server/src/mail/out/cleanup.ts`):**
   - `MailCleanupRunner` processes approved `mail.trash_batch` and `mail.untrash_batch` proposals oldest first under a session advisory lock, never touching Gmail inside a DB transaction and refusing to run while the kill switch is on.
   - Moves only the exact `mail_ids` bound by the approved `action_hash`.
   - Handles partial failures mail by mail: one failure never stops the rest; a mail already deleted or purged from Trash is recorded as `"already gone"` without failing the rest; each mail gets its own receipt and version/audit entry.
   - `proposeUndoBatchTrash` creates a pending `mail.untrash_batch` action proposal for the mails that were trashed — undo always requires its own owner approval.
4. **Sender preferences & offered rule (`server/src/rules/cleanupPreferences.ts`):**
   - `CleanupPreferenceStore` records which suggested senders the owner left ticked vs unticked (stored as versioned, audited, RLS-scoped records).
   - A sender always left ticked (default threshold: 2) gets an `"always clean up"` rule offered.
   - A sender the owner keeps unticking (default threshold: 2) stops being suggested for Clean-up.
5. **Acceptance tests (`server/src/mail/cleanup.test.ts`):**
   - Verify every acceptance bullet with `npm test -- mail/cleanup`.
