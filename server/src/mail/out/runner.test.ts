// B3 acceptance: nothing reaches the pretend Gmail without an approved proposal; with the kill switch
// on nothing runs; a failed IMAP call gives a failed receipt and no local change; delete forever leaves
// a tombstone and an audit event without content.
import { randomUUID } from 'node:crypto';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '../../db/canonical.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import { PretendMailbox, syntheticMail } from '../in/fixtures/pretendMailbox.js';
import { MailImporter } from '../in/import.js';
import { systemClock } from '../../../../web/src/api/clock.js';
import { ServerApi } from '../../records/ServerApi.js';
import { MailActionRunner } from './runner.js';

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

interface World {
  tenant: string;
  box: PretendMailbox;
  runner: MailActionRunner;
  /** Record id and Gmail id of each imported mail, in order. */
  mails: { recordId: string; gmailId: string }[];
}

async function world(count = 2): Promise<World> {
  tenants += 1;
  const tenant = `0190e000-0000-7000-8000-${(0xb3000 + tenants).toString(16).padStart(12, '0')}`;
  await createTenant(db.as('nambox_migrate'), tenant, `Gmail change tenant ${tenants}`);
  const box = new PretendMailbox();
  for (let n = 1; n <= count; n++) box.deliver('INBOX', syntheticMail(n, { body: `MADE-UP-BODY-${n}` }));
  await new MailImporter({ sql: app, tenantId: tenant, client: box, gate: () => 'ordinary' }).importUnread();
  const mails = await withTenant(app, tenant, (tx) => tx<{ recordId: string; gmailId: string }[]>`
    SELECT r.id AS "recordId", v.fields->'gmail'->>'gmail_id' AS "gmailId"
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    ORDER BY (v.fields->'gmail'->>'uid')::int`);
  return { tenant, box, runner: new MailActionRunner({ sql: app, tenantId: tenant, writer: box }), mails };
}

type State = 'pending' | 'approved' | 'refused' | 'expired';

let made = 0;

async function action(w: World, type: string, params: Record<string, unknown>, state: State): Promise<string> {
  const id = uuidv7();
  const now = new Date(Date.now() + (made += 1)); // created in order, a millisecond apart
  await withTenant(app, w.tenant, (tx) => tx`
    INSERT INTO action_proposals (id, tenant_id, action_type, params, action_hash, state, origin, rationale,
                                  expires_at, about_record_id, created_at, decided_at)
    VALUES (${id}, ${w.tenant}, ${type}, ${JSON.stringify(params)}::text::jsonb,
            ${randomUUID().replaceAll('-', '').padEnd(64, '0')}, ${state}, 'owner', 'test',
            ${new Date(now.getTime() + 86_400_000)}, ${typeof params.mail_id === 'string' ? params.mail_id : null},
            ${now}, ${state === 'pending' ? null : now})`);
  return id;
}

async function outcomeOf(w: World, id: string) {
  const [row] = await withTenant(app, w.tenant, (tx) => tx<{ outcome: string | null; receipt: Record<string, unknown> | null }[]>`
    SELECT outcome, receipt FROM action_proposals WHERE id = ${id}`);
  return row!;
}

async function current(w: World, recordId: string) {
  const [row] = await withTenant(app, w.tenant, (tx) => tx<{ fields: Record<string, any>; body: string; source: string;
    event_action: string; versions: number }[]>`
    SELECT v.fields, v.body, v.source, e.action AS event_action,
           (SELECT count(*)::int FROM record_versions x WHERE x.record_id = r.id) AS versions
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    JOIN audit_events e ON e.id = v.audit_event_id
    WHERE r.id = ${recordId}`);
  return row!;
}

async function killSwitch(w: World, on: boolean): Promise<void> {
  await withTenant(app, w.tenant, (tx) => tx`
    INSERT INTO kill_switches (tenant_id, is_on, changed_at) VALUES (${w.tenant}, ${on}, now())
    ON CONFLICT (tenant_id) DO UPDATE SET is_on = EXCLUDED.is_on, changed_at = now()`);
}

