// B6 acceptance: tag click commits workspace_tags at once (owner_edit) and creates matching
// mail.label_add / mail.label_remove action proposals approved by the same click when the kill
// switch is off, or left pending ("Waiting: kill switch") and never auto-approved later when the
// kill switch is on; labels for workspace tags sync both ways; the label NamBox writes after a
// tag click comes back through B2's sync as an echo and makes no extra version.
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock } from '../../../web/src/api/clock.js';
import { buildFixtures } from '../../../web/src/api/standin/fixtures.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { createApiRouter } from '../web/routes.js';
import { PretendMailbox, syntheticMail } from './in/fixtures/pretendMailbox.js';
import { MailImporter } from './in/import.js';
import { DatabaseOwnWrites, GmailSync } from './live/index.js';
import { MailActionRunner } from './out/runner.js';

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

const WORKSPACE_TAGS = ['Clinic', 'Company', 'College', 'Personal'] as const;

interface World {
  tenant: string;
  box: PretendMailbox;
  api: ServerApi;
  runner: MailActionRunner;
  sync: GmailSync;
  mail: { recordId: string; gmailId: string; uid: number };
}

async function world(): Promise<World> {
  tenants += 1;
  const tenant = `0190e000-0000-7000-8000-${(0xb6000 + tenants).toString(16).padStart(12, '0')}`;
  const owner = db.as('nambox_migrate');
  await createTenant(owner, tenant, `Tag sync tenant ${tenants}`);
  const { registry } = await buildFixtures(new Date());
  await withTenant(owner, tenant, (tx) => tx`
    INSERT INTO registries (tenant_id, registry)
    VALUES (${tenant}, ${JSON.stringify(registry)}::text::jsonb)`);

  const box = new PretendMailbox();
  const uid = box.deliver('INBOX', syntheticMail(1, { subject: 'Synthetic workspace mail' }));
  await new MailImporter({ sql: app, tenantId: tenant, client: box, gate: () => 'ordinary' }).importUnread();
  const [row] = await withTenant(app, tenant, (tx) => tx<{ recordId: string; gmailId: string }[]>`
    SELECT r.id AS "recordId", v.fields->'gmail'->>'gmail_id' AS "gmailId"
    FROM records r JOIN record_versions v ON v.id = r.current_version_id
    WHERE r.kind = 'mail'`);
  const api = new ServerApi({ sql: app, tenantId: tenant, clock: systemClock });
  const runner = new MailActionRunner({ sql: app, tenantId: tenant, writer: box });
  const ownWrites = new DatabaseOwnWrites({ sql: app, tenantId: tenant });
  const sync = new GmailSync({ sql: app, tenantId: tenant, client: box, ownWrites, workspaceTags: WORKSPACE_TAGS });
  return { tenant, box, api, runner, sync, mail: { recordId: row!.recordId, gmailId: row!.gmailId, uid } };
}

async function versionCount(tenant: string, recordId: string): Promise<number> {
  const [row] = await withTenant(app, tenant, (tx) => tx<{ n: number }[]>`
    SELECT count(*)::int AS n FROM record_versions WHERE record_id = ${recordId}`);
  return row!.n;
}

