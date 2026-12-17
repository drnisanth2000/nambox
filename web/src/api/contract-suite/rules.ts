// Shared contract tests for rules (A7 + C6). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../errors.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (stand-in or HTTP + Postgres). */
export function rulesSuite(make: MakeHarness): void {
  describe('rules', () => {
    async function rejection(p: Promise<unknown>): Promise<ApiError> {
      try {
        await p;
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        return e as ApiError;
      }
      throw new Error('expected a rejection');
    }

    it('lists, creates, edits, switches off and removes a rule', async () => {
      const h = await make();
      const api = h.api;
      expect((await api.listRules()).map((r) => r.source)).toEqual(['owner', 'learned']);
      const r = await api.createRule({
        name: 'Clinic letters',
        when: { sender: 'desk@clinic.example.test' },
        then: { add_tags: ['Clinic'] },
      }, 'c');
      expect(r).toMatchObject({ source: 'owner', enabled: true });
      expect((await api.editRule(r.id, { enabled: false }, 'e')).enabled).toBe(false);
      await api.removeRule(r.id, 'd');
      expect((await api.listRules()).some((x) => x.id === r.id)).toBe(false);
    });

    it('refuses a rule without a condition or with a tag not in your list', async () => {
      const h = await make();
      const api = h.api;
      const e1 = await rejection(api.createRule({ name: 'Empty', when: {}, then: { add_tags: ['Clinic'] } }, 'a'));
      const e2 = await rejection(api.createRule({ name: 'Odd', when: { sender: 'x@example.test' }, then: { add_tags: ['Holiday'] } }, 'b'));
      expect([e1.code, e2.code]).toEqual(['invalid_params', 'invalid_params']);
    });

    it('an unknown rule is not found', async () => {
      const h = await make();
      const api = h.api;
      expect((await rejection(api.editRule(h.id('rule-99'), { enabled: false }, 'k'))).status).toBe(404);
    });
  });
}
