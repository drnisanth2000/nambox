import { describe, expect, it } from 'vitest';
import type { NamBoxApi } from '../contract.js';
import { NetworkError } from '../errors.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function messagesSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function messageOf(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('expected a failure');
  }

  describe('messages people read', () => {
    it('carry no record, version, proposal or action ids', async () => {
      const h = await make();
      id = h.id;
      const api = h.api;
      const lossyHarness = await make({ loseResponseAfterWrite: () => true });
      const lossy = lossyHarness.api;
      const rec = await api.getRecord(id('matter-1'));
      const v1 = (await api.getVersions(id('matter-2')))[0]!;
      const p2 = (await api.listProposals()).find((p) => p.id === id('proposal-2'))!;
      await api.approveProposal(p2.id, [p2.items[0]!.content_hash], 'a0');
      const action = (await api.listActionProposals())[0]!;
      await api.refuseAction(action.id, 'wrong', '', 'a1');

      const messages = await Promise.all([
        messageOf(api.getRecord(id('matter-99'))),
        messageOf(api.getVersions(id('matter-99'))),
        messageOf(api.getVersion(id('matter-1'), id('matter-1-v9'))),
        messageOf(api.approveProposal(id('proposal-99'), [], 'm1')),
        messageOf(api.approveProposal(p2.id, [p2.items[0]!.content_hash], 'm2')),
        messageOf(api.refuseProposal(p2.id, 'wrong', '', 'm3')),
        messageOf(api.approveProposal(id('proposal-4'), [], 'm4')),
        messageOf(api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash,
          { set: { title: rec.current.fields.title } }, 'm5')),
        messageOf(api.editRecord(id('matter-2'), v1.id, v1.content_hash, { set: { next_step: 'x' } }, 'm6')),
        messageOf(api.approveAction(action.id, action.action_hash, 'm7')),
        messageOf(api.refuseAction(action.id, 'wrong', '', 'm8')),
        messageOf(api.approveAction(id('action-99'), 'x', 'm9')),
        messageOf(api.approveProposal(id('proposal-1'), ['wrong'], 'm10')),
        messageOf(api.createProposal({
          origin: 'agent', rationale: 'x', items: [{ record_id: id('matter-1'), base_version_id: rec.current.id, set: { nope: 1 } }],
        }, 'm11')),
        messageOf(api.queryRecords({ kinds: ['matter'], where: { all: [{ facet: 'clinical_note', op: 'is_empty' }] } })),
        messageOf(lossy.setKillSwitch(true, 'm12')),
      ]);
      // The lossy backend has its own ids: name its proposal, so the call reaches the lost response.
      const lost = await lossy.refuseProposal(lossyHarness.id('proposal-1'), 'wrong', '', 'm13').then(
        () => { throw new Error('expected a failure'); }, (e: unknown) => e);
      expect(lost).toBeInstanceOf(NetworkError);
      messages.push((lost as Error).message);
      // Every id these scenarios used, in whatever form this backend gives it (a server uses UUIDs).
      const usedIds = [rec.current.id, v1.id, p2.id, action.id, ...['matter-1', 'matter-2', 'matter-99',
        'matter-1-v9', 'proposal-1', 'proposal-4', 'proposal-99', 'action-99'].map(id),
        lossyHarness.id('proposal-1')];
      expect(messages.length).toBeGreaterThan(10);
      for (const m of messages) {
        expect(m).not.toMatch(/matter-|proposal-|action-|inbox-|-v\d/);
        expect(m).not.toMatch(/\b(?:stage|next_step|clinical_note|title)\b/);
        expect(m).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        for (const used of usedIds) expect(m).not.toContain(used);
      }
    });
  });
}
