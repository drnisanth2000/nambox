import { describe, expect, it } from 'vitest';
import { fixedClock } from './clock';
import { StandInApi } from './standin/StandInApi';
import { buildFixtures } from './standin/fixtures';
import { createStandInV2Api } from './v2';

async function makeFixtureApi() {
  const clock = fixedClock('2026-12-19T12:00:00Z');
  const store = await buildFixtures(clock.now());
  return { store, api: new StandInApi({ clock, store }) };
}

describe('createStandInV2Api', () => {
  it('leaves kinds unrestricted when omitted, while preserving explicit kinds filters', async () => {
    const { api } = await makeFixtureApi();
    const v2 = createStandInV2Api(api);

    const all = await v2.queryRecordsSlim({ limit: 100 });
    const kinds = new Set(all.items.map((r) => r.kind));
    expect(kinds.has('mail')).toBe(true);
    expect(kinds.size).toBeGreaterThan(1);

    const mailOnly = await v2.queryRecordsSlim({ kinds: ['mail'], limit: 100 });
    expect(mailOnly.items.length).toBeGreaterThan(0);
    expect(mailOnly.items.every((r) => r.kind === 'mail')).toBe(true);
  });

  it('includes trashed records only when include_trashed is true', async () => {
    const { store, api } = await makeFixtureApi();
    const trashedId = 'mail-trashed-synth';
    const verId = 'ver-trashed-synth';
    store.records.set(trashedId, { id: trashedId, kind: 'mail', current_version_id: verId });
    store.versions.set(verId, {
      id: verId,
      record_id: trashedId,
      seq: 1,
      parent_version_id: null,
      trashed: true,
      fields: { title: 'Synthetic Trashed Mail', workspaces: ['personal'] },
      body: 'Deleted synthetic body',
      content_hash: 'c'.repeat(64),
      created_at: '2026-12-19T11:00:00Z',
      created_by: 'owner',
      source: 'create',
    });

    const v2 = createStandInV2Api(api);
    const defaultList = await v2.queryRecordsSlim({ kinds: ['mail'], limit: 100 });
    expect(defaultList.items.some((r) => r.id === trashedId)).toBe(false);

    const withTrashed = await v2.queryRecordsSlim({ kinds: ['mail'], include_trashed: true, limit: 100 });
    expect(withTrashed.items.some((r) => r.id === trashedId)).toBe(true);
  });

  it('globally orders multi-kind queries and preserves next_cursor until exhausted', async () => {
    const { api } = await makeFixtureApi();
    const v2 = createStandInV2Api(api);
    const full = await v2.queryRecordsSlim({ limit: 100 });
    expect(full.items.length).toBeGreaterThan(2);
    const kinds = [...new Set(full.items.map((r) => r.kind))];
    expect(kinds.length).toBeGreaterThan(1);

    const p1 = await v2.queryRecordsSlim({ kinds, limit: 1 });
    expect(p1.items).toHaveLength(1);
    expect(p1.next_cursor).toBe(p1.items[0]!.id);

    const p2 = await v2.queryRecordsSlim({ kinds, limit: 1, cursor: p1.next_cursor });
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]!.id).not.toBe(p1.items[0]!.id);
    expect(p2.items[0]!.id < p1.items[0]!.id).toBe(true);
  });

  it('persists created relations and returns them from listRecordRelations', async () => {
    const { api } = await makeFixtureApi();
    const v2 = createStandInV2Api(api);
    const page = await v2.queryRecordsSlim({ kinds: ['mail'], limit: 2 });
    const a = page.items[0]!.id;
    const b = page.items[1]!.id;

    await expect(v2.createRecordRelation(a, a, 'references')).rejects.toThrow(/itself/i);

    const created = await v2.createRecordRelation(a, b, 'references');
    expect(created.from_record_id).toBe(a);
    expect(created.to_record_id).toBe(b);
    expect(created.relation_type).toBe('references');

    const listedA = await v2.listRecordRelations(a);
    const listedB = await v2.listRecordRelations(b);
    expect(listedA).toHaveLength(1);
    expect(listedB).toHaveLength(1);
    expect(listedA[0]!.id).toBe(created.id);

    await expect(v2.createRecordRelation(a, b, 'references')).rejects.toThrow(/already exists/i);
  });

  it('counts all non-trashed mail independently of the 50-item initial_records page', async () => {
    const { store, api } = await makeFixtureApi();
    for (let i = 0; i < 55; i++) {
      const id = `mail-bulk-${String(i).padStart(3, '0')}`;
      const vid = `ver-bulk-${String(i).padStart(3, '0')}`;
      store.records.set(id, { id, kind: 'mail', current_version_id: vid });
      store.versions.set(vid, {
        id: vid,
        record_id: id,
        seq: 1,
        parent_version_id: null,
        trashed: false,
        fields: { title: `Synthetic Bulk ${i}` },
        body: 'Synthetic bulk body',
        content_hash: 'd'.repeat(64),
        created_at: '2026-12-19T10:00:00Z',
        created_by: 'owner',
        source: 'create',
      });
    }
    const v2 = createStandInV2Api(api);
    const boot = await v2.getBootstrap();
    expect(boot.initial_records.items).toHaveLength(50);
    expect(boot.counts.inbox).toBeGreaterThan(50);
  });

  it('maps canonical metadata for normal records, suppresses for phi/vault, validates limits, and trims filters', async () => {
    const { store, api } = await makeFixtureApi();
    const normId = 'mail-meta-normal';
    const normVid = 'ver-meta-normal';
    store.records.set(normId, { id: normId, kind: 'mail', current_version_id: normVid });
    store.versions.set(normVid, {
      id: normVid,
      record_id: normId,
      seq: 1,
      parent_version_id: null,
      trashed: false,
      fields: {
        title: 'Normal Meta',
        workspaces: ['clinic'],
        tags: ['urgent'],
        department: 'Cardiology',
        retention_mode: 'ARCHIVED',
        media_types: ['application/pdf', 'application/pdf'],
        people: ['Dr. Meera Nair'],
        waiting_on: 'VendorOne',
        due_at: '2026-12-30T10:00:00Z',
        completed_at: '2026-12-31T10:00:00Z',
      },
      body: 'Synthetic body',
      content_hash: 'e'.repeat(64),
      created_at: '2026-12-19T10:00:00Z',
      created_by: 'owner',
      source: 'create',
    });

    const phiId = 'mail-meta-phi';
    const phiVid = 'ver-meta-phi';
    store.records.set(phiId, { id: phiId, kind: 'mail', current_version_id: phiVid });
    store.versions.set(phiVid, {
      id: phiVid,
      record_id: phiId,
      seq: 1,
      parent_version_id: null,
      trashed: false,
      fields: {
        title: 'PHI Meta',
        sensitivity: 'PHI',
        workspaces: ['clinic'],
        retention_mode: 'archived',
        media_types: ['application/pdf'],
        people: ['Patient Placeholder'],
        waiting_on: 'Lab',
        due_at: '2026-12-30T10:00:00Z',
        completed_at: '2026-12-31T10:00:00Z',
      },
      body: 'Redacted placeholder',
      content_hash: 'f'.repeat(64),
      created_at: '2026-12-19T10:00:00Z',
      created_by: 'owner',
      source: 'create',
    });

    const v2 = createStandInV2Api(api);
    const filtered = await v2.queryRecordsSlim({
      workspace: ' clinic ',
      tag: ' urgent ',
      department: ' Cardiology ',
    });
    expect(filtered.items.map((r) => r.id)).toEqual([normId]);
    expect(filtered.items[0]).toMatchObject({
      retention_mode: 'archived',
      media_types: ['application/pdf'],
      people: ['Dr. Meera Nair'],
      waiting_on: 'VendorOne',
      due_at: '2026-12-30T10:00:00Z',
      completed_at: '2026-12-31T10:00:00Z',
    });

    const whitespaceIgnored = await v2.queryRecordsSlim({ workspace: '   ', tag: '', department: '\t' });
    const phiItem = whitespaceIgnored.items.find((r) => r.id === phiId);
    expect(phiItem).toMatchObject({
      retention_mode: 'normal',
      media_types: [],
      people: [],
      workspaces: [],
      waiting_on: null,
      due_at: null,
      completed_at: null,
    });

    for (const badLimit of [0, -1, 101, 1.5]) {
      await expect(v2.queryRecordsSlim({ limit: badLimit })).rejects.toThrow(/between 1 and 100/);
    }

    for (const [idx, fields] of [
      { title: 'Padded', sensitivity: ' PHI ', workspaces: ['clinic'] },
      { title: 'Cf', sensitivity: '\u200bvault', workspaces: ['clinic'] },
      { title: 'Held', held: 'patient', workspace_tags: ['clinic'] },
    ].entries()) {
      const id = `mail-sens-edge-${idx}`;
      const vid = `ver-sens-edge-${idx}`;
      store.records.set(id, { id, kind: 'mail', current_version_id: vid });
      store.versions.set(vid, {
        id: vid, record_id: id, seq: 1, parent_version_id: null, trashed: false,
        fields, body: 'Redacted', content_hash: '0'.repeat(64),
        created_at: '2026-12-19T10:00:00Z', created_by: 'owner', source: 'create',
      });
    }
    const edgePage = await v2.queryRecordsSlim({ limit: 100 });
    for (let idx = 0; idx < 3; idx++) {
      const hit = edgePage.items.find((r) => r.id === `mail-sens-edge-${idx}`);
      expect(hit?.workspaces).toEqual([]);
      expect(['phi', 'vault']).toContain(hit?.sensitivity);
    }
  });
});
