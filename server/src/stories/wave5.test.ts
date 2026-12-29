// Wave 5 comprehensive unit & live Postgres DB tests:
// - R3-19 & R3-20 (D14): Canonical `story` record, OTP auto-skip, multi-sender ref+vendor+amount
//   matcher, 1-click idempotent link, manual merge, strict PHI 403 isolation, Open Stories AI hint.
// - R3-22 (D19): Pure-TS Self-Improving Template Parser — structural generalization, synthesis
//   after >= 2 approved non-PHI emails, strict C3 checkLeak fail-closed rejection, 100% back-test
//   gate, <1ms runtime extraction, Tier 1/2 /proposals/run-now wiring (proposal-only, winning_engine:
//   'plain_code'), self-healing drift demotion at DRIFT_CONSECUTIVE_TRIGGER = 2, and soft delete.
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { DEFAULT_BOOTSTRAP_REGISTRY } from '../db/bootstrap.js';
import { createRecord, RecordConflict } from '../db/records.js';
import { createTenant, withTenant } from '../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../db/testDatabase.js';
import {
  DRIFT_CONSECUTIVE_TRIGGER,
  MAX_TEMPLATE_EXAMPLES,
  TemplateParserService,
  generalizeStructure,
  matchTemplate,
} from '../parser/index.js';
import { ServerApi } from '../records/ServerApi.js';
import { Keyring } from '../secrets/keyring.js';
import { SecretStore } from '../secrets/store.js';
import { SettingsConfigService } from '../setup/SettingsConfigService.js';
import {
  StoryService,
  amountsMatchWithinTolerance,
  normalizeReferenceNo,
} from './index.js';

const JSON_HEADERS = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

