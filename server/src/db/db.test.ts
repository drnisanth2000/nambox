import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { verifyAuditChain, appendAuditEvent } from './audit.js';
import { canonicalize, sha256Canonical, uuidv7 } from './canonical.js';
import { changeRecord, contentHash, createRecord, RecordConflict, type VersionContent } from './records.js';
import { ALL_TABLES } from './schema.js';
import { clearObjectIds, startPurgeRun } from './telemetry.js';
import { createTenant, withTenant } from './tenant.js';
import { startTestDatabase, type TestDatabase } from './testDatabase.js';

// Made-up tenants and content only: no real data ever enters these tests.
const TENANT_A = '0190a000-0000-7000-8000-00000000000a';
const TENANT_B = '0190b000-0000-7000-8000-00000000000b';
const OWNER = { id: '0190c000-0000-7000-8000-0000000000c1', kind: 'owner' as const };

const note = (body: string, trashed = false): VersionContent => ({
  fields: { title: 'Sample note' },
  body,
  attachments: [],
  trashed,
});

let db: TestDatabase;
let app: Sql;
let migrate: Sql;
let purge: Sql;
let recordA: { recordId: string; versionId: string; eventId: string };
let recordB: { recordId: string; versionId: string; eventId: string };

/** Expects the promise to fail with a database error, and returns its code. */
async function fails(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).name;
  }
  throw new Error('expected the database to refuse this, and it did not');
}

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
  migrate = db.as('nambox_migrate');
  purge = db.as('nambox_purge');
  await createTenant(migrate, TENANT_A, 'Tenant A (test)');
  await createTenant(migrate, TENANT_B, 'Tenant B (test)');
  recordA = await withTenant(app, TENANT_A, (tx) =>
    createRecord(tx, TENANT_A, {
      kind: 'note', content: note('Sample body A'), actor: OWNER, source: 'approval',
      action: 'proposal.approve',
    }),
  );
  recordB = await withTenant(app, TENANT_B, (tx) =>
    createRecord(tx, TENANT_B, {
      kind: 'note', content: note('Sample body B'), actor: OWNER, source: 'approval',
      action: 'proposal.approve',
    }),
  );
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('db: the migrated schema', () => {
  it('names every database column in the typed schema', async () => {
    const rows = await migrate<{ t: string; c: string }[]>`
      SELECT c.table_schema || '.' || c.table_name AS t, c.column_name AS c
        FROM information_schema.columns c
        JOIN information_schema.tables t USING (table_schema, table_name)
       WHERE c.table_schema IN ('public', 'telemetry') AND t.table_type = 'BASE TABLE'
         AND c.table_name <> '__drizzle_migrations'`;
    const typed = new Set<string>();
    for (const [qualified, table] of Object.entries(ALL_TABLES)) {
      for (const column of Object.values(getTableColumns(table))) typed.add(`${qualified}.${column.name}`);
    }
    expect(rows.length).toBeGreaterThan(40);
    for (const { t, c } of rows) expect(typed.has(`${t}.${c}`), `${t}.${c}`).toBe(true);
  });

  it('has every column the typed schema names', async () => {
    const rows = await migrate<{ t: string; c: string }[]>`
      SELECT table_schema || '.' || table_name AS t, column_name AS c
        FROM information_schema.columns
       WHERE table_schema IN ('public', 'telemetry')`;
    const inDb = new Set(rows.map((r) => `${r.t}.${r.c}`));
    for (const [qualified, table] of Object.entries(ALL_TABLES)) {
      expect(qualified.endsWith(getTableName(table))).toBe(true);
      for (const column of Object.values(getTableColumns(table))) {
        expect(inDb.has(`${qualified}.${column.name}`), `${qualified}.${column.name}`).toBe(true);
      }
    }
  });

  it('forces row-level security, with a policy, on every table', async () => {
    const tables = await migrate<{ name: string; rls: boolean; forced: boolean; policies: number }[]>`
      SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS rls,
             c.relforcerowsecurity AS forced,
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname IN ('public', 'telemetry')
         AND c.relname <> '__drizzle_migrations'`;
    expect(tables.length).toBeGreaterThanOrEqual(9);
    for (const t of tables) {
      expect(t.rls, t.name).toBe(true);
      expect(t.forced, t.name).toBe(true);
      expect(t.policies, t.name).toBeGreaterThan(0);
    }
  });

  it('gives every policy that allows a write a WITH CHECK', async () => {
    const policies = await migrate<{ name: string; cmd: string; has_check: boolean }[]>`
      SELECT c.relname || '.' || p.polname AS name, p.polcmd AS cmd,
             p.polwithcheck IS NOT NULL AS has_check
        FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid`;
    for (const p of policies) {
      if (p.cmd === 'r' || p.cmd === 'd') continue;
      expect(p.has_check, p.name).toBe(true);
    }
  });

  it('makes every view security_invoker, and has no materialized views', async () => {
    const views = await migrate<{ name: string; kind: string; invoker: boolean }[]>`
      SELECT c.relname AS name, c.relkind AS kind,
             coalesce('security_invoker=true' = ANY (c.reloptions), false) AS invoker
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm') AND n.nspname IN ('public', 'telemetry')`;
    expect(views.length).toBeGreaterThan(0);
    for (const v of views) {
      expect(v.kind, v.name).toBe('v');
      expect(v.invoker, v.name).toBe(true);
    }
  });

  it('runs the app as a role without RLS bypass that owns nothing', async () => {
    const [role] = await app<{ super: boolean; bypass: boolean; owned: number }[]>`
      SELECT rolsuper AS super, rolbypassrls AS bypass,
             (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS owned
        FROM pg_roles r WHERE rolname = current_user`;
    expect(role).toEqual({ super: false, bypass: false, owned: 0 });
  });
});

