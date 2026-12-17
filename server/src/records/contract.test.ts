// A3 acceptance: the shared contract suite, run against the server (web runs it against the stand-in).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../../web/src/api/errors.js';
import { actionWritesSuite } from '../../../web/src/api/contract-suite/action-writes.js';
import { batchAuditSuite } from '../../../web/src/api/contract-suite/batch-audit.js';
import { builderRulesSuite } from '../../../web/src/api/contract-suite/builder-rules.js';
import { contentWritesSuite } from '../../../web/src/api/contract-suite/content-writes.js';
import { messagesSuite } from '../../../web/src/api/contract-suite/messages.js';
import { pagingSuite } from '../../../web/src/api/contract-suite/paging.js';
import { readsSuite } from '../../../web/src/api/contract-suite/reads.js';
import type { MakeHarness } from '../../../web/src/api/contract-suite/harness.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { serverHarness } from './serverHarness.js';

let db: TestDatabase | undefined;
beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

const make: MakeHarness = (opts) => serverHarness(db!)(opts);

readsSuite(make);
pagingSuite(make);
contentWritesSuite(make);
builderRulesSuite(make);
batchAuditSuite(make);
actionWritesSuite(make);
messagesSuite(make);

describe('server only (A3)', () => {
  it('two edits of one record at the same time: one wins, the other is record_moved, never a deadlock', async () => {
    const h = await make();
    const rec = await h.api.getRecord(h.id('matter-1'));
    const edit = (stage: string, key: string) =>
      h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash, { set: { stage } }, key);
    const results = await Promise.allSettled([edit('sent', 'race-1'), edit('signed', 'race-2')]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(ApiError);
    expect((lost[0]!.reason as ApiError).code).toBe('record_moved');
    expect((await h.api.getRecord(rec.id)).current.seq).toBe(rec.current.seq + 1);
  });

  it('a malformed record id with a valid base version id returns 404 not_found', async () => {
    const h = await make();
    const rec = await h.api.getRecord(h.id('matter-1'));
    await expect(h.api.createProposal({
      origin: 'agent', rationale: 'x',
      items: [{ record_id: 'not-a-uuid', base_version_id: rec.current.id, set: { stage: 'sent' } }],
    }, 'bad-rec-1')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(h.api.editRecord('not-a-uuid', rec.current.id, rec.current.content_hash,
      { set: { stage: 'sent' } }, 'bad-rec-2')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it('a write that sets or would preserve a PHI field is refused, and nothing is stored', async () => {
    const h = await make();
    const tenantId = (h as typeof h & { tenantId: string }).tenantId;
    const rec = await h.api.getRecord(h.id('matter-1'));
    expect(rec.current.fields.clinical_note).toBeUndefined();
    const before = (await h.api.listProposals({ include: 'all' })).length;
    await expect(h.api.createProposal({
      origin: 'agent', rationale: 'x',
      items: [{ record_id: rec.id, base_version_id: rec.current.id, set: { clinical_note: 'synthetic note' } }],
    }, 'phi-1')).rejects.toMatchObject({ status: 422, code: 'phi_not_stored', facet: 'clinical_note' });
    await expect(h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash,
      { set: { clinical_note: 'synthetic note' } }, 'phi-2')).rejects.toMatchObject({ status: 422, code: 'phi_not_stored' });
    expect((await h.api.listProposals({ include: 'all' })).length).toBe(before);
    expect((await h.api.getRecord(rec.id)).current.id).toBe(rec.current.id);
    // A seeded record that already carries plaintext PHI in fields refuses unrelated edits too.
    const seeded = await withTenant(db!.as('nambox_app'), tenantId, (tx) => createRecord(tx, tenantId, {
      kind: 'matter', action: 'record.seed', source: 'create', actor: { id: null, kind: 'system' },
      content: { fields: { title: 'Synthetic PHI record', clinical_note: 'seeded plaintext phi' }, body: '', attachments: [], trashed: false },
    }));
    const phiRec = await h.api.getRecord(seeded.recordId);
    await expect(h.api.createProposal({
      origin: 'agent', rationale: 'x',
      items: [{ record_id: phiRec.id, base_version_id: phiRec.current.id, set: { stage: 'sent' } }],
    }, 'phi-unrelated-1')).rejects.toMatchObject({ status: 422, code: 'phi_not_stored', facet: 'clinical_note' });
    await expect(h.api.editRecord(phiRec.id, phiRec.current.id, phiRec.current.content_hash,
      { set: { stage: 'sent' } }, 'phi-unrelated-2'))
      .rejects.toMatchObject({ status: 422, code: 'phi_not_stored', facet: 'clinical_note' });
    const leaked = await withTenant(db!.as('nambox_app'), tenantId, async (tx) => {
      const pi = await tx`SELECT proposal_id FROM proposal_items WHERE fields::text LIKE '%synthetic note%' OR fields::text LIKE '%seeded plaintext phi%'`;
      const v = await tx`SELECT id FROM record_versions WHERE id <> ${seeded.versionId} AND (fields::text LIKE '%synthetic note%' OR fields::text LIKE '%seeded plaintext phi%')`;
      const k = await tx`SELECT key FROM idempotency_keys WHERE response::text LIKE '%synthetic note%' OR response::text LIKE '%seeded plaintext phi%'`;
      return pi.length + v.length + k.length;
    });
    expect(leaked).toBe(0);
    // A non-PHI record stays editable.
    const ok = await h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash, { set: { stage: 'sent' } }, 'phi-3');
    expect(ok.fields.stage).toBe('sent');
  });

  it('stores one proposal_items row per record even when a multi-record proposal is refused', async () => {
    const h = await make();
    const tenantId = (h as typeof h & { tenantId: string }).tenantId;
    const p3 = (await h.api.listProposals()).find((x) => x.id === h.id('proposal-3'))!;
    await h.api.refuseProposal(p3.id, 'wrong', 'not needed', 'refuse-p3');
    const items = await withTenant(db!.as('nambox_app'), tenantId, (tx) =>
      tx<{ record_id: string; position: number }[]>`
        SELECT record_id, position FROM proposal_items WHERE proposal_id = ${p3.id} ORDER BY position`);
    expect(items.map((r) => r.record_id)).toEqual(p3.items.map((i) => i.record_id));
  });

  it('a new version keeps its base version\'s attachments', async () => {
    const h = await make();
    const tenantId = (h as typeof h & { tenantId: string }).tenantId;
    const attachments = [{ attachment_id: '0190e000-0000-7000-8000-00000000a001', blob_sha256: 'a'.repeat(64) }];
    const { recordId } = await withTenant(db!.as('nambox_app'), tenantId, (tx) => createRecord(tx, tenantId, {
      kind: 'matter', action: 'record.seed', source: 'create', actor: { id: null, kind: 'system' },
      content: { fields: { title: 'Synthetic matter with a file' }, body: '', attachments, trashed: false },
    }));
    const rec = await h.api.getRecord(recordId);
    const v2 = await h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash, { set: { stage: 'sent' } }, 'att-1');
    const [row] = await withTenant(db!.as('nambox_app'), tenantId, (tx) =>
      tx<{ attachments: unknown }[]>`SELECT attachments FROM record_versions WHERE id = ${v2.id}`);
    expect(row!.attachments).toEqual(attachments);
  });

  it('two listings that settle the same waiting action both answer, and it is settled once', async () => {
    const h = await make();
    const a = await h.api.createActionProposal('mail.archive', { mail_id: 'synthetic-1' }, 'first', null, 'w-a');
    const b = await h.api.createActionProposal('mail.trash',
      { mail_id: 'synthetic-2', after_action_id: a.id }, 'second', null, 'w-b');
    await h.api.approveAction(b.id, b.action_hash, 'w-b-ok');
    // The approval is recorded at once, as an approval, while the action waits (§11.4).
    const approval = (await h.api.getAudit()).filter((e) => e.action_proposal_id === b.id);
    expect(approval.map((e) => [e.action, e.outcome])).toEqual([['action.approve', 'committed']]);
    h.clock.advance(2 * 24 * 60 * 60 * 1000); // a expires while still pending
    const lists = await Promise.allSettled([h.api.listActionProposals({ include: 'all' }),
      h.api.listActionProposals({ include: 'all' })]);
    expect(lists.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const settled = (await h.api.getAudit()).filter((e) => e.action_proposal_id === b.id && e.action === 'mail.trash');
    expect(settled).toHaveLength(1);
    expect(settled[0]!.outcome).toBe('failed');
  });

  it('refusing an action while its waiter is approved again: both answer, never a deadlock', async () => {
    const h = await make();
    for (let i = 0; i < 5; i += 1) {
      const a = await h.api.createActionProposal('mail.archive', { mail_id: `synthetic-${i}-a` }, 'first', null, `d-a-${i}`);
      const b = await h.api.createActionProposal('mail.trash',
        { mail_id: `synthetic-${i}-b`, after_action_id: a.id }, 'second', null, `d-b-${i}`);
      await h.api.approveAction(b.id, b.action_hash, `d-b-ok-${i}`);
      const results = await Promise.allSettled([
        h.api.refuseAction(a.id, 'wrong', '', `d-refuse-${i}`),
        h.api.approveAction(b.id, b.action_hash, `d-again-${i}`),
      ]);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ApiError);
      }
      expect((await h.api.listActionProposals({ include: 'all' })).find((x) => x.id === b.id)!.outcome).toBe('failed');
    }
  });

  it('editing a record while approving an action about it: both commit, never a deadlock', async () => {
    const h = await make();
    const stages = ['sent', 'signed', 'drafting', 'sent', 'signed'] as const;
    for (let i = 0; i < stages.length; i += 1) {
      const rec = await h.api.getRecord(h.id('matter-1'));
      // An action that finishes at approval (Gmail changes now wait for the mail runner, B3), so the
      // approval still writes about the record while the edit does.
      const a = await h.api.createActionProposal('email.send',
        { to: '[RECIPIENT]', subject: `parallel test ${i}` }, 'parallel test', rec.id, `ea-a-${i}`);
      const results = await Promise.allSettled([
        h.api.editRecord(rec.id, rec.current.id, rec.current.content_hash, { set: { stage: stages[i]! } }, `ea-edit-${i}`),
        h.api.approveAction(a.id, a.action_hash, `ea-ok-${i}`),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      expect((results[0] as PromiseFulfilledResult<{ seq: number }>).value.seq).toBe(rec.current.seq + 1);
      expect((results[1] as PromiseFulfilledResult<{ outcome: string | null }>).value.outcome).toBe('committed');
    }
  });

  it('creating and approving proposals with opposite item orders: both answer, never a deadlock', async () => {
    const h = await make();
    for (let i = 0; i < 5; i += 1) {
      const m1 = await h.api.getRecord(h.id('matter-1'));
      const m2 = await h.api.getRecord(h.id('matter-2'));
      const pA = await h.api.createProposal({
        origin: 'agent', rationale: 'forward',
        items: [
          { record_id: m1.id, base_version_id: m1.current.id, set: { next_step: `forward-${i}` } },
          { record_id: m2.id, base_version_id: m2.current.id, set: { next_step: `forward-${i}` } },
        ],
      }, `rev-a-${i}`);
      const results = await Promise.allSettled([
        h.api.approveProposal(pA.id, pA.items.map((x) => x.content_hash), `rev-approve-${i}`),
        h.api.createProposal({
          origin: 'agent', rationale: 'reverse',
          items: [
            { record_id: m2.id, base_version_id: m2.current.id, set: { next_step: `reverse-${i}` } },
            { record_id: m1.id, base_version_id: m1.current.id, set: { next_step: `reverse-${i}` } },
          ],
        }, `rev-create-${i}`),
      ]);
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(ApiError);
      }
    }
  });
});
