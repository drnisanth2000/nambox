import { describe, expect, it } from 'vitest';
import { fixedClock } from './clock';
import { ApiError, NetworkError } from './errors';
import { StandInApi } from './standin/StandInApi';
import { callWrite } from './write';

describe('callWrite', () => {
  it('lost response then retry returns the first result', async () => {
    let lose = true;
    const api = await StandInApi.create({
      clock: fixedClock('2026-12-14T09:00:00Z'),
      loseResponseAfterWrite: (m) => {
        const hit = lose && m === 'approveAction';
        if (hit) lose = false;
        return hit;
      },
    });
    const a = await api.createActionProposal('email.send', { to: '[RECIPIENT]' }, 'Test', null, 'c1');
    // The write must have happened before the response was lost.
    await expect(api.approveAction(a.id, a.action_hash, 'direct')).rejects.toBeInstanceOf(NetworkError);
    expect((await api.listActionProposals({ include: 'all' })).find((x) => x.id === a.id)!.state).toBe('approved');
    expect((await api.getAudit()).filter((e) => e.action_proposal_id === a.id)).toHaveLength(1);
    // A retry with the same key returns the first result and writes nothing more.
    const first = await api.approveAction(a.id, a.action_hash, 'direct');
    expect(first.outcome).toBe('committed');
    expect((await api.getAudit()).filter((e) => e.action_proposal_id === a.id)).toHaveLength(1);
    // And callWrite hands the same key to every attempt.
    lose = true;
    const b = await api.createActionProposal('email.send', { to: '[OTHER]' }, 'Test', null, 'c2');
    const keys: string[] = [];
    const done = await callWrite((key) => {
      keys.push(key);
      return api.approveAction(b.id, b.action_hash, key);
    });
    expect(done.outcome).toBe('committed');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect((await api.getAudit()).filter((e) => e.action_proposal_id === b.id)).toHaveLength(1);
  });

  it('ApiError is not retried', async () => {
    let calls = 0;
    await expect(callWrite(async () => {
      calls += 1;
      throw new ApiError(409, 'proposal_not_pending', 'no');
    })).rejects.toBeInstanceOf(ApiError);
    expect(calls).toBe(1);
  });

  it('rethrows the last NetworkError when retries run out', async () => {
    let calls = 0;
    await expect(callWrite(async () => {
      calls += 1;
      throw new NetworkError(`lost ${calls}`);
    }, { retries: 2, newKey: () => 'k' })).rejects.toThrow('lost 3');
    expect(calls).toBe(3);
  });
});
