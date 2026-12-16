// Decision 246: history changes only through the one audited erasure path, and even then a row can
// only be emptied, once. Ordinary writes still cannot rewrite or delete a version, and audit_events is
// never touched.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAuditEvent, verifyAuditChain } from './audit.js';
import { eraseRecordHistory } from './erasure.js';
import { changeRecord, createRecord, type VersionContent } from './records.js';
import { createTenant, withTenant } from './tenant.js';
import { startTestDatabase, type TestDatabase } from './testDatabase.js';

const TENANT = '0190e000-0000-7000-8000-0000000e5a5e';
const SYSTEM = { id: null, kind: 'system' } as const;

let db: TestDatabase;
let app: Sql;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
  await createTenant(db.as('nambox_migrate'), TENANT, 'Erasure tenant');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const content = (n: number): VersionContent => ({
  fields: { subject: `MADE-UP-SUBJECT-${n}` }, body: `MADE-UP-BODY-${n}`, attachments: [], trashed: false,
});

/** A record with two versions; returns its id. */
async function twoVersions(): Promise<string> {
  const r = await withTenant(app, TENANT, (tx) =>
    createRecord(tx, TENANT, { kind: 'mail', content: content(1), actor: SYSTEM, source: 'import', action: 'mail.import' }));
  await withTenant(app, TENANT, (tx) => changeRecord(tx, TENANT, { recordId: r.recordId, baseVersionId: r.versionId,
    content: content(2), actor: SYSTEM, source: 'approval', action: 'mail.mark_read' }));
  return r.recordId;
}

async function eraseEvent(tx: Parameters<Parameters<typeof withTenant>[2]>[0], recordId: string): Promise<string> {
  const id = await appendAuditEvent(tx, TENANT, { actorId: null, actorKind: 'system', action: 'record.erase',
    outcome: 'committed', recordId, detail: { record_id: recordId } });
  await tx`SELECT set_config('nambox.erase_event', ${id}, true)`;
  return id;
}

const blank = (tx: Parameters<Parameters<typeof withTenant>[2]>[0], recordId: string) => tx`
  UPDATE record_versions SET fields = '{}'::jsonb, body = '', attachments = '[]'::jsonb, erased_at = now()
   WHERE record_id = ${recordId}`;

describe('erasure is the only way to change history (decision 246)', () => {
  it('an ordinary update or delete of a version is refused', async () => {
    const rec = await twoVersions();
    await expect(withTenant(app, TENANT, (tx) => blank(tx, rec))).rejects.toThrow(/only an audited erasure/);
    await expect(withTenant(app, TENANT, (tx) => tx`DELETE FROM record_versions WHERE record_id = ${rec}`))
      .rejects.toThrow();
  });

  it('an erasure event for one record does not open another', async () => {
    const a = await twoVersions();
    const b = await twoVersions();
    await expect(withTenant(app, TENANT, async (tx) => { await eraseEvent(tx, a); await blank(tx, b); }))
      .rejects.toThrow(/only an audited erasure/);
  });

  it('even under its event a version can only be emptied, not rewritten', async () => {
    const rec = await twoVersions();
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, rec);
      await tx`UPDATE record_versions SET body = 'SOMETHING ELSE', erased_at = now() WHERE record_id = ${rec}`;
    })).rejects.toThrow(/only empties/);
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, rec);
      await tx`UPDATE record_versions SET seq = seq WHERE record_id = ${rec}`; // not even a no-op without erased_at
    })).rejects.toThrow();
  });

  it('an event from an earlier transaction opens nothing', async () => {
    const rec = await twoVersions();
    const old = await withTenant(app, TENANT, (tx) => eraseEvent(tx, rec));
    await expect(withTenant(app, TENANT, async (tx) => {
      await tx`SELECT set_config('nambox.erase_event', ${old}, true)`;
      await blank(tx, rec);
    })).rejects.toThrow(/only an audited erasure/);
  });

  it('the erasure path empties every older version once, keeps the current one, and the chain verifies', async () => {
    const rec = await twoVersions();
    const counts = await withTenant(app, TENANT, (tx) => eraseRecordHistory(tx, TENANT, {
      recordId: rec, actor: SYSTEM, keepCurrent: true, reason: 'deleted_for_good' }));
    expect(counts.versions).toBe(1);
    await withTenant(app, TENANT, async (tx) => {
      const rows = await tx<{ seq: number; body: string; erased: boolean }[]>`
        SELECT seq, body, erased_at IS NOT NULL AS erased FROM record_versions WHERE record_id = ${rec} ORDER BY seq`;
      expect(rows).toEqual([{ seq: 1, body: '', erased: true }, { seq: 2, body: 'MADE-UP-BODY-2', erased: false }]);
      expect((await verifyAuditChain(tx)).ok).toBe(true);
    });
    // A second erasure finds nothing left to empty and changes nothing already emptied.
    const again = await withTenant(app, TENANT, (tx) => eraseRecordHistory(tx, TENANT, {
      recordId: rec, actor: SYSTEM, keepCurrent: true, reason: 'deleted_for_good' }));
    expect(again.versions).toBe(0);
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, rec);
      await tx`UPDATE record_versions SET erased_at = now() WHERE record_id = ${rec} AND seq = 1`;
    })).rejects.toThrow(/only empties/);
  });

  it('audit_events stays append-only, even under an erasure', async () => {
    const rec = await twoVersions();
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, rec);
      await tx`UPDATE audit_events SET reason = 'x' WHERE record_id = ${rec}`;
    })).rejects.toThrow();
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, rec);
      await tx`DELETE FROM audit_events WHERE record_id = ${rec}`;
    })).rejects.toThrow();
  });

  it('leaves pending proposals and their items intact so content_hash stays valid', async () => {
    const rec = await twoVersions();
    const propId = '0190e000-0000-7000-8000-00000000aa01';
    const hash64 = 'a'.repeat(64);
    await withTenant(app, TENANT, async (tx) => {
      await tx`
        INSERT INTO proposals (id, tenant_id, state, origin, rationale, created_at, expires_at)
        VALUES (${propId}, ${TENANT}, 'pending', 'agent', 'Keep me intact', now(), now() + interval '1 day')`;
      await tx`
        INSERT INTO proposal_items (proposal_id, tenant_id, position, record_id, kind, fields, body, attachments, changes, content_hash)
        VALUES (${propId}, ${TENANT}, 0, ${rec}, 'mail', '{"title":"Pending"}'::jsonb, 'Pending body', '[]'::jsonb, '[]'::jsonb, ${hash64})`;
    });

    const counts = await withTenant(app, TENANT, (tx) => eraseRecordHistory(tx, TENANT, {
      recordId: rec, actor: SYSTEM, keepCurrent: true, reason: 'deleted_for_good' }));
    expect(counts.proposals).toBe(0);
    expect(counts.proposalItems).toBe(0);

    await withTenant(app, TENANT, async (tx) => {
      const [p] = await tx<{ rationale: string; erased_at: Date | null }[]>`
        SELECT rationale, erased_at FROM proposals WHERE id = ${propId}`;
      expect(p!.rationale).toBe('Keep me intact');
      expect(p!.erased_at).toBeNull();
    });
  });
});