describe('db: tenant isolation', () => {
  const tables = [
    'tenants', 'records', 'record_versions', 'audit_events', 'audit_heads',
    'telemetry.engine_events', 'telemetry.owner_decisions', 'telemetry.sop_events',
    'telemetry.monthly_aggregates', 'telemetry.monthly_touch_rate',
  ];

  it('tenant A reads nothing of tenant B, in any table', async () => {
    await withTenant(app, TENANT_A, async (tx) => {
      for (const table of tables) {
        const column = table === 'tenants' ? 'id' : 'tenant_id';
        const rows = await tx.unsafe(`SELECT ${column} AS t FROM ${table}`);
        for (const row of rows) expect(row.t, table).toBe(TENANT_A);
      }
      const [b] = await tx`SELECT id FROM records WHERE id = ${recordB.recordId}`;
      expect(b).toBeUndefined();
    });
  });

  it('reads nothing at all when no tenant is set', async () => {
    for (const table of tables) {
      const rows = await app.unsafe(`SELECT 1 FROM ${table}`);
      expect(rows.length, table).toBe(0);
    }
  });

  it('tenant A cannot write a row carrying tenant B', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, (tx) =>
        createRecord(tx, TENANT_B, {
          kind: 'note', content: note('Planted'), actor: OWNER, source: 'approval',
          action: 'proposal.approve',
        }),
      ),
    );
    expect(code).toBe('42501');
  });

  it('tenant A cannot change or move tenant B rows', async () => {
    await withTenant(app, TENANT_A, async (tx) => {
      const moved = await tx`UPDATE records SET deleted_at = now() WHERE id = ${recordB.recordId}`;
      expect(moved.count).toBe(0);
    });
    const code = await fails(
      withTenant(app, TENANT_A, (tx) =>
        tx`UPDATE audit_heads SET tenant_id = ${TENANT_B}, last_seq = last_seq + 1`,
      ),
    );
    expect(['42501', '23514', 'P0001']).toContain(code);
  });

  it('tenant A cannot point a child row at tenant B parent', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, (tx) =>
        changeRecord(tx, TENANT_A, {
          recordId: recordB.recordId, baseVersionId: recordB.versionId,
          content: note('Stitched'), actor: OWNER, source: 'approval', action: 'proposal.approve',
        }),
      ),
    );
    expect(['RecordConflict', '23503', '23514']).toContain(code);
    const stitched = await fails(
      withTenant(app, TENANT_A, (tx) => tx`
        INSERT INTO record_versions (id, record_id, tenant_id, seq, parent_version_id,
          content_hash, source, audit_event_id)
        VALUES (${uuidv7()}, ${recordB.recordId}, ${TENANT_A}, 2, ${recordB.versionId},
          ${'0'.repeat(64)}, 'approval', ${recordA.eventId})`),
    );
    expect(['23503', '23514']).toContain(stitched);
  });
});

describe('db: records change only through versions', () => {
  it('refuses a record change without a new version row', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, (tx) =>
        tx`UPDATE records SET deleted_at = now() WHERE id = ${recordA.recordId}`,
      ),
    );
    expect(code).toBe('23514');
  });

  it('refuses a pointer moved to a version that does not follow the current one', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, async (tx) => {
        const other = await createRecord(tx, TENANT_A, {
          kind: 'note', content: note('Other'), actor: OWNER, source: 'approval',
          action: 'proposal.approve',
        });
        await tx`UPDATE records SET current_version_id = ${other.versionId}
                  WHERE id = ${recordA.recordId}`;
      }),
    );
    expect(code).toBe('23514');
  });

  it('refuses a version written on the side, without moving the pointer', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, async (tx) => {
        const eventId = uuidv7();
        await tx`
          INSERT INTO record_versions (id, record_id, tenant_id, seq, parent_version_id,
            content_hash, source, audit_event_id)
          VALUES (${uuidv7()}, ${recordA.recordId}, ${TENANT_A}, 2, ${recordA.versionId},
            ${'1'.repeat(64)}, 'approval', ${eventId})`;
        await appendAuditEvent(tx, TENANT_A, {
          id: eventId, actorId: OWNER.id, actorKind: 'owner', action: 'proposal.approve',
          outcome: 'committed',
        });
      }),
    );
    expect(code).toBe('23514');
  });

  it('never updates or deletes a version or a record', async () => {
    for (const statement of [
      `UPDATE record_versions SET body = 'Edited in place'`,
      `DELETE FROM record_versions`,
      `DELETE FROM records`,
    ]) {
      const code = await fails(withTenant(app, TENANT_A, (tx) => tx.unsafe(statement)));
      expect(['42501', 'P0001'], statement).toContain(code);
    }
    // even the owning role is stopped by the triggers
    const code = await fails(
      withTenant(migrate, TENANT_A, (tx) => tx`DELETE FROM record_versions`),
    );
    expect(code).toBe('42501');
  });

  it('moves a record forward through a new version, with its hash', async () => {
    const next = await withTenant(app, TENANT_A, (tx) =>
      changeRecord(tx, TENANT_A, {
        recordId: recordA.recordId, baseVersionId: recordA.versionId,
        content: note('Second body'), actor: OWNER, source: 'approval', action: 'proposal.approve',
      }),
    );
    await withTenant(app, TENANT_A, async (tx) => {
      const [row] = await tx<{ current_version_id: string; content_hash: string; seq: number }[]>`
        SELECT r.current_version_id, v.content_hash, v.seq
          FROM records r JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${recordA.recordId}`;
      expect(row?.current_version_id).toBe(next.versionId);
      expect(row?.seq).toBe(2);
      expect(row?.content_hash).toBe(contentHash(recordA.recordId, 'note', note('Second body')));
    });
    recordA = { recordId: recordA.recordId, ...next };
  });

  it('turns a stale base into a conflict, not a fault', async () => {
    const error = await withTenant(app, TENANT_A, (tx) =>
      changeRecord(tx, TENANT_A, {
        recordId: recordA.recordId, baseVersionId: uuidv7(),
        content: note('Stale'), actor: OWNER, source: 'approval', action: 'proposal.approve',
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RecordConflict);
  });

  it('turns a base that is no longer current into a conflict, leaving no stray version', async () => {
    const made = await withTenant(app, TENANT_A, (tx) => createRecord(tx, TENANT_A, {
      kind: 'note', content: note('Sample first'), actor: OWNER, source: 'approval', action: 'proposal.approve',
    }));
    await withTenant(app, TENANT_A, (tx) => changeRecord(tx, TENANT_A, {
      recordId: made.recordId, baseVersionId: made.versionId, content: note('Sample second'),
      actor: OWNER, source: 'approval', action: 'proposal.approve',
    }));
    // the caller catches the conflict inside its own transaction, which then commits
    const caught = await withTenant(app, TENANT_A, async (tx) => {
      const error = await changeRecord(tx, TENANT_A, {
        recordId: made.recordId, baseVersionId: made.versionId, content: note('Sample stale'),
        actor: OWNER, source: 'approval', action: 'proposal.approve',
      }).catch((e: unknown) => e);
      return error;
    });
    expect(caught).toBeInstanceOf(RecordConflict);
    const [count] = await withTenant(app, TENANT_A, (tx) =>
      tx<{ n: number }[]>`SELECT count(*)::int AS n FROM record_versions WHERE record_id = ${made.recordId}`);
    expect(count?.n).toBe(2);
  });

  it('stores only the attachment keys the hash covers', async () => {
    const blob = 'a'.repeat(64);
    const content = { ...note('Sample with file'),
      attachments: [{ attachment_id: OWNER.id, blob_sha256: blob, extra: 'not hashed' } as never] };
    const made = await withTenant(app, TENANT_A, (tx) => createRecord(tx, TENANT_A, {
      kind: 'note', content, actor: OWNER, source: 'approval', action: 'proposal.approve',
    }));
    const [row] = await withTenant(app, TENANT_A, (tx) =>
      tx<{ attachments: unknown }[]>`SELECT attachments FROM record_versions WHERE id = ${made.versionId}`);
    expect(row?.attachments).toEqual([{ attachment_id: OWNER.id, blob_sha256: blob }]);
  });

  it('refuses a new record whose first version is trashed but deleted_at is empty', async () => {
    const code = await fails(withTenant(app, TENANT_A, async (tx) => {
      const recordId = uuidv7();
      const versionId = uuidv7();
      const eventId = uuidv7();
      const content = note('Sample trashed', true);
      const hash = contentHash(recordId, 'note', content);
      await tx`INSERT INTO record_versions (id, record_id, tenant_id, seq, parent_version_id, trashed, trashed_at,
        fields, body, attachments, content_hash, created_by, source, audit_event_id)
        VALUES (${versionId}, ${recordId}, ${TENANT_A}, 1, null, true, now(), '{}'::jsonb, 'x', '[]'::jsonb,
          ${hash}, ${OWNER.id}, 'approval', ${eventId})`;
      await tx`INSERT INTO records (id, tenant_id, kind, current_version_id, deleted_at)
        VALUES (${recordId}, ${TENANT_A}, 'note', ${versionId}, null)`;
      await appendAuditEvent(tx, TENANT_A, { id: eventId, actorId: OWNER.id, actorKind: 'owner',
        action: 'proposal.approve', outcome: 'committed', recordId, versionId, contentHash: hash });
    }));
    expect(code).toBe('23514');
  });

  it('hashes the stored record id, whatever spelling the request used', async () => {
    const made = await withTenant(app, TENANT_A, (tx) => createRecord(tx, TENANT_A, {
      kind: 'note', content: note('Sample case'), actor: OWNER, source: 'approval', action: 'proposal.approve' }));
    const changed = await withTenant(app, TENANT_A, (tx) => changeRecord(tx, TENANT_A, {
      recordId: made.recordId.toUpperCase(), baseVersionId: made.versionId, content: note('Sample case 2'),
      actor: OWNER, source: 'approval', action: 'proposal.approve' }));
    const [row] = await withTenant(app, TENANT_A, (tx) =>
      tx<{ content_hash: string }[]>`SELECT content_hash FROM record_versions WHERE id = ${changed.versionId}`);
    expect(row?.content_hash).toBe(contentHash(made.recordId, 'note', note('Sample case 2')));
  });

  it('refuses encrypted facets until they can be stored (A6)', async () => {
    await expect(withTenant(app, TENANT_A, (tx) => createRecord(tx, TENANT_A, {
      kind: 'note', content: { ...note('Sample'), phi: { finding: 'placeholder' } }, actor: OWNER,
      source: 'approval', action: 'proposal.approve' }))).rejects.toThrow(/cannot be stored yet/);
  });

  it('keeps deleted_at as a mirror of the trashed flag', async () => {
    const trashed = await withTenant(app, TENANT_A, (tx) =>
      changeRecord(tx, TENANT_A, {
        recordId: recordA.recordId, baseVersionId: recordA.versionId,
        content: note('Second body', true), actor: OWNER, source: 'approval',
        action: 'record.trash',
      }),
    );
    await withTenant(app, TENANT_A, async (tx) => {
      const [row] = await tx`SELECT deleted_at FROM records WHERE id = ${recordA.recordId}`;
      expect(row?.deleted_at).not.toBeNull();
    });
    recordA = { recordId: recordA.recordId, ...trashed };
  });
});

