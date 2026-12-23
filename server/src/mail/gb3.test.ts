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
import { GmailSync } from './live/sync.js';
import { MailSyncWorker } from './live/worker.js';
import { createCompoundChange, GmailRefused, wrapGmailWriter } from './out/writer.js';
import { cleanOwnerLabels, createCachedLabelLoader, mountMailV2Routes } from './routes.js';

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
    expect(first).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, nextCursor: null });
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
    expect(second).toEqual({ scanned: 0, updated: 0, skipped: 0, failed: 0, nextCursor: null });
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

    // Unsafe err.code values must not be echoed into lastError.
    const unsafeErr = Object.assign(new Error('boom'), { code: 'LEAKED TOKEN\n<script>' });
    const unsafeWorker = new MailSyncWorker({
      sql: app,
      tenantId,
      connectClient: async () => {
        throw unsafeErr;
      },
    });
    await expect(unsafeWorker.syncNow()).rejects.toThrow();
    expect(unsafeWorker.getSyncStatus().lastError).toBe('Gmail sync failed; will retry.');
  });

  it('supports cursor pagination and skips invalid non-integer uid in backfillMissingRecipients', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b304';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Backfill Cursor Tenant');

    const box = new PretendMailbox();
    const raw1 = syntheticMail(30, { subject: 'Cursor mail 1', to: ['one@example.test'] });
    const raw2 = syntheticMail(31, { subject: 'Cursor mail 2', to: ['two@example.test'] });
    const uid1 = box.deliver('INBOX', raw1);
    const uid2 = box.deliver('INBOX', raw2);
    const parsed1 = await parseMail(Buffer.from(raw1));
    const parsed2 = await parseMail(Buffer.from(raw2));
    const f = await box.openReadOnly('INBOX');
    const uidValidity = f.state.uidValidity;
    await f.close();

    // First record has a non-integer uid (should be skipped without failing).
    await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cursor mail 1',
            sender: parsed1.from,
            to: [],
            gmail: {
              message_key: parsed1.messageKey,
              message_id: parsed1.messageId,
              gmail_id: '1',
              folder: 'INBOX',
              uid: 1.5,
              uid_validity: uidValidity,
            },
            gmail_state: { read: false, starred: false, labels: [], location: 'in_folder' },
          },
          body: parsed1.text,
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );
    await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Cursor mail 2',
            sender: parsed2.from,
            to: [],
            gmail: {
              message_key: parsed2.messageKey,
              message_id: parsed2.messageId,
              gmail_id: '2',
              folder: 'INBOX',
              uid: uid2,
              uid_validity: uidValidity,
            },
            gmail_state: { read: false, starred: false, labels: [], location: 'in_folder' },
          },
          body: parsed2.text,
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );
    void uid1;

    const page1 = await backfillMissingRecipients({ sql: app, tenantId, client: box, limit: 1 });
    expect(page1.scanned).toBe(1);
    expect(page1.skipped).toBe(1);
    expect(page1.updated).toBe(0);
    expect(typeof page1.nextCursor).toBe('string');

    const page2 = await backfillMissingRecipients({ sql: app, tenantId, client: box, limit: 1, afterId: page1.nextCursor ?? null });
    expect(page2.scanned).toBe(1);
    expect(page2.updated).toBe(1);
  });
});

