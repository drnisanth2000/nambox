// B2 acceptance: new mail arrives with IDLE off (polling) and on; a change made in the Gmail app
// becomes an `import` version with an audit event; NamBox's own label change coming back is an echo
// and makes no extra version.
import { EventEmitter, getEventListeners } from 'node:events';
import type { ImapFlow } from 'imapflow';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeRecord } from '../../db/records.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { wrapImapFlow } from '../in/client.js';
import { PretendMailbox, syntheticMail } from '../in/fixtures/pretendMailbox.js';
import { MailImporter, type Gate, type GmailState } from '../in/import.js';
import { LiveMail } from './live.js';
import { GmailSync, type OwnWrites } from './sync.js';

let db: TestDatabase;
let app: Sql;
let tenants = 0;

beforeAll(async () => {
  db = await startTestDatabase();
  app = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xb2000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Live mail tenant ${tenants}`);
  return id;
}

interface Row {
  title: string;
  state: GmailState;
  versions: number;
  sources: string[];
}

async function mails(tenantId: string): Promise<Row[]> {
  return withTenant(app, tenantId, (tx) => tx<Row[]>`
    SELECT v.fields->>'title' AS title, v.fields->'gmail_state' AS state,
           (SELECT count(*)::int FROM record_versions x WHERE x.record_id = r.id) AS versions,
           (SELECT array_agg(x.source ORDER BY x.seq) FROM record_versions x WHERE x.record_id = r.id) AS sources
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.kind = 'mail' ORDER BY v.fields->>'title'`);
}

async function syncEvents(tenantId: string): Promise<number> {
  const [row] = await withTenant(app, tenantId, (tx) => tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM audit_events WHERE action = 'mail.sync' AND outcome = 'committed'`);
  return row!.n;
}

function setup(tenantId: string, box: PretendMailbox, opts: { gate?: Gate; ownWrites?: OwnWrites } = {}) {
  const importer = new MailImporter({ sql: app, tenantId, client: box, gate: opts.gate ?? (() => 'ordinary') });
  const sync = new GmailSync({ sql: app, tenantId, client: box, ...(opts.ownWrites ? { ownWrites: opts.ownWrites } : {}) });
  return { importer, sync };
}

async function eventually(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('did not happen in time');
}

