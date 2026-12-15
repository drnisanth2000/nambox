// Stand-in behaviour that is not part of the contract: its store and its network simulation.
import { describe, expect, it } from 'vitest';
import { StandInApi } from './StandInApi';
import { buildFixtures } from './fixtures';
import { newId } from './store';

describe('stand-in only', () => {
  it('waits latencyMs before answering', async () => {
    const api = await StandInApi.create({ latencyMs: 30 });
    const t = Date.now();
    await api.getAccount();
    expect(Date.now() - t).toBeGreaterThanOrEqual(25);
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
});