describe('db: the audit log', () => {
  it('gives every version row an audit event', async () => {
    for (const tenant of [TENANT_A, TENANT_B]) {
      await withTenant(app, tenant, async (tx) => {
        const orphans = await tx`
          SELECT v.id FROM record_versions v
            LEFT JOIN audit_events e ON e.id = v.audit_event_id
           WHERE e.id IS NULL`;
        expect(orphans.length).toBe(0);
      });
    }
  });

  it('refuses a version whose audit event never appears', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, async (tx) => {
        const recordId = uuidv7();
        const versionId = uuidv7();
        await tx`
          INSERT INTO record_versions (id, record_id, tenant_id, seq, content_hash, source,
            audit_event_id)
          VALUES (${versionId}, ${recordId}, ${TENANT_A}, 1, ${'2'.repeat(64)}, 'approval',
            ${uuidv7()})`;
        await tx`INSERT INTO records (id, tenant_id, kind, current_version_id)
                  VALUES (${recordId}, ${TENANT_A}, 'note', ${versionId})`;
      }),
    );
    expect(code).toBe('23503');
  });

  it('keeps a gapless, verifiable chain per tenant', async () => {
    for (const tenant of [TENANT_A, TENANT_B]) {
      const check = await withTenant(app, tenant, (tx) => verifyAuditChain(tx));
      expect(check.ok).toBe(true);
    }
  });

  it('refuses an event that does not continue the chain', async () => {
    const code = await fails(
      withTenant(app, TENANT_A, (tx) => tx`
        INSERT INTO audit_events (id, tenant_id, seq, actor_kind, action, outcome, prev_hash,
          event_hash)
        VALUES (${uuidv7()}, ${TENANT_A}, 999, 'system', 'proposal.expire', 'expired',
          ${'3'.repeat(64)}, ${'4'.repeat(64)})`),
    );
    expect(code).toBe('23514');
  });

  it('does not move the head when an insert is skipped', async () => {
    const before = await withTenant(app, TENANT_A, (tx) =>
      tx<{ last_seq: string }[]>`SELECT last_seq::text FROM audit_heads`);
    const [head] = await withTenant(app, TENANT_A, (tx) =>
      tx<{ last_seq: string; last_hash: string }[]>`SELECT last_seq::text, last_hash FROM audit_heads`);
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO audit_events (id, tenant_id, seq, actor_kind, action, outcome, prev_hash, event_hash)
      VALUES (${recordA.eventId}, ${TENANT_A}, ${BigInt(head!.last_seq) + 1n}, 'system', 'proposal.expire',
              'expired', ${head!.last_hash}, ${'5'.repeat(64)})
      ON CONFLICT DO NOTHING`);
    const after = await withTenant(app, TENANT_A, (tx) =>
      tx<{ last_seq: string }[]>`SELECT last_seq::text FROM audit_heads`);
    expect(after[0]?.last_seq).toBe(before[0]?.last_seq);
    expect((await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx))).ok).toBe(true);
  });

  it('refuses a direct head advance with no stored event', async () => {
    for (const role of [app, purge]) {
      const code = await fails(withTenant(role, TENANT_A, (tx) =>
        tx`UPDATE audit_heads SET last_seq = last_seq + 1, last_hash = ${'6'.repeat(64)}`));
      expect(code).toBe('23514');
    }
  });

  it('hashes ids as Postgres returns them, so an uppercase id still verifies', async () => {
    await withTenant(app, TENANT_A, (tx) => appendAuditEvent(tx, TENANT_A.toUpperCase(), {
      actorId: OWNER.id.toUpperCase(), actorKind: 'owner', action: 'proposal.approve', outcome: 'committed',
      recordId: recordA.recordId.toUpperCase(),
    }));
    expect((await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx))).ok).toBe(true);
  });

  it('hashes audit text as stored, without normalising it', async () => {
    await withTenant(app, TENANT_A, (tx) => appendAuditEvent(tx, TENANT_A, {
      actorId: null, actorKind: 'system', action: 'proposal.expire', outcome: 'expired',
      detail: { note: 'Cafe\u0301' },
    }));
    expect((await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx))).ok).toBe(true);
    // An independent JCS digest of the stored row, with no normalising, must match the stored hash.
    const [row] = await withTenant(app, TENANT_A, (tx) => tx<Record<string, unknown>[]>`
      SELECT id, tenant_id, seq::text AS seq, (extract(epoch FROM at) * 1000000)::bigint::text AS at,
             actor_id, actor_kind, on_behalf_of, action, outcome, proposal_id, record_id, version_id,
             content_hash, reason, detail, receipt, prev_hash, event_hash
        FROM audit_events ORDER BY audit_events.seq DESC LIMIT 1`);
    const { event_hash: stored, ...fields } = row!;
    const jcs = (v: unknown): string => v !== null && typeof v === 'object' && !Array.isArray(v)
      ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${jcs((v as Record<string, unknown>)[k])}`).join(',')}}`
      : Array.isArray(v) ? `[${v.map(jcs).join(',')}]` : JSON.stringify(v);
    expect(jcs(fields)).toContain('Cafe\u0301');
    expect(createHash('sha256').update(jcs(fields), 'utf8').digest('hex')).toBe(stored);
  });

  it('never updates or deletes an event, whatever the role', async () => {
    // The app role lacks the rights. The owning role meets the third layer:
    // no UPDATE or DELETE policy, so the statement matches no rows (§11.5).
    for (const statement of [`UPDATE audit_events SET reason = 'edited'`, `DELETE FROM audit_events`]) {
      expect(await fails(withTenant(app, TENANT_A, (tx) => tx.unsafe(statement)))).toBe('42501');
      const touched = await withTenant(migrate, TENANT_A, (tx) => tx.unsafe(statement));
      expect(touched.count, statement).toBe(0);
    }
    const check = await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx));
    expect(check.ok).toBe(true);
  });
});

describe('db: telemetry', () => {
  const event = (overrides: Record<string, unknown> = {}) => ({
    event_id: uuidv7(),
    tenant_id: TENANT_A,
    object_id: recordA.recordId,
    attempt_seq: 1,
    arrived_at: new Date(),
    channel: 'mail',
    box: 'inbox',
    engine: 'rule',
    outcome: 'resolved',
    shape_id: uuidv7(),
    novel_shape: false,
    arm: 'rules',
    seed_version: 1,
    ...overrides,
  });

  async function insertEvent(overrides: Record<string, unknown> = {}): Promise<string> {
    const row = event(overrides);
    await withTenant(app, TENANT_A, (tx) => tx`INSERT INTO telemetry.engine_events ${tx(row)}`);
    return row.event_id;
  }

  const monthsAgo = (n: number) => new Date(Date.now() - n * 31 * 24 * 3600 * 1000);

  it('allows the one update: object_id to null, 13 months on, with its own audit event', async () => {
    const id = await insertEvent({ arrived_at: monthsAgo(14) });
    const cleared = await withTenant(app, TENANT_A, (tx) => clearObjectIds(tx, TENANT_A, [id]));
    expect(cleared).toBe(1);
    const again = await fails(
      withTenant(app, TENANT_A, (tx) =>
        tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${id}`,
      ),
    );
    expect(again).toBe('42501');
    const actions = await withTenant(app, TENANT_A, (tx) =>
      tx`SELECT count(*)::int AS n FROM audit_events WHERE action = 'telemetry.clear_object_id'`);
    expect(actions[0]?.n).toBeGreaterThan(0);
  });

  it('refuses to clear object_id before 13 months, or without its audit event', async () => {
    const recent = await insertEvent();
    expect(await fails(withTenant(app, TENANT_A, (tx) => clearObjectIds(tx, TENANT_A, [recent])))).toBe('42501');
    const old = await insertEvent({ arrived_at: monthsAgo(14) });
    expect(await fails(withTenant(app, TENANT_A, (tx) =>
      tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${old}`))).toBe('42501');
  });

  it('refuses an aggregate that misses a row still being written', async () => {
    let inserted!: () => void;
    let release!: () => void;
    const rowWritten = new Promise<void>((r) => (inserted = r));
    const mayCommit = new Promise<void>((r) => (release = r));
    // A row for an old month, inserted but not yet committed...
    const writer = withTenant(app, TENANT_A, async (tx) => {
      await tx`INSERT INTO telemetry.engine_events ${tx(event({ arrived_at: new Date('2015-04-10T00:00:00Z') }))}`;
      inserted();
      await mayCommit;
    });
    await rowWritten;
    // ...while the retention run counts the month without it (zero rows), then writes the aggregate.
    const keeper = withTenant(purge, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.monthly_aggregates
        (tenant_id, month, arm, objects_arrived, needed_model, llm_calls, cost_micros)
      VALUES (${TENANT_A}, '2015-04-01', 'rules', 0, 0, 0, 0)`);
    setTimeout(release, 300);
    await writer;
    expect(await fails(keeper)).toBe('23514');
  });

  it('binds each clearing to its own event from the same transaction', async () => {
    const first = await insertEvent({ arrived_at: monthsAgo(14) });
    const second = await insertEvent({ arrived_at: monthsAgo(14) });
    // reusing one event for a second statement is refused, even with the setting put back
    expect(await fails(withTenant(app, TENANT_A, async (tx) => {
      await clearObjectIds(tx, TENANT_A, [first]);
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${second}`;
    }))).toBe('42501');
    expect(await fails(withTenant(app, TENANT_A, async (tx) => {
      await clearObjectIds(tx, TENANT_A, [first]);
      const [e] = await tx<{ id: string }[]>`SELECT id FROM audit_events
        WHERE action = 'telemetry.clear_object_id' ORDER BY seq DESC LIMIT 1`;
      await tx`SELECT set_config('nambox.clear_event', ${e!.id}, true)`;
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${second}`;
    }))).toBe('42501');
    // an event written by another transaction is refused
    const earlier = await withTenant(app, TENANT_A, async (tx) => {
      const [row] = await tx<{ id: string }[]>`SELECT id FROM audit_events
        WHERE action = 'telemetry.clear_object_id' ORDER BY seq DESC LIMIT 1`;
      return row!.id;
    });
    expect(await fails(withTenant(app, TENANT_A, async (tx) => {
      await tx`SELECT set_config('nambox.clear_event', ${earlier}, true)`;
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${second}`;
    }))).toBe('42501');
  });

  it('lets one clearing event cover exactly one statement over exactly its rows', async () => {
    const a = await insertEvent({ arrived_at: monthsAgo(14) });
    const b = await insertEvent({ arrived_at: monthsAgo(14) });
    const listing = async (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) => {
      const id = await appendAuditEvent(tx, TENANT_A, { actorId: null, actorKind: 'system',
        action: 'telemetry.clear_object_id', outcome: 'committed', reason: 'age_13_months',
        detail: { rows: 2, event_ids: [a, b] } });
      await tx`SELECT set_config('nambox.clear_event', ${id}, true)`;
      return id;
    };
    // the event lists two rows: clearing one, then the other with the setting put back, is refused
    expect(await fails(withTenant(app, TENANT_A, async (tx) => {
      const id = await listing(tx);
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${a}`;
      await tx`SELECT set_config('nambox.clear_event', ${id}, true)`;
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id = ${b}`;
    }))).toBe('42501');
    // one statement over both listed rows is allowed; a second statement under it is refused
    expect(await fails(withTenant(app, TENANT_A, async (tx) => {
      const id = await listing(tx);
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE event_id IN (${a}, ${b})`;
      await tx`SELECT set_config('nambox.clear_event', ${id}, true)`;
      await tx`UPDATE telemetry.engine_events SET object_id = NULL WHERE false`;
    }))).toBe('42501');
    const cleared = await withTenant(app, TENANT_A, (tx) => clearObjectIds(tx, TENANT_A, [a, b]));
    expect(cleared).toBe(2);
  });

  it('refuses an audit event whose time the writer chose', async () => {
    const [head] = await withTenant(app, TENANT_A, (tx) =>
      tx<{ last_seq: string; last_hash: string }[]>`SELECT last_seq::text, last_hash FROM audit_heads`);
    expect(await fails(withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO audit_events (id, tenant_id, seq, at, actor_kind, action, outcome, prev_hash, event_hash)
      VALUES (${uuidv7()}, ${TENANT_A}, ${BigInt(head!.last_seq) + 1n}, now() - interval '1 day', 'system',
              'telemetry.clear_object_id', 'committed', ${head!.last_hash}, ${'7'.repeat(64)})`))).toBe('23514');
  });

  it('refuses a late row into a month whose aggregates are already kept', async () => {
    await keepAggregates('2018-05-01');
    expect(await fails(insertEvent({ arrived_at: new Date('2018-05-20T00:00:00Z') }))).toBe('23514');
  });

  it('uses UTC month keys, whatever the purge session\'s time zone', async () => {
    const edge = await insertEvent({ arrived_at: new Date('2018-01-01T00:30:00Z') });
    await keepAggregates('2018-01-01');
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await tx`SET LOCAL TIME ZONE 'America/Los_Angeles'`;
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      return tx`DELETE FROM telemetry.engine_events WHERE event_id = ${edge}`;
    });
    expect(gone.count).toBe(1);
  });

  it('keeps the retention checks when a phi run came first in the same transaction', async () => {
    const recent = await insertEvent();
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'phi_migration', migration: 'test_phi_facet_raised', rows: 0 });
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${recent}`;
    }))).toBe('42501');
  });

  it('refuses a phi migration without a name', async () => {
    await expect(withTenant(purge, TENANT_A, (tx) =>
      startPurgeRun(tx, TENANT_A, { kind: 'phi_migration', migration: ' ', rows: 0 }))).rejects.toThrow(/needs its name/);
  });

  it('refuses an update to any other telemetry column, even by the owning role', async () => {
    const id = await insertEvent();
    const columns = await migrate<{ column_name: string; data_type: string }[]>`
      SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'telemetry' AND table_name = 'engine_events'
         AND column_name <> 'object_id'`;
    expect(columns.length).toBeGreaterThan(10);
    for (const { column_name } of columns) {
      for (const role of [app, migrate]) {
        const code = await fails(
          withTenant(role, TENANT_A, (tx) =>
            tx.unsafe(`UPDATE telemetry.engine_events SET ${column_name} = ${column_name}
                        WHERE event_id = $1`, [id]),
          ),
        );
        expect(code, column_name).toBe('42501');
      }
    }
    // A populated row in each, so a missing refusal shows as a change, not as zero rows.
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.owner_decisions (decision_id, tenant_id, event_id, action, matched_proposal, decided_at)
      VALUES (${uuidv7()}, ${TENANT_A}, ${id}, 'approved', false, now())`);
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.sop_events (sop_event_id, tenant_id, sop_id, kind, at)
      VALUES (${uuidv7()}, ${TENANT_A}, ${uuidv7()}, 'created', now())`);
    await keepAggregates('2017-01-01');
    for (const statement of [
      `UPDATE telemetry.owner_decisions SET matched_proposal = true`,
      `UPDATE telemetry.sop_events SET kind = 'paused'`,
      `UPDATE telemetry.monthly_aggregates SET llm_calls = 0`,
    ]) {
      const code = await fails(withTenant(migrate, TENANT_A, (tx) => tx.unsafe(statement)));
      expect(code, statement).toBe('42501');
    }
  });

  it('refuses a phi row', async () => {
    const code = await fails(insertEvent({ phi: true }));
    expect(code).toBe('23514');
  });

  // Counts taken from the rows themselves, as the retention run does.
  const keepAggregates = (month: string, arm = 'rules') =>
    withTenant(purge, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.monthly_aggregates
        (tenant_id, month, arm, objects_arrived, needed_model, touch_rate, llm_calls, cost_micros)
      SELECT ${TENANT_A}, ${month}::date, ${arm},
             coalesce(v.objects_arrived, 0), coalesce(v.needed_model, 0), v.touch_rate,
             coalesce(v.llm_calls, 0), coalesce(v.cost_micros, 0)
        FROM (SELECT 1) one
        LEFT JOIN telemetry.monthly_touch_rate v
          ON v.tenant_id = ${TENANT_A} AND v.month = ${month}::date AND v.arm = ${arm}
      ON CONFLICT DO NOTHING`);

  it('deletes only through the purge role, and only past 24 months', async () => {
    const recent = await insertEvent();
    const old = await insertEvent({ arrived_at: new Date('2020-01-15T00:00:00Z') });
    await keepAggregates('2020-01-01');
    expect(await fails(withTenant(app, TENANT_A, (tx) =>
      tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`))).toBe('42501');
    expect(await fails(withTenant(migrate, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    }))).toBe('42501');
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${recent}`;
    }))).toBe('42501');
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      return tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    });
    expect(gone.count).toBe(1);
  });

  it('refuses a purge delete without its run audit event', async () => {
    const old = await insertEvent({ arrived_at: new Date('2016-07-20T00:00:00Z') });
    expect(await fails(withTenant(purge, TENANT_A, (tx) =>
      tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`))).toBe('42501');
  });

  it('refuses a purge that names an earlier run\'s audit event', async () => {
    const old = await insertEvent({ arrived_at: new Date('2020-02-10T00:00:00Z') });
    await keepAggregates('2020-02-01');
    const earlier = await withTenant(purge, TENANT_A, (tx) =>
      startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 0 }));
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await tx`SELECT set_config('nambox.purge_event', ${earlier}, true)`;
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    }))).toBe('42501');
  });

  it('needs the kept aggregates for the row\'s own arm', async () => {
    const old = await insertEvent({ arrived_at: new Date('2020-03-10T00:00:00Z'), arm: 'ai' });
    await keepAggregates('2020-03-01'); // the rules arm only
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    }))).toBe('42501');
    await withTenant(purge, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.monthly_aggregates
        (tenant_id, month, arm, objects_arrived, needed_model, llm_calls, cost_micros)
      VALUES (${TENANT_A}, '2020-03-01', 'ai', 1, 0, 0, 0)`);
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      return tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    });
    expect(gone.count).toBe(1);
  });

  it('lets only the retention run write the kept aggregates', async () => {
    expect(await fails(withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.monthly_aggregates
        (tenant_id, month, arm, objects_arrived, needed_model, llm_calls, cost_micros)
      VALUES (${TENANT_A}, '2020-04-01', 'rules', 1, 0, 0, 0)`))).toBe('42501');
  });

  it('refuses a retention delete before that month\'s aggregates are kept', async () => {
    const old = await insertEvent({ arrived_at: new Date('2019-06-10T00:00:00Z') });
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    }))).toBe('42501');
  });

  it('purges an old owner decision by its engine event\'s age, then the event', async () => {
    const old = await insertEvent({ arrived_at: new Date('2019-03-05T00:00:00Z') });
    await keepAggregates('2019-03-01');
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.owner_decisions (decision_id, tenant_id, event_id, action,
        matched_proposal, decided_at)
      VALUES (${uuidv7()}, ${TENANT_A}, ${old}, 'approved', true, now())`);
    const removed = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 2 });
      const d = await tx`DELETE FROM telemetry.owner_decisions WHERE event_id = ${old}`;
      const e = await tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
      return d.count + e.count;
    });
    expect(removed).toBe(2);
  });

  it('keeps sop_events through retention; only a named phi migration removes them', async () => {
    const sopEvent = uuidv7();
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.sop_events (sop_event_id, tenant_id, sop_id, kind, at)
      VALUES (${sopEvent}, ${TENANT_A}, ${uuidv7()}, 'created', '2019-01-01')`);
    expect(await fails(withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      await tx`DELETE FROM telemetry.sop_events WHERE sop_event_id = ${sopEvent}`;
    }))).toBe('42501');
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'phi_migration', migration: 'test_phi_facet_raised', rows: 1 });
      return tx`DELETE FROM telemetry.sop_events WHERE sop_event_id = ${sopEvent}`;
    });
    expect(gone.count).toBe(1);
  });

  it('purges an old engine event that a kept SOP event still names', async () => {
    const old = await insertEvent({ arrived_at: new Date('2019-02-02T00:00:00Z') });
    await keepAggregates('2019-02-01');
    const sopEvent = uuidv7();
    await withTenant(app, TENANT_A, (tx) => tx`
      INSERT INTO telemetry.sop_events (sop_event_id, tenant_id, sop_id, kind, event_id, at)
      VALUES (${sopEvent}, ${TENANT_A}, ${uuidv7()}, 'created', ${old}, '2019-02-02')`);
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'retention', rows: 1 });
      return tx`DELETE FROM telemetry.engine_events WHERE event_id = ${old}`;
    });
    expect(gone.count).toBe(1);
    const kept = await withTenant(app, TENANT_A, (tx) =>
      tx`SELECT event_id FROM telemetry.sop_events WHERE sop_event_id = ${sopEvent}`);
    expect(kept[0]?.event_id).toBe(old);
  });

  it('lets a named phi migration purge recent rows, through the purge role only', async () => {
    const recent = await insertEvent();
    const gone = await withTenant(purge, TENANT_A, async (tx) => {
      await startPurgeRun(tx, TENANT_A, { kind: 'phi_migration', migration: 'test_phi_facet_raised', rows: 1 });
      return tx`DELETE FROM telemetry.engine_events WHERE event_id = ${recent}`;
    });
    expect(gone.count).toBe(1);
  });

  it('reports a head that does not name the last stored event', async () => {
    const check = await withTenant(migrate, TENANT_A, async (tx) => {
      await tx`ALTER TABLE audit_heads DISABLE TRIGGER audit_heads_forward`;
      await tx`UPDATE audit_heads SET last_seq = last_seq - 1`;
      const result = await verifyAuditChain(tx);
      throw Object.assign(new Error('roll back'), { result });
    }).catch((e: { result?: unknown }) => e.result);
    expect(check).toMatchObject({ ok: false, problem: 'head' });
    expect((await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx))).ok).toBe(true);
  });

  it('gives one month one lock key, whatever the session\'s date style', async () => {
    const keys = [];
    for (const style of ['ISO, YMD', 'SQL, DMY', 'German', 'Postgres, MDY']) {
      keys.push(await withTenant(app, TENANT_A, async (tx) => {
        await tx.unsafe(`SET LOCAL DateStyle = '${style}'`);
        const [row] = await tx<{ k: string }[]>`
          SELECT telemetry.month_lock(${TENANT_A}, '2019-03-01'::date, 'rules')::text AS k`;
        return row!.k;
      }));
    }
    expect(new Set(keys).size).toBe(1);
  });

  it('refuses telemetry rows and aggregates outside read committed', async () => {
    for (const level of ['repeatable read', 'serializable']) {
      const writeRow = app.begin(`isolation level ${level}`, async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${TENANT_A}, true)`;
        await tx`INSERT INTO telemetry.engine_events ${tx(event())}`;
      });
      expect(await fails(writeRow), level).toBe('25000');
      const keep = purge.begin(`isolation level ${level}`, async (tx) => {
        await tx`SELECT set_config('app.tenant_id', ${TENANT_A}, true)`;
        await tx`INSERT INTO telemetry.monthly_aggregates
          (tenant_id, month, arm, objects_arrived, needed_model, llm_calls, cost_micros)
          VALUES (${TENANT_A}, '2014-02-01', 'rules', 0, 0, 0, 0)`;
      });
      expect(await fails(keep), level).toBe('25000');
    }
  });

  it('leaves the audit chain whole after purge runs', async () => {
    const check = await withTenant(app, TENANT_A, (tx) => verifyAuditChain(tx));
    expect(check.ok).toBe(true);
  });

  it('never purges the kept monthly aggregates', async () => {
    await keepAggregates('2020-01-01');
    const code = await fails(withTenant(purge, TENANT_A, (tx) =>
      tx`DELETE FROM telemetry.monthly_aggregates`));
    expect(code).toBe('42501');
  });
});

describe('db: canonical form', () => {
  it('sorts keys and normalises text, so equal content hashes equally', () => {
    expect(canonicalize({ b: 1, a: 'é' })).toBe(canonicalize({ a: 'é', b: 1 }));
    expect(canonicalize({ b: [1, { d: null, c: true }], a: '' })).toBe(
      '{"a":"","b":[1,{"c":true,"d":null}]}',
    );
  });

  it('refuses two keys that become the same text after normalising', () => {
    expect(() => canonicalize({ 'e\u0301': 1, '\u00e9': 2 })).toThrow(/same text/);
    expect(() => sha256Canonical({ 'e\u0301': 1, '\u00e9': 2 }, { nfc: false })).not.toThrow();
  });

  it('makes time-ordered version 7 ids', () => {
    const id = uuidv7(Date.UTC(2026, 11, 15));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(uuidv7(Date.UTC(2026, 11, 16)) > id).toBe(true);
  });
});

describe('db: GB2 canonical views, knowledge graph RLS & Decision 155', () => {
  const V2_VIEWS = [
    'v_current_records',
    'v_outbox_ledger',
    'v_lifemap_open_loops',
    'v_lifemap_money',
    'v_lifemap_subscriptions',
    'v_lifemap_deals',
  ];

  it('enforces security_invoker=true on all public v_* views and creates zero materialized views', async () => {
    const rows = await migrate<{ name: string; kind: string; invoker: boolean }[]>`
      SELECT c.relname AS name, c.relkind AS kind,
             coalesce('security_invoker=true' = ANY (c.reloptions), false) AS invoker
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'telemetry') AND c.relkind IN ('v', 'm')`;
    const names = new Set(rows.map((r) => r.name));
    for (const v of V2_VIEWS) {
      expect(names.has(v), v).toBe(true);
    }
    for (const r of rows) {
      expect(r.kind, r.name).toBe('v');
      expect(r.invoker, r.name).toBe(true);
    }
  });

  it('isolates record_relations and all v_* views per tenant and blocks cross-tenant graph edges', async () => {
    const a2 = await withTenant(app, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            subject: 'Invoice from VendorOne',
            record_kind: 'invoice',
            workspaces: ['finance'],
            tags: ['money', 'subscription', 'deal'],
            waiting_on: 'VendorOne',
            due_at: '2026-12-30T10:00:00Z',
            occurred_at: '2026-12-19T10:00:00Z',
          },
          body: 'Synthetic invoice body',
          attachments: [],
          trashed: false,
        },
        actor: OWNER,
        source: 'import',
        action: 'mail.import',
      }),
    );

    await withTenant(app, TENANT_A, async (tx) => {
      const eventId = uuidv7();
      const relId = uuidv7();
      await appendAuditEvent(tx, TENANT_A, {
        id: eventId, actorId: OWNER.id, actorKind: 'owner',
        action: 'record.relation_add', outcome: 'committed', recordId: a2.recordId,
      });
      await tx`
        INSERT INTO record_relations (id, tenant_id, from_record_id, to_record_id, relation_type, created_by, audit_event_id)
        VALUES (${relId}, ${TENANT_A}, ${recordA.recordId}, ${a2.recordId}, 'references', ${OWNER.id}, ${eventId})`;
    });

    // Tenant A sees its own rows in every view.
    await withTenant(app, TENANT_A, async (tx) => {
      const rels = await tx<{ tenant_id: string }[]>`SELECT tenant_id FROM record_relations`;
      expect(rels.length).toBeGreaterThanOrEqual(1);
      for (const r of rels) expect(r.tenant_id).toBe(TENANT_A);
      for (const v of ['v_current_records', 'v_lifemap_open_loops', 'v_lifemap_money', 'v_lifemap_subscriptions', 'v_lifemap_deals']) {
        const rows = await tx.unsafe(`SELECT tenant_id FROM ${v}`);
        expect(rows.length, v).toBeGreaterThanOrEqual(1);
        for (const row of rows) expect(row.tenant_id, v).toBe(TENANT_A);
      }
    });

    // Tenant B sees ZERO rows from Tenant A in record_relations and every v_* view.
    await withTenant(app, TENANT_B, async (tx) => {
      const rels = await tx`SELECT 1 FROM record_relations`;
      expect(rels.length).toBe(0);
      for (const v of V2_VIEWS) {
        const rows = await tx.unsafe(`SELECT id, tenant_id FROM ${v}`);
        for (const row of rows) expect(row.tenant_id, v).toBe(TENANT_B);
      }
    });

    // Tenant A cannot create a relation pointing at Tenant B's record (composite FK).
    const code = await fails(
      withTenant(app, TENANT_A, async (tx) => {
        const eventId = uuidv7();
        await appendAuditEvent(tx, TENANT_A, {
          id: eventId, actorId: OWNER.id, actorKind: 'owner',
          action: 'record.relation_add', outcome: 'committed', recordId: recordA.recordId,
        });
        await tx`
          INSERT INTO record_relations (id, tenant_id, from_record_id, to_record_id, relation_type, created_by, audit_event_id)
          VALUES (${uuidv7()}, ${TENANT_A}, ${recordA.recordId}, ${recordB.recordId}, 'related_to', ${OWNER.id}, ${eventId})`;
      }),
    );
    expect(['23503', '42501']).toContain(code);
  });

  it('keeps phi and vault records unindexed per Decision 155 and excluded from lifemap views', async () => {
    const phiRec = await withTenant(app, TENANT_A, (tx) =>
      createRecord(tx, TENANT_A, {
        kind: 'mail',
        content: {
          fields: {
            sensitivity: 'phi',
            record_kind: 'invoice',
            workspaces: ['clinic', 'finance'],
            tags: ['money', 'deal', 'subscription'],
            people: ['Dr. Meera Nair'],
            department: 'Cardiology',
            waiting_on: 'Apex Diagnostics',
            due_at: '2026-12-25T10:00:00Z',
            occurred_at: '2026-12-19T10:00:00Z',
          },
          body: 'Synthetic redacted placeholder',
          attachments: [],
          trashed: false,
        },
        actor: OWNER,
        source: 'import',
        action: 'mail.import',
      }),
    );

    await withTenant(app, TENANT_A, async (tx) => {
      const [row] = await tx<{
        sensitivity: string; workspaces: string[]; tags: string[]; people: string[];
        department: string | null; waiting_on: string | null; due_at: Date | null; occurred_at: Date | null;
      }[]>`
        SELECT sensitivity, workspaces, tags, people, department, waiting_on, due_at, occurred_at
          FROM record_versions WHERE id = ${phiRec.versionId}`;
      expect(row).toEqual({
        sensitivity: 'phi',
        workspaces: [],
        tags: [],
        people: [],
        department: null,
        waiting_on: null,
        due_at: null,
        occurred_at: null,
      });

      for (const v of ['v_lifemap_open_loops', 'v_lifemap_money', 'v_lifemap_subscriptions', 'v_lifemap_deals']) {
        const hit = await tx.unsafe(`SELECT 1 FROM ${v} WHERE id = $1`, [phiRec.recordId]);
        expect(hit.length, v).toBe(0);
      }
    });
  });

  it('projects legacy fields.workspace_tags on pre-0009 rows without exposing phi/vault', async () => {
    const legacyId = uuidv7();
    const legacyVerId = uuidv7();
    const legacyEventId = uuidv7();
    const legacyPhiId = uuidv7();
    const legacyPhiVerId = uuidv7();
    const legacyPhiEventId = uuidv7();
    const hash = 'b'.repeat(64);

    await withTenant(app, TENANT_A, async (tx) => {
      // Simulate pre-0009 rows where V2 metadata columns remained at their defaults.
      await tx`
        INSERT INTO record_versions (id, record_id, tenant_id, seq, fields, body, attachments, content_hash, source, audit_event_id)
        VALUES (${legacyVerId}, ${legacyId}, ${TENANT_A}, 1,
                ${JSON.stringify({ subject: 'Pre-0009 Company Mail', workspace_tags: ['Company', 'Company'] })}::text::jsonb,
                'Legacy body', '[]'::jsonb, ${hash}, 'import', ${legacyEventId})`;
      await tx`
        INSERT INTO records (id, tenant_id, kind, current_version_id)
        VALUES (${legacyId}, ${TENANT_A}, 'mail', ${legacyVerId})`;
      await appendAuditEvent(tx, TENANT_A, {
        id: legacyEventId, actorId: OWNER.id, actorKind: 'owner',
        action: 'mail.import', outcome: 'committed', recordId: legacyId, versionId: legacyVerId, contentHash: hash,
      });

      await tx`
        INSERT INTO record_versions (id, record_id, tenant_id, seq, fields, body, attachments, content_hash, source, audit_event_id)
        VALUES (${legacyPhiVerId}, ${legacyPhiId}, ${TENANT_A}, 1,
                ${JSON.stringify({ sensitivity: 'PHI', workspace_tags: ['Company'] })}::text::jsonb,
                'Legacy redacted', '[]'::jsonb, ${hash}, 'import', ${legacyPhiEventId})`;
      await tx`
        INSERT INTO records (id, tenant_id, kind, current_version_id)
        VALUES (${legacyPhiId}, ${TENANT_A}, 'mail', ${legacyPhiVerId})`;
      await appendAuditEvent(tx, TENANT_A, {
        id: legacyPhiEventId, actorId: OWNER.id, actorKind: 'owner',
        action: 'mail.import', outcome: 'committed', recordId: legacyPhiId, versionId: legacyPhiVerId, contentHash: hash,
      });
    });

    await withTenant(app, TENANT_A, async (tx) => {
      const rows = await tx<{ id: string; workspaces: string[]; sensitivity: string }[]>`
        SELECT id, workspaces, sensitivity
          FROM v_current_records
         WHERE id IN (${legacyId}::uuid, ${legacyPhiId}::uuid)`;
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(legacyId)).toEqual({ id: legacyId, workspaces: ['Company'], sensitivity: 'normal' });
      expect(byId.get(legacyPhiId)).toEqual({ id: legacyPhiId, workspaces: [], sensitivity: 'phi' });

      const wsMatches = await tx<{ id: string }[]>`
        SELECT id FROM v_current_records
         WHERE sensitivity NOT IN ('phi', 'vault') AND 'Company' = ANY(workspaces)`;
      expect(wsMatches.map((r) => r.id)).toContain(legacyId);
      expect(wsMatches.map((r) => r.id)).not.toContain(legacyPhiId);
    });
  });

  it('suppresses held, padded, invisible-char, fullwidth, and unknown sensitivity values (Decision 155)', async () => {
    const { extractCanonicalMetadata } = await import('./records.js');
    for (const fields of [
      { held: 'patient', workspace_tags: ['clinic'], tags: ['money'] },
      { sensitivity: '\u200bphi', workspaces: ['clinic'] },
      { sensitivity: 'ｐｈｉ', workspaces: ['clinic'] },
      { sensitivity: 'unknown_tier', workspaces: ['clinic'] },
    ] as Array<Record<string, import('./canonical.js').Json>>) {
      const meta = extractCanonicalMetadata({ fields, body: '', attachments: [], trashed: false });
      expect(meta.sensitivity).toBe('phi');
      expect(meta.workspaces).toEqual([]);
      expect(meta.tags).toEqual([]);
    }

    const paddedPhiId = uuidv7();
    const paddedPhiVerId = uuidv7();
    const paddedPhiEv = uuidv7();
    const heldId = uuidv7();
    const heldVerId = uuidv7();
    const heldEv = uuidv7();
    const wsBlankId = uuidv7();
    const wsBlankVerId = uuidv7();
    const wsBlankEv = uuidv7();
    const hash = 'c'.repeat(64);

    await withTenant(app, TENANT_A, async (tx) => {
      for (const [rid, vid, ev, fields] of [
        [paddedPhiId, paddedPhiVerId, paddedPhiEv, { sensitivity: ' PHI ', workspace_tags: ['Company'] }],
        [heldId, heldVerId, heldEv, { held: 'unsure', workspace_tags: ['Company'] }],
        [wsBlankId, wsBlankVerId, wsBlankEv, { workspaces: ['   '], workspace_tags: ['Company'] }],
      ] as const) {
        await tx`
          INSERT INTO record_versions (id, record_id, tenant_id, seq, fields, body, attachments, content_hash, source, audit_event_id)
          VALUES (${vid}, ${rid}, ${TENANT_A}, 1, ${JSON.stringify(fields)}::text::jsonb, 'Synthetic', '[]'::jsonb, ${hash}, 'import', ${ev})`;
        await tx`
          INSERT INTO records (id, tenant_id, kind, current_version_id)
          VALUES (${rid}, ${TENANT_A}, 'mail', ${vid})`;
        await appendAuditEvent(tx, TENANT_A, {
          id: ev, actorId: OWNER.id, actorKind: 'owner',
          action: 'mail.import', outcome: 'committed', recordId: rid, versionId: vid, contentHash: hash,
        });
      }
    });

    await withTenant(app, TENANT_A, async (tx) => {
      const rows = await tx<{ id: string; workspaces: string[]; sensitivity: string }[]>`
        SELECT id, workspaces, sensitivity
          FROM v_current_records
         WHERE id IN (${paddedPhiId}::uuid, ${heldId}::uuid, ${wsBlankId}::uuid)`;
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(paddedPhiId)).toEqual({ id: paddedPhiId, workspaces: [], sensitivity: 'phi' });
      expect(byId.get(heldId)).toEqual({ id: heldId, workspaces: [], sensitivity: 'phi' });
      expect(byId.get(wsBlankId)).toEqual({ id: wsBlankId, workspaces: ['Company'], sensitivity: 'normal' });

      const idxRows = await migrate<{ indexname: string; indexdef: string }[]>`
        SELECT indexname, indexdef
          FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname IN (
             'idx_rv_tenant_occurred', 'idx_rv_tenant_due',
             'idx_rv_workspaces_gin', 'idx_rv_tags_gin', 'idx_rv_people_gin'
           )`;
      expect(idxRows).toHaveLength(5);
      for (const idx of idxRows) {
        expect(idx.indexdef, idx.indexname).toContain('fields_enc IS NULL');
        expect(idx.indexdef, idx.indexname).toContain("'held'");
      }
    });
  });
});
