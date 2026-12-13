import { describe, expect, it } from 'vitest';
import { fixedClock } from '../clock';
import { ApiError } from '../errors';
import { StandInApi } from './StandInApi';

async function makeApi() {
  const clock = fixedClock('2026-12-14T09:00:00Z');
  return { api: await StandInApi.create({ clock }), clock };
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

async function stageIntent(api: StandInApi, id: string, stage: string, key: string) {
  const rec = await api.getRecord(id);
  return api.createProposal({
    origin: 'agent', rationale: 'Test', items: [{ record_id: id, base_version_id: rec.current.id, set: { stage } }],
  }, key);
}

describe('content writes', () => {
  it('merges over the base and keeps untouched facets', async () => {
    const { api } = await makeApi();
    const base = (await api.getRecord('matter-1')).current;
    const p = await stageIntent(api, 'matter-1', 'sent', 'k1');
    expect(p.items[0]!.fields.stage).toBe('sent');
    expect(p.items[0]!.fields.clinical_note).toBe(base.fields.clinical_note);
    expect(p.items[0]!.changes.map((c) => c.facet)).toEqual(['stage']);
  });

  it('refuses a no-op at build', async () => {
    const { api } = await makeApi();
    const rec = await api.getRecord('matter-1');
    const err = await rejection(api.createProposal({
      origin: 'agent', rationale: 'x',
      items: [{ record_id: 'matter-1', base_version_id: rec.current.id, set: { stage: 'drafting' } }],
    }, 'k1'));
    expect(err.code).toBe('no_change');
    expect(err.record_id).toBe('matter-1');
  });

  it('approves and appends one version per item', async () => {
    const { api } = await makeApi();
    const p = (await api.listProposals()).find((x) => x.id === 'proposal-3')!;
    const versions = await api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1');
    expect(versions).toHaveLength(3);
    expect(versions.every((v) => v.source === 'approval')).toBe(true);
    expect((await api.getRecord('matter-2')).current.seq).toBe(3);
    expect((await api.getRecord('matter-1')).current.seq).toBe(2);
    const audit = (await api.getAudit()).filter((e) => e.proposal_id === 'proposal-3');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.outcome).toBe('committed');
    expect(audit[0]!.record_ids).toEqual(['matter-1', 'matter-2', 'matter-6']);
  });

  it('second approval is proposal_not_pending', async () => {
    const { api } = await makeApi();
    const p = (await api.listProposals())[0]!;
    const hashes = p.items.map((i) => i.content_hash);
    await api.approveProposal(p.id, hashes, 'k1');
    const err = await rejection(api.approveProposal(p.id, hashes, 'k2'));
    expect(err.status).toBe(409);
    expect(err.code).toBe('proposal_not_pending');
  });

  it('expired pending proposal is proposal_expired', async () => {
    const { api } = await makeApi();
    const err = await rejection(api.approveProposal('proposal-4', [], 'k1'));
    expect(err.code).toBe('proposal_expired');
  });

  it('shown hash mismatch is refused and writes nothing', async () => {
    const { api } = await makeApi();
    const err = await rejection(api.approveProposal('proposal-1', ['not-the-hash'], 'k1'));
    expect(err.status).toBe(422);
    expect(err.code).toBe('hash_mismatch');
    expect((await api.getRecord('matter-3')).current.seq).toBe(1);
    expect((await api.listProposals()).some((p) => p.id === 'proposal-1')).toBe(true);
  });

  it('batch with one moved record commits nothing', async () => {
    const { api } = await makeApi();
    const rec = await api.getRecord('matter-2');
    await api.editRecord('matter-2', rec.current.id, rec.current.content_hash, { set: { next_step: 'Call' } }, 'k0');
    const p = (await api.listProposals()).find((x) => x.id === 'proposal-3')!;
    const err = await rejection(api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'k1'));
    expect(err.code).toBe('record_moved');
    expect(err.record_id).toBe('matter-2');
    expect(err.current?.current_version_id).toBe('matter-2-v3');
    expect((await api.getRecord('matter-1')).current.seq).toBe(1);
    expect((await api.getRecord('matter-6')).current.seq).toBe(1);
    expect((await api.getRecord('matter-2')).current.seq).toBe(3);
  });

  it('refuse writes no version and one audit event', async () => {
    const { api } = await makeApi();
    const before = (await api.getAudit()).length;
    const p = await api.refuseProposal('proposal-1', 'not_wanted', '', 'k1');
    expect(p.state).toBe('refused');
    expect((await api.getRecord('matter-3')).current.seq).toBe(1);
    const audit = await api.getAudit();
    expect(audit).toHaveLength(before + 1);
    const event = audit.find((e) => e.proposal_id === 'proposal-1')!;
    expect(event.outcome).toBe('refused');
    expect(event.reason).toBe('not_wanted');
  });

  it('editRecord with a stale base is record_moved', async () => {
    const { api } = await makeApi();
    const rec = await api.getRecord('matter-2');
    const old = (await api.getVersions('matter-2'))[0]!;
    const err = await rejection(api.editRecord('matter-2', old.id, old.content_hash, { set: { next_step: 'x' } }, 'k1'));
    expect(err.code).toBe('record_moved');
    expect((await api.getRecord('matter-2')).current.id).toBe(rec.current.id);
  });

  it('editRecord returns an owner_edit version, and a wrong base hash is base_moved', async () => {
    const { api } = await makeApi();
    const rec = await api.getRecord('matter-1');
    const err = await rejection(api.editRecord('matter-1', rec.current.id, 'wrong', { set: { next_step: 'x' } }, 'k1'));
    expect(err.code).toBe('base_moved');
    const v = await api.editRecord('matter-1', rec.current.id, rec.current.content_hash, { set: { next_step: 'x' } }, 'k2');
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
    const first = await stageIntent(api, 'matter-1', 'sent', 'same');
    const second = await stageIntent(api, 'matter-1', 'sent', 'same');
    expect(second).toEqual(first);
    expect((await api.listProposals()).length).toBe(before + 1);
  });

  it('a repeated failed key rethrows the stored error', async () => {
    const { api } = await makeApi();
    const a = await rejection(api.approveProposal('proposal-4', [], 'same'));
    const b = await rejection(api.approveProposal('proposal-1', [], 'same'));
    expect(b).toBe(a);
  });
});