describe('approved changes to Gmail (B3)', () => {
  it('sends nothing to Gmail without an approved proposal', async () => {
    const w = await world(1);
    const mail = w.mails[0]!.recordId;
    for (const state of ['pending', 'refused', 'expired'] as const) {
      await action(w, 'mail.archive', { mail_id: mail }, state);
    }

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.writes).toEqual([]);
  });

  it('carries out each approved change once, and the record changes through a version with that audit event', async () => {
    const w = await world(1);
    const { recordId, gmailId } = w.mails[0]!;
    const steps: [string, Record<string, unknown>][] = [
      ['mail.mark_read', {}], ['mail.label_add', { label: 'Company' }], ['mail.label_add', { label: 'College' }],
      ['mail.label_remove', { label: 'Company' }], ['mail.mark_unread', {}], ['mail.archive', {}],
    ];
    const ids = [];
    for (const [type, extra] of steps) ids.push(await action(w, type, { mail_id: recordId, ...extra }, 'approved'));

    expect(await w.runner.runApproved()).toEqual({ committed: 6, failed: 0, heldByKillSwitch: 0 });
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });

    expect(w.box.writes.map((x) => x.change.kind)).toEqual(
      ['mark_read', 'label_add', 'label_add', 'label_remove', 'mark_unread', 'archive']);
    expect(w.box.peek(gmailId)).toEqual({ folder: '[Gmail]/All Mail', read: false, labels: ['College'] });
    const rec = await current(w, recordId);
    expect(rec.fields.gmail_state).toEqual({ read: false, starred: false, labels: ['College'], location: 'archived' });
    expect([rec.source, rec.event_action, rec.versions]).toEqual(['approval', 'mail.archive', 7]);
    for (const id of ids) expect((await outcomeOf(w, id)).outcome).toBe('committed');
  });

  it('an approval through the app stays approved, not done, until the runner changes Gmail', async () => {
    const w = await world(1);
    const { recordId, gmailId } = w.mails[0]!;
    const api = new ServerApi({ sql: app, tenantId: w.tenant, clock: systemClock });
    const a = await api.createActionProposal('mail.archive', { mail_id: recordId }, 'test', recordId, 'e2e-a');
    const approved = await api.approveAction(a.id, a.action_hash, 'e2e-ok');
    expect([approved.state, approved.outcome]).toEqual(['approved', null]);
    expect(w.box.writes).toEqual([]);

    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.peek(gmailId)?.folder).toBe('[Gmail]/All Mail');
    const done = (await api.listActionProposals({ include: 'all' })).find((x) => x.id === a.id)!;
    expect(done.outcome).toBe('committed');
  });

  it('runs nothing while the kill switch is on, and runs it once the switch is off', async () => {
    const w = await world(1);
    const id = await action(w, 'mail.trash', { mail_id: w.mails[0]!.recordId }, 'approved');
    await killSwitch(w, true);

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 1 });
    expect(w.box.writes).toEqual([]);
    expect((await outcomeOf(w, id)).outcome).toBeNull();

    await killSwitch(w, false);
    expect(await w.runner.runApproved()).toMatchObject({ committed: 1 });
    expect(w.box.peek(w.mails[0]!.gmailId)?.folder).toBe('[Gmail]/Trash');
  });

  it('a failed IMAP call gives a failed receipt and no local change', async () => {
    const w = await world(1);
    const { recordId } = w.mails[0]!;
    const before = await current(w, recordId);
    const id = await action(w, 'mail.archive', { mail_id: recordId }, 'approved');
    w.box.failNextWrite = true;

    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 1, heldByKillSwitch: 0 });

    const o = await outcomeOf(w, id);
    expect(o.outcome).toBe('failed');
    expect(o.receipt).toMatchObject({ provider: 'gmail', response: 'Gmail refused the change' });
    expect(await current(w, recordId)).toEqual(before);
    const [event] = await withTenant(app, w.tenant, (tx) => tx<{ outcome: string; reason: string }[]>`
      SELECT outcome, reason FROM audit_events WHERE action = 'mail.archive'`);
    expect(event).toEqual({ outcome: 'failed', reason: 'Gmail refused the change' });
  });

  it('delete forever leaves a tombstone and an audit event without content', async () => {
    const w = await world(2);
    const { recordId, gmailId } = w.mails[0]!;
    await action(w, 'mail.delete_forever', { mail_id: recordId }, 'approved');

    expect(await w.runner.runApproved()).toMatchObject({ committed: 1 });

    expect(w.box.peek(gmailId)).toBeUndefined();
    const rec = await current(w, recordId);
    expect(rec.body).toBe('');
    expect(rec.fields).toMatchObject({ title: 'Deleted for good', deleted_for_good: true, gmail_state: { location: 'gone' } });
    expect(JSON.stringify(rec.fields)).not.toContain('sender1@');
    const events = await withTenant(app, w.tenant, (tx) => tx<{ e: string }[]>`
      SELECT row_to_json(a)::text AS e FROM audit_events a WHERE action = 'mail.delete_forever'`);
    expect(events).toHaveLength(1);
    expect(events[0]!.e).not.toContain('MADE-UP-BODY-1');
    expect(events[0]!.e).not.toContain('Synthetic mail 1');
    // The tombstone still stops the mail coming back on the next import.
    w.box.deliver('INBOX', syntheticMail(1));
    expect(await new MailImporter({ sql: app, tenantId: w.tenant, client: w.box, gate: () => 'ordinary' }).importUnread())
      .toMatchObject({ imported: 0, alreadyHad: 2 });
  });

  it('a delete that waits for another action runs after it succeeds, and fails if it failed', async () => {
    const w = await world(2);
    const [a, b] = w.mails;
    const ok = await action(w, 'mail.mark_read', { mail_id: a!.recordId }, 'approved');
    const del = await action(w, 'mail.delete_forever', { mail_id: a!.recordId, after_action_id: ok }, 'approved');
    const bad = await action(w, 'mail.mark_read', { mail_id: b!.recordId }, 'refused');
    const del2 = await action(w, 'mail.delete_forever', { mail_id: b!.recordId, after_action_id: bad }, 'approved');

    await w.runner.runApproved(); // the read runs; the delete was not ready when the round began
    await w.runner.runApproved();

    expect((await outcomeOf(w, del)).outcome).toBe('committed');
    expect((await outcomeOf(w, del2)).outcome).toBe('failed');
    expect(w.box.peek(b!.gmailId)).toBeDefined(); // nothing deleted
  });

  it('two runners at once change Gmail only once', async () => {
    const w = await world(1);
    await action(w, 'mail.label_add', { mail_id: w.mails[0]!.recordId, label: 'Company' }, 'approved');
    const twin = new MailActionRunner({ sql: app, tenantId: w.tenant, writer: w.box });

    const [r1, r2] = await Promise.all([w.runner.runApproved(), twin.runApproved()]);

    expect(r1.committed + r2.committed).toBe(1);
    expect(w.box.writes).toHaveLength(1);
  });
});
