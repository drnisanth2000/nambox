// PR 1 (R1–R11) real Postgres 17 HTTP integration test:
// Exercises slim-query (inbox_only, q search, case-insensitive workspace/tag, total_count, snippet),
// POST /api/v1/actions/:id/cancel (pending & approved-queued), calm /mail/sync, /settings/taxonomy,
// and hash-chained audit verification.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { verifyAuditChain } from '../db/audit.js';
import { uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import { SettingsConfigService } from '../setup/SettingsConfigService.js';
import { TaxonomyService } from '../setup/TaxonomyService.js';
import { EventBus, type LiveEvent } from '../web/events.js';
import { ServerApi } from './ServerApi.js';
import { fixedClock } from '../../../web/src/api/clock.js';

function postJson(path: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': 'same-origin',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe('PR 1 (R1–R11) real Postgres 17 HTTP integration', () => {
  let db: TestDatabase;
  let tenantId: string;

  beforeAll(async () => {
    db = await startTestDatabase();
    const migrateSql = db.as('nambox_migrate');
    tenantId = uuidv7();
    await createTenant(migrateSql, tenantId, 'Synthetic R1-R11 Tenant');
  }, 60_000);

  afterAll(async () => {
    if (db) await db.stop();
  });

  it('supports slim-query inbox_only/q/total_count/snippet, cancelAction, calm /mail/sync, and /settings/taxonomy with valid audit chain', async () => {
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-27T10:00:00Z');
    const records = new ServerApi({ sql: appSql, tenantId, clock });
    const keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(appSql, keyring);
    const settingsConfig = new SettingsConfigService({ secrets, tenantId });
    const app = createApp({ records, settingsConfig, tenantId });

    // Seed 2 synthetic emails directly into Postgres (one Clinic with Ref 4000, one Personal)
    const mail1Id = uuidv7();
    const mail2Id = uuidv7();
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        recordId: mail1Id,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Monthly Equipment Invoice — Ref 4000',
            sender: 'billing@vendor.example.test',
            workspace: 'Clinic',
            tags: ['Invoices', 'money'],
          },
          body: 'Synthetic equipment invoice body for Ref 4000.',
          attachments: [],
          trashed: false,
        },
      });
      await createRecord(tx, tenantId, {
        recordId: mail2Id,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Personal Renewal — Ref 4001',
            sender: 'renewals@club.example.test',
            workspaces: ['Personal'],
            tags: ['subscription'],
          },
          body: 'Synthetic personal renewal body.',
          attachments: [],
          trashed: false,
        },
      });
    });

    // R1 & R4: slim-query returns total_count, snippet, and case-insensitive workspace/tag matches
    const wsRes = await app.request(postJson('/api/v1/records/slim-query', { workspace: 'clinic', limit: 10 }));
    expect(wsRes.status).toBe(200);
    const wsPage = (await wsRes.json()) as { items: Array<{ id: string; snippet?: string }>; total_count: number };
    expect(wsPage.total_count).toBe(1);
    expect(wsPage.items[0]?.id).toBe(mail1Id);
    expect(wsPage.items[0]?.snippet).toContain('Ref 4000');

    // R5: server-side q search finds Ref 4000
    const qRes = await app.request(postJson('/api/v1/records/slim-query', { q: 'Ref 4000', limit: 10 }));
    expect(qRes.status).toBe(200);
    const qPage = (await qRes.json()) as { items: Array<{ id: string }>; total_count: number };
    expect(qPage.total_count).toBe(1);
    expect(qPage.items[0]?.id).toBe(mail1Id);

    // R2 & R6: approve mail.archive removes mail1Id from inbox_only & bootstrap count;
    // then cancelAction restores it cleanly without Kill Switch!
    const createdAction = await records.createActionProposal(
      'mail.archive',
      { mail_id: mail1Id },
      'Archive Ref 4000',
      mail1Id,
      'r1-r11-create-archive-1',
    );
    await records.approveAction(createdAction.id, createdAction.action_hash, 'r1-r11-approve-archive-1');

    const inboxAfterArchive = (await (
      await app.request(postJson('/api/v1/records/slim-query', { kinds: ['mail'], inbox_only: true, limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(inboxAfterArchive.total_count).toBe(1);
    expect(inboxAfterArchive.items.some((r) => r.id === mail1Id)).toBe(false);

    const cancelRes = await app.request(
      postJson(`/api/v1/actions/${createdAction.id}/cancel`, { note: 'Keep in inbox' }, {
        'Idempotency-Key': 'r1-r11-cancel-archive-1',
      }),
    );
    expect(cancelRes.status).toBe(200);
    const cancelled = (await cancelRes.json()) as { state: string; outcome: string; receipt: { cancelled_by_owner?: boolean; reason?: string } };
    expect(cancelled.state).toBe('approved');
    expect(cancelled.outcome).toBe('failed');
    expect(cancelled.receipt?.cancelled_by_owner).toBe(true);
    expect(cancelled.receipt?.reason).toBe('Keep in inbox');

    const inboxAfterCancel = (await (
      await app.request(postJson('/api/v1/records/slim-query', { kinds: ['mail'], inbox_only: true, limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(inboxAfterCancel.total_count).toBe(2);

    // R7: /mail/sync when unconfigured returns calm 200 { ok: false, configured: false }
    const syncRes = await app.request(postJson('/api/v1/mail/sync', {}));
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { ok: boolean; configured: boolean; message: string };
    expect(syncBody.ok).toBe(false);
    expect(syncBody.configured).toBe(false);
    expect(syncBody.message).toContain('Gmail');

    // Critical #1 regression: cancelling an approved pdf.file action also cancels its queued helper_jobs row
    const pdfAction = await records.createActionProposal(
      'pdf.file',
      {
        mail_id: mail1Id,
        attachment_name: 'invoice.pdf',
        attachment_hash: 'a'.repeat(64),
        folder: 'Clinic/FY2026-27/Invoices & Receipts',
        naming: 'iso_date_content',
        file_name: '2026-12-27_vendor-invoice.pdf',
        password_protected: false,
        target: 'mac',
      },
      'File synthetic invoice PDF to Mac',
      mail1Id,
      'r1-r11-create-pdf-1',
    );
    await records.approveAction(pdfAction.id, pdfAction.action_hash, 'r1-r11-approve-pdf-1');
    const cancelPdfRes = await app.request(
      postJson(`/api/v1/actions/${pdfAction.id}/cancel`, { note: 'Cancel local Mac filing' }, {
        'Idempotency-Key': 'r1-r11-cancel-pdf-1',
      }),
    );
    expect(cancelPdfRes.status).toBe(200);
    const helperJobs = await withTenant(appSql, tenantId, (tx) => tx<{ state: string; error_message: string | null }[]>`
      SELECT state, error_message FROM helper_jobs WHERE action_proposal_id = ${pdfAction.id}`);
    expect(helperJobs).toHaveLength(1);
    expect(helperJobs[0]?.state).toBe('failed');
    expect(helperJobs[0]?.error_message).toBe('cancelled_by_owner');

    // R9 + Major #8 regression: /settings/taxonomy persists and disambiguates colliding IDs
    const taxSaveRes = await app.request(postJson('/api/v1/settings/taxonomy', {
      workspaces: [{ id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false }],
      tags: [
        { id: 'dup-id', name: 'Invoices', color: '#FDEFD0', archived: false },
        { id: 'dup-id', name: 'Tax', color: '#FAE7E7', archived: false },
      ],
      nb_labels: [{ id: 'lbl-reply', name: 'Needs reply', color: '#DFF3E9', archived: false }],
    }));
    expect(taxSaveRes.status).toBe(200);
    const taxGet = (await (await app.request('/api/v1/settings/taxonomy')).json()) as {
      workspaces: Array<{ id: string; name: string }>;
      tags: Array<{ id: string; name: string }>;
    };
    expect(taxGet.workspaces.map((w) => w.name)).toEqual(['Clinic']);
    expect(taxGet.tags.map((t) => t.name)).toEqual(['Invoices', 'Tax']);
    expect(new Set(taxGet.tags.map((t) => t.id)).size).toBe(2);

    // Verify hash-chained audit integrity on real Postgres 17
    const verifySql = db.as('nambox_verify');
    const chain = await withTenant(verifySql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  }, 30_000);

  it('supports email_label/gmail_label/nb_label filters with PHI exclusion, staging /mail/labels fallback, and POST /settings/taxonomy/item', async () => {
    const r3TenantId = uuidv7();
    await createTenant(db.as('nambox_migrate'), r3TenantId, 'Synthetic R3 Labels Tenant');
    const appSql = db.as('nambox_app');
    const clock = fixedClock('2026-12-28T12:00:00Z');
    const records = new ServerApi({ sql: appSql, tenantId: r3TenantId, clock });
    const taxonomy = new TaxonomyService({ sql: appSql, tenantId: r3TenantId });
    const eventBus = new EventBus();
    const events: LiveEvent[] = [];
    eventBus.subscribe((ev) => events.push(ev), { tenantId: r3TenantId });
    const app = createApp({ records, taxonomy, eventBus, tenantId: r3TenantId });

    // Seed canonical taxonomy so ws-clinic <-> Clinic and lbl-needs-reply <-> Needs reply aliases exist
    await taxonomy.getTaxonomyConfig();

    const gmailMailId = uuidv7();
    const emailLabelsMailId = uuidv7();
    const phiMailId = uuidv7();

    await withTenant(appSql, r3TenantId, async (tx) => {
      await createRecord(tx, r3TenantId, {
        recordId: gmailMailId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Vendor Receipt — Gmail Label',
            sender: 'receipts@vendor.example.test',
            workspaces: ['Clinic'],
            gmail_state: { labels: ['INBOX', 'UNREAD', 'Vendor Bills'] },
            nb_labels: ['Needs Reply'],
          },
          body: 'Synthetic receipt body.',
          attachments: [],
          trashed: false,
        },
      });
      await createRecord(tx, r3TenantId, {
        recordId: emailLabelsMailId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Tax Notice — Email Labels',
            sender: 'notice@tax.example.test',
            workspaces: ['ws-clinic'],
            email_labels: ['Tax-2026', 'SENT'],
            nb_labels: ['Waiting on'],
          },
          body: 'Synthetic tax notice body.',
          attachments: [],
          trashed: false,
        },
      });
      // PHI record with matching labels must NEVER be returned by label filters or /mail/labels fallback
      await createRecord(tx, r3TenantId, {
        recordId: phiMailId,
        kind: 'mail',
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
        content: {
          fields: {
            title: 'Classified Clinical Case',
            sensitivity: 'phi',
            workspaces: ['Clinic'],
            gmail_state: { labels: ['Vendor Bills', 'Secret-PHI-Label'] },
            nb_labels: ['Needs Reply'],
          },
          body: '',
          attachments: [],
          trashed: false,
        },
      });
    });

    // Major #4: filtering by workspace ID ('ws-clinic') matches BOTH 'Clinic' and 'ws-clinic' records (excluding PHI)
    const byWsId = (await (
      await app.request(postJson('/api/v1/records/slim-query', { workspace: 'ws-clinic', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byWsId.total_count).toBe(2);
    expect(new Set(byWsId.items.map((r) => r.id))).toEqual(new Set([gmailMailId, emailLabelsMailId]));

    // And filtering by display name ('Clinic') also matches both
    const byWsName = (await (
      await app.request(postJson('/api/v1/records/slim-query', { workspace: 'Clinic', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byWsName.total_count).toBe(2);
    expect(new Set(byWsName.items.map((r) => r.id))).toEqual(new Set([gmailMailId, emailLabelsMailId]));

    // Qodo #1: After renaming Clinic -> Practice on ws-clinic, filtering by 'ws-clinic' or 'Practice'
    // still returns existing 'Clinic'-tagged mail (and 'ws-clinic'-tagged mail), excluding PHI!
    const currentTax = await taxonomy.getTaxonomyConfig();
    const renameRes = await app.request(postJson('/api/v1/settings/taxonomy', {
      ...currentTax,
      workspaces: currentTax.workspaces.map((w) =>
        w.id === 'ws-clinic' ? { ...w, name: 'Practice' } : w,
      ),
    }));
    expect(renameRes.status).toBe(200);

    const byRenamedId = (await (
      await app.request(postJson('/api/v1/records/slim-query', { workspace: 'ws-clinic', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byRenamedId.total_count).toBe(2);
    expect(new Set(byRenamedId.items.map((r) => r.id))).toEqual(new Set([gmailMailId, emailLabelsMailId]));

    const byRenamedName = (await (
      await app.request(postJson('/api/v1/records/slim-query', { workspace: 'Practice', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byRenamedName.total_count).toBe(2);
    expect(new Set(byRenamedName.items.map((r) => r.id))).toEqual(new Set([gmailMailId, emailLabelsMailId]));

    // email_label matches gmail_state.labels case-insensitively and excludes PHI
    const byEmailLbl = (await (
      await app.request(postJson('/api/v1/records/slim-query', { email_label: 'vendor bills', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byEmailLbl.total_count).toBe(1);
    expect(byEmailLbl.items.map((r) => r.id)).toEqual([gmailMailId]);

    // gmail_label alias works identically and matches email_labels too
    const byGmailAlias = (await (
      await app.request(postJson('/api/v1/records/slim-query', { gmail_label: 'tax-2026', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byGmailAlias.total_count).toBe(1);
    expect(byGmailAlias.items.map((r) => r.id)).toEqual([emailLabelsMailId]);

    // nb_label matches fields->nb_labels case-insensitively by name AND by taxonomy ID, excluding PHI
    const byNbLbl = (await (
      await app.request(postJson('/api/v1/records/slim-query', { nb_label: 'needs reply', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byNbLbl.total_count).toBe(1);
    expect(byNbLbl.items.map((r) => r.id)).toEqual([gmailMailId]);

    const byNbLblId = (await (
      await app.request(postJson('/api/v1/records/slim-query', { nb_label: 'lbl-needs-reply', limit: 10 }))
    ).json()) as { items: Array<{ id: string }>; total_count: number };
    expect(byNbLblId.total_count).toBe(1);
    expect(byNbLblId.items.map((r) => r.id)).toEqual([gmailMailId]);

    // Minor #5 & #6: reject non-string label filters, control chars in filter values, and non-string color
    expect((await app.request(postJson('/api/v1/records/slim-query', { email_label: 123 }))).status).toBe(422);
    expect((await app.request(postJson('/api/v1/records/slim-query', { gmail_label: true }))).status).toBe(422);
    expect((await app.request(postJson('/api/v1/records/slim-query', { nb_label: ['bad'] }))).status).toBe(422);
    expect((await app.request(postJson('/api/v1/records/slim-query', { email_label: 'bad\u0000label' }))).status).toBe(422);
    expect((await app.request(postJson('/api/v1/records/slim-query', { workspace: 'Clinic\nBad' }))).status).toBe(422);
    expect((await app.request(postJson('/api/v1/settings/taxonomy/item', { group: 'tags', label: 'Valid', color: 12345 }))).status).toBe(422);

    // GET /api/v1/mail/labels falls back to non-PHI seeded labels, excluding system tokens & PHI labels
    const labelsRes = await app.request('/api/v1/mail/labels');
    expect(labelsRes.status).toBe(200);
    const labelsBody = (await labelsRes.json()) as { labels: string[] };
    expect(labelsBody.labels).toEqual(['Tax-2026', 'Vendor Bills']);

    // POST /api/v1/settings/taxonomy/item creates item and emits taxonomy.updated + records.changed
    const addRes = await app.request(postJson('/api/v1/settings/taxonomy/item', {
      group: 'tags',
      label: 'Insurance',
    }));
    expect(addRes.status).toBe(200);
    const addBody = (await addRes.json()) as {
      item: { id: string; name: string };
      taxonomy: { tags: Array<{ id: string; name: string }> };
      created: boolean;
    };
    expect(addBody.created).toBe(true);
    expect(addBody.item.id).toBe('tag-insurance');
    expect(addBody.item.name).toBe('Insurance');
    expect(events.some((e) => e.type === 'taxonomy.updated')).toBe(true);
    expect(events.some((e) => e.type === 'records.changed')).toBe(true);

    // Idempotent second call returns created: false
    const addDupRes = await app.request(postJson('/api/v1/settings/taxonomy/item', {
      group: 'tags',
      label: 'insurance',
    }));
    expect(addDupRes.status).toBe(200);
    const addDupBody = (await addDupRes.json()) as { created: boolean; item: { id: string } };
    expect(addDupBody.created).toBe(false);
    expect(addDupBody.item.id).toBe('tag-insurance');
  }, 30_000);
});
