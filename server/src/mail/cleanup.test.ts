// B5 acceptance: one approval moves exactly the ticked mails to Gmail Trash, one receipt each;
// a mail that arrives after the list was shown is not moved; one failure does not stop the rest;
// a mail already gone is recorded as "already gone"; undo needs its own approval; the kill switch
// blocks both; a sender always left ticked gets an "always clean up" rule offered; a sender the
// owner keeps unticking stops being suggested; undo after a mail was purged from Gmail Trash
// records "already gone" for that mail and carries on with the rest.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAuditChain } from '../db/audit.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { systemClock } from '../../../web/src/api/clock.js';
import { ServerApi } from '../records/ServerApi.js';
import { PretendMailbox, syntheticMail, TRASH } from './in/fixtures/pretendMailbox.js';
import { MailImporter } from './in/import.js';
import { MailCleanupRunner, proposeUndoBatchTrash, type PerMailReceipt } from './out/cleanup.js';
import { CleanupPreferenceStore } from '../rules/cleanupPreferences.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

interface World {
  tenant: string;
  box: PretendMailbox;
  api: ServerApi;
  runner: MailCleanupRunner;
  prefs: CleanupPreferenceStore;
  mails: { recordId: string; gmailId: string; sender: string }[];
}

async function world(count = 3): Promise<World> {
  tenants += 1;
  const tenant = `0190e000-0000-7000-8000-${(0xb5000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), tenant, `Cleanup tenant ${tenants}`);
  const box = new PretendMailbox();
  for (let n = 1; n <= count; n++) box.deliver('INBOX', syntheticMail(n, { body: `SYNTHETIC-PROMO-${n}` }));
  await new MailImporter({ sql: app, tenantId: tenant, client: box, gate: () => 'ordinary' }).importUnread();
  const mails = await withTenant(app, tenant, (tx) => tx<{ recordId: string; gmailId: string; sender: string }[]>`
    SELECT r.id AS "recordId",
           v.fields->'gmail'->>'gmail_id' AS "gmailId",
           v.fields->>'sender' AS "sender"
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.kind = 'mail'
    ORDER BY (v.fields->'gmail'->>'uid')::int`);
  const api = new ServerApi({ sql: app, tenantId: tenant, clock: systemClock });
  const runner = new MailCleanupRunner({ sql: app, tenantId: tenant, writer: box });
  const prefs = new CleanupPreferenceStore({ sql: app, tenantId: tenant });
  return { tenant, box, api, runner, prefs, mails };
}

async function locationOf(w: World, recordId: string): Promise<string | undefined> {
  const [row] = await withTenant(app, w.tenant, (tx) => tx<{ loc: string | null }[]>`
    SELECT v.fields->'gmail_state'->>'location' AS loc
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.id = ${recordId}`);
  return row?.loc ?? undefined;
}

async function receiptOf(w: World, actionId: string): Promise<{ outcome: string | null; receipts: PerMailReceipt[] }> {
  const [row] = await withTenant(app, w.tenant, (tx) => tx<{ outcome: string | null; receipt: { receipts?: PerMailReceipt[] } | null }[]>`
    SELECT outcome, receipt FROM action_proposals WHERE id = ${actionId}`);
  return { outcome: row?.outcome ?? null, receipts: row?.receipt?.receipts ?? [] };
}

describe('Clean-up list: batch Trash and undo (B5)', () => {
  it('moves only the exact ticked mails to Gmail Trash (one receipt each) and never sweeps in newly arrived mail', async () => {
    const w = await world(3);
    const ticked = [w.mails[0]!.recordId, w.mails[1]!.recordId];
    const proposal = await w.api.createActionProposal('mail.trash_batch', { mail_ids: ticked }, 'Clean up', null, 'b5-1');

    // A new mail arrives after the Clean-up list was shown.
    w.box.deliver('INBOX', syntheticMail(99, { subject: 'Arrived after list' }));
    await new MailImporter({ sql: app, tenantId: w.tenant, client: w.box, gate: () => 'ordinary' }).importNew();

    // Pending proposal does nothing.
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.writes).toEqual([]);

    // Owner approves the exact hash.
    const approved = await w.api.approveAction(proposal.id, proposal.action_hash, 'b5-1-ok');
    expect([approved.state, approved.outcome]).toEqual(['approved', null]);

    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });

    // Only the two ticked mails moved to Trash; mail 3 and mail 99 stayed in INBOX.
    expect(w.box.peek(w.mails[0]!.gmailId)?.folder).toBe(TRASH);
    expect(w.box.peek(w.mails[1]!.gmailId)?.folder).toBe(TRASH);
    expect(w.box.peek(w.mails[2]!.gmailId)?.folder).toBe('INBOX');
    expect(w.box.peek('4')?.folder).toBe('INBOX');
    expect(w.box.writes.every((x) => x.change.kind === 'trash')).toBe(true);

    expect(await locationOf(w, w.mails[0]!.recordId)).toBe('trash');
    expect(await locationOf(w, w.mails[1]!.recordId)).toBe('trash');
    expect(await locationOf(w, w.mails[2]!.recordId)).not.toBe('trash');

    const { outcome, receipts } = await receiptOf(w, proposal.id);
    expect(outcome).toBe('committed');
    expect(receipts).toHaveLength(2);
    expect(receipts.every((r) => r.status === 'committed')).toBe(true);
    await expect(withTenant(app, w.tenant, (tx) => verifyAuditChain(tx))).resolves.toMatchObject({ ok: true });
  });

  it('handles partial failure mail by mail without stopping the rest, and records already-gone mails cleanly', async () => {
    const w = await world(3);
    const [m1, m2, m3] = w.mails;

    // Mail 1 is already deleted in Gmail; mail 2 fails IMAP once; mail 3 succeeds.
    w.box.deleteForever('INBOX', 1);
    w.box.failOnceForGmailIds.add(m2!.gmailId);

    const p = await w.api.createActionProposal(
      'mail.trash_batch',
      { mail_ids: [m1!.recordId, m2!.recordId, m3!.recordId] },
      'Clean up',
      null,
      'b5-partial',
    );
    await w.api.approveAction(p.id, p.action_hash, 'b5-partial-ok');

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 1, heldByKillSwitch: 0 });

    const { outcome, receipts } = await receiptOf(w, p.id);
    expect(outcome).toBe('failed');
    const byId = new Map(receipts.map((r) => [r.mail_id, r]));
    expect(byId.get(m1!.recordId)).toMatchObject({ status: 'already_gone', response: 'already gone' });
    expect(byId.get(m2!.recordId)).toMatchObject({ status: 'failed' });
    expect(byId.get(m3!.recordId)).toMatchObject({ status: 'committed' });

    // Mail 3 moved to Trash and updated locally; mail 2 stayed in INBOX with no local trash change.
    expect(w.box.peek(m3!.gmailId)?.folder).toBe(TRASH);
    expect(await locationOf(w, m3!.recordId)).toBe('trash');
    expect(w.box.peek(m2!.gmailId)?.folder).toBe('INBOX');
    expect(await locationOf(w, m2!.recordId)).not.toBe('trash');
  });

  it('requires its own approval for undo, and records "already gone" for a mail purged from Trash while restoring the rest', async () => {
    const w = await world(3);
    const ids = w.mails.map((m) => m.recordId);
    const trash = await w.api.createActionProposal('mail.trash_batch', { mail_ids: ids }, 'Clean up', null, 'b5-t');
    await w.api.approveAction(trash.id, trash.action_hash, 'b5-t-ok');
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });

    // Mail 1 is purged from Gmail Trash before undo runs.
    w.box.deleteForever(TRASH, 1);

    // Proposing undo creates a pending proposal; nothing happens until approved.
    const undo = await proposeUndoBatchTrash(w.api, trash.id, 'b5-u');
    expect(undo.state).toBe('pending');
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.peek(w.mails[1]!.gmailId)?.folder).toBe(TRASH);

    // Approving undo restores mails 2 and 3 to INBOX and records mail 1 as "already gone".
    await w.api.approveAction(undo.id, undo.action_hash, 'b5-u-ok');
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });

    const { outcome, receipts } = await receiptOf(w, undo.id);
    expect(outcome).toBe('committed');
    const byId = new Map(receipts.map((r) => [r.mail_id, r]));
    expect(byId.get(w.mails[0]!.recordId)).toMatchObject({ status: 'already_gone', response: 'already gone' });
    expect(byId.get(w.mails[1]!.recordId)).toMatchObject({ status: 'committed' });
    expect(byId.get(w.mails[2]!.recordId)).toMatchObject({ status: 'committed' });

    expect(w.box.peek(w.mails[1]!.gmailId)?.folder).toBe('INBOX');
    expect(w.box.peek(w.mails[2]!.gmailId)?.folder).toBe('INBOX');
    expect(await locationOf(w, w.mails[1]!.recordId)).toBe('in_folder');
    expect(await locationOf(w, w.mails[2]!.recordId)).toBe('in_folder');
  });

  it('the kill switch blocks both approving and running batch Trash and its undo', async () => {
    const w = await world(2);
    const ids = w.mails.map((m) => m.recordId);
    const trash = await w.api.createActionProposal('mail.trash_batch', { mail_ids: ids }, 'Clean up', null, 'b5-ks-t');
    const undo = await w.api.createActionProposal(
      'mail.untrash_batch',
      { mail_ids: ids, undoes_action_id: trash.id },
      'Undo',
      null,
      'b5-ks-u',
    );

    // Kill switch on blocks approving both.
    await w.api.setKillSwitch(true, 'ks-on');
    await expect(w.api.approveAction(trash.id, trash.action_hash, 'ap-t')).rejects.toMatchObject({ code: 'kill_switch' });
    await expect(w.api.approveAction(undo.id, undo.action_hash, 'ap-u')).rejects.toMatchObject({ code: 'kill_switch' });

    // Even if approved before the kill switch was flipped on, the runner holds them until it is turned off.
    await w.api.setKillSwitch(false, 'ks-off-1');
    await w.api.approveAction(trash.id, trash.action_hash, 'ap-t-2');
    await w.api.setKillSwitch(true, 'ks-on-2');

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 1 });
    expect(w.box.writes).toEqual([]);

    await w.api.setKillSwitch(false, 'ks-off-2');
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.peek(w.mails[0]!.gmailId)?.folder).toBe(TRASH);
  });

  it('offers an "always clean up" rule for a sender always left ticked, and stops suggesting a sender kept unticked', async () => {
    const w = await world(2);
    const alwaysBinned = 'promo@vendor.example.test';
    const alwaysKept = 'receipts@clinic.example.test';

    expect(await w.prefs.shouldSuggest(alwaysBinned)).toBe(true);
    expect(await w.prefs.shouldSuggest(alwaysKept)).toBe(true);

    // First batch: neither threshold reached yet.
    const r1 = await w.prefs.recordFeedback([
      { sender: alwaysBinned, ticked: true },
      { sender: alwaysKept, ticked: false },
    ]);
    expect(r1.offeredRules).toEqual([]);
    expect(r1.suppressedSenders).toEqual([]);
    expect(await w.prefs.shouldSuggest(alwaysKept)).toBe(true);

    // Second batch: alwaysBinned gets an "always clean up" rule offered; alwaysKept stops being suggested.
    const r2 = await w.prefs.recordFeedback([
      { sender: alwaysBinned, ticked: true },
      { sender: alwaysKept, ticked: false },
    ]);
    expect(r2.offeredRules).toEqual([{
      kind: 'always_clean_up',
      sender: alwaysBinned,
      name: `Always clean up mail from ${alwaysBinned}`,
      when: { sender: alwaysBinned },
      then: { action: 'trash' },
    }]);
    expect(r2.suppressedSenders).toEqual([alwaysKept]);
    expect(await w.prefs.shouldSuggest(alwaysKept)).toBe(false);
    expect(await w.prefs.shouldSuggest(alwaysBinned)).toBe(true);

    // Third batch: rule is not offered a second time.
    const r3 = await w.prefs.recordFeedback([{ sender: alwaysBinned, ticked: true }]);
    expect(r3.offeredRules).toEqual([]);
  });

  it('aggregates duplicate senders in one batch, validates thresholds, rejects unsettled undo, and stops mid-batch on kill switch', async () => {
    const w = await world(3);

    // Threshold validation.
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => new CleanupPreferenceStore({ sql: app, tenantId: w.tenant, offerThreshold: bad })).toThrow(RangeError);
      expect(() => new CleanupPreferenceStore({ sql: app, tenantId: w.tenant, suppressThreshold: bad })).toThrow(RangeError);
    }

    // Multiple mails from the same sender in a single batch commit cleanly (no deferred trigger failure).
    const dupRes = await w.prefs.recordFeedback([
      { sender: 'bulk@vendor.example.test', ticked: true },
      { sender: 'BULK@vendor.example.test', ticked: true },
    ]);
    expect(dupRes.offeredRules).toHaveLength(1);

    // proposeUndoBatchTrash rejects pending/unsettled actions.
    const batch = await w.api.createActionProposal(
      'mail.trash_batch',
      { mail_ids: w.mails.map((m) => m.recordId) },
      'Batch trash',
      null,
      'mid-ks-1',
    );
    await expect(proposeUndoBatchTrash(w.api, batch.id, 'undo-too-early')).rejects.toThrow(/has not run yet/);

    // Mid-batch kill switch stops remaining mails immediately.
    await w.api.approveAction(batch.id, batch.action_hash, 'mid-ks-approve');
    let applied = 0;
    const origApply = w.box.apply.bind(w.box);
    w.box.apply = async (gmailId, change) => {
      await origApply(gmailId, change);
      applied += 1;
      if (applied === 1) await w.api.setKillSwitch(true, 'mid-ks-flip');
    };

    const report = await w.runner.runApproved();
    expect(report).toEqual({ committed: 0, failed: 1, heldByKillSwitch: 0 });
    expect(applied).toBe(1);
    const settled = (await w.api.listActionProposals({ include: 'all' })).find((a) => a.id === batch.id)!;
    const perMail = (settled.receipt as { receipts: Array<{ status: string; response?: string }> }).receipts;
    expect(perMail.map((r) => r.status)).toEqual(['committed', 'failed', 'failed']);
    expect(perMail[1]!.response).toBe('stopped by kill switch');
  });

  it('allows mail.untrash_batch to undo a committed single-mail mail.trash action (GB9)', async () => {
    const w = await world(1);
    const mail = w.mails[0]!;

    // Simulate a single-mail mail.trash action that has committed (moved to Gmail Trash).
    const trash = await w.api.createActionProposal(
      'mail.trash',
      { mail_id: mail.recordId },
      'Move single mail to Trash',
      mail.recordId,
      'gb9-single-trash-create',
    );
    await w.api.approveAction(trash.id, trash.action_hash, 'gb9-single-trash-approve');
    await w.box.apply(mail.gmailId, { kind: 'trash' });
    await withTenant(app, w.tenant, async (tx) => {
      await tx`
        UPDATE action_proposals
           SET outcome = 'committed',
               receipt = ${JSON.stringify({ provider: 'gmail', response: 'OK' })}::text::jsonb
         WHERE id = ${trash.id}
      `;
    });

    // Propose & approve a mail.untrash_batch referencing the single-mail trash action.
    const undo = await w.api.createActionProposal(
      'mail.untrash_batch',
      { mail_ids: [mail.recordId], undoes_action_id: trash.id },
      'Undo move to Trash',
      mail.recordId,
      'gb9-single-undo-create',
    );
    await w.api.approveAction(undo.id, undo.action_hash, 'gb9-single-undo-approve');

    const report = await w.runner.runApproved();
    expect(report).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.peek(mail.gmailId)?.folder).toBe('INBOX');

    const settled = (await w.api.listActionProposals({ include: 'all' })).find((a) => a.id === undo.id);
    expect(settled?.outcome).toBe('committed');
  });
});