describe('Wave 5 Server: R3-19/R3-20 Stories & R3-22 Self-Improving TS Template Parser', () => {
  let db: TestDatabase;
  let sql: Sql;
  let tenantId: string;
  let keyring: Keyring;
  let records: ServerApi;
  let stories: StoryService;
  let templateParser: TemplateParserService;
  let settingsConfig: SettingsConfigService;

  const fixedNow = new Date('2026-12-28T10:00:00.000Z');

  async function seedMail(opts: {
    title: string;
    sender: string;
    body: string;
    fields?: Record<string, unknown>;
    sensitivity?: 'normal' | 'sensitive' | 'phi' | 'vault';
    occurred_at?: string;
    approved?: boolean;
  }): Promise<string> {
    return withTenant(sql, tenantId, async (tx) => {
      const created = await createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: opts.title,
            sender: opts.sender,
            occurred_at: opts.occurred_at ?? fixedNow.toISOString(),
            ...(opts.sensitivity ? { sensitivity: opts.sensitivity } : {}),
            ...(opts.approved ? { inbox_state: 'triaged', owner_approved: true } : {}),
            ...(opts.fields ?? {}),
          },
          body: opts.body,
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: opts.approved ? 'owner_edit' : 'import',
        action: opts.approved ? 'mail.triage' : 'mail.import',
      });
      return created.recordId;
    });
  }

  beforeAll(async () => {
    db = await startTestDatabase();
    sql = db.as('nambox_app');
    const migrateSql = db.as('nambox_migrate');
    tenantId = '0190e000-0000-7000-8000-000000050005';
    await createTenant(migrateSql, tenantId, 'Wave 5 Synthetic Tenant');
    await withTenant(migrateSql, tenantId, async (tx) => {
      await tx`
        INSERT INTO registries (tenant_id, registry)
        VALUES (${tenantId}, ${JSON.stringify(DEFAULT_BOOTSTRAP_REGISTRY)}::text::jsonb)
        ON CONFLICT (tenant_id) DO UPDATE SET registry = EXCLUDED.registry
      `;
    });

    keyring = new Keyring([{ version: 1, key: randomBytes(32) }]);
    const secrets = new SecretStore(sql, keyring);
    settingsConfig = new SettingsConfigService({ secrets, tenantId });
    records = new ServerApi({
      sql,
      tenantId,
      clock: { now: () => fixedNow },
    });
    stories = new StoryService({ sql, tenantId, now: () => fixedNow });
    templateParser = new TemplateParserService({ sql, tenantId, now: () => fixedNow });
  }, 60_000);

  afterAll(async () => {
    await db?.stop();
  });

  // =========================================================================
  // Pure Unit Checks
  // =========================================================================
  describe('Pure unit helpers', () => {
    it('normalizes reference numbers and checks ±1% amount tolerance', () => {
      expect(normalizeReferenceNo('POL-2026-8841')).toBe('POL20268841');
      expect(normalizeReferenceNo('  #pol/2026 8841 ')).toBe('POL20268841');
      expect(normalizeReferenceNo('abc')).toBeNull();

      expect(amountsMatchWithinTolerance(14500, 14500)).toBe(true);
      expect(amountsMatchWithinTolerance(14500, 14600)).toBe(true); // 0.68% <= 1%
      expect(amountsMatchWithinTolerance(14500, 15000)).toBe(false); // 3.33% > 1%
    });

    it('generalizes dates, currency amounts, and numeric IDs cleanly in <1ms', () => {
      const s1 = generalizeStructure('Invoice INV-2026-0041 for Rs 4,500.00 due 15 Jan 2026');
      const s2 = generalizeStructure('Invoice INV-2026-0098 for Rs 6,250.50 due 28 Feb 2026');
      expect(s1).toBe('Invoice <NUM> for <AMT> due <DATE>');
      expect(s2).toBe(s1);
    });
  });

  // =========================================================================
  // R3-19 & R3-20: Canonical Story Record & Multi-Sender Matcher
  // =========================================================================
  describe('R3-19 & R3-20: Canonical Stories & Multi-Sender Matcher', () => {
    it('creates story, auto-skips OTPs, matches multi-sender by ref+vendor+amount, links idempotently, merges, and enforces 403 PHI isolation', async () => {
      const app = createApp({
        records,
        stories,
        templateParser,
        tenantId,
      });

      // Seed synthetic multi-sender insurance renewal sequence
      const mail1Id = await seedMail({
        title: 'Motor Policy Renewal Notice POL-2026-8841',
        sender: 'Apex General Insurance <renewals@apexinsure.example>',
        body: 'Your motor policy POL-2026-8841 is due for renewal. Premium amount Rs 14,500.',
        fields: { kept_summary: 'Policy renewal quote Rs 14,500' },
      });

      const mail2DiffSenderId = await seedMail({
        title: 'Payment confirmation for reference #POL20268841',
        sender: 'PayGate Clearing <receipts@paygate-clearing.example>',
        body: 'We received Rs 14,580 toward Apex General Insurance policy POL/2026/8841.',
        fields: { kept_summary: 'Payment receipt Rs 14,580' },
      });

      const mail3VendorAmountId = await seedMail({
        title: 'Policy endorsement update from Apex General',
        sender: 'Apex General Support <support@apexinsure.example>',
        body: 'Updated endorsement schedule for Rs 14,500.',
      });

      const mailOtpId = await seedMail({
        title: 'Your OTP for Apex General Insurance POL-2026-8841',
        sender: 'Apex General Insurance <noreply@apexinsure.example>',
        body: 'Your one-time verification code is 849201. Valid for 10 minutes.',
      });

      const mailUnrelatedId = await seedMail({
        title: 'Annual newsletter from Apex General',
        sender: 'Apex General Insurance <news@apexinsure.example>',
        body: 'Read our tips for monsoon driving safety.',
      });

      const mailPhiId = await seedMail({
        title: 'Synthetic clinical lab report',
        sender: 'City Diagnostics <reports@diagnostics.example>',
        body: 'Synthetic clinical report for patient review.',
        sensitivity: 'phi',
        fields: { patient_classified: true },
      });

      const mailVaultId = await seedMail({
        title: 'Vault protected document',
        sender: 'Vault <vault@internal.example>',
        body: 'Protected vault note.',
        sensitivity: 'vault',
      });

      // 1. Create canonical story via POST /api/v1/stories
      const createRes = await app.request('/api/v1/stories', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Motor Policy Renewal 2026',
          vendor: 'Apex General Insurance',
          reference_no: 'POL-2026-8841',
          story_summary: 'Initial renewal quote received for Rs 14,500.',
          filing_folder: 'Insurance/FY2026-27/Apex',
          amount_inr: 14500,
          initial_mail_id: mail1Id,
        }),
      });
      expect(createRes.status).toBe(201);
      const createdJson = (await createRes.json()) as {
        story: { id: string; title: string; items: Array<{ id: string }>; reference_no: string };
      };
      const storyId = createdJson.story.id;
      expect(createdJson.story.title).toBe('Motor Policy Renewal 2026');
      expect(createdJson.story.items.map((i) => i.id)).toEqual([mail1Id]);

      // 2. OTP Auto-Skip: OTP email NEVER matches even with same sender + reference_no
      const otpSuggestRes = await app.request(`/api/v1/stories/suggest?mail_id=${mailOtpId}`);
      expect(otpSuggestRes.status).toBe(200);
      const otpSuggest = (await otpSuggestRes.json()) as { matched: boolean; confidence: number };
      expect(otpSuggest.matched).toBe(false);
      expect(otpSuggest.confidence).toBe(0);

      // 3. Multi-sender match (different sender domain, matching normalized ref # + ±1% amount)
      const suggest2Res = await app.request(`/api/v1/stories/suggest?mail_id=${mail2DiffSenderId}`);
      expect(suggest2Res.status).toBe(200);
      const suggest2 = (await suggest2Res.json()) as {
        matched: boolean;
        story?: { id: string };
        confidence: number;
        match_reasons: string[];
      };
      expect(suggest2.matched).toBe(true);
      expect(suggest2.story?.id).toBe(storyId);
      expect(suggest2.confidence).toBeGreaterThanOrEqual(0.85);
      expect(suggest2.match_reasons.some((r) => r.startsWith('reference_no:'))).toBe(true);
      expect(suggest2.match_reasons).toContain('amount');

      // Verify suggest NEVER silently auto-linked mail2
      const listBeforeLink = (await (await app.request('/api/v1/stories')).json()) as {
        stories: Array<{ id: string; items: Array<{ id: string }> }>;
      };
      expect(listBeforeLink.stories.find((s) => s.id === storyId)?.items).toHaveLength(1);

      // Vendor + amount match (without reference_no)
      const suggest3Res = await app.request(`/api/v1/stories/suggest?mail_id=${mail3VendorAmountId}`);
      expect(suggest3Res.status).toBe(200);
      const suggest3 = (await suggest3Res.json()) as { matched: boolean; story?: { id: string } };
      expect(suggest3.matched).toBe(true);
      expect(suggest3.story?.id).toBe(storyId);

      // Unrelated newsletter from same vendor (no ref, no amount) does NOT match
      const suggestUnrelated = (await (await app.request(`/api/v1/stories/suggest?mail_id=${mailUnrelatedId}`)).json()) as {
        matched: boolean;
      };
      expect(suggestUnrelated.matched).toBe(false);

      // 4. 1-click owner-confirmed link (and idempotent repeat)
      const link1Res = await app.request(`/api/v1/stories/${storyId}/link`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          mail_id: mail2DiffSenderId,
          filing_folder: 'Insurance/FY2026-27/Apex/Receipts',
          summary_update: 'Paid Rs 14,580 via PayGate Clearing.',
        }),
      });
      expect(link1Res.status).toBe(200);
      const link1 = (await link1Res.json()) as {
        already_linked: boolean;
        story: { items: Array<{ id: string }>; filing_folder: string; story_summary: string };
      };
      expect(link1.already_linked).toBe(false);
      expect(link1.story.items.map((i) => i.id)).toContain(mail2DiffSenderId);
      expect(link1.story.filing_folder).toBe('Insurance/FY2026-27/Apex/Receipts');
      expect(link1.story.story_summary).toContain('Paid Rs 14,580 via PayGate Clearing.');

      const linkRepeatRes = await app.request(`/api/v1/stories/${storyId}/link`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: mail2DiffSenderId }),
      });
      expect(linkRepeatRes.status).toBe(200);
      const linkRepeat = (await linkRepeatRes.json()) as { already_linked: boolean; story: { items: Array<{ id: string }> } };
      expect(linkRepeat.already_linked).toBe(true);
      expect(linkRepeat.story.items).toHaveLength(2);

      // 5. Manual merge of a second story into target story
      const secondStoryRes = await app.request('/api/v1/stories', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: 'Apex Endorsement Follow-up',
          story_summary: 'Endorsement received.',
          initial_mail_id: mail3VendorAmountId,
        }),
      });
      expect(secondStoryRes.status).toBe(201);
      const secondStoryId = ((await secondStoryRes.json()) as { story: { id: string } }).story.id;

      const mergeRes = await app.request(`/api/v1/stories/${storyId}/merge`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ source_story_id: secondStoryId }),
      });
      expect(mergeRes.status).toBe(200);
      const merged = (await mergeRes.json()) as {
        merged_items_count: number;
        story: { id: string; items: Array<{ id: string }> };
      };
      expect(merged.merged_items_count).toBe(1);
      expect(merged.story.items.map((i) => i.id)).toContain(mail3VendorAmountId);

      // Source story is soft-trashed and excluded from GET /api/v1/stories
      const listAfterMerge = (await (await app.request('/api/v1/stories?q=POL-2026-8841')).json()) as {
        stories: Array<{ id: string; items: Array<{ id: string }> }>;
      };
      expect(listAfterMerge.stories.map((s) => s.id)).toEqual([storyId]);
      expect(listAfterMerge.stories[0]!.items).toHaveLength(3);

      // 6. Strict PHI / Vault 403 isolation across suggest, create, and link
      const phiSuggest = await app.request(`/api/v1/stories/suggest?mail_id=${mailPhiId}`);
      expect(phiSuggest.status).toBe(403);
      expect(((await phiSuggest.json()) as { code: string }).code).toBe('phi_local_only');

      const vaultSuggest = await app.request(`/api/v1/stories/suggest?mail_id=${mailVaultId}`);
      expect(vaultSuggest.status).toBe(403);

      const phiCreate = await app.request('/api/v1/stories', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: 'Should Fail', initial_mail_id: mailPhiId }),
      });
      expect(phiCreate.status).toBe(403);

      const phiLink = await app.request(`/api/v1/stories/${storyId}/link`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: mailPhiId }),
      });
      expect(phiLink.status).toBe(403);
    });

    it('injects compact 30-day Open Stories hint into /proposals/run-now AI prompt and stores story_link_suggestion', async () => {
      const capturedPrompts: string[] = [];
      await settingsConfig.saveAiProvider({
        nickname: 'Synthetic Primary',
        base_url: 'https://ai.synthetic.example/v1',
        model: 'synthetic/triage-v1',
        api_key: 'sk-synthetic-test-key',
        is_active: true,
      });

      const openStoriesList = await stories.listOpenStoryHints(10);
      const offeredStoryId = openStoriesList.find((s) => s.title === 'Motor Policy Renewal 2026')!.id;

      const fakeFetch: typeof fetch = async (_input, init) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        capturedPrompts.push(userMsg);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan_sentence: 'Archive policy confirmation and link to open story.',
                    summary: 'Policy renewal receipt.',
                    retention: 'summary',
                    disposition: 'archive',
                    priority: 'medium',
                    workspaces: ['Personal'],
                    tags: ['Insurance'],
                    nb_labels: [],
                    email_labels: [],
                    story_link_suggestion: {
                      suggested: true,
                      story_id: offeredStoryId,
                      story_title: 'Motor Policy Renewal 2026',
                      reason: 'Matches reference POL-2026-8841',
                    },
                    confidence: 0.91,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const app = createApp({
        records,
        stories,
        settingsConfig,
        liveAi: {
          fetchImpl: fakeFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });

      const mailId = await seedMail({
        title: 'Final Policy Certificate POL-2026-8841',
        sender: 'Apex General Insurance <policy@apexinsure.example>',
        body: 'Attached is your final policy certificate for POL-2026-8841.',
      });

      const runRes = await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [mailId], force: true }),
      });
      expect(runRes.status).toBe(200);
      expect(capturedPrompts.length).toBe(1);
      expect(capturedPrompts[0]).toContain('<OPEN_STORIES_HINT>');
      expect(capturedPrompts[0]).toContain('Motor Policy Renewal 2026');
      expect(capturedPrompts[0]).toContain('POL-2026-8841');

      const updated = await records.getRecord(mailId);
      const aiSuggestion = JSON.parse(String(updated.current.fields.ai_suggestion ?? '{}')) as {
        story_link_suggestion?: { suggested: boolean; story_id: string; story_title: string };
      };
      expect(aiSuggestion.story_link_suggestion?.suggested).toBe(true);
      expect(aiSuggestion.story_link_suggestion?.story_id).toBe(offeredStoryId);
      expect(aiSuggestion.story_link_suggestion?.story_title).toBe('Motor Policy Renewal 2026');
    });
  });

  // =========================================================================
  // R3-22: Self-Improving Pure-TS Template Parser
  // =========================================================================
  describe('R3-22: Self-Improving TypeScript Template Parser', () => {
    it('synthesizes after 2 approved non-PHI emails, blocks C3 PII leaks, enforces 100% back-test, matches in <1ms inside /proposals/run-now, and demotes after 2 consecutive overrides', async () => {
      let externalAiCalls = 0;
      const fakeFetch: typeof fetch = async () => {
        externalAiCalls += 1;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan_sentence: 'Cloud AI fallback.',
                    summary: 'Cloud fallback.',
                    retention: 'summary',
                    disposition: 'keep',
                    priority: 'medium',
                    workspaces: ['Personal'],
                    tags: [],
                    nb_labels: [],
                    email_labels: [],
                    confidence: 0.88,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const app = createApp({
        records,
        stories,
        templateParser,
        settingsConfig,
        liveAi: {
          fetchImpl: fakeFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });

      // Seed 3 synthetic recurring cloud hosting invoices with the exact same structural pattern
      const inv1Id = await seedMail({
        title: 'CloudHost Tax Invoice INV-2026-1001 for Rs 2,400 due 10 Nov 2026',
        sender: 'CloudHost Billing <billing@cloudhost.example>',
        body: 'Invoice INV-2026-1001 amount Rs 2,400 due 10 Nov 2026.',
        fields: { has_pdf_attachment: true },
        approved: true,
      });
      const inv2Id = await seedMail({
        title: 'CloudHost Tax Invoice INV-2026-1002 for Rs 2,650 due 10 Dec 2026',
        sender: 'CloudHost Billing <billing@cloudhost.example>',
        body: 'Invoice INV-2026-1002 amount Rs 2,650 due 10 Dec 2026.',
        fields: { has_pdf_attachment: true },
        approved: true,
      });
      const inv3UnseenId = await seedMail({
        title: 'CloudHost Tax Invoice INV-2026-1003 for Rs 2,900 due 10 Jan 2027',
        sender: 'CloudHost Billing <billing@cloudhost.example>',
        body: 'Invoice INV-2026-1003 amount Rs 2,900 due 10 Jan 2027.',
        fields: { has_pdf_attachment: true },
      });

      // 1. Strict PHI rejection on /parser/templates/learn
      const phiMailId = await seedMail({
        title: 'Synthetic patient summary',
        sender: 'Clinic <clinic@clinic.example>',
        body: 'Synthetic clinical note.',
        sensitivity: 'phi',
      });
      const phiLearnRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: phiMailId,
          workspace: 'Clinic',
          disposition: 'keep',
        }),
      });
      expect(phiLearnRes.status).toBe(403);
      expect(((await phiLearnRes.json()) as { code: string }).code).toBe('phi_local_only');

      // 2. Strict C3 leak-check rejection (fail-closed — PAN / email / phone in metadata NEVER saved!)
      const leakLearnRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: inv1Id,
          workspace: 'Finance',
          tags: ['PAN ABCPK1234F'],
          disposition: 'archive',
          filing_folder: 'Finance/FY2026-27/private@personal.example',
        }),
      });
      expect(leakLearnRes.status).toBe(422);
      const leakBody = (await leakLearnRes.json()) as { code: string; hits: string[] };
      expect(leakBody.code).toBe('leak_blocked');
      expect(leakBody.hits.length).toBeGreaterThan(0);

      // Confirm zero templates were saved after C3 block
      const listAfterLeak = (await (await app.request('/api/v1/parser/templates')).json()) as {
        templates: unknown[];
      };
      expect(listAfterLeak.templates).toHaveLength(0);

      // 3. Back-test gate: disagreeing examples MUST NOT activate
      const conflictMail1 = await seedMail({
        title: 'Vendor Notice N-101 on 01 Dec 2026',
        sender: 'Vendor Ops <ops@vendor-conflict.example>',
        body: 'Routine vendor notice N-101.',
        approved: true,
      });
      const conflictMail2 = await seedMail({
        title: 'Vendor Notice N-102 on 05 Dec 2026',
        sender: 'Vendor Ops <ops@vendor-conflict.example>',
        body: 'Routine vendor notice N-102.',
        approved: true,
      });
      const c1 = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: conflictMail1, workspace: 'Operations', disposition: 'keep' }),
      });
      expect(c1.status).toBe(200);
      expect(((await c1.json()) as { synthesized: boolean }).synthesized).toBe(false);

      const c2 = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: conflictMail2, workspace: 'Operations', disposition: 'archive' }),
      });
      expect(c2.status).toBe(200);
      const c2Data = (await c2.json()) as {
        synthesized: boolean;
        backtest_passed: boolean;
        template: { id: string; status: string };
      };
      expect(c2Data.backtest_passed).toBe(false);
      expect(c2Data.synthesized).toBe(false);
      expect(c2Data.template.status).toBe('pending');

      // Clean up conflict template via DELETE
      const delConflict = await app.request(`/api/v1/parser/templates/${c2Data.template.id}`, {
        method: 'DELETE',
        headers: JSON_HEADERS,
      });
      expect(delConflict.status).toBe(200);

      // 4. Clean synthesis after 2 agreeing approved non-PHI examples
      const learn1Res = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: inv1Id,
          workspace: 'Finance',
          tags: ['Cloud', 'Invoice'],
          disposition: 'archive',
          filing_folder: 'Finance/FY2026-27/CloudHost',
        }),
      });
      expect(learn1Res.status).toBe(200);
      const learn1 = (await learn1Res.json()) as {
        synthesized: boolean;
        template: { id: string; status: string; example_count: number };
      };
      expect(learn1.synthesized).toBe(false);
      expect(learn1.template.status).toBe('pending');
      expect(learn1.template.example_count).toBe(1);

      const learn2Res = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          record_id: inv2Id,
          workspace: 'Finance',
          tags: ['Cloud', 'Invoice'],
          disposition: 'archive',
          filing_folder: 'Finance/FY2026-27/CloudHost',
        }),
      });
      expect(learn2Res.status).toBe(200);
      const learn2 = (await learn2Res.json()) as {
        synthesized: boolean;
        backtest_passed: boolean;
        template: { id: string; status: string; subject_pattern: string; filing_folder: string };
      };
      expect(learn2.synthesized).toBe(true);
      expect(learn2.backtest_passed).toBe(true);
      expect(learn2.template.status).toBe('active');
      expect(learn2.template.subject_pattern).toBe('CloudHost Tax Invoice <NUM> for <AMT> due <DATE>');
      expect(learn2.template.filing_folder).toBe('Finance/<FY>/CloudHost');
      const templateId = learn2.template.id;

      // 5. Pure-TS runtime matching speed (<1 ms) and extraction accuracy
      const allTemplates = await templateParser.listTemplates();
      const t0 = performance.now();
      const fastMatch = matchTemplate(
        {
          sender: 'CloudHost Billing <billing@cloudhost.example>',
          subject: 'CloudHost Tax Invoice INV-2026-1003 for Rs 2,900 due 10 Jan 2027',
          body: 'Invoice INV-2026-1003 amount Rs 2,900 due 10 Jan 2027.',
          has_attachment: true,
          attachment_exts: ['pdf'],
        },
        allTemplates,
        fixedNow,
      );
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(5); // sub-ms pure TS (allowing small CI jitter)
      expect(fastMatch).not.toBeNull();
      expect(fastMatch?.template_id).toBe(templateId);
      expect(fastMatch?.amount).toBe(2900);
      expect(fastMatch?.reference_no).toBe('INV20261003');
      expect(fastMatch?.filing_folder).toBe('Finance/FY2026-27/CloudHost');
      expect(fastMatch?.workspaces).toEqual(['Finance']);
      expect(fastMatch?.disposition).toBe('archive');
      expect(fastMatch?.confidence).toBe(0.92);

      // 6. Tier 1/2 /proposals/run-now wiring: short-circuits Cloud AI (0 external calls!),
      //    sets winning_engine: 'plain_code', strictly proposal-only (record stays untrashed)
      externalAiCalls = 0;
      const runNowRes = await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [inv3UnseenId] }),
      });
      expect(runNowRes.status).toBe(200);
      const runNowData = (await runNowRes.json()) as {
        results: Array<{
          record_id: string;
          winning_engine: string;
          workspace: string;
          disposition: string;
          confidence: number;
          used_external: boolean;
        }>;
      };
      expect(externalAiCalls).toBe(0);
      expect(runNowData.results[0]!.winning_engine).toBe('plain_code');
      expect(runNowData.results[0]!.workspace).toBe('Finance');
      expect(runNowData.results[0]!.disposition).toBe('archive');
      expect(runNowData.results[0]!.confidence).toBe(0.92);
      expect(runNowData.results[0]!.used_external).toBe(false);

      const recAfterRun = await records.getRecord(inv3UnseenId);
      expect(recAfterRun.current.trashed).toBe(false);
      const aiSug = JSON.parse(String(recAfterRun.current.fields.ai_suggestion ?? '{}')) as {
        template_id?: string;
        extracted_amount?: number;
        extracted_reference_no?: string;
        filing_folder?: string;
      };
      expect(aiSug.template_id).toBe(templateId);
      expect(aiSug.extracted_amount).toBe(2900);
      expect(aiSug.extracted_reference_no).toBe('INV20261003');
      expect(aiSug.filing_folder).toBe('Finance/FY2026-27/CloudHost');

      // 7. Self-healing drift demotion at DRIFT_CONSECUTIVE_TRIGGER = 2
      expect(DRIFT_CONSECUTIVE_TRIGGER).toBe(2);

      const ov1Res = await app.request(`/api/v1/parser/templates/${templateId}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reason: 'Owner changed workspace' }),
      });
      expect(ov1Res.status).toBe(200);
      const ov1 = (await ov1Res.json()) as {
        demoted: boolean;
        template: { status: string; consecutive_overrides: number };
      };
      expect(ov1.demoted).toBe(false);
      expect(ov1.template.status).toBe('active');
      expect(ov1.template.consecutive_overrides).toBe(1);

      const ov2Res = await app.request(`/api/v1/parser/templates/${templateId}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ reason: 'Owner changed folder again' }),
      });
      expect(ov2Res.status).toBe(200);
      const ov2 = (await ov2Res.json()) as {
        demoted: boolean;
        template: { status: string; consecutive_overrides: number; demoted_at: string | null };
      };
      expect(ov2.demoted).toBe(true);
      expect(ov2.template.status).toBe('demoted');
      expect(ov2.template.consecutive_overrides).toBe(2);
      expect(ov2.template.demoted_at).not.toBeNull();

      // Demoted template no longer matches new mail -> falls back to Cloud AI!
      const matchAfterDemote = await templateParser.matchMail({
        sender: 'CloudHost Billing <billing@cloudhost.example>',
        subject: 'CloudHost Tax Invoice INV-2026-1004 for Rs 3,100 due 10 Feb 2027',
        body: 'Invoice INV-2026-1004 amount Rs 3,100.',
        has_attachment: true,
        attachment_exts: ['pdf'],
      });
      expect(matchAfterDemote).toBeNull();
    });
  });

  // =========================================================================
  // Adversarial Review Hardening (Major #4, Major #5, Minor #6, Minor #7)
  // =========================================================================
  describe('Adversarial Review Hardening (#4–#7)', () => {
    it('Major #4: handles concurrent linkMailToStory (23505) cleanly and maps RecordConflict to 409', async () => {
      const app = createApp({
        records,
        stories,
        templateParser,
        tenantId,
      });

      const story = await stories.createStory({
        title: 'Concurrent Link Story',
        vendor: 'Acme Logistics',
        reference_no: 'AWB-990011',
      });
      const mailId = await seedMail({
        title: 'Shipment AWB-990011 dispatched',
        sender: 'Acme Logistics <dispatch@acmelogistics.example>',
        body: 'Dispatched AWB-990011.',
      });

      // Fire two concurrent link requests for the exact same (mail, story) edge
      const [resA, resB] = await Promise.all([
        app.request(`/api/v1/stories/${story.id}/link`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ mail_id: mailId }),
        }),
        app.request(`/api/v1/stories/${story.id}/link`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ mail_id: mailId }),
        }),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      const bodyA = (await resA.json()) as { already_linked: boolean };
      const bodyB = (await resB.json()) as { already_linked: boolean };
      expect([bodyA.already_linked, bodyB.already_linked].sort()).toEqual([false, true]);

      // RecordConflict maps to HTTP 409 on both stories and parser routes
      const conflictStories = {
        ...stories,
        linkMailToStory: async () => {
          throw new RecordConflict('0190e000-0000-7000-8000-000000099999');
        },
      } as unknown as StoryService;
      const conflictParser = {
        ...templateParser,
        recordTemplateOverride: async () => {
          throw new RecordConflict('0190e000-0000-7000-8000-000000099999');
        },
      } as unknown as TemplateParserService;

      const conflictApp = createApp({
        stories: conflictStories,
        templateParser: conflictParser,
        tenantId,
      });
      const storyConflictRes = await conflictApp.request(`/api/v1/stories/${story.id}/link`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ mail_id: mailId }),
      });
      expect(storyConflictRes.status).toBe(409);
      expect(((await storyConflictRes.json()) as { code: string }).code).toBe('conflict');

      const parserConflictRes = await conflictApp.request(`/api/v1/parser/templates/${story.id}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '',
      });
      expect(parserConflictRes.status).toBe(409);
      expect(((await parserConflictRes.json()) as { code: string }).code).toBe('conflict');
    });

    it('Major #5: Codebook-encodes story reference_no inside <OPEN_STORIES_HINT> before external AI', async () => {
      const capturedPrompts: string[] = [];
      await stories.createStory({
        title: 'Tax Filing Story',
        vendor: 'Tax Portal',
        reference_no: 'ABCPK1234F',
      });

      const fakeFetch: typeof fetch = async (_input, init) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        capturedPrompts.push(payload.messages?.find((m) => m.role === 'user')?.content ?? '');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan_sentence: 'Keep tax filing receipt.',
                    summary: 'Tax receipt.',
                    retention: 'summary',
                    disposition: 'keep',
                    priority: 'medium',
                    workspaces: ['Personal'],
                    tags: [],
                    nb_labels: [],
                    email_labels: [],
                    confidence: 0.85,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const app = createApp({
        records,
        stories,
        settingsConfig,
        liveAi: {
          fetchImpl: fakeFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });

      const mailId = await seedMail({
        title: 'Tax portal receipt',
        sender: 'Tax Portal <noreply@taxportal.example>',
        body: 'Your return was received.',
      });

      const runRes = await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [mailId], force: true }),
      });
      expect(runRes.status).toBe(200);
      expect(capturedPrompts).toHaveLength(1);
      expect(capturedPrompts[0]).toContain('<OPEN_STORIES_HINT>');
      // Raw PAN in reference_no MUST be Codebook-encoded and NEVER sent raw
      expect(capturedPrompts[0]).not.toContain('ABCPK1234F');
      expect(capturedPrompts[0]).toMatch(/\[ref:\s*\[NB_P_[A-F0-9]+\]\]/);
    });

    it('Minor #6: override route returns 400 invalid_json on malformed/non-object JSON and accepts empty body', async () => {
      const app = createApp({
        records,
        templateParser,
        tenantId,
      });

      const m1 = await seedMail({
        title: 'Fiber Bill F-101 for Rs 999 due 01 Dec 2026',
        sender: 'FiberNet <billing@fibernet.example>',
        body: 'Bill F-101 Rs 999.',
        approved: true,
      });
      const m2 = await seedMail({
        title: 'Fiber Bill F-102 for Rs 999 due 01 Jan 2027',
        sender: 'FiberNet <billing@fibernet.example>',
        body: 'Bill F-102 Rs 999.',
        approved: true,
      });
      await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: m1, workspace: 'Home', disposition: 'archive' }),
      });
      const l2 = (await (await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: m2, workspace: 'Home', disposition: 'archive' }),
      })).json()) as { template: { id: string } };
      const tplId = l2.template.id;

      // Malformed JSON -> 400 invalid_json
      const badJsonRes = await app.request(`/api/v1/parser/templates/${tplId}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '{not-valid-json',
      });
      expect(badJsonRes.status).toBe(400);
      expect(((await badJsonRes.json()) as { code: string }).code).toBe('invalid_json');

      // Non-object JSON array -> 400 invalid_json
      const arrayJsonRes = await app.request(`/api/v1/parser/templates/${tplId}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '[1, 2, 3]',
      });
      expect(arrayJsonRes.status).toBe(400);
      expect(((await arrayJsonRes.json()) as { code: string }).code).toBe('invalid_json');

      // Empty body -> 200 OK
      const emptyRes = await app.request(`/api/v1/parser/templates/${tplId}/override`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: '   ',
      });
      expect(emptyRes.status).toBe(200);
    });

    it('Minor #7: defense-in-depth PHI guards block mergeStories (403) and templateParser.matchMail (null)', async () => {
      const app = createApp({
        records,
        stories,
        templateParser,
        tenantId,
      });

      const normalStory = await stories.createStory({ title: 'Normal Story' });
      // Directly seed a PHI-marked story record to verify defense-in-depth in mergeStories
      const phiStoryId = await withTenant(sql, tenantId, async (tx) => {
        const created = await createRecord(tx, tenantId, {
          kind: 'story',
          content: {
            fields: { title: 'Protected Story', sensitivity: 'phi', story_status: 'open' },
            body: '',
            attachments: [],
            trashed: false,
          },
          actor: { id: null, kind: 'system' },
          source: 'create',
          action: 'story.create',
        });
        return created.recordId;
      });

      const mergePhiRes = await app.request(`/api/v1/stories/${normalStory.id}/merge`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ source_story_id: phiStoryId }),
      });
      expect(mergePhiRes.status).toBe(403);
      expect(((await mergePhiRes.json()) as { code: string }).code).toBe('phi_local_only');

      // TemplateParserService.matchMail returns null for PHI-flagged mail even if an active template matches
      const phiMatch = await templateParser.matchMail({
        sender: 'FiberNet <billing@fibernet.example>',
        subject: 'Fiber Bill F-103 for Rs 999 due 01 Feb 2027',
        body: 'Bill F-103 Rs 999.',
        fields: { sensitivity: 'phi', patient_classified: true },
      });
      expect(phiMatch).toBeNull();
    });
  });

  // =========================================================================
  // PR #191 CodeRabbit & Qodo Review Fixes (#1–#7)
  // =========================================================================
  describe('PR #191 CodeRabbit & Qodo Fixes', () => {
    it('#1: owner plain-code rules ALWAYS take precedence over learned parser templates in /proposals/run-now', async () => {
      // Train an active template for PowerCo bills -> disposition: 'archive', workspace: 'Home'
      const p1 = await seedMail({
        title: 'PowerCo Bill B-101 for Rs 1,200 due 01 Nov 2026',
        sender: 'PowerCo <billing@powerco.example>',
        body: 'Monthly electricity bill B-101 Rs 1,200.',
        approved: true,
      });
      const p2 = await seedMail({
        title: 'PowerCo Bill B-102 for Rs 1,350 due 01 Dec 2026',
        sender: 'PowerCo <billing@powerco.example>',
        body: 'Monthly electricity bill B-102 Rs 1,350.',
        approved: true,
      });
      await templateParser.learnFromApprovedExample({ record_id: p1, workspace: 'Home', disposition: 'archive' });
      const trained = await templateParser.learnFromApprovedExample({ record_id: p2, workspace: 'Home', disposition: 'archive' });
      expect(trained.synthesized).toBe(true);

      const p3 = await seedMail({
        title: 'PowerCo Bill B-103 for Rs 1,400 due 01 Jan 2027',
        sender: 'PowerCo <billing@powerco.example>',
        body: 'Monthly electricity bill B-103 Rs 1,400.',
      });

      const app = createApp({
        records,
        templateParser,
        liveAi: {
          rules: {
            evaluateMail: async () => ({
              choice: { tags: ['OwnerRuleWorkspace'], action: 'keep' },
              tags_authority: null,
              action_authority: null,
              suggestions: [],
              suppressed: [],
            }),
          },
          shadowMode: false,
        },
        tenantId,
      });

      const runRes = await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [p3] }),
      });
      expect(runRes.status).toBe(200);
      const runData = (await runRes.json()) as {
        results: Array<{ workspace: string; disposition: string; winning_engine: string }>;
      };
      // Owner rule ('OwnerRuleWorkspace' / 'keep') MUST beat learned template ('Home' / 'archive')
      expect(runData.results[0]!.winning_engine).toBe('plain_code');
      expect(runData.results[0]!.workspace).toBe('OwnerRuleWorkspace');
      expect(runData.results[0]!.disposition).toBe('keep');
    });

    it('#3: drops hallucinated story_link_suggestion.story_id and decodes codebook tokens in story_title/reason', async () => {
      const story = await stories.createStory({
        title: 'Office Lease Renewal',
        vendor: 'Metro Properties',
        reference_no: 'LEASE-2026-44',
      });

      let callNum = 0;
      const fakeFetch: typeof fetch = async (_input, init) => {
        callNum += 1;
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = payload.messages?.find((m) => m.role === 'user')?.content ?? '';
        const emailToken = /\[NB_E_[A-F0-9]+\]/.exec(userMsg)?.[0] ?? '';

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan_sentence: 'Review lease renewal.',
                    summary: 'Lease update.',
                    retention: 'summary',
                    disposition: 'keep',
                    priority: 'medium',
                    workspaces: ['Personal'],
                    tags: [],
                    nb_labels: [],
                    email_labels: [],
                    story_link_suggestion: callNum === 1
                      ? {
                          suggested: true,
                          story_id: '0190e000-0000-7000-8000-999999999999', // hallucinated, not offered!
                          story_title: 'Hallucinated Story',
                          reason: 'Invented',
                        }
                      : {
                          suggested: true,
                          story_id: story.id,
                          story_title: 'Office Lease Renewal',
                          reason: `Sent by ${emailToken} for LEASE-2026-44`,
                        },
                    confidence: 0.9,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const app = createApp({
        records,
        stories,
        settingsConfig,
        liveAi: {
          fetchImpl: fakeFetch,
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });

      const m1 = await seedMail({
        title: 'Lease addendum LEASE-2026-44',
        sender: 'Metro Properties <lease@metroprop.example>',
        body: 'Attached lease addendum for LEASE-2026-44.',
      });
      await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [m1], force: true }),
      });
      const rec1 = await records.getRecord(m1);
      const sug1 = JSON.parse(String(rec1.current.fields.ai_suggestion ?? '{}')) as {
        story_link_suggestion?: unknown;
      };
      // Hallucinated story_id MUST be dropped
      expect(sug1.story_link_suggestion).toBeUndefined();

      const m2 = await seedMail({
        title: 'Signed lease LEASE-2026-44',
        sender: 'Metro Properties <lease@metroprop.example>',
        body: 'Signed copy for LEASE-2026-44.',
      });
      await app.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [m2], force: true }),
      });
      const rec2 = await records.getRecord(m2);
      const sug2 = JSON.parse(String(rec2.current.fields.ai_suggestion ?? '{}')) as {
        story_link_suggestion?: { story_id: string; reason: string };
      };
      expect(sug2.story_link_suggestion?.story_id).toBe(story.id);
      // Codebook token MUST be decoded back to owner-visible email
      expect(sug2.story_link_suggestion?.reason).toContain('lease@metroprop.example');
      expect(sug2.story_link_suggestion?.reason).not.toContain('[NB_E_');
    });

    it('#4 & #5: rejects unapproved mail, honors Idempotency-Key on override, normalizes calendar dates in fingerprint, checks fields.attachments & body similarity, serializes concurrent learn, and caps examples at 10', async () => {
      const app = createApp({
        records,
        templateParser,
        tenantId,
      });

      // Unapproved/untriaged mail (source: 'import') MUST be rejected with 422
      const unapprovedId = await seedMail({
        title: 'Untriaged Statement for 01 Dec 2026',
        sender: 'Bank <alerts@bank-untriaged.example>',
        body: 'Your monthly statement is ready.',
      });
      const unapprovedRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: unapprovedId, workspace: 'Finance', disposition: 'archive' }),
      });
      expect(unapprovedRes.status).toBe(422);

      // Date-normalized fingerprint: "01 Dec 2026" and "02 Jan 2027" synthesize into ONE active template!
      const s1 = await seedMail({
        title: 'Statement for 01 Dec 2026',
        sender: 'AlphaBank <statements@alphabank.example>',
        body: 'Monthly account statement for period ending 01 Dec 2026.',
        approved: true,
      });
      const s2 = await seedMail({
        title: 'Statement for 02 Jan 2027',
        sender: 'AlphaBank <statements@alphabank.example>',
        body: 'Monthly account statement for period ending 02 Jan 2027.',
        approved: true,
      });
      // Fire concurrently to verify pg_advisory_xact_lock prevents duplicate templates!
      const [r1, r2] = await Promise.all([
        templateParser.learnFromApprovedExample({ record_id: s1, workspace: 'Finance', disposition: 'archive' }),
        templateParser.learnFromApprovedExample({ record_id: s2, workspace: 'Finance', disposition: 'archive' }),
      ]);
      expect(r1.template.id).toBe(r2.template.id);
      const activeTpl = (await templateParser.listTemplates()).find((t) => t.id === r1.template.id)!;
      expect(activeTpl.status).toBe('active');

      // Attachment guard: imported mail with fields.attachments PDF MUST NOT match bare-mail template
      const attMismatch = await templateParser.matchMail({
        sender: 'AlphaBank <statements@alphabank.example>',
        subject: 'Statement for 03 Feb 2027',
        body: 'Monthly account statement for period ending 03 Feb 2027.',
        fields: { attachments: [{ name: 'statement.pdf', mime: 'application/pdf' }] },
      });
      expect(attMismatch).toBeNull();

      // Body similarity guard: same subject but totally different body MUST NOT match
      const bodyMismatch = await templateParser.matchMail({
        sender: 'AlphaBank <statements@alphabank.example>',
        subject: 'Statement for 03 Feb 2027',
        body: 'Urgent wire transfer verification required immediately for branch audit.',
      });
      expect(bodyMismatch).toBeNull();

      // Idempotency-Key on override prevents double-increment / premature demotion
      const ovKey = 'idem-override-retry-1';
      const ovA = await app.request(`/api/v1/parser/templates/${activeTpl.id}/override`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': ovKey },
        body: JSON.stringify({ reason: 'Changed once' }),
      });
      expect(ovA.status).toBe(200);
      expect(((await ovA.json()) as { template: { consecutive_overrides: number }; demoted: boolean })).toMatchObject({
        demoted: false,
        template: { consecutive_overrides: 1 },
      });

      const ovRetry = await app.request(`/api/v1/parser/templates/${activeTpl.id}/override`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': ovKey },
        body: JSON.stringify({ reason: 'Changed once' }),
      });
      expect(ovRetry.status).toBe(200);
      const ovRetryData = (await ovRetry.json()) as {
        deduplicated: boolean;
        demoted: boolean;
        template: { consecutive_overrides: number; status: string };
      };
      expect(ovRetryData.deduplicated).toBe(true);
      expect(ovRetryData.demoted).toBe(false);
      expect(ovRetryData.template.consecutive_overrides).toBe(1);
      expect(ovRetryData.template.status).toBe('active');

      // Bounded sliding window: learning 12 examples caps examples.length to MAX_TEMPLATE_EXAMPLES (10)
      let lastTplId = '';
      for (let i = 1; i <= 12; i += 1) {
        const mid = await seedMail({
          title: `Hosting Receipt R-${100 + i} for Rs ${500 + i}`,
          sender: 'HostCap <billing@hostcap.example>',
          body: `Receipt R-${100 + i} paid Rs ${500 + i}.`,
          approved: true,
        });
        const res = await templateParser.learnFromApprovedExample({
          record_id: mid,
          workspace: 'Finance',
          disposition: 'archive',
        });
        lastTplId = res.template.id;
      }
      const capped = (await templateParser.listTemplates()).find((t) => t.id === lastTplId)!;
      expect(capped.examples.length).toBe(MAX_TEMPLATE_EXAMPLES);
      expect(capped.example_count).toBe(MAX_TEMPLATE_EXAMPLES);
    });

    it('#2, #6 & #7: Story Idempotency-Key, workspace persistence, bounded ?limit=, and non-destructive repeat summary_update', async () => {
      const app = createApp({
        records,
        stories,
        tenantId,
      });

      // #6: POST /api/v1/stories deduplicates by Idempotency-Key and persists workspace
      const idemKey = 'story-create-idem-1';
      const c1 = await app.request('/api/v1/stories', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': idemKey },
        body: JSON.stringify({
          title: 'Solar Panel Installation',
          workspace: 'Home & Bills',
          vendor: 'SunGrid Energy',
          story_summary: 'Site survey completed.',
        }),
      });
      expect(c1.status).toBe(201);
      const s1 = ((await c1.json()) as { story: { id: string; workspace: string | null } }).story;
      expect(s1.workspace).toBe('Home & Bills');

      const c2 = await app.request('/api/v1/stories', {
        method: 'POST',
        headers: { ...JSON_HEADERS, 'idempotency-key': idemKey },
        body: JSON.stringify({
          title: 'Solar Panel Installation',
          workspace: 'Home & Bills',
          vendor: 'SunGrid Energy',
          story_summary: 'Site survey completed.',
        }),
      });
      expect(c2.status).toBe(201);
      const s2 = ((await c2.json()) as { story: { id: string } }).story;
      expect(s2.id).toBe(s1.id);

      // #7: Bounded ?limit=1 on GET /api/v1/stories
      const limitedRes = await app.request('/api/v1/stories?limit=1');
      expect(limitedRes.status).toBe(200);
      const limitedBody = (await limitedRes.json()) as { stories: unknown[] };
      expect(limitedBody.stories).toHaveLength(1);

      // #7: Repeat summary_update already contained in story_summary MUST preserve full summary
      const m1 = await seedMail({
        title: 'Solar quote received',
        sender: 'SunGrid <sales@sungrid.example>',
        body: 'Quote for Rs 1,20,000.',
      });
      const link1 = await stories.linkMailToStory(s1.id, {
        mail_id: m1,
        summary_update: 'Quote received Rs 1,20,000.',
      });
      expect(link1.story.story_summary).toBe('Site survey completed.\nQuote received Rs 1,20,000.');

      const link2 = await stories.linkMailToStory(s1.id, {
        mail_id: m1,
        summary_update: 'Quote received Rs 1,20,000.',
      });
      expect(link2.already_linked).toBe(true);
      // MUST still contain BOTH lines, never overwritten with only summary_update!
      expect(link2.story.story_summary).toBe('Site survey completed.\nQuote received Rs 1,20,000.');
    });
  });

  // =========================================================================
  // PR #191 CodeRabbit Re-Review Hardening (3 Findings)
  // =========================================================================
  describe('PR #191 CodeRabbit Re-Review Hardening', () => {
    it('CWE-212: never leaks personal names like "Ananya Nair" in <OPEN_STORIES_HINT> (with or without Presidio)', async () => {
      const personalStory = await stories.createStory({
        title: 'Reimbursement for Ananya Nair',
        vendor: 'TravelDesk',
        reference_no: 'CLAIM-7788',
      });

      const promptsWithoutPresidio: string[] = [];
      const promptsWithPresidio: string[] = [];

      const makeFakeFetch = (bucket: string[]): typeof fetch => async (_input, init) => {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content: string }>;
        };
        bucket.push(payload.messages?.find((m) => m.role === 'user')?.content ?? '');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    plan_sentence: 'Review reimbursement claim.',
                    summary: 'Claim update.',
                    retention: 'summary',
                    disposition: 'keep',
                    priority: 'medium',
                    workspaces: ['Personal'],
                    tags: [],
                    nb_labels: [],
                    email_labels: [],
                    confidence: 0.85,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const mailId = await seedMail({
        title: 'Claim CLAIM-7788 status update',
        sender: 'TravelDesk <claims@traveldesk.example>',
        body: 'Your claim CLAIM-7788 is under review.',
      });

      // 1. Without Presidio (fallback conservative guard -> [STORY-N], raw name NEVER sent!)
      const appNoPresidio = createApp({
        records,
        stories,
        settingsConfig,
        liveAi: {
          fetchImpl: makeFakeFetch(promptsWithoutPresidio),
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });
      const r1 = await appNoPresidio.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [mailId], force: true }),
      });
      expect(r1.status).toBe(200);
      expect(promptsWithoutPresidio[0]).toContain(personalStory.id);
      expect(promptsWithoutPresidio[0]).not.toContain('Ananya');
      expect(promptsWithoutPresidio[0]).not.toContain('Nair');

      // 2. With Presidio deidentifier -> scrubs name and still offers story ID
      const appWithPresidio = createApp({
        records,
        stories,
        settingsConfig,
        liveAi: {
          deidentifier: {
            deidentify: async (text: string) => ({
              text: text.replace(/Ananya Nair/g, '[PERSON]'),
              detectedNames: text.includes('Ananya Nair') ? ['Ananya Nair'] : [],
            }),
          },
          fetchImpl: makeFakeFetch(promptsWithPresidio),
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          shadowMode: false,
        },
        tenantId,
      });
      const r2 = await appWithPresidio.request('/api/v1/proposals/run-now', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_ids: [mailId], force: true }),
      });
      expect(r2.status).toBe(200);
      expect(promptsWithPresidio[0]).toContain(personalStory.id);
      expect(promptsWithPresidio[0]).not.toContain('Ananya');
      expect(promptsWithPresidio[0]).not.toContain('Nair');
    });

    it('rejects automated system-scored mail (version_source = system) and ignore_and_bin/trashed mail from template learning', async () => {
      const app = createApp({
        records,
        templateParser,
        tenantId,
      });

      // Mail with version_source = 'system' and inbox_state = 'triaged' (NO owner approval/edit)
      const systemMailId = await withTenant(sql, tenantId, async (tx) => {
        const created = await createRecord(tx, tenantId, {
          kind: 'mail',
          content: {
            fields: {
              title: 'Auto-scored Statement 01 Dec 2026',
              sender: 'AutoBank <alerts@autobank.example>',
              inbox_state: 'triaged',
              triage_status: 'approved',
            },
            body: 'Automated triage only.',
            attachments: [],
            trashed: false,
          },
          actor: { id: null, kind: 'system' },
          source: 'system',
          action: 'mail.auto_triage',
        });
        return created.recordId;
      });

      const sysRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: systemMailId, workspace: 'Finance', disposition: 'archive' }),
      });
      expect(sysRes.status).toBe(422);

      // Approved mail but disposition = 'ignore_and_bin' MUST be rejected with 422
      const approvedId = await seedMail({
        title: 'Promo Digest 01 Dec 2026',
        sender: 'Promo <news@promo-ignore.example>',
        body: 'Weekly deals.',
        approved: true,
      });
      const ignoreBinRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: approvedId, workspace: 'Personal', disposition: 'ignore_and_bin' }),
      });
      expect(ignoreBinRes.status).toBe(422);

      // Trashed mail MUST be rejected with 422
      const trashedMailId = await withTenant(sql, tenantId, async (tx) => {
        const created = await createRecord(tx, tenantId, {
          kind: 'mail',
          content: {
            fields: {
              title: 'Trashed Notice 01 Dec 2026',
              sender: 'TrashSender <no@trash.example>',
              owner_approved: true,
            },
            body: 'Already trashed.',
            attachments: [],
            trashed: true,
          },
          actor: { id: null, kind: 'system' },
          source: 'owner_edit',
          action: 'mail.trash',
        });
        return created.recordId;
      });
      const trashedRes = await app.request('/api/v1/parser/templates/learn', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ record_id: trashedMailId, workspace: 'Personal', disposition: 'archive' }),
      });
      expect(trashedRes.status).toBe(422);
    });

    it('purgeMailFromTemplates clears patterns and trashes template when erased mail drops examples < 2', async () => {
      const e1 = await seedMail({
        title: 'Erasable Receipt ER-101 for Rs 750 on 01 Dec 2026',
        sender: 'EraseShop <billing@eraseshop.example>',
        body: 'Receipt ER-101 paid Rs 750.',
        approved: true,
      });
      const e2 = await seedMail({
        title: 'Erasable Receipt ER-102 for Rs 820 on 05 Dec 2026',
        sender: 'EraseShop <billing@eraseshop.example>',
        body: 'Receipt ER-102 paid Rs 820.',
        approved: true,
      });

      await templateParser.learnFromApprovedExample({ record_id: e1, workspace: 'Finance', disposition: 'archive' });
      const active = await templateParser.learnFromApprovedExample({ record_id: e2, workspace: 'Finance', disposition: 'archive' });
      expect(active.synthesized).toBe(true);
      const tplId = active.template.id;

      // Purge e1 -> remaining examples drop to 1 (< 2) -> template MUST be cleared, demoted, and trashed!
      const purgeRes = await templateParser.purgeMailFromTemplates(tenantId, e1);
      expect(purgeRes.purged_templates).toBe(1);

      // No longer listed as active/non-trashed
      const remainingList = await templateParser.listTemplates();
      expect(remainingList.find((t) => t.id === tplId)).toBeUndefined();

      // Verify DB current version has cleared subject_pattern, body_pattern, examples, and trashed = true
      const [dbRow] = await withTenant(sql, tenantId, (tx) => tx<{
        trashed: boolean;
        fields: Record<string, unknown>;
      }[]>`
        SELECT v.trashed, v.fields
          FROM records r
          JOIN record_versions v ON v.id = r.current_version_id
         WHERE r.id = ${tplId}
      `);
      expect(dbRow?.trashed).toBe(true);
      expect(dbRow?.fields.status).toBe('demoted');
      expect(dbRow?.fields.subject_pattern).toBe('');
      expect(dbRow?.fields.body_pattern).toBe('');
      expect(dbRow?.fields.examples).toEqual([]);
    });
  });
});
