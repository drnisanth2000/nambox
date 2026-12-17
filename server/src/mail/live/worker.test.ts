import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { PretendMailbox, syntheticMail } from '../in/fixtures/pretendMailbox.js';
import { MailSyncWorker } from './worker.js';

let db: TestDatabase;
let appSql: Sql;

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('MailSyncWorker (inbound unread import + live sync)', () => {
  it('imports existing unread mail on startup, syncs new arrivals, and reconnects after a drop', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000b2101';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Inbound Sync Tenant');

    const box = new PretendMailbox(() => new Date());
    box.deliver('INBOX', syntheticMail(1, { subject: 'Synthetic invoice 1' }));
    box.deliver('INBOX', syntheticMail(2, { subject: 'Synthetic newsletter 2' }));

    let connectCalls = 0;
    const errors: unknown[] = [];
    let rounds = 0;

    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });

    const worker = new MailSyncWorker({
      sql: appSql,
      tenantId,
      idle: false,
      pollMs: 20,
      retryDelayMs: 20,
      connectClient: async () => {
        connectCalls += 1;
        if (connectCalls === 1) {
          throw new Error('Transient initial connect failure');
        }
        return box;
      },
      onError: (err) => { errors.push(err); },
      onRound: (round) => {
        rounds += 1;
        if (rounds === 1) {
          // Deliver a new mail after initial unread import completes.
          box.deliver('INBOX', syntheticMail(3, { subject: 'Synthetic arrival 3' }));
        } else if (rounds >= 2 && !round.failed) {
          resolveDone();
        }
      },
    });

    worker.start();
    await Promise.race([
      done,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('MailSyncWorker timed out')), 5000)),
    ]);
    await worker.stop();

    expect(connectCalls).toBeGreaterThanOrEqual(2);
    expect(errors.length).toBeGreaterThanOrEqual(1);

    const subjects = await withTenant(appSql, tenantId, async (tx) => {
      const rows = await tx<{ title: string }[]>`
        SELECT v.fields ->> 'title' AS title
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = 'mail'
         ORDER BY v.fields ->> 'title'
      `;
      return rows.map((r) => r.title);
    });
    expect(subjects).toEqual([
      'Synthetic arrival 3',
      'Synthetic invoice 1',
      'Synthetic newsletter 2',
    ]);
  });

  it('reconnects cleanly when an active IMAP session fails mid-sync', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000b2102';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Reconnect Tenant');

    const box = new PretendMailbox(() => new Date());
    box.deliver('INBOX', syntheticMail(1, { subject: 'Before drop' }));

    let connectCalls = 0;
    let shouldFailSearch = false;
    let failedOnce = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });

    const worker = new MailSyncWorker({
      sql: appSql,
      tenantId,
      idle: false,
      pollMs: 20,
      retryDelayMs: 20,
      connectClient: async () => {
        connectCalls += 1;
        return {
          openReadOnly: async (folder) => {
            if (shouldFailSearch) {
              shouldFailSearch = false;
              throw new Error('Simulated socket drop');
            }
            return box.openReadOnly(folder);
          },
          locate: (ids) => box.locate(ids),
          waitForNews: (folder, ms, sig) => box.waitForNews(folder, ms, sig),
          logout: () => box.logout(),
        };
      },
      onRound: (round) => {
        if (!failedOnce && !round.failed && connectCalls === 1) {
          shouldFailSearch = true;
        } else if (round.failed) {
          failedOnce = true;
          box.deliver('INBOX', syntheticMail(2, { subject: 'After reconnect' }));
        } else if (failedOnce && connectCalls >= 2 && !round.failed && (round.imported?.imported ?? 0) > 0) {
          resolveDone();
        }
      },
    });

    worker.start();
    await Promise.race([
      done,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Reconnect test timed out')), 5000)),
    ]);
    await worker.stop();

    expect(connectCalls).toBeGreaterThanOrEqual(2);
    const titles = await withTenant(appSql, tenantId, async (tx) => {
      const rows = await tx<{ title: string }[]>`
        SELECT v.fields ->> 'title' AS title
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.kind = 'mail'
         ORDER BY v.fields ->> 'title'
      `;
      return rows.map((r) => r.title);
    });
    expect(titles).toEqual(['After reconnect', 'Before drop']);
  });

  it('passes From display name into defaultPatientGate so clinic senders are held', async () => {
    const { parseMail } = await import('../in/parse.js');
    const { defaultPatientGate } = await import('./worker.js');
    const raw = Buffer.from([
      'From: "Synthetic Diagnostics Lab Clinic" <noreply@example.test>',
      'To: owner@example.test',
      'Subject: File ready',
      'Message-ID: <lab-display-name-1@example.test>',
      '',
      'Please see attached document.',
    ].join('\r\n'));
    const parsed = await parseMail(raw);
    expect(parsed.fromName).toBe('Synthetic Diagnostics Lab Clinic');
    expect(defaultPatientGate(parsed)).not.toBe('ordinary');
  });

  it('unblocks stop() immediately when connectClient is stalled and logs out the late client', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000b2103';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Stalled Connect Tenant');

    let resolveConnect!: (c: PretendMailbox) => void;
    let resolveConnectStarted!: () => void;
    const connectStarted = new Promise<void>((r) => { resolveConnectStarted = r; });
    let loggedOut = false;
    const lateBox = new PretendMailbox(() => new Date());
    const origLogout = lateBox.logout.bind(lateBox);
    lateBox.logout = async () => {
      loggedOut = true;
      await origLogout();
    };

    const worker = new MailSyncWorker({
      sql: appSql,
      tenantId,
      connectClient: () => {
        resolveConnectStarted();
        return new Promise((r) => { resolveConnect = r; });
      },
    });

    worker.start();
    await connectStarted;
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(500);

    // Late connect resolves after stop(): orphaned client must still be logged out.
    resolveConnect(lateBox);
    await new Promise((r) => setTimeout(r, 20));
    expect(loggedOut).toBe(true);
  });

  it('syncNow() pulls latest unread and new mail on demand and invokes onImported', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000b2105';
    await createTenant(db.as('nambox_migrate'), tenantId, 'SyncNow Tenant');

    const box = new PretendMailbox(() => new Date());
    box.deliver('INBOX', syntheticMail(1, { subject: 'On-demand invoice' }));

    let onImportedCalls = 0;
    const worker = new MailSyncWorker({
      sql: appSql,
      tenantId,
      connectClient: async () => box,
      onImported: () => { onImportedCalls += 1; },
    });

    const res = await worker.syncNow();
    expect(res.imported).toBe(1);
    expect(res.failed).toBe(0);
    expect(onImportedCalls).toBe(1);

    // Second syncNow with no new mail returns 0 imported and does not re-trigger onImported.
    const res2 = await worker.syncNow();
    expect(res2.imported).toBe(0);
    expect(onImportedCalls).toBe(1);
  });

  it('reconnects promptly when waitForNews throws ImapConnectionClosedError during IDLE', async () => {
    const { ImapConnectionClosedError } = await import('../in/client.js');
    const tenantId = '0190e000-0000-7000-8000-0000000b2104';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Idle Drop Tenant');

    const box = new PretendMailbox(() => new Date());
    let connectCalls = 0;
    let resolveReconnected!: () => void;
    const reconnected = new Promise<void>((r) => { resolveReconnected = r; });

    const worker = new MailSyncWorker({
      sql: appSql,
      tenantId,
      idle: true,
      pollMs: 30_000, // Long poll interval: reconnect MUST NOT wait for this.
      retryDelayMs: 20,
      connectClient: async () => {
        connectCalls += 1;
        if (connectCalls >= 2) resolveReconnected();
        const attempt = connectCalls;
        return {
          openReadOnly: (f) => box.openReadOnly(f),
          locate: (id) => box.locate(id),
          waitForNews: async (f, ms, sig) => {
            if (attempt === 1) throw new ImapConnectionClosedError();
            return box.waitForNews(f, ms, sig);
          },
          logout: () => box.logout(),
        };
      },
    });

    const started = Date.now();
    worker.start();
    await Promise.race([
      reconnected,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('IDLE reconnect timed out')), 3000)),
    ]);
    await worker.stop();
    expect(connectCalls).toBeGreaterThanOrEqual(2);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
