// C6: rules, patterns, correction learning, overridden suggestion suppression, and RLS isolation tests.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fixedClock } from '../../../web/src/api/clock.js';
import { FIXTURE_TIME } from '../../../web/src/api/contract-suite/harness.js';
import { verifyAuditChain } from '../db/audit.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import { ServerApi } from '../records/ServerApi.js';
import { serverHarness } from '../records/serverHarness.js';
import { SetupService } from '../setup/SetupService.js';
import { RulesService } from './RulesService.js';

let db: TestDatabase | undefined;
beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

async function makeRulesEnv() {
  const h = await serverHarness(db!)();
  const tenantId = (h as typeof h & { tenantId: string }).tenantId;
  const appSql = db!.as('nambox_app');
  const rules = new RulesService({ sql: appSql, tenantId, clock: h.clock });
  const setup = new SetupService({ sql: appSql, tenantId, clock: h.clock });
  const records = h.api as ServerApi;
  return { rules, setup, records, tenantId, appSql, clock: h.clock, id: h.id };
}

describe('RulesService (C6)', () => {
  it('enforces order of authority: owner rule > learned rule > AI/pattern suggestion, and labels each source', async () => {
    const { rules, setup, id } = await makeRulesEnv();

    // Seed workspace pattern via setup: me@college.example.test -> College
    await setup.submitSetup({
      workspaces: [
        { name: 'Company', addresses: ['me@company.example.test'] },
        { name: 'College', addresses: ['me@college.example.test'] },
        { name: 'Clinic', addresses: ['me@clinic.example.test'] },
      ],
      pdf_folders: [],
    }, 'setup-1');

    // Learned rule via 2 corrections: sender billing@vendor.example.test -> Clinic
    // (First remove seeded rules so we control every tier cleanly.)
    for (const existing of await rules.listRules()) {
      await rules.removeRule(existing.id, `rm-${existing.id}`);
    }

    // Create a learned rule (tag College) and an owner rule (tag Company) for the same sender.
    await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'shared@example.test',
      target_kind: 'tag',
      target_value: 'College',
    }, 'c1');
    const c2 = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'shared@example.test',
      target_kind: 'tag',
      target_value: 'College',
    }, 'c2');
    const learnedRule = await rules.acceptRuleOffer(c2.offer!.id, 'accept-1');

    const ownerRule = await rules.createRule({
      name: 'Owner overrides learned and AI',
      when: { sender: 'shared@example.test' },
      then: { add_tags: ['Company'] },
    }, 'owner-1');

    // Mail matches owner rule, learned rule, setup pattern (recipient -> Clinic), and high-confidence AI suggestion.
    const res1 = await rules.evaluateMail({
      mail_id: id('mail-1'),
      sender: 'Shared Sender <shared@example.test>',
      recipient: 'me@clinic.example.test',
      subject: 'Monthly notice',
    }, [
      { source: 'ai', tags: ['Clinic'], action: 'archive', confidence: 0.99, rationale: 'High confidence AI' },
    ]);

    // Owner rule wins tags even against learned rule and 0.99 confidence AI.
    expect(res1.choice.tags).toEqual(['Company']);
    expect(res1.tags_authority).toBe('owner');
    // No rule sets action, so AI action is used with authority 'suggestion'.
    expect(res1.choice.action).toBe('archive');
    expect(res1.action_authority).toBe('suggestion');
    // Every suggestion carries where it came from, ordered owner > learned > pattern > ai.
    expect(res1.suggestions.map((s) => [s.authority, s.source, s.tags])).toEqual([
      ['owner', 'owner_rule', ['Company']],
      ['learned', 'learned_rule', ['College']],
      ['suggestion', 'pattern', ['Clinic']],
      ['suggestion', 'ai', ['Clinic']],
    ]);

    // Switch off owner rule -> learned rule beats pattern and AI.
    await rules.editRule(ownerRule.id, { enabled: false }, 'disable-owner');
    const res2 = await rules.evaluateMail({
      mail_id: id('mail-1'),
      sender: 'shared@example.test',
      recipient: 'me@clinic.example.test',
      subject: 'Monthly notice',
    }, [
      { source: 'ai', tags: ['Clinic'], action: 'archive', confidence: 0.99 },
    ]);
    expect(res2.choice.tags).toEqual(['College']);
    expect(res2.tags_authority).toBe('learned');
    expect(res2.suggestions.map((s) => s.authority)).toEqual(['learned', 'suggestion', 'suggestion']);

    // Switch off learned rule too -> pattern/AI suggestion now applies.
    await rules.editRule(learnedRule.id, { enabled: false }, 'disable-learned');
    const res3 = await rules.evaluateMail({
      mail_id: id('mail-1'),
      sender: 'shared@example.test',
      recipient: 'me@clinic.example.test',
      subject: 'Monthly notice',
    }, [
      { source: 'ai', tags: ['Clinic'], action: 'archive', confidence: 0.99 },
    ]);
    expect(res3.choice.tags).toEqual(['Clinic']);
    expect(res3.tags_authority).toBe('suggestion');
    expect(res3.suggestions.every((s) => s.authority === 'suggestion')).toBe(true);
  });

  it('offers "Always …?" only after two identical corrections, and creates a visible learned rule on accept', async () => {
    const { rules } = await makeRulesEnv();

    // 1st correction: no offer.
    const first = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'News@Clinic.Example.Test',
      target_kind: 'tag',
      target_value: 'Clinic',
    }, 'corr-1');
    expect(first).toEqual({ correction_count: 1, offer: null });
    expect(await rules.listRuleOffers()).toEqual([]);

    // Replaying the same idempotency key does NOT count as a second correction.
    const retry = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'News@Clinic.Example.Test',
      target_kind: 'tag',
      target_value: 'Clinic',
    }, 'corr-1');
    expect(retry).toEqual({ correction_count: 1, offer: null });

    // A different correction (different target) stays at count 1 and offers nothing.
    const diff = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'news@clinic.example.test',
      target_kind: 'tag',
      target_value: 'Company',
    }, 'corr-diff');
    expect(diff).toEqual({ correction_count: 1, offer: null });

    // 2nd identical correction triggers "Always …?" offer.
    const second = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'news@clinic.example.test',
      target_kind: 'tag',
      target_value: 'Clinic',
    }, 'corr-2');
    expect(second.correction_count).toBe(2);
    expect(second.offer).not.toBeNull();
    expect(second.offer!.prompt).toBe('Always tag mail from news@clinic.example.test as Clinic?');
    expect(await rules.listRuleOffers()).toHaveLength(1);

    // Accepting creates a visible learned rule and clears the pending offer.
    const learned = await rules.acceptRuleOffer(second.offer!.id, 'accept-offer');
    expect(learned).toMatchObject({
      source: 'learned',
      enabled: true,
      when: { sender: 'news@clinic.example.test' },
      then: { add_tags: ['Clinic'] },
    });
    expect(await rules.listRuleOffers()).toEqual([]);
    expect((await rules.listRules()).some((r) => r.id === learned.id && r.source === 'learned')).toBe(true);

    // Accepting again returns 409 proposal_not_pending.
    await expect(rules.acceptRuleOffer(second.offer!.id, 'accept-again')).rejects.toMatchObject({
      status: 409,
      code: 'proposal_not_pending',
    });

    // Action corrections also offer "Always …?" after 2 corrections and beat AI action suggestions.
    const a1 = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'digest@vendor.example.test',
      target_kind: 'action',
      target_value: 'archive',
    }, 'act-1');
    expect(a1.offer).toBeNull();
    const a2 = await rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'digest@vendor.example.test',
      target_kind: 'action',
      target_value: 'archive',
    }, 'act-2');
    expect(a2.offer!.prompt).toBe('Always archive mail from digest@vendor.example.test?');
    const learnedAction = await rules.acceptRuleOffer(a2.offer!.id, 'accept-act');
    expect(learnedAction.source).toBe('learned');

    const evalAction = await rules.evaluateMail({
      sender: 'digest@vendor.example.test',
      subject: 'Digest #12',
    }, [{ source: 'ai', action: 'trash', confidence: 0.95 }]);
    expect(evalAction.choice.action).toBe('archive');
    expect(evalAction.action_authority).toBe('learned');
  });

  it('records overridden suggestions and never offers them again for that case', async () => {
    const { rules, id } = await makeRulesEnv();
    const mailId = id('mail-2');

    // Before override: AI suggestion for Clinic + archive is offered.
    const before = await rules.evaluateMail({
      mail_id: mailId,
      sender: 'unknown@example.test',
      subject: 'Schedule note',
    }, [
      { source: 'ai', tags: ['Clinic', 'College'], action: 'archive', confidence: 0.9 },
    ]);
    expect(before.choice).toEqual({ tags: ['Clinic', 'College'], action: 'archive' });

    // Owner overrides tag 'Clinic' on this mail and action 'archive' for this sender.
    await rules.recordOverride({ case_key: mailId, kind: 'tag', value: 'Clinic', source: 'ai' }, 'ov-1');
    await rules.recordOverride({ case_key: 'sender:unknown@example.test', kind: 'action', value: 'archive', source: 'ai' }, 'ov-2');

    const after = await rules.evaluateMail({
      mail_id: mailId,
      sender: 'unknown@example.test',
      subject: 'Schedule note',
    }, [
      { source: 'ai', tags: ['Clinic', 'College'], action: 'archive', confidence: 0.9 },
    ]);
    expect(after.choice).toEqual({ tags: ['College'], action: null });
    expect(after.suppressed).toEqual([
      { kind: 'tag', value: 'Clinic' },
      { kind: 'action', value: 'archive' },
    ]);

    // A different mail from a different sender still gets 'Clinic'.
    const otherMail = await rules.evaluateMail({
      mail_id: id('mail-3'),
      sender: 'someone-else@example.test',
      subject: 'Schedule note',
    }, [
      { source: 'ai', tags: ['Clinic'], action: 'archive', confidence: 0.9 },
    ]);
    expect(otherMail.choice).toEqual({ tags: ['Clinic'], action: 'archive' });
    expect(otherMail.suppressed).toEqual([]);
  });

  it('keeps switched-off rules inert and preserves audit chain integrity', async () => {
    const { rules, records, appSql, tenantId } = await makeRulesEnv();
    const rule = await rules.createRule({
      name: 'Subject rule',
      when: { subject_has: 'Invoice' },
      then: { add_tags: ['Company'] },
    }, 'sub-rule-1');

    expect((await rules.evaluateMail({ sender: 'a@example.test', subject: 'November Invoice' })).choice.tags)
      .toEqual(['Company']);

    await rules.editRule(rule.id, { enabled: false }, 'off-1');
    expect((await rules.evaluateMail({ sender: 'a@example.test', subject: 'November Invoice' })).choice.tags)
      .toEqual([]);

    await rules.editRule(rule.id, { enabled: true }, 'on-1');
    expect((await rules.evaluateMail({ sender: 'a@example.test', subject: 'November Invoice' })).choice.tags)
      .toEqual(['Company']);

    await rules.removeRule(rule.id, 'del-1');
    expect((await rules.evaluateMail({ sender: 'a@example.test', subject: 'November Invoice' })).choice.tags)
      .toEqual([]);

    const audit = await records.getAudit();
    expect(audit.slice(0, 4).map((e) => e.action)).toEqual([
      'rule.delete', 'rule.update', 'rule.update', 'rule.create',
    ]);
    const chain = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(chain.ok).toBe(true);
  });

  it('isolates rules, correction offers, and overrides between tenants under RLS', async () => {
    const a = await makeRulesEnv();
    const tenantRule = await a.rules.createRule({
      name: 'Tenant A rule',
      when: { sender: 'a-only@example.test' },
      then: { add_tags: ['Company'] },
    }, 'a-rule-1');
    await a.rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'learn-a@example.test',
      target_kind: 'tag',
      target_value: 'Company',
    }, 'a-c1');
    await a.rules.recordCorrection({
      pattern_kind: 'sender',
      pattern_value: 'learn-a@example.test',
      target_kind: 'tag',
      target_value: 'Company',
    }, 'a-c2');
    await a.rules.recordOverride({ case_key: 'case-a', kind: 'tag', value: 'Clinic' }, 'a-ov-1');

    const tenantB = '0190f000-0000-7000-8000-0000000000c6';
    await createTenant(db!.as('nambox_migrate'), tenantB, 'Tenant B rules test');
    await withTenant(db!.as('nambox_migrate'), tenantB, (tx) =>
      tx`INSERT INTO registries (tenant_id, registry) VALUES (${tenantB}, '{"kinds":[],"facets":[{"key":"workspace_tags","label":"Workspaces","type":"multi_select","cardinality":"many","required":false,"sensitivity":"normal","applies_to":["mail"],"origin":"core","retired_at":null,"options":[{"key":"Company","label":"Company","position":1}]}],"packs":[]}'::jsonb)`);
    const rulesB = new RulesService({
      sql: db!.as('nambox_app'),
      tenantId: tenantB,
      clock: fixedClock(FIXTURE_TIME),
    });

    expect(await rulesB.listRules()).toEqual([]);
    expect(await rulesB.listRuleOffers()).toEqual([]);
    expect(await rulesB.listOverrides()).toEqual([]);
    await expect(rulesB.editRule(tenantRule.id, { enabled: false }, 'b-edit')).rejects.toMatchObject({ status: 404 });
    await expect(rulesB.removeRule(tenantRule.id, 'b-del')).rejects.toMatchObject({ status: 404 });
    expect((await rulesB.evaluateMail({ sender: 'a-only@example.test', subject: 'Hi' })).choice.tags).toEqual([]);
  });

  it('blocks display-name <addr> spoofing, handles concurrent recordCorrection, audits offers, and exposes learned actions', async () => {
    const { normalizeAddress, extractAddresses } = await import('./matcher.js');
    expect(normalizeAddress('"Fake <trusted@clinic.example.test>" <attacker@evil.example.test>')).toBe('attacker@evil.example.test');
    expect(extractAddresses('"Doe, Jane" <jane@example.test>, other@example.test')).toEqual(['jane@example.test', 'other@example.test']);

    const { rules, records, appSql, tenantId } = await makeRulesEnv();
    await rules.createRule({
      name: 'Trusted clinic rule',
      when: { sender: 'trusted@clinic.example.test' },
      then: { add_tags: ['Clinic'] },
    }, 'spoof-rule');
    const spoofed = await rules.evaluateMail({
      sender: '"Fake <trusted@clinic.example.test>" <attacker@evil.example.test>',
      subject: 'Spoofed',
    });
    expect(spoofed.choice.tags).toEqual([]);

    // Concurrent recordCorrection for same pattern/target uses atomic upsert with no 23505.
    const corrInput = {
      pattern_kind: 'subject_has' as const,
      pattern_value: 'Invoice',
      target_kind: 'action' as const,
      target_value: 'archive',
    };
    const [r1, r2] = await Promise.all([
      rules.recordCorrection(corrInput, 'conc-1'),
      rules.recordCorrection({ ...corrInput, pattern_value: 'invoice' }, 'conc-2'),
    ]);
    const counts = [r1.correction_count, r2.correction_count].sort((x, y) => x - y);
    expect(counts).toEqual([1, 2]);
    const offer = r1.offer ?? r2.offer;
    expect(offer).not.toBeNull();

    // Learned action rule exposes its action in listRules() and can be edited.
    const learned = await rules.acceptRuleOffer(offer!.id, 'accept-conc');
    expect(learned.then.action).toBe('archive');
    const edited = await rules.editRule(learned.id, { name: 'Archive invoices', then: { add_tags: [], action: 'archive' } }, 'edit-learned');
    expect(edited.then.action).toBe('archive');

    // Audit chain includes rule.correction and verifies cleanly.
    const audit = await records.getAudit();
    expect(audit.some((e) => e.action === 'rule.correction')).toBe(true);
    await withTenant(appSql, tenantId, async (tx) => {
      expect((await verifyAuditChain(tx)).ok).toBe(true);
    });
  });
});
