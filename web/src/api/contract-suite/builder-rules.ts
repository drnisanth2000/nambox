import { describe, expect, it } from 'vitest';
import { ApiError } from '../errors';
import { canonicalJson, sha256Hex } from '../hash';
import type { NamBoxApi } from '../contract';
import type { MakeHarness } from './harness';

/** Runs against any backend the harness builds (A3). */
export function builderRulesSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function makeApi() {
    const h = await make();
    id = h.id;
    return h.api;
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

  async function trash(api: NamBoxApi, id: string, key: string) {
    const rec = await api.getRecord(id);
    return api.editRecord(id, rec.current.id, rec.current.content_hash, { trashed: true }, key);
  }

  describe('a trashed base', () => {
    it('refuses an edit after trash, by editRecord and by createProposal', async () => {
      const api = await makeApi();
      const trashed = await trash(api, id('matter-1'), 't1');
      const viaEdit = await rejection(api.editRecord(id('matter-1'), trashed.id, trashed.content_hash,
        { set: { next_step: 'Call' } }, 'e1'));
      expect(viaEdit.status).toBe(422);
      expect(viaEdit.code).toBe('record_trashed');
      expect(viaEdit.record_id).toBe(id('matter-1'));
      const viaProposal = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: trashed.id, set: { next_step: 'Call' } }],
      }, 'p1'));
      expect(viaProposal.code).toBe('record_trashed');
    });

    it('accepts a pure restore', async () => {
      const api = await makeApi();
      const trashed = await trash(api, id('matter-1'), 't1');
      const restored = await api.editRecord(id('matter-1'), trashed.id, trashed.content_hash, { trashed: false }, 'r1');
      expect(restored.trashed).toBe(false);
      expect(restored.seq).toBe(3);
    });

    it('refuses a restore that also changes a field, the body or clears one', async () => {
      const api = await makeApi();
      const trashed = await trash(api, id('matter-1'), 't1');
      const base = { record_id: id('matter-1'), base_version_id: trashed.id, trashed: false };
      for (const [i, extra] of [
        { set: { next_step: 'Call' } }, { unset: ['next_step'] }, { body: { op: 'replace' as const, text: 'x' } },
      ].entries()) {
        const err = await rejection(api.createProposal({
          origin: 'agent', rationale: 'x', items: [{ ...base, ...extra }],
        }, `c${i}`));
        expect(err.code).toBe('record_trashed');
      }
    });
  });

  describe('a stale save with no change', () => {
    it('editRecord on an old version is 409 record_moved with current, and audits it', async () => {
      const api = await makeApi();
      const v1 = (await api.getVersions(id('matter-2')))[0]!;
      const err = await rejection(api.editRecord(id('matter-2'), v1.id, v1.content_hash,
        { set: { title: v1.fields.title } }, 'k1'));
      expect(err.status).toBe(409);
      expect(err.code).toBe('record_moved');
      const now = (await api.getRecord(id('matter-2'))).current;
      expect(err.current).toEqual({ current_version_id: now.id, current_content_hash: now.content_hash });
      expect(now.id).toBe(id('matter-2-v2'));
      const event = (await api.getAudit()).find((e) => e.action === 'record.edit' && e.record_ids.includes(id('matter-2')))!;
      expect(event).toMatchObject({ outcome: 'conflicted', reason: 'record_moved' });
    });

    it('createProposal on an old version with no change is 409 record_moved, not no_change', async () => {
      const api = await makeApi();
      const v1 = (await api.getVersions(id('matter-2')))[0]!;
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-2'), base_version_id: v1.id, set: { title: v1.fields.title } }],
      }, 'k1'));
      expect(err.code).toBe('record_moved');
      expect(err.current?.current_version_id).toBe(id('matter-2-v2'));
    });

    it('a no-op against the current version is still 422 no_change', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-2'));
      const err = await rejection(api.editRecord(id('matter-2'), rec.current.id, rec.current.content_hash,
        { set: { title: rec.current.fields.title } }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('no_change');
    });
  });

  describe('values checked against the registry', () => {
    async function setOn(api: NamBoxApi, set: Record<string, unknown>) {
      const rec = await api.getRecord(id('matter-1'));
      return rejection(api.createProposal({
        origin: 'agent', rationale: 'x', items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set }],
      }, `k-${JSON.stringify(set)}`));
    }

    it('refuses a select value that is not an option', async () => {
      const err = await setOn(await makeApi(), { stage: 'closed' });
      expect(err.status).toBe(422);
      expect(err.code).toBe('invalid_value');
      expect(err.facet).toBe('stage');
    });

    it('refuses a date that is badly shaped or not on the calendar', async () => {
      const api = await makeApi();
      expect((await setOn(api, { due: '14/12/2026' })).code).toBe('invalid_value');
      expect((await setOn(api, { due: '2026-02-30' })).code).toBe('invalid_value');
      expect((await setOn(api, { due: '2026-12-14T00:00:00Z' })).code).toBe('invalid_value');
    });

    it('refuses a value of the wrong type', async () => {
      const api = await makeApi();
      const err = await setOn(api, { title: 42 });
      expect(err.code).toBe('invalid_value');
      expect(err.facet).toBe('title');
    });

    it('accepts a good select and a good date', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const p = await api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { stage: 'signed', due: '2028-02-29' } }],
      }, 'ok');
      expect(p.items[0]!.fields).toMatchObject({ stage: 'signed', due: '2028-02-29' });
    });

    it('refuses a create whose kind is not in the registry', async () => {
      const api = await makeApi();
      const err = await rejection(api.createProposal({
        origin: 'rule', rationale: 'x', items: [{ record_id: null, kind: 'spaceship', base_version_id: null, set: { title: 'x' } }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('unknown_kind');
      expect(err.kind).toBe('spaceship');
    });
  });

  describe('set and unset the same key', () => {
    it('is refused as conflicting_change', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { next_step: 'Call' }, unset: ['next_step'] }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('conflicting_change');
      expect(err.facet).toBe('next_step');
    });
  });

  describe('imports', () => {
    it('never create a proposal', async () => {
      const api = await makeApi();
      const before = (await api.listProposals({ include: 'all' })).length;
      const err = await rejection(api.createProposal({
        // Not a ProposalOrigin any more: a caller from outside the types may still send it.
        origin: 'import' as never, rationale: 'x',
        items: [{ record_id: null, kind: 'matter', base_version_id: null, set: { title: 'From a file' } }],
      }, 'k1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('origin_not_allowed');
      expect(err.message).toBe('Imports come in as an import job, not a proposal');
      expect((await api.listProposals({ include: 'all' })).length).toBe(before);
    });
  });

  describe('review follow-ups', () => {
    it('a proposal against an old trashed version of a restored record is record_moved, not record_trashed', async () => {
      const api = await makeApi();
      const v2 = await trash(api, id('matter-1'), 't1');
      await api.editRecord(id('matter-1'), v2.id, v2.content_hash, { trashed: false }, 'r1');
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: v2.id, set: { next_step: 'Call' } }],
      }, 'p1'));
      expect(err.status).toBe(409);
      expect(err.code).toBe('record_moved');
      expect(err.current?.current_version_id).toBe(id('matter-1-v3'));
    });

    it('unset of an inherited name such as constructor is unknown_facet', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, unset: ['constructor'] }],
      }, 'p1'));
      expect(err.code).toBe('unknown_facet');
    });
  });

  describe('outside review follow-ups', () => {
    it('a whitespace-only required text is missing_required', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { title: '   ' } }],
      }, 'k1'));
      expect(err.code).toBe('missing_required');
      expect(err.facet).toBe('title');
    });

    it('a record that moves while a proposal is being built is record_moved', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const slow = api.createProposal({
        origin: 'agent', rationale: 'x', items: [{
          record_id: id('matter-1'), base_version_id: rec.current.id,
          body: { op: 'replace', text: 'x'.repeat(20_000_000) },
        }],
      }, 'slow');
      const fast = api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash,
        { set: { next_step: 'Call' } }, 'fast');
      await fast;
      const err = await rejection(slow);
      expect(err.status).toBe(409);
      expect(err.code).toBe('record_moved');
      expect(err.current?.current_version_id).toBe(id('matter-1-v2'));
    });
  });

  describe('Cursor review leftovers', () => {
    it('a list option that is not waiting or all is refused', async () => {
      const api = await makeApi();
      const bad = { include: 'wating' } as never;
      for (const call of [() => api.listProposals(bad), () => api.listActionProposals(bad)]) {
        const err = await rejection(call());
        expect(err.status).toBe(422);
        expect(err.code).toBe('unsupported_query');
        expect(err.message).toBe('This list option is not known');
      }
      await expect(api.listProposals({})).resolves.toBeTruthy();
    });

    it('a stale createProposal writes a conflicted audit row', async () => {
      const api = await makeApi();
      const v1 = (await api.getVersions(id('matter-2')))[0]!;
      const before = (await api.getAudit()).length;
      const err = await rejection(api.createProposal({
        origin: 'agent', rationale: 'x',
        items: [{ record_id: id('matter-2'), base_version_id: v1.id, set: { next_step: 'Call' } }],
      }, 'k1'));
      expect(err.code).toBe('record_moved');
      const audit = await api.getAudit();
      expect(audit).toHaveLength(before + 1);
      expect(audit[0]).toMatchObject({ action: 'proposal.create', outcome: 'conflicted', reason: 'record_moved', record_ids: [id('matter-2')] });
    });

    it('a record that moves during the build writes a conflicted audit row', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      const slow = api.createProposal({
        origin: 'agent', rationale: 'x', items: [{
          record_id: id('matter-1'), base_version_id: rec.current.id, body: { op: 'replace', text: 'x'.repeat(20_000_000) },
        }],
      }, 'slow');
      await api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash, { set: { next_step: 'Call' } }, 'fast');
      await rejection(slow);
      const rows = (await api.getAudit()).filter((e) => e.action === 'proposal.create');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: 'conflicted', reason: 'record_moved', record_ids: [id('matter-1')] });
    });

    it('a batch that fails at approval stores the batch decision hash', async () => {
      const api = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      const rec = await api.getRecord(id('matter-2'));
      await api.editRecord(id('matter-2'), rec.current.id, rec.current.content_hash, { set: { next_step: 'Call' } }, 'k0');
      await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1'));
      const row = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-3'))!;
      expect(row.outcome).toBe('conflicted');
      expect(row.content_hash).toBe(await sha256Hex(canonicalJson(p.items.map((i) => i.content_hash))));
    });

    it('a single-item conflict keeps the item hash', async () => {
      const api = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-1'))!;
      const rec = await api.getRecord(id('matter-3'));
      await api.editRecord(id('matter-3'), rec.current.id, rec.current.content_hash, { set: { next_step: 'x' } }, 'k0');
      await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1'));
      const row = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-1'))!;
      expect(row.content_hash).toBe(p.items[0]!.content_hash);
    });
  });
}
