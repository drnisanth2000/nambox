import { describe, expect, it } from 'vitest';
import { ApiError } from '../errors.js';
import { actionHash } from '../hash.js';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function actionWritesSuite(make: MakeHarness): void {
  let id = (name: string): string => name;
  let provider = '';

  async function makeApi() {
    const h = await make();
    id = h.id;
    provider = h.provider;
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

  const params = { to: '[RECIPIENT]', subject: 'Test' };

  async function newAction(api: NamBoxApi, p: Record<string, unknown> = params, key = 'create-1') {
    return api.createActionProposal('email.send', p, 'Test', id('matter-1'), key);
  }

  async function versionCounts(api: NamBoxApi) {
    const out: Record<string, number> = {};
    for (const rid of [id('matter-1'), id('matter-2'), id('matter-6')]) out[rid] = (await api.getVersions(rid)).length;
    return out;
  }

  describe('action writes', () => {
    it('creates a pending action with a hash and a 24 hour expiry', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      expect(a.state).toBe('pending');
      expect(a.origin).toBe('owner');
      expect(a.action_hash).toBe(await actionHash('email.send', params));
      expect(a.expires_at).toBe('2026-12-15T09:00:00.000Z');
      expect(a.receipt).toBeNull();
    });

    it('approve writes an audit event and no version', async () => {
      const { api } = await makeApi();
      const before = await versionCounts(api);
      const auditBefore = (await api.getAudit()).length;
      const a = await newAction(api);
      const done = await api.approveAction(a.id, a.action_hash, 'approve-1');
      expect(done.state).toBe('approved');
      expect(done.outcome).toBe('committed');
      expect(done.receipt).toMatchObject({ provider });
      expect(await versionCounts(api)).toEqual(before);
      const audit = await api.getAudit();
      expect(audit).toHaveLength(auditBefore + 1);
      const ev = audit.find((e) => e.action_proposal_id === a.id)!;
      expect(ev.action).toBe('email.send');
      expect(ev.outcome).toBe('committed');
      expect(ev.content_hash).toBe(a.action_hash);
      expect(ev.proposal_id).toBeNull();
    });

    it('edited params make a new hash', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      const b = await newAction(api, { ...params, subject: 'Edited' }, 'create-2');
      expect(b.action_hash).not.toBe(a.action_hash);
      const err = await rejection(api.approveAction(b.id, a.action_hash, 'approve-1'));
      expect(err.status).toBe(422);
      expect(err.code).toBe('hash_mismatch');
    });

    it('failed action stays approved with outcome failed', async () => {
      const { api } = await makeApi();
      const a = await newAction(api, { ...params, fail: true });
      const done = await api.approveAction(a.id, a.action_hash, 'approve-1');
      expect(done.state).toBe('approved');
      expect(done.outcome).toBe('failed');
      const ev = (await api.getAudit()).find((e) => e.action_proposal_id === a.id)!;
      expect(ev.outcome).toBe('failed');
      expect(ev.reason).toBe('simulated failure');
      expect(ev.receipt).toMatchObject({ provider });
      expect(JSON.stringify(ev.receipt)).not.toContain('simulated failure');
    });

    it('a second approval of an action writes a conflicted event', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      await api.approveAction(a.id, a.action_hash, 'approve-1');
      await rejection(api.approveAction(a.id, a.action_hash, 'approve-2'));
      const events = (await api.getAudit()).filter((e) => e.action_proposal_id === a.id);
      expect(events.map((e) => e.outcome).sort()).toEqual(['committed', 'conflicted']);
      expect(events.find((e) => e.outcome === 'conflicted')).toMatchObject({
        action: 'email.send', reason: 'proposal_not_pending',
      });
    });

    it('refusing a decided action writes a conflicted event', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      await api.refuseAction(a.id, 'wrong', '', 'refuse-1');
      await rejection(api.refuseAction(a.id, 'wrong', '', 'refuse-2'));
      const events = (await api.getAudit()).filter((e) => e.action_proposal_id === a.id);
      expect(events.map((e) => e.outcome).sort()).toEqual(['conflicted', 'refused']);
    });

    it('checks kill switch, then state, then expiry, then hash', async () => {
      const { api, clock } = await makeApi();
      const a = await newAction(api);
      await api.approveAction(a.id, a.action_hash, 'approve-1');
      expect((await rejection(api.approveAction(a.id, 'wrong', 'approve-2'))).code).toBe('proposal_not_pending');
      const b = await newAction(api, { ...params, subject: 'B' }, 'create-2');
      clock.advance(24 * 3600 * 1000 + 1000);
      const err = await rejection(api.approveAction(b.id, 'wrong', 'approve-3'));
      expect(err.code).toBe('proposal_expired');
      const ev = (await api.getAudit()).find((e) => e.action_proposal_id === b.id)!;
      expect(ev.outcome).toBe('expired');
      await api.setKillSwitch(true, 'ks-1');
      expect((await rejection(api.approveAction(a.id, 'wrong', 'approve-4'))).code).toBe('kill_switch');
    });

    it('kill switch blocks approveAction only', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      const b = await newAction(api, { ...params, subject: 'B' }, 'create-2');
      await api.setKillSwitch(true, 'ks-1');
      const err = await rejection(api.approveAction(a.id, a.action_hash, 'approve-1'));
      expect(err.status).toBe(423);
      expect(err.code).toBe('kill_switch');
      const ev = (await api.getAudit()).find((e) => e.action_proposal_id === a.id)!;
      expect(ev.outcome).toBe('refused');
      expect(ev.reason).toBe('kill_switch');
      expect((await api.refuseAction(b.id, 'not_now', '  ', 'refuse-1')).state).toBe('refused');
      const c = await api.createActionProposal('email.send', { ...params, subject: 'C' }, 'Test', id('matter-1'), 'create-3');
      expect(c.state).toBe('pending');
      const prop = await api.createProposal({
        origin: 'agent', rationale: 'x', items: [{ record_id: null, kind: 'matter', base_version_id: null, set: { title: 'While on' } }],
      }, 'create-4');
      expect(prop.state).toBe('pending');
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      await api.approveProposal(p.id, p.items.map((i) => i.content_hash), 'ap-1');
      const rec = await api.getRecord(id('matter-2'));
      await api.editRecord(id('matter-2'), rec.current.id, rec.current.content_hash, { set: { stage: 'drafting' } }, 'edit-1');
      const q = (await api.listProposals())[0]!;
      expect((await api.refuseProposal(q.id, 'wrong', 'n', 'rp-1')).state).toBe('refused');
    });

    it('refuseAction stores the note and audits the reason code only', async () => {
      const { api } = await makeApi();
      const a = await newAction(api);
      const r = await api.refuseAction(a.id, 'wrong', 'Private words', 'refuse-1');
      expect(r.owner_note).toBe('Private words');
      const ev = (await api.getAudit()).find((e) => e.action_proposal_id === a.id)!;
      expect(ev.reason).toBe('wrong');
      expect(JSON.stringify(ev)).not.toContain('Private words');
      expect((await rejection(api.refuseAction(a.id, 'wrong', '', 'refuse-2'))).code).toBe('proposal_not_pending');
    });

    it('each flip writes one audit event', async () => {
      const { api } = await makeApi();
      const count = async () => (await api.getAudit()).filter((e) => e.action.startsWith('kill_switch')).length;
      const first = await api.setKillSwitch(true, 'k1');
      const again = await api.setKillSwitch(true, 'k2');
      expect(again.changed_at).toBe(first.changed_at);
      expect(await count()).toBe(1);
      await api.setKillSwitch(false, 'k3');
      expect(await count()).toBe(2);
      expect((await api.getKillSwitch()).on).toBe(false);
    });

  });
}
