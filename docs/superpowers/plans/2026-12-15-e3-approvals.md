# E3: Approval cards screen — implementation plan

Closes #76.

## Scope

Build the `/approvals` screen in `web/` so the owner can review, approve, or refuse pending content proposals and outside action proposals against the existing `NamBoxApi` contract.

## Steps

1. **Create screen styles (`web/src/screens/Approvals/Approvals.module.css`)**
   - Use existing CSS tokens from `web/src/theme/tokens.css` (light and dark mode safe).
   - Style content proposal cards, action proposal cards, hash readouts, warnings (kill switch, send-as, permanent delete), recoverable badges, and inline refusal forms.
2. **Build the Approvals screen (`web/src/screens/Approvals/Approvals.tsx`)**
   - Render `<ScreenHeader eyebrow="APPROVALS" title="Approvals" />` with pending count summary.
   - Load pending content proposals (`listProposals()`), pending action proposals (`listActionProposals()`), registry (`getRegistry()`), and kill switch state (`getKillSwitch()`) via `useApiData`.
   - Show a kill-switch banner when `killSwitch.on` is true and block action approvals (while keeping refusals and content approvals available).
   - Render each content proposal with origin, rationale, item diffs (`FacetChange[]`), and the exact shown `content_hash` per item; approving sends those exact shown hashes via `callWrite` to `approveProposal`.
   - Render each action proposal for every `ActionType` in `contract.ts` (all 9 Gmail actions, batch Trash/Untrash, PDF filing, file clean-up, Agent hand-off, and legacy types) with human-readable labels, parameters, rationale, origin, and exact shown `action_hash`; approving sends that exact shown hash via `callWrite` to `approveAction`.
   - Enforce safety UI rules:
     - Trash (`mail.trash`, `mail.trash_batch`, `trash.move`) explicitly states recoverable in Gmail Trash; `mail.delete_forever` explicitly states permanent / cannot be undone and never has any batch control.
     - Outgoing mail actions (`mail.reply`, `mail.new`, `mail.forward`, `mail.save_draft`) show a send-as warning and disable approval when `from_address` is missing/empty or `send_as_verified === false`.
     - `pdf.file` shows target folder and full file path when known, or `"date set after unlock"` when `password_protected` is true or `file_name` is null.
   - Provide inline refusal flow (`RefusalReason`: `not_wanted`, `wrong`, `not_now` + optional note) calling `refuseProposal` / `refuseAction`.
   - Surface 409 conflicts, 422 hash mismatches, and 423 kill-switch errors cleanly on the affected card.
3. **Wire the route (`web/src/app/AppFrame.tsx`)**
   - Render `<Approvals />` for `/approvals`.
4. **Write tests (`web/src/screens/Approvals/Approvals.test.tsx`)**
   - Verify shown hashes are passed verbatim to `approveProposal` and `approveAction`.
   - Verify every `ActionType` in `contract.ts` renders cleanly.
   - Verify `mail.delete_forever` has no batch control and states permanent/not recoverable, while Trash states recoverable.
   - Verify send-as warning renders and blocks approval when unverified or missing.
   - Verify `pdf.file` renders full path or `"date set after unlock"`.
   - Verify refuse flow and kill-switch / 409 error handling.
5. **Verify**
   - Run `cd web && npm run typecheck && npm test && npm run build`.
   - Commit, push `e3-approvals`, and open a draft PR with `Closes #76`.
