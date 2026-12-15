import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../hash.js';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function batchAuditSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function makeApi() {
    const h = await make();
    id = h.id;
    return h.api;
  }

  describe('batch audit hash', () => {
    it('approving a three-item proposal records the hash of the item hashes, in order', async () => {
      const api = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      const hashes = p.items.map((i) => i.content_hash);
      await api.approveProposal(p.id, hashes, 'k1');
      const event = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-3'))!;
      expect(event.content_hash).toBe(await sha256Hex(canonicalJson(hashes)));
    });

    it('refusing a multi-item proposal records the same kind of hash', async () => {
      const api = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-3'))!;
      await api.refuseProposal(p.id, 'wrong', '', 'k1');
      const event = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-3'))!;
      expect(event.content_hash).toBe(await sha256Hex(canonicalJson(p.items.map((i) => i.content_hash))));
    });

    it('a single-item proposal keeps the item hash', async () => {
      const api = await makeApi();
      const p = (await api.listProposals()).find((x) => x.id === id('proposal-2'))!;
      await api.approveProposal(p.id, [p.items[0]!.content_hash], 'k1');
      const event = (await api.getAudit()).find((e) => e.proposal_id === id('proposal-2'))!;
      expect(event.content_hash).toBe(p.items[0]!.content_hash);
    });
  });
}
