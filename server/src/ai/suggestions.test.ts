import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedClock } from '../../../web/src/api/clock.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { MailImporter } from '../mail/in/import.js';
import { PretendMailbox, syntheticMail } from '../mail/in/fixtures/pretendMailbox.js';
import { ServerApi } from '../records/ServerApi.js';
import { RulesService } from '../rules/RulesService.js';
import { keyringFromEnv } from '../secrets/index.js';
import { SetupService } from '../setup/SetupService.js';
import { BudgetService, StudyService } from '../study/index.js';
import { AiAsker, FakeOpenRouterTransport } from './ask/index.js';
import { FakePresidio } from './encode/fixtures/mails.js';
import { AuditBlockLog, createBudgetGate, suggestForImportedMail } from './suggestions.js';

let db: TestDatabase;
let appSql: Sql;

const TEST_KEYRING = keyringFromEnv({ NAMBOX_SECRET_KEYS: `1:${Buffer.alloc(32, 0x42).toString('base64')}` });

beforeAll(async () => {
  db = await startTestDatabase();
  appSql = db.as('nambox_app');
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('Presidio + OpenRouter background AI suggestions', () => {
  it('encodes ordinary mail, creates approval-gated AI proposals, and enrolls Study card', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000c5101';
    await createTenant(db.as('nambox_migrate'), tenantId, 'AI Suggestions Tenant');
    await withTenant(db.as('nambox_migrate'), tenantId, (tx) => tx`
      INSERT INTO registries (tenant_id, registry)
      VALUES (${tenantId}, '{"kinds":[{"key":"mail","label":"Mail"}],"facets":[{"key":"workspace_tags","label":"Workspaces","type":"multi_select","cardinality":"many","required":false,"sensitivity":"normal","applies_to":["mail"],"origin":"core","retired_at":null,"options":[]}],"packs":[]}'::jsonb)
      ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
    `);

    const clock = fixedClock('2026-12-17T10:00:00Z');
    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const setup = new SetupService({ sql: appSql, tenantId, clock });
    await setup.submitSetup(
      { workspaces: [{ name: 'Work', addresses: ['owner@example.test'] }], pdf_folders: [] },
      'setup-ai-test',
    );
    const rules = new RulesService({ sql: appSql, tenantId, clock });
    const budgets = new BudgetService({ sql: appSql, tenantId, now: () => clock.now() });
    const study = new StudyService({ sql: appSql, tenantId, studyStart: new Date('2026-12-01T00:00:00Z') });

    // Import one synthetic ordinary mail.
    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1, {
      to: ['owner@example.test'],
      subject: 'Monthly cloud invoice',
      body: 'Your monthly cloud invoice is ready to review.',
    }));
    const importedIds: string[] = [];
    await new MailImporter({
      sql: appSql,
      tenantId,
      client: box,
      gate: () => 'ordinary',
      onImportedRecord: (id) => importedIds.push(id),
    }).importUnread();
    expect(importedIds).toHaveLength(1);
    const rawMail = await api.getRecord(importedIds[0]!);
    const mail = {
      ...rawMail,
      current: { ...rawMail.current, created_at: clock.now().toISOString() },
    };
    const rulesResult = await rules.evaluateMail({
      mail_id: mail.id,
      sender: String(mail.current.fields.sender ?? ''),
      recipient: 'owner@example.test',
      subject: 'Monthly cloud invoice',
    });

    const registry = await api.getRegistry();
    const firstTag = registry.facets.find((f) => f.key === 'workspace_tags')?.options?.[0]?.key;
    expect(firstTag).toBeTruthy();

    let openRouterCalls = 0;
    const transport = new FakeOpenRouterTransport(() => {
      openRouterCalls += 1;
      return JSON.stringify({
        tags: [firstTag],
        action: 'archive',
        summary: 'Routine monthly billing notice; safe to archive.',
      });
    });

    const asker = new AiAsker({
      sql: appSql,
      tenantId,
      presidio: new FakePresidio([]),
      transport,
      blockLog: new AuditBlockLog({ sql: appSql, tenantId }),
      keyring: TEST_KEYRING,
      budgetGate: { check: async () => ({ ok: true }) },
      now: () => clock.now(),
    });

    // 1. Inside active Study: charges 'study' budget, enrolls blind Study card, and suppresses unblinded cards.
    const res = await suggestForImportedMail({
      api,
      asker,
      mail,
      rulesResult,
      model: 'synthetic/test-model',
      study,
      budgets,
    });

    expect(res.askResult?.ok, JSON.stringify(res.askResult)).toBe(true);
    expect(openRouterCalls).toBe(1);
    expect(res.studyEnrolled).toBe(true);
    expect(res.proposalsCreated).toBe(0);

    const budgetAfterStudy = await budgets.getBudgets();
    expect(budgetAfterStudy.study.spent_usd).toBeGreaterThan(0);
    expect(budgetAfterStudy.ordinary.spent_usd).toBe(0);

    const studyCard = await study.getStudyCard(mail.id);
    expect(studyCard.in_study).toBe(true);

    // 2. Outside Study (no study service): creates approval-gated AI tag + archive proposals (not auto-approved).
    const resOutside = await suggestForImportedMail({
      api,
      asker,
      mail,
      rulesResult: {
        choice: { tags: [], action: null },
        tags_authority: null,
        action_authority: null,
        suggestions: [],
        suppressed: [],
      },
      model: 'synthetic/test-model',
      budgets,
    });

    expect(resOutside.askResult?.ok).toBe(true);
    expect(resOutside.studyEnrolled).toBe(false);
    expect(resOutside.proposalsCreated).toBe(2);

    const proposals = await api.listProposals();
    expect(proposals.some((p) => p.origin === 'agent' && p.state === 'pending')).toBe(true);

    const actions = await api.listActionProposals();
    expect(actions.some((a) => a.action_type === 'mail.archive' && a.state === 'pending')).toBe(true);
  });

  it('skips held/patient mail without calling Presidio or OpenRouter', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000c5102';
    await createTenant(db.as('nambox_migrate'), tenantId, 'AI Held Mail Tenant');

    const clock = fixedClock('2026-12-17T10:00:00Z');
    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const rules = new RulesService({ sql: appSql, tenantId, clock });

    const box = new PretendMailbox();
    box.deliver('INBOX', syntheticMail(1, { subject: 'Held synthetic test' }));
    await new MailImporter({
      sql: appSql,
      tenantId,
      client: box,
      gate: () => 'patient',
    }).importUnread();

    const page = await api.queryRecords({ kinds: ['mail'], limit: 10 });
    expect(page.rows).toHaveLength(1);
    const heldMail = page.rows[0]!;
    const rulesResult = await rules.evaluateMail({ mail_id: heldMail.id, sender: '', subject: '' });

    let called = false;
    const asker = {
      ask: async () => {
        called = true;
        throw new Error('Should not be called on held mail');
      },
    };

    const res = await suggestForImportedMail({
      api,
      asker,
      mail: heldMail,
      rulesResult,
      model: 'synthetic/test-model',
    });

    expect(called).toBe(false);
    expect(res).toEqual({ askResult: null, proposalsCreated: 0, studyEnrolled: false });
  });

  it('refuses via createBudgetGate when the ordinary budget is paused or exhausted', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000c5103';
    await createTenant(db.as('nambox_migrate'), tenantId, 'AI Budget Gate Tenant');

    const budgets = new BudgetService({ sql: appSql, tenantId });
    const gate = createBudgetGate(budgets);
    expect(await gate.check('ordinary')).toEqual({ ok: true });

    await budgets.changeBudgetLimit('ordinary', 0.01, 'limit-small');
    await budgets.trySpend({ budget: 'ordinary', costUsd: 0.01, mailId: '0190e000-0000-7000-8000-0000000c5199', model: 'synthetic/test-model' });
    const refused = await gate.check('ordinary');
    expect(refused.ok).toBe(false);
  });

  it('writes sanitized leak-block events to audit_events via AuditBlockLog', async () => {
    const tenantId = '0190e000-0000-7000-8000-0000000c5104';
    await createTenant(db.as('nambox_migrate'), tenantId, 'AI Audit BlockLog Tenant');

    const log = new AuditBlockLog({ sql: appSql, tenantId });
    await log.record({ at: '2026-12-17T10:00:00Z', strict: false, hits: ['email'] });

    const count = await withTenant(appSql, tenantId, async (tx) => {
      const [row] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n
          FROM audit_events
         WHERE action = 'ai.leak_blocked' AND outcome = 'refused'
      `;
      return row?.n ?? 0;
    });
    expect(count).toBe(1);
  });
});