describe('live mail (B2)', () => {
  for (const idle of [false, true]) {
    it(`picks up a new mail with IDLE ${idle ? 'on' : 'off (polling)'}`, async () => {
      const tenant = await newTenant();
      const box = new PretendMailbox();
      box.idleWorks = idle;
      box.deliver('INBOX', syntheticMail(1));
      const { importer, sync } = setup(tenant, box);
      await importer.importUnread();
      // Polling looks every 100 ms; with IDLE the wait is a full minute, so only news can wake it.
      let rounds = 0;
      const live = new LiveMail({ client: box, importer, sync, idle, pollMs: idle ? 60_000 : 100,
        onRound: () => { rounds += 1; } });
      const stop = new AbortController();
      const running = live.run(stop.signal);
      try {
        // Deliver only once the first round is done and the reader is waiting or polling.
        await eventually(async () => rounds >= 1, 10_000);
        box.deliver('INBOX', syntheticMail(2));
        await eventually(async () => (await mails(tenant)).length === 2, 10_000);
      } finally {
        stop.abort();
        await running;
      }
    }, 20_000);
  }

  it('turns a read, a star and a label set in Gmail into an import version with an audit event', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(1));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();

    box.markRead('INBOX', uid);
    box.star('INBOX', uid);
    box.setLabels('INBOX', uid, ['Company']);
    expect(await sync.run()).toEqual({ changed: 1, echoes: 0, conflicts: 0 });

    const [row] = await mails(tenant);
    expect(row!.state).toEqual({ read: true, starred: true, labels: ['Company'], location: 'in_folder' });
    expect(row!.sources).toEqual(['import', 'import']);
    expect(await syncEvents(tenant)).toBe(1);
    // Nothing changed since: no new version.
    expect(await sync.run()).toEqual({ changed: 0, echoes: 0, conflicts: 0 });
    expect((await mails(tenant))[0]!.versions).toBe(2);
  });

  it('notices an archive, a delete to Trash and a delete forever', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const a = box.deliver('INBOX', syntheticMail(1));
    const b = box.deliver('INBOX', syntheticMail(2));
    const c = box.deliver('INBOX', syntheticMail(3));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();

    box.archive('INBOX', a);
    box.trash('INBOX', b);
    box.deleteForever('INBOX', c);
    expect(await sync.run()).toMatchObject({ changed: 3 });

    expect((await mails(tenant)).map((r) => r.state.location)).toEqual(['archived', 'trash', 'gone']);
    expect(await sync.run()).toMatchObject({ changed: 0 }); // asked once, not every round
  });

  it('notices a mail moved back into the inbox', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(1));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();
    const archived = box.archive('INBOX', uid);
    await sync.run();

    box.move('[Gmail]/All Mail', archived, 'INBOX');
    await sync.run();

    expect((await mails(tenant))[0]!.state.location).toBe('in_folder');
  });

  it("recognises NamBox's own label change as an echo and makes no extra version", async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const own = box.deliver('INBOX', syntheticMail(1));
    const other = box.deliver('INBOX', syntheticMail(2));
    // Fixture: NamBox itself is adding "College" to mail 1 (B6 makes the real write).
    const ownWrites: OwnWrites = {
      isOwnEcho: async (_key, state) => JSON.stringify(state.labels) === JSON.stringify(['College']) && ownKeys.has(_key),
    };
    const ownKeys = new Set<string>();
    const { importer, sync } = setup(tenant, box, { ownWrites });
    await importer.importUnread();
    const [first] = await withTenant(app, tenant, (tx) => tx<{ key: string }[]>`
      SELECT v.fields->'gmail'->>'message_key' AS key FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE (v.fields->'gmail'->>'uid')::int = ${own}`);
    ownKeys.add(first!.key);

    box.setLabels('INBOX', own, ['College']);
    box.setLabels('INBOX', other, ['College']); // the owner did this one in Gmail
    expect(await sync.run()).toEqual({ changed: 1, echoes: 1, conflicts: 0 });

    const rows = await mails(tenant);
    expect(rows.map((r) => r.versions)).toEqual([1, 2]);
  });

  it('keeps labels off held mail, and still notices it was read', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(1, { subject: 'Made-up clinic mail' }));
    const { importer, sync } = setup(tenant, box, { gate: () => 'patient' });
    await importer.importUnread();

    box.setLabels('INBOX', uid, ['Made-up patient label']);
    expect(await sync.run()).toMatchObject({ changed: 0 });
    box.markRead('INBOX', uid);
    expect(await sync.run()).toMatchObject({ changed: 1 });

    const dump = JSON.stringify(await mails(tenant));
    expect(dump).not.toContain('Made-up patient label');
    expect((await mails(tenant))[0]!.state).toEqual({ read: true, starred: false, location: 'in_folder' });
  });

  it('follows a mail after Gmail renumbers the folder and stores the new UID', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();

    box.renumber('INBOX');
    await sync.run(); // the new UID is stored, so later rounds can follow it
    box.markRead('INBOX', 5000);
    await sync.run();

    const [row] = await mails(tenant);
    expect(row!.state.read).toBe(true);
    expect(row!.versions).toBe(3);
  });

  it('preserves local trashed=true when Gmail state changes', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(1));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();

    // Trash the record locally in NamBox.
    await withTenant(app, tenant, async (tx) => {
      const [rec] = await tx<{ id: string; version_id: string; fields: Record<string, unknown>; body: string; attachments: unknown[] }[]>`
        SELECT r.id, v.id AS version_id, v.fields, v.body, v.attachments
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail'`;
      await changeRecord(tx, tenant, {
        recordId: rec!.id,
        baseVersionId: rec!.version_id,
        content: { fields: rec!.fields as never, body: rec!.body, attachments: rec!.attachments as never, trashed: true },
        actor: { id: '0190e000-0000-7000-8000-000000000001', kind: 'owner' },
        source: 'owner_edit',
        action: 'record.trash',
      });
    });

    box.markRead('INBOX', uid);
    expect(await sync.run()).toMatchObject({ changed: 1 });

    const [check] = await withTenant(app, tenant, (tx) => tx<{ trashed: boolean; deleted_at: Date | null }[]>`
      SELECT v.trashed, r.deleted_at
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail'`);
    expect(check!.trashed).toBe(true);
    expect(check!.deleted_at).not.toBeNull();
  });

  it('backfills missing gmail_id so subsequent UIDVALIDITY renumber keeps location in_folder', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1));
    const { importer, sync } = setup(tenant, box);
    await importer.importUnread();

    // Simulate a pre-B2 record with gmail_id: null.
    await withTenant(app, tenant, async (tx) => {
      const [rec] = await tx<{ id: string; version_id: string; fields: Record<string, unknown>; body: string; attachments: unknown[] }[]>`
        SELECT r.id, v.id AS version_id, v.fields, v.body, v.attachments
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
        WHERE r.kind = 'mail'`;
      const gmail = { ...(rec!.fields.gmail as Record<string, unknown>), gmail_id: null };
      await changeRecord(tx, tenant, {
        recordId: rec!.id,
        baseVersionId: rec!.version_id,
        content: { fields: { ...rec!.fields, gmail } as never, body: rec!.body, attachments: rec!.attachments as never, trashed: false },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.sync',
      });
    });

    // First sync backfills gmail_id; subsequent renumber still finds the mail in_folder.
    expect(await sync.run()).toMatchObject({ changed: 1 });
    box.renumber('INBOX');
    await sync.run();
    const [row] = await mails(tenant);
    expect(row!.state.location).toBe('in_folder');
  });

  it('validates pollMs, backs off when IDLE rejects, and cleans up abort listeners', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const { importer, sync } = setup(tenant, box);

    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => new LiveMail({ client: box, importer, sync, pollMs: bad })).toThrow(RangeError);
    }

    // Backoff when waitForNews rejects in IDLE mode.
    const failingIdleClient = Object.create(box) as PretendMailbox;
    failingIdleClient.waitForNews = async () => { throw new Error('IDLE failed'); };
    let rounds = 0;
    const stop1 = new AbortController();
    const live1 = new LiveMail({
      client: failingIdleClient,
      importer,
      sync,
      idle: true,
      pollMs: 80,
      onRound: () => { rounds += 1; },
    });
    const run1 = live1.run(stop1.signal);
    await new Promise((r) => setTimeout(r, 130));
    stop1.abort();
    await run1;
    expect(rounds).toBeLessThanOrEqual(3);

    // No abort listener leak across many poll cycles.
    const stop2 = new AbortController();
    let pollRounds = 0;
    const live2 = new LiveMail({
      client: box,
      importer,
      sync,
      idle: false,
      pollMs: 2,
      onRound: () => {
        pollRounds += 1;
        if (pollRounds >= 15) stop2.abort();
      },
    });
    await live2.run(stop2.signal);
    expect(getEventListeners(stop2.signal, 'abort').length).toBe(0);
  });

  it('wrapImapFlow resolves SPECIAL-USE [Gmail]/Bin in locate() and handles waitForNews abort & idle resolution', async () => {
    const lockedFolders: string[] = [];
    let released = 0;
    const fake = Object.assign(new EventEmitter(), {
      list: async () => [
        { path: '[Gmail]/Bin', specialUse: '\\Trash' },
        { path: '[Gmail]/All Mail', specialUse: '\\All' },
      ],
      getMailboxLock: async (folder: string) => {
        lockedFolders.push(folder);
        return { release: () => { released += 1; } };
      },
      search: async () => [42],
      idle: async () => undefined,
      logout: async () => undefined,
    });
    const client = wrapImapFlow(fake as unknown as ImapFlow);

    expect(await client.locate('gm-1')).toBe('trash');
    expect(lockedFolders).toEqual(['[Gmail]/Bin']);

    // waitForNews resolves immediately when idle() resolves without waiting for ms.
    const t0 = performance.now();
    expect(await client.waitForNews('INBOX', 10_000)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(500);

    // waitForNews releases lock and returns immediately if signal aborts during getMailboxLock.
    const ac = new AbortController();
    fake.getMailboxLock = async () => {
      ac.abort();
      return { release: () => { released += 1; } };
    };
    const releasedBefore = released;
    expect(await client.waitForNews('INBOX', 10_000, ac.signal)).toBe(false);
    expect(released).toBe(releasedBefore + 1);
  });
});
