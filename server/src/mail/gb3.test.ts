// GB3 (Issue #145) tests: Gmail tabs/categories, folder kinds, listLabels, compound writer + ensureLabel,
// read-only /api/v1/mail/sync-status & /labels routes, backfillMissingRecipients, and MailSyncWorker status.
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { createApiRouter } from '../web/routes.js';
import {
  classifyFolderKind,
  detectCategoryFromLabels,
  isSystemFolder,
  ownLabels,
  wrapImapFlow,
} from './in/client.js';
import { PretendMailbox, SPAM, syntheticMail, TRASH } from './in/fixtures/pretendMailbox.js';
import { backfillMissingRecipients, MailImporter } from './in/import.js';
import { parseMail, resolveGmailCategory } from './in/parse.js';
import { MailSyncWorker } from './live/worker.js';
import { createCompoundChange, GmailRefused, wrapGmailWriter } from './out/writer.js';
import { mountMailV2Routes } from './routes.js';

describe('GB3 Gmail category, folder kind, and label helpers (pure unit)', () => {
  it('detects Gmail category from X-GM-LABELS and strips system/smartlabel tokens from ownLabels', () => {
    expect(detectCategoryFromLabels(['\\Inbox', '^smartlabel_promo', 'Receipts'])).toBe('promotions');
    expect(detectCategoryFromLabels(['\\Promotions'])).toBe('promotions');
    expect(detectCategoryFromLabels(['CATEGORY_SOCIAL'])).toBe('social');
    expect(detectCategoryFromLabels(['^smartlabel_receipt', 'Finance'])).toBe('updates');
    expect(detectCategoryFromLabels(['\\Forums'])).toBe('forums');
    expect(detectCategoryFromLabels(['\\Personal'])).toBe('primary');
    expect(detectCategoryFromLabels(['Clinic', 'Invoices'])).toBeNull();
    expect(ownLabels(['\\Inbox', '^smartlabel_promo', 'Invoices', 'Clinic'])).toEqual(['Clinic', 'Invoices']);
  });

  it('classifies folder kinds including Bin and Spam read-only aliases', () => {
    expect(classifyFolderKind('INBOX')).toBe('inbox');
    expect(classifyFolderKind('[Gmail]/Trash')).toBe('bin');
    expect(classifyFolderKind('[Gmail]/Bin')).toBe('bin');
    expect(classifyFolderKind('[Google Mail]/Trash')).toBe('bin');
    expect(classifyFolderKind('Deleted', '\\Trash')).toBe('bin');
    expect(classifyFolderKind('[Gmail]/Spam')).toBe('spam');
    expect(classifyFolderKind('[Gmail]/Junk')).toBe('spam');
    expect(classifyFolderKind('Bulk', '\\Junk')).toBe('spam');
    expect(classifyFolderKind('[Gmail]/All Mail')).toBe('all_mail');
  });

  it('filters out system folders in isSystemFolder and ImapFlowClient.listLabels()', async () => {
    expect(isSystemFolder({ path: 'INBOX' })).toBe(true);
    expect(isSystemFolder({ path: '[Gmail]/Spam' })).toBe(true);
    expect(isSystemFolder({ path: '[Gmail]/All Mail', specialUse: '\\All' })).toBe(true);
    expect(isSystemFolder({ path: 'ArchiveBox', flags: new Set(['\\Archive']) })).toBe(true);
    expect(isSystemFolder({ path: 'Clinic' })).toBe(false);

    const fakeImap = {
      list: async () => [
        { path: 'INBOX', specialUse: '\\Inbox', flags: new Set(['\\HasNoChildren']) },
        { path: '[Gmail]/Trash', specialUse: '\\Trash', flags: new Set() },
        { path: '[Gmail]/Spam', specialUse: '\\Junk', flags: new Set() },
        { path: 'Clinic', flags: new Set() },
        { path: 'Receipts', flags: new Set() },
        { path: 'Clinic', flags: new Set() },
      ],
    };
    const client = wrapImapFlow(fakeImap as never);
    expect(await client.listLabels?.()).toEqual(['Clinic', 'Receipts']);
  });

  it('falls back to promotions when List-Unsubscribe header is present, while IMAP category wins', async () => {
    const rawPromo = [
      'From: News <news@vendor.example.test>',
      'To: Owner <owner@example.test>',
      'Subject: Weekly offers',
      'Date: Fri, 15 Jan 2027 09:00:00 GMT',
      'Message-ID: <promo-1@example.test>',
      'List-Unsubscribe: <mailto:unsubscribe@vendor.example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Synthetic newsletter body.',
      '',
    ].join('\r\n');
    const parsedPromo = await parseMail(Buffer.from(rawPromo));
    expect(parsedPromo.listUnsubscribe).toBe(true);
    expect(resolveGmailCategory(null, parsedPromo)).toBe('promotions');
    expect(resolveGmailCategory('updates', parsedPromo)).toBe('updates');

    const parsedRegular = await parseMail(Buffer.from(syntheticMail(1)));
    expect(parsedRegular.listUnsubscribe).toBeUndefined();
    expect(resolveGmailCategory(null, parsedRegular)).toBe('primary');
  });
});

