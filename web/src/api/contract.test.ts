import { describe, expect, it } from 'vitest';
import { API_METHODS } from './contract';
import { StandInApi } from './standin/StandInApi';

describe('API_METHODS', () => {
  it('has 35 entries', () => {
    expect(API_METHODS).toHaveLength(35);
  });

  // Rule: a name starting with an underscore is a private helper; every other method is public API.
  it('matches the public methods of StandInApi exactly', () => {
    const publicMethods = Object.getOwnPropertyNames(StandInApi.prototype)
      .filter((n) => n !== 'constructor' && !n.startsWith('_'))
      .filter((n) => typeof (StandInApi.prototype as unknown as Record<string, unknown>)[n] === 'function');
    expect([...publicMethods].sort()).toEqual([...API_METHODS].sort());
  });

  it('has no direct-write method names', () => {
    for (const name of API_METHODS) {
      expect(name).not.toMatch(/^(update|patch|put|save|write|delete|set(?!KillSwitch))/);
    }
  });
});
