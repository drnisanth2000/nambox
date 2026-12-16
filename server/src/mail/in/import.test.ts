// B1 acceptance: 400 synthetic unread mails import as 400 records and stay unread in the pretend
// mailbox; a second run, a move and a renumbering make no duplicates; attachment bytes are not stored;
// mail the gate does not call ordinary keeps no content.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import type { ImapFlow } from 'imapflow';
import { wrapImapFlow } from './client.js';
import { PretendMailbox, syntheticMail } from './fixtures/pretendMailbox.js';
import { MailImporter, type Gate } from './import.js';
import { parseMail } from './parse.js';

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

const ordinary: Gate = () => 'ordinary';

async function newTenant(): Promise<string> {
  tenants += 1;
  const id = `0190e000-0000-7000-8000-${(0xb1000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), id, `Mail test tenant ${tenants}`);
  return id;
}

interface Row {
  fields: Record<string, unknown>;
  body: string;
  source: string;
}

async function mailRecords(tenantId: string): Promise<Row[]> {
  return withTenant(app, tenantId, (tx) => tx<Row[]>`
    SELECT v.fields, v.body, v.source FROM records r JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.kind = 'mail' ORDER BY (v.fields->'gmail'->>'uid')::int`);
}

function importer(tenantId: string, box: PretendMailbox, gate: Gate = ordinary, folder = 'INBOX') {
  return new MailImporter({ sql: app, tenantId, client: box, gate, folder });
}

describe('mail import (B1)', () => {
  it('imports 400 unread mails as 400 records and leaves them unread', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    for (let n = 1; n <= 400; n++) box.deliver('INBOX', syntheticMail(n));
    for (let n = 401; n <= 410; n++) box.deliver('INBOX', syntheticMail(n), { seen: true }); // read already

    const report = await importer(tenant, box).importUnread();

    expect(report).toEqual({ imported: 400, alreadyHad: 0, held: 0, failed: 0 });
    const rows = await mailRecords(tenant);
    expect(rows).toHaveLength(400);
    expect(rows[0]).toMatchObject({
      source: 'import',
      body: 'Body of synthetic mail 1.',
      fields: { title: 'Synthetic mail 1', sender: 'sender1@vendor.example.test', to: ['owner@example.test'] },
    });
    expect(box.unreadCount('INBOX')).toBe(400);
    expect(box.opens.every((o) => o.readOnly)).toBe(true);
  }, 120_000);

  it('makes no duplicates when run twice', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    for (let n = 1; n <= 20; n++) box.deliver('INBOX', syntheticMail(n));
    await importer(tenant, box).importUnread();

    const again = await importer(tenant, box).importUnread();

    expect(again).toEqual({ imported: 0, alreadyHad: 20, held: 0, failed: 0 });
    expect(await mailRecords(tenant)).toHaveLength(20);
  });

  it('makes no duplicate when a mail moves to another folder', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', syntheticMail(1));
    box.deliver('INBOX', syntheticMail(2));
    await importer(tenant, box).importUnread();

    const newUid = box.move('INBOX', uid, 'Receipts');
    const report = await importer(tenant, box, ordinary, 'Receipts').importUnread();

    expect(report).toEqual({ imported: 0, alreadyHad: 1, held: 0, failed: 0 });
    const rows = await mailRecords(tenant);
    expect(rows).toHaveLength(2);
    const moved = rows.find((r) => r.fields.title === 'Synthetic mail 1');
    expect(moved?.fields.gmail).toMatchObject({ folder: 'Receipts', uid: newUid });
  });

  it('makes no duplicates after Gmail renumbers the folder, and still finds new mail', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox(() => new Date());
    for (let n = 1; n <= 5; n++) box.deliver('INBOX', syntheticMail(n));
    await importer(tenant, box).importUnread();

    box.renumber('INBOX');
    box.deliver('INBOX', syntheticMail(6));
    const report = await importer(tenant, box).importNew();

    expect(report).toEqual({ imported: 1, alreadyHad: 5, held: 0, failed: 0 });
    expect(await mailRecords(tenant)).toHaveLength(6);
  });

  it('imports only the mail that arrived since the last run', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    for (let n = 1; n <= 3; n++) box.deliver('INBOX', syntheticMail(n));
    await importer(tenant, box).importUnread();
    await importer(tenant, box).importNew();

    box.deliver('INBOX', syntheticMail(4), { seen: true }); // read on the phone: still new to NamBox
    box.deliver('INBOX', syntheticMail(5));
    const report = await importer(tenant, box).importNew();

    expect(report).toEqual({ imported: 2, alreadyHad: 0, held: 0, failed: 0 });
    expect((await mailRecords(tenant)).map((r) => r.fields.title)).toEqual(
      ['Synthetic mail 1', 'Synthetic mail 2', 'Synthetic mail 3', 'Synthetic mail 4', 'Synthetic mail 5']);
  });

  it('keeps attachment name, size and type, never the bytes', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    const bytes = Buffer.from('MADE-UP-ATTACHMENT-BYTES-'.repeat(40));
    box.deliver('INBOX', syntheticMail(1, { attachment: { name: 'statement.pdf', type: 'application/pdf', bytes } }));

    await importer(tenant, box).importUnread();

    const [row] = await mailRecords(tenant);
    expect(row!.fields.attachments).toEqual([{ name: 'statement.pdf', size: bytes.length, type: 'application/pdf' }]);
    const everything = await withTenant(app, tenant, (tx) => tx<{ dump: string }[]>`
      SELECT coalesce(string_agg(v::text, ' '), '') AS dump FROM record_versions v`);
    expect(everything[0]!.dump).not.toContain('MADE-UP-ATTACHMENT-BYTES');
    expect(everything[0]!.dump).not.toContain(bytes.toString('base64').slice(0, 40));
  });

  it('holds patient and unsure mail without its sender, subject or text', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1, { subject: 'Made-up clinic follow-up', body: 'MADE-UP-CLINICAL-TEXT' }));
    box.deliver('INBOX', syntheticMail(2, { subject: 'Not sure', body: 'MADE-UP-UNSURE-TEXT' }));
    box.deliver('INBOX', syntheticMail(3, { subject: 'Gate breaks', body: 'MADE-UP-GATE-ERROR-TEXT' }));
    box.deliver('INBOX', syntheticMail(4));
    const gate: Gate = (m) => {
      if (m.subject.startsWith('Made-up clinic')) return 'patient';
      if (m.subject === 'Not sure') return 'unsure';
      if (m.subject === 'Gate breaks') throw new Error('gate failed');
      return 'ordinary';
    };

    const report = await importer(tenant, box, gate).importUnread();

    expect(report).toEqual({ imported: 1, alreadyHad: 0, held: 3, failed: 0 });
    const rows = await mailRecords(tenant);
    expect(rows.map((r) => r.fields.held)).toEqual(['patient', 'unsure', 'unsure', undefined]);
    const dump = JSON.stringify(rows.slice(0, 3));
    for (const text of ['MADE-UP-CLINICAL-TEXT', 'MADE-UP-UNSURE-TEXT', 'MADE-UP-GATE-ERROR-TEXT', 'Made-up clinic',
      'sender1@', 'sender2@', 'sender3@']) {
      expect(dump).not.toContain(text);
    }
    // Held mail is still recognised, so a later run does not hold it twice.
    expect(await importer(tenant, box, gate).importUnread()).toMatchObject({ held: 0, alreadyHad: 4 });
  });

  it('counts a mail it cannot parse as failed and goes on', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1));
    box.deliver('INBOX', syntheticMail(2));
    const failing = new MailImporter({ sql: app, tenantId: tenant, client: box, gate: () => 'ordinary' });
    const original = (failing as unknown as { importOne: (...a: unknown[]) => Promise<string> }).importOne;
    let calls = 0;
    (failing as unknown as { importOne: (...a: unknown[]) => Promise<string> }).importOne = function (...a) {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('broken mail'));
      return original.apply(this, a);
    };

    expect(await failing.importUnread()).toEqual({ imported: 1, alreadyHad: 0, held: 0, failed: 1 });
  });

  it('does not skip an earlier read UID after importUnread, and retries failed UIDs', async () => {
    const tenant = await newTenant();
    const box = new PretendMailbox(() => new Date());
    box.deliver('INBOX', syntheticMail(1));
    await importer(tenant, box).importNew(); // checkpoint at 1

    box.deliver('INBOX', syntheticMail(2), { seen: true }); // read on phone
    box.deliver('INBOX', syntheticMail(3)); // unread
    await importer(tenant, box).importUnread(); // imports 3, must not advance checkpoint past 2

    const imp = importer(tenant, box);
    const original = (imp as unknown as { importOne: (...a: unknown[]) => Promise<string> }).importOne;
    let failOnce = true;
    (imp as unknown as { importOne: (...a: unknown[]) => Promise<string> }).importOne = function (...a) {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error('transient'));
      }
      return original.apply(this, a);
    };
    // UID 2 fails, UID 3 is alreadyHad -> checkpoint stays at 1 so UID 2 is retried.
    expect(await imp.importNew()).toEqual({ imported: 0, alreadyHad: 1, held: 0, failed: 1 });
    expect(await importer(tenant, box).importNew()).toEqual({ imported: 1, alreadyHad: 1, held: 0, failed: 0 });
  });

  it('rejects non-positive or fractional batch sizes', () => {
    const box = new PretendMailbox();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => new MailImporter({ sql: app, tenantId: 't', client: box, gate: ordinary, batchSize: bad })).toThrow(RangeError);
    }
  });
});

describe('parsing', () => {
  it('recognises a mail with no Message-ID by what it says about itself', async () => {
    const a = await parseMail(Buffer.from(syntheticMail(7, { messageId: null })));
    const b = await parseMail(Buffer.from(syntheticMail(7, { messageId: null })));
    const c = await parseMail(Buffer.from(syntheticMail(8, { messageId: null })));
    const d = await parseMail(Buffer.from(syntheticMail(7, { messageId: null, body: 'Different body.' })));
    expect(a.messageKey).toBe(b.messageKey);
    expect(a.messageKey).not.toBe(c.messageKey);
    expect(a.messageKey).not.toBe(d.messageKey);
    expect(a.messageKey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the Gmail connection', () => {
  it('refuses a folder that did not open read-only, and reads nothing', async () => {
    let released = 0;
    let searched = 0;
    const fake = {
      getMailboxLock: async () => ({ release: () => { released += 1; } }),
      mailbox: { readOnly: false, uidValidity: 1n, uidNext: 1 },
      search: async () => { searched += 1; return []; },
    } as unknown as ImapFlow;

    await expect(wrapImapFlow(fake).openReadOnly('INBOX')).rejects.toThrow(/read-only/);
    expect(released).toBe(1);
    expect(searched).toBe(0);
  });

  it('registers an error listener before connecting and surfaces sanitized errors', async () => {
    const { EventEmitter } = await import('node:events');
    const { connectClient } = await import('./client.js');
    const emitter = Object.assign(new EventEmitter(), { connect: async () => {} });
    const client = await connectClient(emitter as unknown as ImapFlow);
    emitter.emit('error', Object.assign(new Error('secret header leaked'), { code: 'ECONNRESET' }));
    await expect(client.openReadOnly('INBOX')).rejects.toThrow('Gmail connection failed (ECONNRESET)');
  });
});
