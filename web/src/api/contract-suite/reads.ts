import { describe, expect, it } from 'vitest';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function readsSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function makeApi() {
    const h = await make();
    id = h.id;
    return h.api;
  }

  describe('stand-in reads', () => {
    it('lists exactly the three live proposals and leaves out the expired one', async () => {
      const api = await makeApi();
      const proposals = await api.listProposals();
      expect(proposals).toHaveLength(3);
      expect(proposals.every((p) => p.state === 'pending')).toBe(true);
      expect(proposals.every((p) => new Date(p.expires_at) > new Date('2026-12-14T09:00:00Z'))).toBe(true);
    });

    it('returns versions ordered by seq, the last equal to the current version', async () => {
      const api = await makeApi();
      const versions = await api.getVersions(id('matter-2'));
      expect(versions.map((v) => v.seq)).toEqual([1, 2]);
      expect(versions[versions.length - 1]).toEqual((await api.getRecord(id('matter-2'))).current);
    });

    it('queries untriaged inbox items', async () => {
      const api = await makeApi();
      const page = await api.queryRecords({
        kinds: ['inbox_item'],
        where: { all: [{ facet: 'triage', op: 'is', value: 'untriaged' }] },
      });
      expect(page.rows).toHaveLength(3);
    });

    it('queries matters due today', async () => {
      const api = await makeApi();
      const page = await api.queryRecords({
        kinds: ['matter'],
        where: { all: [{ facet: 'due', op: 'on', value: '2026-12-14' }] },
      });
      expect(page.rows).toHaveLength(2);
    });

    it('sorts by select position, honours limit, and defaults to record id', async () => {
      const api = await makeApi();
      const bySelect = await api.queryRecords({
        kinds: ['matter'],
        sort: [{ facet: 'stage', dir: 'desc' }],
        limit: 2,
      });
      expect(bySelect.rows).toHaveLength(2);
      expect(bySelect.rows[0]?.current.fields.stage).toBe('signed');
      const byId = await api.queryRecords({ kinds: ['matter'] });
      expect(byId.rows.map((r) => r.id)).toEqual([...byId.rows.map((r) => r.id)].sort());
    });

    it('rejects a where on a phi facet and unsupported operators', async () => {
      const api = await makeApi();
      await expect(
        api.queryRecords({
          kinds: ['matter'],
          where: { all: [{ facet: 'clinical_note', op: 'is_empty' }] },
        }),
      ).rejects.toMatchObject({ status: 422, code: 'unsupported_query' });
      await expect(
        api.queryRecords({
          kinds: ['matter'],
          where: { all: [{ facet: 'title', op: 'contains' as 'is', value: 'x' }] },
        }),
      ).rejects.toMatchObject({ code: 'unsupported_query' });
    });

    it('sort on clinical_note is unsupported_query', async () => {
      const api = await makeApi();
      await expect(
        api.queryRecords({ kinds: ['matter'], sort: [{ facet: 'clinical_note', dir: 'asc' }] }),
      ).rejects.toMatchObject({ status: 422, code: 'unsupported_query', facet: 'clinical_note' });
    });

    it('rejects unknown ids with not_found', async () => {
      const api = await makeApi();
      await expect(api.getRecord('missing')).rejects.toMatchObject({ status: 404, code: 'not_found' });
      await expect(api.getVersions('missing')).rejects.toMatchObject({ code: 'not_found' });
      await expect(api.getVersion(id('matter-1'), 'missing')).rejects.toMatchObject({ code: 'not_found' });
    });

    it('serves action proposals newest first and an audit newest first', async () => {
      const api = await makeApi();
      const actions = await api.listActionProposals({ include: 'all' });
      expect(actions).toHaveLength(5);
      const times = actions.map((a) => a.created_at);
      expect(times).toEqual([...times].sort().reverse());
      expect((await api.getKillSwitch()).on).toBe(false);
      const audit = await api.getAudit();
      expect(audit.map((a) => a.at)).toEqual([...audit.map((a) => a.at)].sort().reverse());
    });

    it('fixture audit events match what approveAction writes', async () => {
      const api = await makeApi();
      const actions = await api.listActionProposals({ include: 'all' });
      const audit = await api.getAudit();
      for (const aid of [id('action-4'), id('action-5')]) {
        const action = actions.find((a) => a.id === aid)!;
        const ev = audit.find((e) => e.action_proposal_id === aid)!;
        expect(ev.action).toBe(action.action_type);
        expect(ev.content_hash).toBe(action.action_hash);
      }
    });

    it('fixture failed action keeps the error text in reason and the provider response in receipt', async () => {
      const api = await makeApi();
      const ev = (await api.getAudit()).find((e) => e.action_proposal_id === id('action-5'))!;
      expect(ev.outcome).toBe('failed');
      expect(ev.reason).toBe('the mail provider refused the connection');
      expect(ev.receipt).toMatchObject({ provider: 'stand-in' });
      expect(JSON.stringify(ev.receipt)).not.toContain(ev.reason!);
    });

    it('keeps every fixture string free of @ outside bracketed placeholders', async () => {
      const api = await makeApi();
      const everything = [
        await api.getAccount(),
        await api.getRegistry(),
        (await api.queryRecords({ kinds: ['matter'] })).rows,
        (await api.queryRecords({ kinds: ['inbox_item'] })).rows,
        await api.listProposals(),
        await api.listActionProposals({ include: 'all' }),
        await api.getAudit(),
      ];
      const strings: string[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === 'string') strings.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      };
      walk(everything);
      expect(strings.length).toBeGreaterThan(100);
      for (const s of strings) expect(s.replace(/\[[A-Z ]+\]/g, '')).not.toContain('@');
    });

    it('rejects an operator the facet type does not support, and keeps valid ones', async () => {
      const api = await makeApi();
      await expect(api.queryRecords({
        kinds: ['matter'], where: { all: [{ facet: 'title', op: 'before', value: '0000' }] },
      })).rejects.toMatchObject({ status: 422, code: 'unsupported_query' });
      await expect(api.queryRecords({
        kinds: ['matter'], where: { all: [{ facet: 'title', op: 'is', value: 'Lease counter-offer' }] },
      })).resolves.toMatchObject({ rows: [{ id: id('matter-1') }] });
    });

    it('leaves trashed records out of queries but keeps them readable', async () => {
      const api = await makeApi();
      const rec = await api.getRecord(id('matter-1'));
      await api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash, { trashed: true }, 'trash-1');
      const page = await api.queryRecords({ kinds: ['matter'] });
      expect(page.rows.map((r) => r.id)).not.toContain(id('matter-1'));
      expect((await api.getRecord(id('matter-1'))).current.trashed).toBe(true);
    });
  });

  describe('waiting lists match', () => {
    it('listProposals defaults to waiting and include all returns every state, newest first', async () => {
      const api = await makeApi();
      const waiting = await api.listProposals();
      expect(waiting.map((p) => p.id).sort()).toEqual([id('proposal-1'), id('proposal-2'), id('proposal-3')]);
      expect((await api.listProposals({ include: 'waiting' })).map((p) => p.id)).toEqual(waiting.map((p) => p.id));
      await api.refuseProposal(id('proposal-1'), 'wrong', '', 'k1');
      const all = await api.listProposals({ include: 'all' });
      expect(all).toHaveLength(4);
      expect(all.map((p) => p.state).sort()).toEqual(['pending', 'pending', 'pending', 'refused']);
      const times = all.map((p) => p.created_at);
      expect(times).toEqual([...times].sort().reverse());
    });

    it('listActionProposals defaults to waiting: pending and not expired', async () => {
      const api = await makeApi();
      const waiting = await api.listActionProposals();
      expect(waiting.map((a) => a.id).sort()).toEqual([id('action-1'), id('action-2'), id('action-3')]);
      expect(waiting.every((a) => a.state === 'pending')).toBe(true);
    });

    it('listActionProposals leaves out a pending action that has expired', async () => {
      const { api, clock } = await (async () => { const h = await make(); id = h.id; return h; })();
      clock.advance(25 * 3600 * 1000);
      expect((await api.listActionProposals()).map((a) => a.id)).toEqual([]);
    });

    it('listActionProposals with include all returns every state, newest first', async () => {
      const api = await makeApi();
      const all = await api.listActionProposals({ include: 'all' });
      expect(all).toHaveLength(5);
      expect(all.map((a) => a.id)).toEqual([id('action-1'), id('action-2'), id('action-3'), id('action-4'), id('action-5')]);
    });
  });
}
