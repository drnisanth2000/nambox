// Stand-in behaviour that is not part of the contract: its store and its network simulation.
import { describe, expect, it, vi } from 'vitest';
import { fixedClock } from '../clock';
import { ApiError } from '../errors';
import { StandInApi } from './StandInApi';
import { buildFixtures } from './fixtures';
import { newId } from './store';

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
  throw new Error('expected a rejection');
}

describe('stand-in only', () => {
  it('waits latencyMs before answering', async () => {
    const api = await StandInApi.create({ latencyMs: 30 });
    const t = Date.now();
    await api.getAccount();
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
  });

  it('a repeated failed key hands back the very same error object', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') });
    const a = await api.approveProposal('proposal-4', [], 'same').catch((e: unknown) => e);
    const b = await api.approveProposal('proposal-1', [], 'same').catch((e: unknown) => e);
    expect(b).toBe(a);
  });

  it('a key still running refuses a different method, and the first call finishes untouched', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') });
    const rec = await api.getRecord('matter-1');
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => { markEntered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (alg, data) => {
      markEntered();
      await gate;
      return realDigest(alg, data);
    });
    const first = api.createProposal({
      origin: 'agent', rationale: 'x', items: [{ record_id: 'matter-1', base_version_id: rec.current.id, set: { stage: 'sent' } }],
    }, 'shared');
    try {
      await entered;
      const err = await rejection(api.setKillSwitch(true, 'shared'));
      expect(err.code).toBe('key_reused');
    } finally {
      release();
      spy.mockRestore();
    }
    expect((await first).state).toBe('pending');
    expect((await api.getKillSwitch()).on).toBe(false);
  });

  // In memory, the build awaits its hash and another write can land meanwhile. On the server the
  // transactions decide the order: a build that finishes first makes the proposal, and approving it
  // later is record_moved (covered by the shared suite).
  it('a record that moves while a proposal is being built is record_moved', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') });
    const rec = await api.getRecord('matter-1');
    const slow = api.createProposal({
      origin: 'agent', rationale: 'x', items: [{
        record_id: 'matter-1', base_version_id: rec.current.id,
        body: { op: 'replace', text: 'x'.repeat(20_000_000) },
      }],
    }, 'slow');
    const fast = api.editRecord('matter-1', rec.current.id, rec.current.content_hash,
      { set: { next_step: 'Call' } }, 'fast');
    await fast;
    const err = await rejection(slow);
    expect(err.status).toBe(409);
    expect(err.code).toBe('record_moved');
    const current = (await api.getRecord('matter-1')).current;
    expect(current.seq).toBe(2);
    expect(err.current?.current_version_id).toBe(current.id);
  });

  it('a record that moves during the build writes a conflicted audit row', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') });
    const rec = await api.getRecord('matter-1');
    const slow = api.createProposal({
      origin: 'agent', rationale: 'x', items: [{
        record_id: 'matter-1', base_version_id: rec.current.id, body: { op: 'replace', text: 'x'.repeat(20_000_000) },
      }],
    }, 'slow');
    await api.editRecord('matter-1', rec.current.id, rec.current.content_hash, { set: { next_step: 'Call' } }, 'fast');
    await rejection(slow);
    const rows = (await api.getAudit()).filter((e) => e.action === 'proposal.create');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: 'conflicted', reason: 'record_moved', record_ids: ['matter-1'] });
  });

  it('newId after fixtures returns an id not already in the store', async () => {
    const store = await buildFixtures(new Date('2026-12-14T09:00:00Z'));
    for (const prefix of ['proposal', 'action', 'matter', 'inbox']) {
      const id = newId(store, prefix);
      expect(store.proposals.has(id) || store.actionProposals.has(id) || store.records.has(id)).toBe(false);
      expect(newId(store, prefix)).not.toBe(id);
    }
    expect(newId(store, 'proposal')).toBe('proposal-7');
  });

  it('an approved Gmail change stays not done until the mail runner (played by _finishGmailChanges) finishes it', async () => {
    const api = await StandInApi.create({ clock: fixedClock('2026-12-14T09:00:00Z') });
    const base = (await api.getRecord('mail-1')).current;
    const r = await api.tagMail('mail-1', base.id, base.content_hash, ['Company', 'Clinic'], 'a');
    const label = r.label_actions[0]!;
    expect([label.state, label.outcome]).toEqual(['approved', null]);
    expect(api._finishGmailChanges()).toBe(1);
    const after = (await api.listActionProposals({ include: 'all' })).find((a) => a.id === label.id)!;
    expect(after.outcome).toBe('committed');
    expect(api._finishGmailChanges()).toBe(0);
  });
});