describe('GB3 GmailWriter compound action & ensureGmailLabel', () => {
  it('creates missing label on label_add, refuses system labels, and runs compound label+read+archive', async () => {
    const existing = new Set(['[Gmail]/All Mail', '[Gmail]/Trash', '[Gmail]/Spam', 'Clinic']);
    const created: string[] = [];
    const addedFlags: string[][] = [];
    const removedFlags: string[][] = [];
    const fake = {
      list: async () => [...existing].map((path) => ({ path })),
      mailboxCreate: async (path: string) => {
        created.push(path);
        existing.add(path);
      },
      getMailboxLock: async () => ({ release: () => {} }),
      search: async () => [42],
      messageFlagsAdd: async (_uid: number, flags: string[]) => {
        addedFlags.push(flags);
        return true;
      },
      messageFlagsRemove: async (_uid: number, flags: string[]) => {
        removedFlags.push(flags);
        return true;
      },
      logout: async () => undefined,
    };

    const writer = wrapGmailWriter(fake as never);
    await writer.apply('gm-42', { kind: 'label_add', label: 'Receipts' });
    expect(created).toEqual(['Receipts']);
    expect(addedFlags).toContainEqual(['Receipts']);

    await expect(writer.apply('gm-42', { kind: 'label_add', label: '[Gmail]/Spam' })).rejects.toBeInstanceOf(GmailRefused);
    await expect(writer.apply('gm-42', { kind: 'label_add', label: '\\Important' })).rejects.toBeInstanceOf(GmailRefused);
    expect(() => createCompoundChange({})).toThrow(GmailRefused);

    addedFlags.length = 0;
    removedFlags.length = 0;
    const compound = createCompoundChange({ label: 'Home & Bills', markRead: true, archive: true });
    await writer.apply('gm-42', compound);
    expect(created).toEqual(['Receipts', 'Home & Bills']);
    expect(addedFlags).toEqual([['Home & Bills'], ['\\Seen']]);
    expect(removedFlags).toEqual([['\\Inbox']]);
  });

  it('ignores already-exists race errors during mailboxCreate', async () => {
    const fake = {
      list: async () => [{ path: '[Gmail]/All Mail' }],
      mailboxCreate: async () => {
        const err = new Error('Mailbox already exists');
        (err as { serverResponseCode?: string }).serverResponseCode = 'ALREADYEXISTS';
        throw err;
      },
      getMailboxLock: async () => ({ release: () => {} }),
      search: async () => [7],
      messageFlagsAdd: async () => true,
      logout: async () => undefined,
    };
    const writer = wrapGmailWriter(fake as never);
    await expect(writer.apply('gm-7', { kind: 'label_add', label: 'Education' })).resolves.toBeUndefined();
  });
});

