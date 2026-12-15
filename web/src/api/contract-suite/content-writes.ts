import { describe, expect, it } from 'vitest';
import { ApiError } from '../errors.js';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function contentWritesSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function makeApi() {
    const h = await make();
    id = h.id;
    return { api: h.api, clock: h.clock };
  }

  async function rejection(p: Promise<unknown>): Promise<ApiError> {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError);
      return e as ApiError;
    }
    throw new Error('expected a rejection');
  }

  async function stageIntent(api: NamBoxApi, id: string, stage: string, key: string) {
    const rec = await api.getRecord(id);
    return api.createProposal({
      origin: 'agent', rationale: 'Test', items: [{ record_id: id, base_version_id: rec.current.id, set: { stage } }],
    }, key);
  }

  describe('content writes', () => {
    it('merges over the base and keeps untouched facets', async () => {
      const { api } = await makeApi();
      const base = (await api.getRecord(id('matter-1'))).current;
      const p = await stageIntent(api, id('matter-1'), 'sent', 'k1');
      expect(p.items[0]!.fields.stage).toBe('sent');
      expect(p.items[0]!.fields.clinical_note).toBe(base.fields.clinical_note);
      expect(p.items[0]!.changes.map((c) => c.facet)).toEqual(['stage']);
    });

    it('a request key replays only the method that first used it', async () => {
      const { api } = await makeApi();
      const p = await stageIntent(api, id('matter-1'), 'sent', 'k-reuse');
      const err = await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k-reuse'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('key_reused');
      expect((await api.listProposals()).find((x) => x.id === p.id)!.state).toBe('pending');
    });

    it('refuses an empty or overlong request key', async () => {
      const { api } = await makeApi();
      for (const key of ['', 'k'.repeat(201)]) {
        const err = await rejection(stageIntent(api, id('matter-1'), 'sent', key));
        expect(err.status).toBe(422);
        expect(err.code).toBe('invalid_key');
      }
      await stageIntent(api, id('matter-1'), 'sent', 'k'.repeat(200));
    });

    it('refuses a no-op at build', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { stage: 'drafting' } }],
      }, 'k1'));
      expect(err.code).toBe('no_change');
      expect(err.record_id).toBe(id('matter-1'));
    });

    it('approves and appends one version per item', async () => {
      const { api } = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      const versions = await api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1');
      expect(versions).toHaveLength(3);
      expect(versions.every((v) => v.source === 'approval')).toBe(true);
      expect((await api.getRecord(id('matter-2'))).current.seq).toBe(3);
      expect((await api.getRecord(id('matter-1'))).current.seq).toBe(2);
      const audit = (await api.getAudit()).filter((e) => e.proposal_id === id('proposal-3'));
      expect(audit).toHaveLength(1);
      expect(audit[0]!.outcome).toBe('committed');
      expect(audit[0]!.record_ids).toEqual([id('matter-1'), id('matter-2'), id('matter-6')]);
    });

    it('second approval is proposal_not_pending', async () => {
      const { api } = await makeApi();
      const p = (await api.listProposals())[0]!;
      const hashes = p.items.map((i) => i.content_hash);
      await api.approveProposal(p.id, hashes, 'k1');
      const err = await rejection(api.approveProposal(p.id, hashes, 'k2'));
      expect(err.status).toBe(409);
      expect(err.code).toBe('proposal_not_pending');
      const events = (await api.getAudit()).filter((e) => e.proposal_id === p.id);
      expect(events.map((e) => e.outcome).sort()).toEqual(['committed', 'conflicted']);
      expect(events.find((e) => e.outcome === 'conflicted')).toMatchObject({ reason: 'proposal_not_pending' });
    });

    it('expired pending proposal is proposal_expired', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.approveProposal(id('proposal-4'), [], 'k1'));
      expect(err.code).toBe('proposal_expired');
    });

    it('shown hash mismatch is refused and writes nothing', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.approveProposal(id('proposal-1'), ['not-the-hash'], 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('hash_mismatch');
      expect((await api.getRecord(id('matter-3'))).current.seq).toBe(1);
      expect((await api.listProposals()).some((p) => p.id === id('proposal-1'))).toBe(true);
    });

    it('batch with one moved record commits nothing', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-2'));
      await api.editRecord(id('matter-2'), rec.current.id, rec.current.content_hash, { set: { next_step: 'Call' } }, 'k0');
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      const err = await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1'));
      expect(err.code).toBe('record_moved');
      expect(err.record_id).toBe(id('matter-2'));
      // the version the edit wrote: the server names new versions itself
      expect(err.current?.current_version_id).toBe((await api.getRecord(id('matter-2'))).current.id);
      expect((await api.getRecord(id('matter-1'))).current.seq).toBe(1);
      expect((await api.getRecord(id('matter-6'))).current.seq).toBe(1);
      expect((await api.getRecord(id('matter-2'))).current.seq).toBe(3);
    });

    it('refuse writes no version and one audit event', async () => {
      const { api } = await makeApi();
      const before = (await api.getAudit()).length;
      const p = await api.refuseProposal(id('proposal-1'), 'not_wanted', '', 'k1');
      expect(p.state).toBe('refused');
      expect((await api.getRecord(id('matter-3'))).current.seq).toBe(1);
      const audit = await api.getAudit();
      expect(audit).toHaveLength(before + 1);
      const event = audit.find((e) => e.proposal_id === id('proposal-1'))!;
      expect(event.outcome).toBe('refused');
      expect(event.reason).toBe('not_wanted');
    });

    it('editRecord with a stale base is record_moved', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-2'));
      const old = (await api.getVersions(id('matter-2')))[0]!;
      const err = await rejection(api.editRecord(id('matter-2'), old.id, old.content_hash, { set: { next_step: 'x' } }, 'k1'));
      expect(err.code).toBe('record_moved');
      expect((await api.getRecord(id('matter-2'))).current.id).toBe(rec.current.id);
    });

    it('editRecord returns an owner_edit version, and a wrong base hash is base_moved', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.editRecord(id('matter-1'), rec.current.id, 'wrong', { set: { next_step: 'x' } }, 'k1'));
      expect(err.code).toBe('base_moved');
      const v = await api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash, { set: { next_step: 'x' } }, 'k2');
      expect(v.source).toBe('owner_edit');
      expect(v.seq).toBe(2);
    });

    it('creates a record on approval and refuses an unknown facet', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.createProposal({
        origin: 'rule', rationale: 'x', items: [{ record_id: null, kind: 'matter', base_version_id: null, set: { nope: 1 } }],
      }, 'k0'));
      expect(err.code).toBe('unknown_facet');
      const p = await api.createProposal({
        origin: 'rule', rationale: 'x', items: [{ record_id: null, kind: 'matter', base_version_id: null, set: { title: 'New matter' } }],
      }, 'k1');
      await api.approveProposal(p.id, [p.items[0]!.content_hash], 'k2');
      expect((await api.getRecord(p.items[0]!.record_id)).current.seq).toBe(1);
    });

    it('same key twice returns the first result and writes once', async () => {
      const { api } = await makeApi();
      const before = (await api.listProposals()).length;
      const first = await stageIntent(api, id('matter-1'), 'sent', 'same');
      const second = await stageIntent(api, id('matter-1'), 'sent', 'same');
      expect(second).toEqual(first);
      expect((await api.listProposals()).length).toBe(before + 1);
    });

    it('a repeated failed key rethrows the stored error', async () => {
      const { api } = await makeApi();
      const a = await rejection(api.approveProposal(id('proposal-4'), [], 'same'));
      const b = await rejection(api.approveProposal(id('proposal-1'), [], 'same'));
      // the same refusal, rebuilt from what was stored; the stand-in also hands back the same object
      expect(b).toEqual(a);
      expect([b.status, b.code, b.message]).toEqual([a.status, a.code, a.message]);
    });
  });

  describe('content writes, review fixes', () => {
    it('two items for one record are refused at build', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const item = { record_id: id('matter-1'), base_version_id: rec.current.id };
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ ...item, set: { stage: 'sent' } }, { ...item, set: { next_step: 'Call' } }],
      }, 'k1'));
      expect(err.code).toBe('duplicate_item');
      expect(err.record_id).toBe(id('matter-1'));
    });

    it('refuse keeps the note on the proposal, not in the audit reason', async () => {
      const { api } = await makeApi();
      const p = await api.refuseProposal(id('proposal-1'), 'wrong', 'my own words', 'k1');
      expect(p.owner_note).toBe('my own words');
      const event = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-1'))!;
      expect(event.reason).toBe('wrong');
    });

    it('a conflict writes one conflicted audit event and no version', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-3'));
      await api.editRecord(id('matter-3'), rec.current.id, rec.current.content_hash, { set: { next_step: 'x' } }, 'k0');
      const before = (await api.getAudit()).length;
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-1'))!;
      const err = await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1'));
      expect(err.code).toBe('record_moved');
      const audit = await api.getAudit();
      expect(audit).toHaveLength(before + 1);
      const event = audit.find((e) => e.proposal_id === id('proposal-1'))!;
      expect(event).toMatchObject({ outcome: 'conflicted', reason: 'record_moved', record_ids: [id('matter-3')] });
      expect((await api.getRecord(id('matter-3'))).current.seq).toBe(2);
      expect((await api.refuseProposal(id('proposal-1'), 'wrong', '', 'k2').catch((e) => e)).code).toBe('proposal_not_pending');
    });

    it('createProposal refuses origin owner_edit', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'owner_edit', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { stage: 'sent' } }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('origin_not_allowed');
    });

    it('createProposal refuses a new record without a kind', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.createProposal({
        origin: 'rule', rationale: 'x', items: [{ record_id: null, base_version_id: null, set: { title: 'x' } }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('missing_kind');
    });

    it('createProposal refuses an empty proposal', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.createProposal({ origin: 'rule', rationale: 'x', items: [] }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('empty_proposal');
    });

    it('approved version carries exactly the shown content hash and fields', async () => {
      const { api } = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-2'))!;
      const [v] = await api.approveProposal(p.id, [p.items[0]!.content_hash], 'k1');
      expect(v!.content_hash).toBe(p.items[0]!.content_hash);
      expect(v!.fields).toEqual(p.items[0]!.fields);
    });

    it('same key twice on approveProposal returns the first result and writes once', async () => {
      const { api } = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-2'))!;
      const hashes = [p.items[0]!.content_hash];
      const first = await api.approveProposal(p.id, hashes, 'same');
      const second = await api.approveProposal(p.id, hashes, 'same');
      expect(second).toEqual(first);
      expect((await api.getRecord(id('matter-4'))).current.seq).toBe(2);
      expect((await api.getAudit()).filter((e) => e.proposal_id === p.id)).toHaveLength(1);
    });

    it('expired proposal stays pending after a refused approval', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.approveProposal(id('proposal-4'), [], 'k1'));
      expect(err.code).toBe('proposal_expired');
      expect((await api.getAudit()).find((e) => e.proposal_id === id('proposal-4'))).toMatchObject({ outcome: 'expired' });
      // Still pending, so a refusal is not rejected with proposal_not_pending.
      expect((await api.refuseProposal(id('proposal-4'), 'not_now', '', 'k2')).state).toBe('refused');
    });
  });

  describe('content writes, PR 34 review', () => {
    it('refuses removing a required facet and allows removing an optional one', async () => {
      const { api } = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x', items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, unset: ['title'] }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('missing_required');
      expect(err.facet).toBe('title');
      const ok = await api.createProposal({
        origin: 'agent', rationale: 'x', items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, unset: ['next_step'] }],
      }, 'k2');
      expect(ok.items[0]!.fields.next_step).toBeUndefined();
    });

    it('refuses a create without a required facet', async () => {
      const { api } = await makeApi();
      const err = await rejection(api.createProposal({
        origin: 'rule', rationale: 'x', items: [{ record_id: null, kind: 'matter', base_version_id: null, set: { stage: 'drafting' } }],
      }, 'k1'));
      expect(err.code).toBe('missing_required');
    });

    it('refuses items whose change differs in shape, and keeps a same-shape batch', async () => {
      const { api } = await makeApi();
      const one = await api.getRecord(id('matter-1'));
      const two = await api.getRecord(id('matter-2'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x', items: [
          { record_id: id('matter-1'), base_version_id: one.current.id, set: { stage: 'sent' } },
          { record_id: id('matter-2'), base_version_id: two.current.id, set: { next_step: 'Call' } },
        ],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('mixed_change_shapes');
      const batch = await api.createProposal({
        origin: 'rule', rationale: 'x', items: [
          { record_id: id('matter-1'), base_version_id: one.current.id, set: { stage: 'signed' } },
          { record_id: id('matter-2'), base_version_id: two.current.id, set: { stage: 'signed' } },
        ],
      }, 'k2');
      expect(batch.items).toHaveLength(2);
    });
  });
}
