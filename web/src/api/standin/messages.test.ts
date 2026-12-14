import { describe, expect, it } from 'vitest';
import { fixedClock } from '../clock';
import { StandInApi } from './StandInApi';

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
    const clock = fixedClock('2026-12-14T09:00:00Z');
    const api = await StandInApi.create({ clock });
    const lossy = await StandInApi.create({ clock, loseResponseAfterWrite: () => true });
    const rec = await api.getRecord('matter-1');
    const v1 = (await api.getVersions('matter-2'))[0]!;
    const p2 = (await api.listProposals()).find((p) => p.id === 'proposal-2')!;
    await api.approveProposal(p2.id, [p2.items[0]!.content_hash], 'a0');
    const action = (await api.listActionProposals())[0]!;
    await api.refuseAction(action.id, 'wrong', '', 'a1');

    const messages = await Promise.all([
      messageOf(api.getRecord('matter-99')),
      messageOf(api.getVersions('matter-99')),
      messageOf(api.getVersion('matter-1', 'matter-1-v9')),
      messageOf(api.approveProposal('proposal-99', [], 'm1')),
      messageOf(api.approveProposal(p2.id, [p2.items[0]!.content_hash], 'm2')),
      messageOf(api.refuseProposal(p2.id, 'wrong', '', 'm3')),
      messageOf(api.approveProposal('proposal-4', [], 'm4')),
      messageOf(api.editRecord('matter-1', rec.current.id, rec.current.content_hash,
        { set: { title: rec.current.fields.title } }, 'm5')),
      messageOf(api.editRecord('matter-2', v1.id, v1.content_hash, { set: { next_step: 'x' } }, 'm6')),
      messageOf(api.approveAction(action.id, action.action_hash, 'm7')),
      messageOf(api.refuseAction(action.id, 'wrong', '', 'm8')),
      messageOf(api.approveAction('action-99', 'x', 'm9')),
      messageOf(api.approveProposal('proposal-1', ['wrong'], 'm10')),
      messageOf(api.createProposal({
        origin: 'agent', rationale: 'x', items: [{ record_id: 'matter-1', base_version_id: rec.current.id, set: { nope: 1 } }],
      }, 'm11')),
      messageOf(api.queryRecords({ kinds: ['matter'], where: { all: [{ facet: 'clinical_note', op: 'is_empty' }] } })),
      messageOf(lossy.setKillSwitch(true, 'm12')),
      messageOf(lossy.refuseProposal('proposal-1', 'wrong', '', 'm13')),
    ]);
    expect(messages.length).toBeGreaterThan(10);
    for (const m of messages) {
      expect(m).not.toMatch(/matter-|proposal-|action-|inbox-|-v\d/);
      expect(m).not.toMatch(/\b(?:stage|next_step|clinical_note|title)\b/);
    }
  });
});
