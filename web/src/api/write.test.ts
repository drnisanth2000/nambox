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
    const keys: string[] = [];
    const done = await callWrite((key) => {
      keys.push(key);
      return api.approveAction(a.id, a.action_hash, key);
    });
    expect(done.outcome).toBe('committed');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    const events = (await api.getAudit()).filter((e) => e.action_proposal_id === a.id);
    expect(events).toHaveLength(1);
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
