import { describe, expect, it } from 'vitest';
import type { RecordQuery } from '../contract.js';
import type { NamBoxApi } from '../contract.js';
import type { MakeHarness } from './harness.js';

/** Runs against any backend the harness builds (A3). */
export function pagingSuite(make: MakeHarness): void {
  let id = (name: string): string => name;

  async function makeApi() {
    const h = await make();
    id = h.id;
    return h.api;
  }

  async function everyPage(api: NamBoxApi, q: RecordQuery) {
    const ids: string[] = [];
    const cursors: (string | null)[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = await api.queryRecords({ ...q, cursor });
      ids.push(...page.rows.map((r) => r.id));
      cursors.push(page.next_cursor);
      if (page.next_cursor === null) break;
      cursor = page.next_cursor;
    }
    return { ids, cursors };
  }

  describe('keyset paging', () => {
    it('2 of 6 matters gives a cursor', async () => {
      const api = await makeApi();
      const page = await api.queryRecords({ kinds: ['matter'], limit: 2 });
      expect(page.rows.map((r) => r.id)).toEqual([id('matter-1'), id('matter-2')]);
      expect(typeof page.next_cursor).toBe('string');
      expect(page.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('following cursors returns all 6 once, in order, then null', async () => {
      const api = await makeApi();
      const { ids, cursors } = await everyPage(api, { kinds: ['matter'], limit: 2 });
      expect(ids).toEqual([id('matter-1'), id('matter-2'), id('matter-3'), id('matter-4'), id('matter-5'), id('matter-6')]);
      expect(cursors.map((c) => c === null)).toEqual([false, false, true]);
    });

    it('a list that fits in one page has no cursor', async () => {
      const api = await makeApi();
      expect((await api.queryRecords({ kinds: ['matter'], limit: 6 })).next_cursor).toBeNull();
      expect((await api.queryRecords({ kinds: ['matter'] })).next_cursor).toBeNull();
    });

    it('works with a desc sort, and ties fall back to record id ascending', async () => {
      const api = await makeApi();
      const q: RecordQuery = { kinds: ['matter'], sort: [{ facet: 'due', dir: 'desc' }], limit: 2 };
      const whole = (await api.queryRecords({ kinds: ['matter'], sort: q.sort! })).rows.map((r) => r.id);
      expect(whole.slice(0, 2)).toEqual([id('matter-6'), id('matter-4')]);
      const { ids } = await everyPage(api, q);
      expect(ids).toEqual(whole);
      expect(new Set(ids).size).toBe(6);
    });

    it('keeps its place when the list changes between pages', async () => {
      const api = await makeApi();
      const first = await api.queryRecords({ kinds: ['matter'], limit: 2 });
      const rec = await api.getRecord(id('matter-1'));
      await api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash, { trashed: true }, 't1');
      const next = await api.queryRecords({ kinds: ['matter'], limit: 2, cursor: first.next_cursor });
      expect(next.rows.map((r) => r.id)).toEqual([id('matter-3'), id('matter-4')]);
    });

    it('a cursor that cannot be decoded is 422 unsupported_query', async () => {
      const api = await makeApi();
      for (const cursor of ['not a cursor', 'e30', 'eyJpZCI6NX0']) {
        await expect(api.queryRecords({ kinds: ['matter'], cursor })).rejects.toMatchObject({
          status: 422, code: 'unsupported_query',
        });
      }
    });
  });

  describe('cursor and limit checks', () => {
    it('a cursor is bound to its sort, direction and kind', async () => {
      const api = await makeApi();
      const sortDue = [{ facet: 'title', dir: 'asc' as const }];
      const first = await api.queryRecords({ kinds: ['matter'], sort: sortDue, limit: 2 });
      const cursor = first.next_cursor!;
      const wrong: RecordQuery[] = [
        { kinds: ['matter'], sort: [{ facet: 'title', dir: 'desc' }], cursor },
        { kinds: ['matter'], sort: [{ facet: 'due', dir: 'asc' }], cursor },
        { kinds: ['matter'], cursor },
        { kinds: ['inbox_item'], sort: sortDue, cursor },
      ];
      for (const q of wrong) {
        await expect(api.queryRecords(q)).rejects.toMatchObject({ status: 422, code: 'unsupported_query' });
      }
      await expect(api.queryRecords({ kinds: ['matter'], sort: sortDue, cursor })).resolves.toBeTruthy();
    });

    it('limit must be a positive integer', async () => {
      const api = await makeApi();
      for (const limit of [0, -1, 1.5, Number.NaN]) {
        await expect(api.queryRecords({ kinds: ['matter'], limit })).rejects.toMatchObject({
          status: 422, code: 'unsupported_query',
        });
      }
    });
  });

  describe('cursor review follow-ups', () => {
    it('a cursor from a filtered query is refused unfiltered or with another filter', async () => {
      const api = await makeApi();
      const where = { all: [{ facet: 'stage', op: 'is' as const, value: 'drafting' }] };
      const first = await api.queryRecords({ kinds: ['matter'], where, limit: 1 });
      expect(first.next_cursor).not.toBeNull();
      const cursor = first.next_cursor;
      for (const w of [undefined, { all: [{ facet: 'stage', op: 'is' as const, value: 'sent' }] }]) {
        await expect(api.queryRecords({ kinds: ['matter'], ...(w ? { where: w } : {}), limit: 1, cursor })).rejects.toMatchObject({
          status: 422, code: 'unsupported_query',
        });
      }
      await expect(api.queryRecords({ kinds: ['matter'], where, limit: 1, cursor })).resolves.toBeTruthy();
    });

    it('a sort key of several hundred KB still round-trips through the cursor', async () => {
      const api = await makeApi();
      const big = 'a'.repeat(400_000);
      const rec = await api.getRecord(id('matter-1'));
      await api.editRecord(id('matter-1'), rec.current.id, rec.current.content_hash, { set: { next_step: big } }, 'big');
      const q: RecordQuery = { kinds: ['matter'], sort: [{ facet: 'next_step', dir: 'desc' }], limit: 1 };
      const first = await api.queryRecords(q);
      expect(first.rows[0]!.id).toBe(id('matter-1')); // the big key sits in the first cursor
      const { ids } = await everyPage(api, q);
      expect(ids).toHaveLength(6);
      expect(new Set(ids).size).toBe(6);
    });
  });
}