describe('GB3 adversarial fixes: label caching, trimming, system-folder guards, and missing-mail ordering', () => {
  it('strips ^smartlabel_*, category_*, and system folders consistently in ownLabels and cleanOwnerLabels', () => {
    expect(ownLabels(['  Clinic  ', 'CATEGORY_PROMOTIONS', '^SmartLabel_Receipt', '\\Important', 'Clinic'])).toEqual(['Clinic']);
    expect(cleanOwnerLabels(['  Receipts ', 'category_social', '^SMARTLABEL_PROMO', 'INBOX', '[Gmail]/Bin', 'Receipts'])).toEqual(['Receipts']);
  });

  it('coalesces concurrent listLabels calls, respects TTL, and supports invalidation', async () => {
    let now = 1_000;
    let calls = 0;
    const loader = createCachedLabelLoader(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return ['Clinic', '[Gmail]/Spam', `Run${calls}`];
    }, { ttlMs: 60_000, now: () => now });

    const [a, b] = await Promise.all([loader.load(), loader.load()]);
    expect(calls).toBe(1);
    expect(a).toEqual(['Clinic', 'Run1']);
    expect(b).toEqual(['Clinic', 'Run1']);

    // Inside TTL: cached hit.
    now += 30_000;
    expect(await loader.load()).toEqual(['Clinic', 'Run1']);
    expect(calls).toBe(1);

    // Invalidated: refreshes.
    loader.invalidate();
    expect(await loader.load()).toEqual(['Clinic', 'Run2']);
    expect(calls).toBe(2);

    // Expired TTL: refreshes.
    now += 61_000;
    expect(await loader.load()).toEqual(['Clinic', 'Run3']);
    expect(calls).toBe(3);
  });

  it('trims label_add once, rejects forbidden/localized system labels, and never creates labels for missing mail', async () => {
    const created: string[] = [];
    const addedFlags: string[][] = [];
    let mailPresent = false;
    const fake = {
      list: async () => [
        { path: '[Gmail]/All Mail', specialUse: '\\All' },
        { path: 'Corbeille', specialUse: '\\Trash' },
        { path: 'Clinic' },
      ],
      mailboxCreate: async (path: string) => {
        created.push(path);
      },
      getMailboxLock: async () => ({ release: () => {} }),
      search: async () => (mailPresent ? [9] : []),
      messageFlagsAdd: async (_uid: number, flags: string[]) => {
        addedFlags.push(flags);
        return true;
      },
      messageFlagsRemove: async () => true,
      logout: async () => undefined,
    };

    const writer = wrapGmailWriter(fake as never);

    // Missing mail MUST fail with not_found and MUST NOT call mailboxCreate.
    await expect(writer.apply('gm-missing', { kind: 'label_add', label: 'Orphaned' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(writer.apply('gm-missing', { kind: 'compound', addLabel: 'Orphaned2', archive: true })).rejects.toMatchObject({ code: 'not_found' });
    expect(created).toEqual([]);

    // Forbidden names & localized system box rejected even when mail exists.
    mailPresent = true;
    for (const bad of ['INBOX', '^smartlabel_promo', 'CATEGORY_SOCIAL', 'Bad\nLabel', 'Corbeille']) {
      await expect(writer.apply('gm-9', { kind: 'label_add', label: bad })).rejects.toBeInstanceOf(GmailRefused);
    }
    expect(created).toEqual([]);

    // Untrimmed valid label is trimmed once for both mailboxCreate and messageFlagsAdd.
    await writer.apply('gm-9', { kind: 'label_add', label: '  Receipts  ' });
    expect(created).toEqual(['Receipts']);
    expect(addedFlags).toEqual([['Receipts']]);
  });

  it('reports completedSteps on mid-compound partial failure without leaking mail data', async () => {
    let flagAddCalls = 0;
    const fake = {
      list: async () => [
        { path: '[Gmail]/All Mail', specialUse: '\\All' },
        { path: 'Receipts' },
      ],
      getMailboxLock: async () => ({ release: () => {} }),
      search: async () => [12],
      messageFlagsAdd: async () => {
        flagAddCalls += 1;
        // First call (label_add) succeeds, second call (mark_read) fails.
        return flagAddCalls === 1;
      },
      messageFlagsRemove: async () => true,
      logout: async () => undefined,
    };

    const writer = wrapGmailWriter(fake as never);
    await expect(
      writer.apply('gm-12', { kind: 'compound', addLabel: 'Receipts', markRead: true, archive: true }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(GmailRefused);
      const refused = err as GmailRefused;
      expect(refused.code).toBe('refused');
      expect(refused.completedSteps).toEqual(['label_add']);
      expect(refused.message).toContain('completed: label_add');
      expect(refused.message).not.toContain('Receipts');
      return true;
    });
  });

  it('parses only the topmost Delivered-To address to block forged trailing headers', async () => {
    const rawBcc = [
      'From: Sender <sender@vendor.example.test>',
      'Delivered-To: Owner <OWNER@EXAMPLE.TEST>',
      'Delivered-To: Forged <forged@attacker.example.test>',
      'Subject: BCC receipt',
      'Date: Fri, 15 Jan 2027 09:00:00 GMT',
      'Message-ID: <bcc-1@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Synthetic BCC body.',
      '',
    ].join('\r\n');
    const parsed = await parseMail(Buffer.from(rawBcc));
    expect(parsed.to).toEqual([]);
    expect(parsed.deliveredTo).toEqual(['owner@example.test']);
  });
});

describe('GB3 Qodo delta: trash sync mirrors folder_kind bin & Delivered-To backfill', () => {
  let db: TestDatabase;
  let app: Sql;

  beforeAll(async () => {
    db = await startTestDatabase();
    app = db.as('nambox_app');
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  it('backfills recipients from Delivered-To when To/Cc are empty', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b305';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 DeliveredTo Tenant');

    const rawBcc = [
      'From: Billing <billing@vendor.example.test>',
      'Delivered-To: Desk <desk@example.test>',
      'Subject: BCC statement',
      'Date: Fri, 15 Jan 2027 09:00:00 GMT',
      'Message-ID: <bcc-backfill-1@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Synthetic body.',
      '',
    ].join('\r\n');
    const box = new PretendMailbox();
    const uid = box.deliver('INBOX', rawBcc);
    const parsed = await parseMail(Buffer.from(rawBcc));
    const f = await box.openReadOnly('INBOX');
    const uidValidity = f.state.uidValidity;
    await f.close();

    const created = await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'BCC statement',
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

    const res = await backfillMissingRecipients({ sql: app, tenantId, client: box });
    expect(res).toEqual({ scanned: 1, updated: 1, skipped: 0, failed: 0, nextCursor: null });

    const [updated] = await withTenant(app, tenantId, (tx) => tx<{ to: string[] }[]>`
      SELECT ARRAY(SELECT jsonb_array_elements_text(v.fields->'to')) AS to
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${created.recordId}::uuid`);
    expect(updated?.to).toEqual(['desk@example.test']);
  });

  it('syncs folder_kind bin on trash, skips held mail, restores to inbox, and updates to all_mail on archive', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b306';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Bin RoundTrip Tenant');

    const box = new PretendMailbox();
    const uidOrdinary = box.deliver('INBOX', syntheticMail(50, { subject: 'Roundtrip ordinary' }));
    const uidHeld = box.deliver('INBOX', syntheticMail(51, { subject: 'Patient private check' }));

    const gate = (m: { subject: string }) => (m.subject.includes('Patient') ? 'patient' : 'ordinary');
    await new MailImporter({ sql: app, tenantId, client: box, gate, folder: 'INBOX' }).importUnread();
    const sync = new GmailSync({ sql: app, tenantId, client: box, folder: 'INBOX' });

    const readKinds = () => withTenant(app, tenantId, (tx) => tx<{ title: string; held: string | null; folder_kind: string; location: string }[]>`
      SELECT v.fields->>'title' AS title,
             v.fields->>'held' AS held,
             v.fields->'gmail'->>'folder_kind' AS folder_kind,
             v.fields->'gmail_state'->>'location' AS location
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail'
      ORDER BY v.fields->>'title'`);

    // 1. Move both mails to Trash: ordinary becomes folder_kind='bin', held stays 'inbox'.
    const trashOrdinaryUid = box.trash('INBOX', uidOrdinary);
    box.trash('INBOX', uidHeld);
    await sync.run();

    const afterTrash = await readKinds();
    expect(afterTrash.find((r) => r.title === 'Roundtrip ordinary')).toMatchObject({ folder_kind: 'bin', location: 'trash' });
    expect(afterTrash.find((r) => r.held === 'patient')).toMatchObject({ folder_kind: 'inbox', location: 'trash' });

    // 2. Restore ordinary mail to INBOX: folder_kind resets to 'inbox'.
    const restoredUid = box.move(TRASH, trashOrdinaryUid, 'INBOX');
    await sync.run();

    const afterRestore = await readKinds();
    expect(afterRestore.find((r) => r.title === 'Roundtrip ordinary')).toMatchObject({ folder_kind: 'inbox', location: 'in_folder' });

    // 3. Move to Trash, mark bin, then archive from Trash to All Mail: folder_kind updates to 'all_mail'.
    const trashAgainUid = box.trash('INBOX', restoredUid);
    await sync.run();
    expect((await readKinds()).find((r) => r.title === 'Roundtrip ordinary')).toMatchObject({ folder_kind: 'bin', location: 'trash' });

    box.move(TRASH, trashAgainUid, '[Gmail]/All Mail');
    await sync.run();
    expect((await readKinds()).find((r) => r.title === 'Roundtrip ordinary')).toMatchObject({ folder_kind: 'all_mail', location: 'archived' });
  });

  it('uses code-unit sort in ownLabels, trims label_remove and refuses empty label_remove', async () => {
    expect(ownLabels(['alpha', 'Beta', 'Clinic', 'a'])).toEqual(['Beta', 'Clinic', 'a', 'alpha']);

    const removedFlags: string[][] = [];
    const fake = {
      list: async () => [
        { path: '[Gmail]/All Mail', specialUse: '\\All' },
        { path: 'Receipts' },
      ],
      getMailboxLock: async () => ({ release: () => {} }),
      search: async () => [14],
      messageFlagsAdd: async () => true,
      messageFlagsRemove: async (_uid: number, flags: string[]) => {
        removedFlags.push(flags);
        return true;
      },
      logout: async () => undefined,
    };
    const writer = wrapGmailWriter(fake as never);
    await writer.apply('gm-14', { kind: 'label_remove', label: '  Receipts  ' });
    expect(removedFlags).toEqual([['Receipts']]);
    await expect(writer.apply('gm-14', { kind: 'label_remove', label: '   ' })).rejects.toBeInstanceOf(GmailRefused);
  });

  it('returns empty deliveredTo when the topmost Delivered-To header is invalid (never falls through)', async () => {
    const rawInvalidTop = [
      'From: Sender <sender@vendor.example.test>',
      'Delivered-To: not-an-email-address',
      'Delivered-To: Forged <forged@attacker.example.test>',
      'Subject: Invalid top Delivered-To',
      'Date: Fri, 15 Jan 2027 09:00:00 GMT',
      'Message-ID: <bcc-invalid-top@example.test>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Synthetic body.',
      '',
    ].join('\r\n');
    const parsed = await parseMail(Buffer.from(rawInvalidTop));
    expect(parsed.deliveredTo).toBeUndefined();
  });

  it('never updates gmail.category on re-import when stored fields.held is already set', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b307';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Stored Held Tenant');

    const box = new PretendMailbox();
    const raw = syntheticMail(60, { subject: 'Follow-up note' });
    const uid = box.deliver('INBOX', raw, { labels: ['^smartlabel_promo'] });
    const parsed = await parseMail(Buffer.from(raw));
    const f = await box.openReadOnly('INBOX');
    const uidValidity = f.state.uidValidity;
    const [observed] = await f.observe();
    const realGmailId = observed!.gmailId!;
    await f.close();

    // Seed an existing record that is already held in DB even though the current gate says ordinary.
    const created = await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Follow-up note',
            sender: parsed.from,
            to: parsed.to,
            held: 'patient',
            gmail: {
              message_key: parsed.messageKey,
              message_id: parsed.messageId,
              gmail_id: realGmailId,
              folder: 'INBOX',
              uid,
              uid_validity: uidValidity,
            },
            gmail_state: { read: false, starred: false, location: 'in_folder' },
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

    await new MailImporter({ sql: app, tenantId, client: box, gate: () => 'ordinary', folder: 'INBOX' }).importUnread();

    const [row] = await withTenant(app, tenantId, (tx) => tx<{ category: string | null; held: string | null }[]>`
      SELECT v.fields->'gmail'->>'category' AS category, v.fields->>'held' AS held
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.id = ${created.recordId}::uuid`);
    expect(row).toEqual({ category: null, held: 'patient' });
  });

  it('resets spam folder_kind to inbox on restore and all_mail on archive', async () => {
    const tenantId = '0190e000-0000-7000-8000-00000000b308';
    await createTenant(db.as('nambox_migrate'), tenantId, 'GB3 Spam RoundTrip Tenant');

    const box = new PretendMailbox();
    const spamUid = box.deliver(SPAM, syntheticMail(71, { subject: 'Spam archive me' }));
    await new MailImporter({ sql: app, tenantId, client: box, gate: () => 'ordinary', folder: SPAM }).importUnread();

    const inboxRaw = syntheticMail(70, { subject: 'Spam restore me' });
    const inboxUid = box.deliver('INBOX', inboxRaw);
    const inboxParsed = await parseMail(Buffer.from(inboxRaw));
    const inboxBox = await box.openReadOnly('INBOX');
    const inboxUidValidity = inboxBox.state.uidValidity;
    await inboxBox.close();
    await withTenant(app, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Spam restore me',
            sender: inboxParsed.from,
            to: inboxParsed.to,
            gmail: {
              message_key: inboxParsed.messageKey,
              message_id: inboxParsed.messageId,
              gmail_id: '70',
              folder: 'INBOX',
              folder_kind: 'spam',
              uid: inboxUid,
              uid_validity: inboxUidValidity,
            },
            gmail_state: { read: false, starred: false, labels: [], location: 'in_folder' },
          },
          body: inboxParsed.text,
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );

    const readKinds = () => withTenant(app, tenantId, (tx) => tx<{ title: string; folder_kind: string; location: string }[]>`
      SELECT v.fields->>'title' AS title,
             v.fields->'gmail'->>'folder_kind' AS folder_kind,
             v.fields->'gmail_state'->>'location' AS location
      FROM records r JOIN record_versions v ON v.id = r.current_version_id
      WHERE r.kind = 'mail'
      ORDER BY v.fields->>'title'`);

    expect(await readKinds()).toEqual([
      { title: 'Spam archive me', folder_kind: 'spam', location: 'in_folder' },
      { title: 'Spam restore me', folder_kind: 'spam', location: 'in_folder' },
    ]);

    // 1. Archive from SPAM to All Mail -> else branch resets folder_kind='all_mail'.
    box.move(SPAM, spamUid, '[Gmail]/All Mail');
    await new GmailSync({ sql: app, tenantId, client: box, folder: SPAM }).run();

    // 2. Present in INBOX with stale folder_kind='spam' -> if(now) branch resets folder_kind='inbox'.
    await new GmailSync({ sql: app, tenantId, client: box, folder: 'INBOX' }).run();

    expect(await readKinds()).toEqual([
      { title: 'Spam archive me', folder_kind: 'all_mail', location: 'archived' },
      { title: 'Spam restore me', folder_kind: 'inbox', location: 'in_folder' },
    ]);
  });
});
