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

  it('blanks all V2-34 metadata columns when erasing a record version', async () => {
    const r = await withTenant(app, TENANT, (tx) =>
      createRecord(tx, TENANT, {
        kind: 'mail',
        content: {
          fields: {
            subject: 'Synthetic billing notice',
            record_kind: 'invoice',
            source_channel: 'gmail',
            retention_mode: 'archived',
            media_types: ['application/pdf'],
            workspaces: ['finance'],
            department: 'Ops',
            people: ['Rakesh Verma'],
            tags: ['money'],
            participants: [{ role: 'from', email: 'vendor@example.test' }],
            waiting_on: 'VendorOne',
            due_at: '2026-12-30T10:00:00Z',
            completed_at: '2026-12-31T10:00:00Z',
            occurred_at: '2026-12-19T08:00:00Z',
            source_date: '2026-12-19',
            sensitivity: 'sensitive',
          },
          body: 'Synthetic body to erase',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    const counts = await withTenant(app, TENANT, (tx) => eraseRecordHistory(tx, TENANT, {
      recordId: r.recordId, actor: SYSTEM, keepCurrent: false, reason: 'deleted_for_good',
    }));
    expect(counts.versions).toBe(1);

    await withTenant(app, TENANT, async (tx) => {
      const [row] = await tx<{
        body: string;
        occurred_at: Date | null;
        source_date: string | null;
        record_kind: string | null;
        source_channel: string | null;
        retention_mode: string;
        media_types: string[];
        workspaces: string[];
        department: string | null;
        people: string[];
        tags: string[];
        participants: unknown[];
        waiting_on: string | null;
        due_at: Date | null;
        completed_at: Date | null;
        sensitivity: string;
        erased: boolean;
      }[]>`
        SELECT body, occurred_at, source_date, record_kind, source_channel, retention_mode,
               media_types, workspaces, department, people, tags, participants,
               waiting_on, due_at, completed_at, sensitivity, erased_at IS NOT NULL AS erased
          FROM record_versions WHERE id = ${r.versionId}`;
      expect(row).toEqual({
        body: '',
        occurred_at: null,
        source_date: null,
        record_kind: null,
        source_channel: null,
        retention_mode: 'normal',
        media_types: [],
        workspaces: [],
        department: null,
        people: [],
        tags: [],
        participants: [],
        waiting_on: null,
        due_at: null,
        completed_at: null,
        sensitivity: 'normal',
        erased: true,
      });
      expect((await verifyAuditChain(tx)).ok).toBe(true);
    });
  });

  it('supports legacy pre-0009 erasure UPDATEs while blanking all V2 columns and blocking rewrites', async () => {
    const r = await withTenant(app, TENANT, (tx) =>
      createRecord(tx, TENANT, {
        kind: 'mail',
        content: {
          fields: {
            subject: 'Legacy erase notice',
            record_kind: 'invoice',
            workspaces: ['finance'],
            department: 'Ops',
            tags: ['money'],
            waiting_on: 'VendorTwo',
            sensitivity: 'sensitive',
          },
          body: 'Legacy erase body',
          attachments: [],
          trashed: false,
        },
        actor: SYSTEM,
        source: 'import',
        action: 'mail.import',
      }),
    );

    // Non-blank rewrite of a V2 column during erasure must still be refused.
    await expect(withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, r.recordId);
      await tx`
        UPDATE record_versions
           SET fields = '{}'::jsonb, body = '', attachments = '[]'::jsonb, erased_at = now(),
               department = 'Tampered'
         WHERE id = ${r.versionId}`;
    })).rejects.toThrow(/only empties/);

    // Pre-0009 worker UPDATE touching only the original 6 columns succeeds and blanks all 15 V2 columns.
    await withTenant(app, TENANT, async (tx) => {
      await eraseEvent(tx, r.recordId);
      await tx`
        UPDATE record_versions
           SET fields = '{}'::jsonb, fields_enc = NULL, body = '', body_enc = NULL,
               attachments = '[]'::jsonb, erased_at = now()
         WHERE id = ${r.versionId}`;
    });

    await withTenant(app, TENANT, async (tx) => {
      const [row] = await tx<{
        body: string;
        occurred_at: Date | null;
        source_date: string | null;
        record_kind: string | null;
        source_channel: string | null;
        retention_mode: string;
        media_types: string[];
        workspaces: string[];
        department: string | null;
        people: string[];
        tags: string[];
        participants: unknown[];
        waiting_on: string | null;
        due_at: Date | null;
        completed_at: Date | null;
        sensitivity: string;
        erased: boolean;
      }[]>`
        SELECT body, occurred_at, source_date, record_kind, source_channel, retention_mode,
               media_types, workspaces, department, people, tags, participants,
               waiting_on, due_at, completed_at, sensitivity, erased_at IS NOT NULL AS erased
          FROM record_versions WHERE id = ${r.versionId}`;
      expect(row).toEqual({
        body: '',
        occurred_at: null,
        source_date: null,
        record_kind: null,
        source_channel: null,
        retention_mode: 'normal',
        media_types: [],
        workspaces: [],
        department: null,
        people: [],
        tags: [],
        participants: [],
        waiting_on: null,
        due_at: null,
        completed_at: null,
        sensitivity: 'normal',
        erased: true,
      });
    });
  });
});