describe('Workspace tags and Gmail labels (B6)', () => {
  it('commits tag at once with kill switch off, approves label change, writes to Gmail, and sync sees echo with no extra version', async () => {
    const w = await world();
    const rec = await w.api.getRecord(w.mail.recordId);

    const res = await w.api.tagMail(rec.id, rec.current.id, rec.current.content_hash, ['Company'], 'tag-1');
    expect(res.version.source).toBe('owner_edit');
    expect(res.version.fields.workspace_tags).toEqual(['Company']);
    expect(res.label_actions).toHaveLength(1);
    expect(res.label_actions[0]).toMatchObject({
      action_type: 'mail.label_add',
      params: { mail_id: rec.id, label: 'Company' },
      state: 'approved',
      outcome: null,
    });

    // Even if Gmail already reflects the label before MailActionRunner updates gmail_state,
    // B2's sync recognises it as NamBox's own echo via DatabaseOwnWrites and writes no extra version.
    const versionsBeforeEcho = await versionCount(w.tenant, rec.id);
    w.box.setLabels('INBOX', w.mail.uid, ['Company']);
    const echoSync = await w.sync.run();
    expect(echoSync).toEqual({ changed: 0, echoes: 1, conflicts: 0 });
    expect(await versionCount(w.tenant, rec.id)).toBe(versionsBeforeEcho);

    // Now let MailActionRunner carry out the approved label change and sync again: still no extra version.
    w.box.setLabels('INBOX', w.mail.uid, []);
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.peek(w.mail.gmailId)?.labels).toEqual(['Company']);

    const versionsAfterRun = await versionCount(w.tenant, rec.id);
    const afterSync = await w.sync.run();
    expect(afterSync).toEqual({ changed: 0, echoes: 0, conflicts: 0 });
    expect(await versionCount(w.tenant, rec.id)).toBe(versionsAfterRun);
  });

  it('with the kill switch on, commits the tag locally, leaves the label waiting, and never approves it automatically later', async () => {
    const w = await world();
    const rec = await w.api.getRecord(w.mail.recordId);
    await w.api.setKillSwitch(true, 'ks-on');

    const res = await w.api.tagMail(rec.id, rec.current.id, rec.current.content_hash, ['Clinic'], 'tag-ks');
    expect(res.version.source).toBe('owner_edit');
    expect(res.version.fields.workspace_tags).toEqual(['Clinic']);
    expect(res.label_actions).toHaveLength(1);
    expect(res.label_actions[0]).toMatchObject({
      action_type: 'mail.label_add',
      state: 'pending',
      outcome: null,
    });
    expect(res.label_actions[0]!.rationale).toContain('Waiting: kill switch');

    // Turning the kill switch off later must NOT approve or run the waiting label on its own.
    await w.api.setKillSwitch(false, 'ks-off');
    expect(await w.runner.runApproved()).toEqual({ committed: 0, failed: 0, heldByKillSwitch: 0 });
    expect(w.box.writes).toEqual([]);
    const actions = await w.api.listActionProposals({ include: 'all' });
    expect(actions.find((a) => a.id === res.label_actions[0]!.id)?.state).toBe('pending');
  });

  it('syncs a workspace-tag label added or removed in Gmail into workspace_tags, and serves tagMail over HTTP', async () => {
    const w = await world();

    // Label added in Gmail becomes a workspace tag in NamBox; non-workspace label is ignored for workspace_tags.
    w.box.setLabels('INBOX', w.mail.uid, ['College', 'RandomGmailLabel']);
    expect(await w.sync.run()).toEqual({ changed: 1, echoes: 0, conflicts: 0 });
    let rec = await w.api.getRecord(w.mail.recordId);
    expect(rec.current.fields.workspace_tags).toEqual(['College']);

    // Removing the workspace label in Gmail removes the workspace tag in NamBox.
    w.box.setLabels('INBOX', w.mail.uid, ['RandomGmailLabel']);
    expect(await w.sync.run()).toEqual({ changed: 1, echoes: 0, conflicts: 0 });
    rec = await w.api.getRecord(w.mail.recordId);
    expect(rec.current.fields.workspace_tags).toEqual([]);

    // HTTP route POST /records/:id/tags works end-to-end.
    const router = createApiRouter({ records: w.api });
    const httpRes = await router.request(`/records/${rec.id}/tags`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'idempotency-key': 'http-tag-1',
      },
      body: JSON.stringify({
        base_version_id: rec.current.id,
        base_content_hash: rec.current.content_hash,
        tags: ['Clinic'],
      }),
    });
    expect(httpRes.status).toBe(200);
    const body = await httpRes.json() as { version: { fields: { workspace_tags: string[] } }; label_actions: { state: string }[] };
    expect(body.version.fields.workspace_tags).toEqual(['Clinic']);
    expect(body.label_actions[0]?.state).toBe('approved');
  });

  it('rejects malformed tag payloads, stale hashes, and invalid labels without partial writes, and matches echoes case-insensitively without replaying stale history', async () => {
    const w = await world();
    const rec = await w.api.getRecord(w.mail.recordId);

    // Malformed HTTP payloads must return 422 rather than silently clearing tags.
    const router = createApiRouter({ records: w.api });
    const missingTags = await router.request(`/records/${rec.id}/tags`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'idempotency-key': 'http-bad-tags-1',
      },
      body: JSON.stringify({ base_version_id: rec.current.id, base_content_hash: rec.current.content_hash }),
    });
    expect(missingTags.status).toBe(422);

    const nonStringTags = await router.request(`/records/${rec.id}/tags`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'idempotency-key': 'http-bad-tags-2',
      },
      body: JSON.stringify({
        base_version_id: rec.current.id,
        base_content_hash: rec.current.content_hash,
        tags: ['Clinic', 42],
      }),
    });
    expect(nonStringTags.status).toBe(422);

    // Invalid label (empty string) must fail 422 before creating any record version.
    const versionsBefore = await versionCount(w.tenant, rec.id);
    await expect(w.api.tagMail(rec.id, rec.current.id, rec.current.content_hash, [''], 'tag-invalid'))
      .rejects.toMatchObject({ status: 422 });
    expect(await versionCount(w.tenant, rec.id)).toBe(versionsBefore);

    // Stale base_content_hash must fail 409 before creating any record version.
    await expect(w.api.tagMail(rec.id, rec.current.id, '0'.repeat(64), ['Company'], 'tag-stale-hash'))
      .rejects.toMatchObject({ status: 409 });
    expect(await versionCount(w.tenant, rec.id)).toBe(versionsBefore);

    // Case-insensitive echo match when Gmail returns 'company' for NamBox's 'Company' label_add.
    await w.api.tagMail(rec.id, rec.current.id, rec.current.content_hash, ['Company'], 'tag-ci');
    w.box.setLabels('INBOX', w.mail.uid, ['company']);
    expect(await w.sync.run()).toEqual({ changed: 0, echoes: 1, conflicts: 0 });

    // Commit the label action so gmail_state now has ['Company'].
    w.box.setLabels('INBOX', w.mail.uid, []);
    expect(await w.runner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });

    // Later, if the user removes 'Company' in Gmail, sync must NOT misclassify it as an echo.
    w.box.setLabels('INBOX', w.mail.uid, []);
    expect(await w.sync.run()).toEqual({ changed: 1, echoes: 0, conflicts: 0 });
    const afterRemove = await w.api.getRecord(w.mail.recordId);
    expect(afterRemove.current.fields.workspace_tags).toEqual([]);
  });
});
