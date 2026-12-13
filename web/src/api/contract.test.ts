import { describe, expect, it } from 'vitest';
import { API_METHODS } from './contract';

describe('API_METHODS', () => {
  it('has 18 entries', () => {
    expect(API_METHODS).toHaveLength(18);
  });

  it('has no direct-write method names', () => {
    for (const name of API_METHODS) {
      expect(name).not.toMatch(/^(update|patch|put|save|write|delete|set(?!KillSwitch))/);
    }
  });
});