describe('GB3 mountMailV2Routes', () => {
  it('serves read-only sync-status and filtered labels, handling errors cleanly', async () => {
    const app = new Hono();
    const api = new Hono();
    mountMailV2Routes(api, {
      getSyncStatus: () => ({
        lastPulledAt: '2026-12-22T10:00:00.000Z',
        syncing: false,
        lastError: null,
      }),
      listLabels: async () => ['[Gmail]/Trash', 'INBOX', '\\Sent', 'Receipts', 'Clinic', 'Clinic'],
    });
    app.route('/api/v1', api);

    const statusRes = await app.request('/api/v1/mail/sync-status');
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({
      lastPulledAt: '2026-12-22T10:00:00.000Z',
      syncing: false,
      lastError: null,
    });

    const labelsRes = await app.request('/api/v1/mail/labels');
    expect(labelsRes.status).toBe(200);
    expect(await labelsRes.json()).toEqual({ labels: ['Clinic', 'Receipts'] });

    // Defaults + error handling through createApiRouter
    const failingRouter = createApiRouter({
      mailV2: {
        listLabels: async () => {
          throw new Error('sensitive imap transcript');
        },
      },
    });
    const defaultStatus = await failingRouter.request('/mail/sync-status');
    expect(defaultStatus.status).toBe(200);
    expect(await defaultStatus.json()).toEqual({ lastPulledAt: null, syncing: false, lastError: null });

    const errRes = await failingRouter.request('/mail/labels');
    expect(errRes.status).toBe(502);
    const body = await errRes.json() as { code: string; message: string };
    expect(body.code).toBe('mail_labels_failed');
    expect(body.message).not.toContain('sensitive');
  });
});

describe('GB3 Postgres integration: category/folder_kind import, backfillMissingRecipients, worker status', () => {
  let db: TestDatabase;
  let app: Sql;

  beforeAll(async () => {
    db = await startTestDatabase();
    app = db.as('nambox_app');
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('imports category and folder_kind read-only, omitting category on held mail', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b301';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Category Tenant');

    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1, { subject: 'Promo deal' }), { labels: ['\\Promotions', 'Deals'] });
    box.deliver('INBOX', syntheticMail(2, { subject: 'Regular note' }));
    box.deliver('INBOX', syntheticMail(3, { subject: 'Private patient check' }), { labels: ['\\Promotions'] });
    box.deliver(TRASH, syntheticMail(4, { subject: 'In bin' }));
    box.deliver(SPAM, syntheticMail(5, { subject: 'In spam' }));

    const gate = (m: { subject: string }) => (m.subject.includes('patient') ? 'patient' : 'ordinary');
    await new MailImporter({ sql: app, tenantId, client: box, gate, folder: 'INBOX' }).importUnread();
    await new MailImporter({ sql: app, tenantId, client: box, gate, folder: TRASH }).importUnread();
    await new MailImporter({ sql: app, tenantId, client: box, gate, folder: SPAM }).importUnread();

    expect(box.opens.every((o) => o.readOnly)).toBe(true);

    const rows = await withTenant(app, tenantId, (tx) => tx<{ title: string; held: string | null; gmail: Record<string, unknown>; labels: string[] | null }[]>`
      SELECT v.fields->>'title' AS title,
             v.fields->>'held' AS held,
             v.fields->'gmail' AS gmail,
             CASE WHEN v.fields->'gmail_state' ? 'labels'
                  THEN ARRAY(SELECT jsonb_array_elements_text(v.fields->'gmail_state'->'labels'))
                  ELSE NULL END AS labels
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail'
      ORDER BY v.fields->>'title'`);

    const byTitle = new Map(rows.map((r) => [r.title, r]));
    expect(byTitle.get('Promo deal')?.gmail).toMatchObject({ folder_kind: 'inbox', category: 'promotions' });
    expect(byTitle.get('Promo deal')?.labels).toEqual(['Deals']);
    expect(byTitle.get('Regular note')?.gmail).toMatchObject({ folder_kind: 'inbox', category: 'primary' });
    expect(byTitle.get('In bin')?.gmail).toMatchObject({ folder_kind: 'bin' });
    expect(byTitle.get('In spam')?.gmail).toMatchObject({ folder_kind: 'spam' });

    const heldRow = rows.find((r) => r.held === 'patient');
    expect(heldRow?.gmail).toMatchObject({ folder_kind: 'inbox' });
    expect(heldRow?.gmail.category).toBeUndefined();
    expect(heldRow?.labels).toBeNull();
  });

  it('backfillMissingRecipients is idempotent, read-only, and writes audit action mail.backfill_recipients', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b302';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Backfill Tenant');

    const box = new PretendMailbox();
    const raw = syntheticMail(10, { subject: 'Backfill target', to: ['clinic@example.test', 'desk@example.test'] });
    const uid = box.deliver('INBOX', raw);
    const parsed = await parseMail(Buffer.from(raw));
    const folder = await box.openReadOnly('INBOX');
    const uidValidity = folder.state.uidValidity;
    await folder.close();
    box.opens.length = 0;

    const created = await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Backfill target',
            sender: parsed.from,
            to: [],
            gmail: {
              message_key: parsed.messageKey,
              message_id: parsed.messageId,
              gmail_id: '1',
              folder: 'INBOX',
              uid,
              uid_validity: uidValidity,
            },
            gmail_state: { read: false, starred: false, labels: [], location: 'in_folder' },
          },
          body: parsed.text,
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );

    const first = await backfillMissingRecipients({ sql: app, tenantId, client: box });
    expect(first).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0 });
    expect(box.opens.every((o) => o.readOnly)).toBe(true);

    const [updatedRow] = await withTenant(app, tenantId, (tx) => tx<{ to: string[] }[]>`
      SELECT ARRAY(SELECT jsonb_array_elements_text(v.fields->'to')) AS to
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${created.recordId}::uuid`);
    expect(updatedRow?.to).toEqual(['clinic@example.test', 'desk@example.test']);

    const [auditRow] = await withTenant(app, tenantId, (tx) => tx<{ action: string }[]>`
      SELECT action FROM audit_events WHERE action = 'mail.backfill_recipients' LIMIT 1`);
    expect(auditRow?.action).toBe('mail.backfill_recipients');

    // Second run is a clean no-op and opens zero IMAP folders.
    box.opens.length = 0;
    const second = await backfillMissingRecipients({ sql: app, tenantId, client: box });
    expect(second).toEqual({ scanned: 0, updated: 0, skipped: 0, failed: 0 });
    expect(box.opens).toHaveLength(0);
  });

  it('tracks lastPulledAt, syncing, and sanitized lastError in MailSyncWorker.getSyncStatus()', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b303';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Status Tenant');

    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(20, { subject: 'Status check' }));

    let shouldFail = false;
    const worker = new MailSyncWorker({
      sql: app,
      tenantId,
      now: () => new Date('2026-12-22T11:30:00.000Z'),
      connectClient: async () => {
        if (shouldFail) throw new Error('secret-mail-subject-leak');
        return box;
      },
    });

    expect(worker.getSyncStatus()).toEqual({ lastPulledAt: null, syncing: false, lastError: null });

    await worker.syncNow();
    expect(worker.getSyncStatus()).toEqual({
      lastPulledAt: '2026-12-22T11:30:00.000Z',
      syncing: false,
      lastError: null,
    });

    shouldFail = true;
    await expect(worker.syncNow()).rejects.toThrow();
    const errStatus = worker.getSyncStatus();
    expect(errStatus.syncing).toBe(false);
    expect(errStatus.lastPulledAt).toBe('2026-12-22T11:30:00.000Z');
    expect(errStatus.lastError).toBe('Gmail sync failed; will retry.');
    expect(errStatus.lastError).not.toContain('secret');
  });
});
