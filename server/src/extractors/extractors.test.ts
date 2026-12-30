// GB8 (V2-18..V2-22, V2-25): Unit, HTTP route, retention/flush, workspace-isolation,
// and canonical-schema tests for plain-code (<2ms, $0 AI) daily workflow extractors.
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import type { ActionProposal, NamBoxApi, Proposal, ProposalIntent, RecordView } from '../../../web/src/api/contract.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { buildProposal } from '../../../web/src/api/core/builder.js';
import { createApp } from '../app.js';
import type { AuthService, AuthSession } from '../auth/index.js';
import { DEFAULT_BOOTSTRAP_REGISTRY, mergeDefaultRegistryFacets } from '../db/bootstrap.js';
import { extractCanonicalMetadata } from '../db/records.js';
import * as dbSchema from '../db/schema.js';
import { EventBus, type LiveEvent } from '../web/events.js';
import {
  assertCompanyNetBankingIsolation,
  assertPersonalUpiWorkspaceIsolation,
  buildComposeEmailPlan,
  buildPersonalUpiNotePatch,
  buildReadDigestBullets,
  CompanyNetBankingIsolationError,
  ComposeValidationError,
  DEFAULT_SYNTHETIC_SEND_AS,
  EphemeralDigestCache,
  extractEmailDomain,
  matchReceiptAndBuildClosureProposal,
  parseActionLinkOpenLoop,
  parseBankStatement,
  parseCompanyNetBanking,
  parseOtpOrSecurityAlert,
  parsePersonalUpi,
  parseSubscription,
  prepareIgnoreAndBin,
  proposeComposeEmail,
  proposeExtractedFields,
  runZeroAiExtractors,
  splitOtpAndSecurityAlerts,
  UpiWorkspaceIsolationError,
  verifyActionLinkUrl,
} from './index.js';

const SAME_ORIGIN_JSON = {
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function makeFakeActionProposal(actionType: ActionProposal['action_type'], params: Record<string, unknown>): ActionProposal {
  return {
    id: 'act-prop-1',
    action_type: actionType,
    params,
    action_hash: 'a'.repeat(64),
    state: 'pending',
    origin: 'owner',
    on_behalf_of: null,
    rationale: 'Test proposal',
    expires_at: '2026-12-30T00:00:00.000Z',
    about_record_id: null,
    created_at: '2026-12-23T00:00:00.000Z',
    decided_at: null,
    outcome: null,
    receipt: null,
    owner_note: null,
  };
}

function makeFakeProposal(): Proposal {
  return {
    id: 'prop-1',
    state: 'pending',
    origin: 'owner_edit',
    on_behalf_of: null,
    rationale: 'Test record proposal',
    expires_at: '2026-12-30T00:00:00.000Z',
    created_at: '2026-12-23T00:00:00.000Z',
    decided_at: null,
    items: [],
    owner_note: null,
  };
}

describe('GB8 plain-code (<2ms, $0 AI) parsers', () => {
  it('parses synthetic Indian Bank Statement onto canonical fields in <2ms', () => {
    const sample = {
      sender: 'CoastalBank Alerts <alerts@coastalbank.example.test>',
      subject: 'Your CoastalBank Monthly Account Statement for November 2026',
      body: [
        'Dear Customer,',
        'Your Savings Account Statement for A/c ending XX4321 is ready.',
        'Statement Date: 2026-12-01',
        'Period: 01-11-2026 to 30-11-2026',
        'Opening Balance: ₹1,24,500.00',
        'Closing Balance: ₹1,48,250.50',
      ].join('\n'),
      attachments: [{ name: '2026-12-01 CoastalBank Statement.pdf', mime_type: 'application/pdf' }],
    };
    parseBankStatement(sample); // warm up regex JIT
    const start = performance.now();
    let res = null;
    for (let i = 0; i < 25; i += 1) res = parseBankStatement(sample);
    const avgMs = (performance.now() - start) / 25;

    expect(avgMs).toBeLessThan(2);
    expect(res).not.toBeNull();
    expect(res!.bank_name).toBe('CoastalBank');
    expect(res!.account_last4).toBe('4321');
    expect(res!.statement_date).toBe('2026-12-01');
    expect(res!.opening_balance_inr).toBe(124500);
    expect(res!.closing_balance_inr).toBe(148250.5);
    expect(res!.has_pdf_attachment).toBe(true);
    expect(res!.workspace).toBe('Personal');

    const meta = extractCanonicalMetadata({
      fields: res!.canonical_fields,
      body: '',
      attachments: [],
      trashed: false,
    });
    expect(meta.recordKind).toBe('bank_statement');
    expect(meta.workspaces).toEqual(['Personal']);
    expect(meta.sourceDate).toBe('2026-12-01');
  });

  it('parses synthetic Personal UPI (Snack Corner · ₹250) with inline Note + Category suggestion', () => {
    const upiMsg = {
      sender: 'CoastalBank UPI <upi@coastalbank.example.test>',
      subject: 'UPI Debit Alert: ₹250 paid to Snack Corner',
      body: 'Rs. 250.00 debited via UPI to Snack Corner (snackcorner@upi) on 2026-12-20. UPI Ref: 635412349876.',
      workspace: 'Personal',
    };
    runZeroAiExtractors(upiMsg); // warm up regex JIT
    const upiStart = performance.now();
    let bundle = runZeroAiExtractors(upiMsg);
    for (let i = 0; i < 24; i += 1) bundle = runZeroAiExtractors(upiMsg);
    const upiAvgMs = (performance.now() - upiStart) / 25;

    expect(bundle.ai_calls).toBe(0);
    expect(upiAvgMs).toBeLessThan(2);
    expect(bundle.personal_upi).not.toBeNull();
    expect(bundle.company_netbanking).toBeNull();
    expect(bundle.personal_upi!.workspace).toBe('Personal');
    expect(bundle.personal_upi!.merchant).toBe('Snack Corner');
    expect(bundle.personal_upi!.amount_inr).toBe(250);
    expect(bundle.personal_upi!.display_label).toBe('Snack Corner · ₹250');
    expect(bundle.personal_upi!.vpa).toBe('snackcorner@upi');
    expect(bundle.personal_upi!.utr).toBe('635412349876');
    expect(bundle.personal_upi!.suggested_category).toBe('Food & Dining');
    expect(bundle.personal_upi!.needs_inline_note).toBe(true);
  });

  it('parses synthetic Company NetBanking and enforces strict workspace isolation from Personal UPI', () => {
    const companyMsg = {
      sender: 'CompanyBank Corporate <corp@companybank.example.test>',
      subject: 'CompanyBank Corporate NetBanking NEFT Alert - ₹48,500',
      body: 'INR 48,500.00 debited from Current A/c XX9901 via NEFT. Beneficiary: VendorOne Systems. Ref No: CBN9920261221 on 2026-12-21.',
      workspace: 'Company',
    };

    runZeroAiExtractors(companyMsg); // warm up regex JIT
    const coStart = performance.now();
    let bundle = runZeroAiExtractors(companyMsg);
    for (let i = 0; i < 24; i += 1) bundle = runZeroAiExtractors(companyMsg);
    const coAvgMs = (performance.now() - coStart) / 25;

    expect(bundle.ai_calls).toBe(0);
    expect(coAvgMs).toBeLessThan(2);
    expect(bundle.company_netbanking).not.toBeNull();
    expect(bundle.personal_upi).toBeNull();
    expect(bundle.company_netbanking!.workspace).toBe('Company');
    expect(bundle.company_netbanking!.rail).toBe('NEFT');
    expect(bundle.company_netbanking!.amount_inr).toBe(48500);
    expect(bundle.company_netbanking!.account_last4).toBe('9901');
    expect(bundle.company_netbanking!.counterparty).toBe('VendorOne Systems');
    expect(bundle.company_netbanking!.reference_no).toBe('CBN9920261221');

    // Cross-workspace guards must throw deterministically
    expect(() => assertPersonalUpiWorkspaceIsolation('Company')).toThrow(UpiWorkspaceIsolationError);
    expect(() => buildPersonalUpiNotePatch({ workspace: 'Company', note: 'Lunch', category: 'Food & Dining' }))
      .toThrow(UpiWorkspaceIsolationError);
    expect(() => assertCompanyNetBankingIsolation('Personal')).toThrow(CompanyNetBankingIsolationError);

    // Company NetBanking parser must return null for Personal workspace messages
    expect(parseCompanyNetBanking({ ...companyMsg, workspace: 'Personal' })).toBeNull();
    // Personal UPI parser must return null for Company workspace messages
    expect(parsePersonalUpi({
      sender: 'upi@coastalbank.example.test',
      subject: 'UPI Debit ₹250 to Snack Corner',
      body: 'Paid ₹250 via UPI to snackcorner@upi',
      workspace: 'Company',
    })).toBeNull();
  });

  it('parses Subscriptions across Active, Trial, and Cancelled states with safe HTTPS Manage Link', () => {
    const active = parseSubscription({
      sender: 'CloudNotes Billing <billing@cloudnotes.example.test>',
      subject: 'Your CloudNotes subscription is active',
      body: 'Your monthly plan (₹499/month) will auto-renew on 2027-01-15. Manage billing: https://cloudnotes.example.test/billing/manage',
    });
    expect(active).not.toBeNull();
    expect(active!.status).toBe('Active');
    expect(active!.amount).toBe(499);
    expect(active!.currency).toBe('INR');
    expect(active!.cadence).toBe('monthly');
    expect(active!.next_renewal_date).toBe('2027-01-15');
    expect(active!.manage_link).toBe('https://cloudnotes.example.test/billing/manage');

    const trial = parseSubscription({
      sender: 'DesignSuite <support@designsuite.example.test>',
      subject: 'Your free trial ends soon',
      body: 'Your DesignSuite free trial ends on 10 Jan 2027. After trial, $15/mo applies. Manage: https://designsuite.example.test/account/subscription',
    });
    expect(trial).not.toBeNull();
    expect(trial!.status).toBe('Trial');
    expect(trial!.currency).toBe('USD');
    expect(trial!.amount).toBe(15);
    expect(trial!.next_renewal_date).toBe('2027-01-10');

    const cancelled = parseSubscription({
      sender: 'StreamBox <billing@streambox.example.test>',
      subject: 'Your StreamBox subscription has been cancelled',
      body: 'Your annual subscription will not renew. Unsafe link ignored: javascript:alert(1)',
      received_at: '2026-12-22T10:00:00.000Z',
    });
    expect(cancelled).not.toBeNull();
    expect(cancelled!.status).toBe('Cancelled');
    expect(cancelled!.manage_link).toBeNull();
  });

  it('strictly splits disposable OTPs from red Security Alerts and NEVER batches alerts with OTPs', () => {
    const messages = [
      {
        record_id: 'otp-1',
        sender: 'CoastalBank <noreply@coastalbank.example.test>',
        subject: 'Your One-Time Password (OTP) is 482913',
        body: 'Use OTP 482913 to complete login. Valid for 5 minutes.',
      },
      {
        record_id: 'sec-1',
        sender: 'Account Security <security@example-domain.test>',
        subject: 'Security Alert: Unrecognized login from a new device',
        body: 'We detected an unrecognized sign-in on Linux. Reference code 778899. Was this you?',
      },
      {
        record_id: 'sec-2',
        sender: 'Account Security <security@example-domain.test>',
        subject: 'Your password was changed',
        body: 'Your account password has been changed. Verification code 112233 was used.',
      },
    ];

    const split = splitOtpAndSecurityAlerts(messages);
    expect(split.disposable_otps).toHaveLength(1);
    expect(split.disposable_otps[0]!.message.record_id).toBe('otp-1');
    expect(split.disposable_otps[0]!.extraction.batchable).toBe(true);
    expect(split.disposable_otps[0]!.extraction.fast_path_action).toBe('ignore_and_bin');
    // Raw OTP code is never persisted in canonical_fields
    expect(JSON.stringify(split.disposable_otps[0]!.extraction.canonical_fields)).not.toContain('482913');

    expect(split.security_alerts).toHaveLength(2);
    for (const alert of split.security_alerts) {
      expect(alert.extraction.kind).toBe('security_alert');
      expect(alert.extraction.severity).toBe('critical');
      expect(alert.extraction.badge).toBe('red');
      expect(alert.extraction.batchable).toBe(false);
      expect(alert.extraction.never_batch_with_otp).toBe(true);
      expect(alert.extraction.fast_path_action).toBe('review_required');
    }

    // Even when a message has both OTP wording AND "Password changed", Security Alert MUST win
    const hybrid = parseOtpOrSecurityAlert({
      sender: 'security@example-domain.test',
      subject: 'OTP 654321 - Your password was changed',
      body: 'One-time code 654321 confirmed your password was changed.',
    });
    expect(hybrid?.kind).toBe('security_alert');
    expect(hybrid?.batchable).toBe(false);
  });
});

describe('GB8 Open Loops (V2-19) domain verification & approval-gated receipt closure', () => {
  it('verifies action-link domains strictly and rejects unsafe or mismatched links', () => {
    expect(verifyActionLinkUrl('https://pay.coastalutility.example.test/bill/4471', 'billing@coastalutility.example.test'.split('@')[1]!)).not.toBeNull();
    expect(verifyActionLinkUrl('http://coastalutility.example.test/bill/4471', 'coastalutility.example.test')).toBeNull();
    expect(verifyActionLinkUrl('javascript:alert(1)', 'coastalutility.example.test')).toBeNull();
    expect(verifyActionLinkUrl('https://evil-phish.example.test/pay', 'coastalutility.example.test')).toBeNull();
    expect(verifyActionLinkUrl('https://192.0.2.10/pay', 'coastalutility.example.test')).toBeNull();
    expect(verifyActionLinkUrl('https://xn--coastal-fake.example.test/pay', 'coastalutility.example.test')).toBeNull();
  });

  it('extracts Open Loop Waiting for Receipt and proposes (never auto-executes) closure on receipt arrival', () => {
    const bill = parseActionLinkOpenLoop({
      record_id: 'bill-rec-1',
      sender: 'Coastal Utility <billing@coastalutility.example.test>',
      subject: 'Electricity Bill Ready — Pay Now (Ref 4471)',
      body: 'Amount due: ₹1,840. Pay online safely: https://pay.coastalutility.example.test/bills/4471',
      workspace: 'Personal',
    });

    expect(bill).not.toBeNull();
    expect(bill!.waiting_on).toBe('Waiting for Receipt');
    expect(bill!.action_link.verified).toBe(true);
    expect(bill!.action_link.label).toBe('Open Link ↗');
    expect(bill!.expected_amount_inr).toBe(1840);
    expect(bill!.reference_id).toBe('4471');

    const closure = matchReceiptAndBuildClosureProposal(
      {
        record_id: 'rcpt-rec-2',
        sender: 'Coastal Utility <receipts@coastalutility.example.test>',
        subject: 'Payment Receipt for Ref 4471',
        body: 'Thank you for your payment of ₹1,840 to Coastal Utility. Payment successful.',
        workspace: 'Personal',
      },
      [
        {
          record_id: 'bill-rec-1',
          base_version_id: 'ver-1',
          workspace: 'Personal',
          expected_merchant: 'Coastal Utility',
          action_link_domain: bill!.action_link.domain,
          expected_amount_inr: bill!.expected_amount_inr,
          reference_id: bill!.reference_id,
        },
      ],
      '2026-12-23T12:00:00.000Z',
    );

    expect(closure).not.toBeNull();
    expect(closure!.confidence).toBe('exact_ref');
    expect(closure!.closure_proposal.items[0]!.record_id).toBe('bill-rec-1');
    expect(closure!.closure_proposal.items[0]!.set).toMatchObject({
      loop_status: 'closed',
      completed_at: '2026-12-23T12:00:00.000Z',
    });
    expect(closure!.closure_proposal.items[0]!.unset).toEqual(['waiting_on']);
    expect(closure!.archive_action_proposal.action_type).toBe('mail.archive');
  });
});

describe('GB8 Ephemeral Read & Digest (V2-18) + Compose Email (V2-20) + HTTP routes & logout flush (V2-25)', () => {
  it('builds 3-5 readable bullets, expires by TTL, and flushes deterministically on Ignore & Bin and logout', async () => {
    let fakeNow = 1_700_000_000_000;
    const digestCache = new EphemeralDigestCache({ ttlMs: 5_000, now: () => fakeNow });

    const bullets = buildReadDigestBullets({
      subject: 'Monthly Clinic Operations Newsletter',
      body: [
        'Appointment scheduling hours extend by 30 minutes starting Monday.',
        'Lab courier pickup shifts to 5:30 PM on weekdays.',
        'Quarterly calibration certificates are ready for review in the portal.',
        'Unsubscribe from this list at any time.',
      ].join('\n'),
    });
    expect(bullets.length).toBeGreaterThanOrEqual(3);
    expect(bullets.length).toBeLessThanOrEqual(5);
    expect(bullets.some((b) => /unsubscribe/i.test(b))).toBe(false);

    digestCache.put('t1', 'rec-ttl', bullets);
    expect(digestCache.get('t1', 'rec-ttl')).not.toBeNull();
    fakeNow += 6_000;
    expect(digestCache.get('t1', 'rec-ttl')).toBeNull();

    // Wire HTTP app with mock Auth + mock Records to verify Ignore & Bin + logout flush
    const createActionProposal = vi.fn(async (actionType: ActionProposal['action_type'], params: Record<string, unknown>) =>
      makeFakeActionProposal(actionType, params),
    );
    const createProposal = vi.fn(async () => makeFakeProposal());
    const fakeSession: AuthSession = {
      id: 'sess-1',
      passkeyId: 'pk-1',
      deviceName: 'Synthetic Browser',
      createdAt: '2026-12-23T00:00:00.000Z',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const fakeAuth = {
      verifySession: vi.fn(async () => fakeSession),
      logout: vi.fn(async () => {}),
    } as unknown as AuthService;

    const app = createApp({
      auth: fakeAuth,
      tenantId: 't1',
      records: {
        createActionProposal,
        createProposal,
      } as unknown as NamBoxApi,
      workflows: { digestCache },
      secureCookies: false,
    });

    const cookieHeader = { cookie: 'nambox_session=synthetic-session-token' };

    // 1. Create ephemeral digest via HTTP
    const digestRes = await app.request('/api/v1/workflows/digest', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, ...cookieHeader },
      body: JSON.stringify({
        record_id: 'rec-digest-1',
        subject: 'Quarterly Clinic Operations Update',
        body: 'First update point about scheduling. Second update point about supplies. Third update point about compliance.',
      }),
    });
    expect(digestRes.status).toBe(200);
    const digestJson = await digestRes.json() as { bullets: string[]; ephemeral: boolean; retained_in_outbox: boolean };
    expect(digestJson.ephemeral).toBe(true);
    expect(digestJson.retained_in_outbox).toBe(false);
    expect(digestJson.bullets.length).toBeGreaterThanOrEqual(3);
    expect(digestCache.get('t1', 'rec-digest-1')).not.toBeNull();

    // 2. Ignore & Bin -> flushes digest, stores ZERO body/summary/digest, proposes mail.trash (approval-gated)
    const binRes = await app.request('/api/v1/workflows/digest/rec-digest-1/ignore-bin', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, ...cookieHeader },
      body: JSON.stringify({}),
    });
    expect(binRes.status).toBe(200);
    const binJson = await binRes.json() as {
      tombstone_body: string;
      retained_body: boolean;
      retained_summary: boolean;
      retained_digest: boolean;
      ephemeral_digest_flushed: boolean;
      action_proposal: ActionProposal;
    };
    expect(binJson.tombstone_body).toBe('');
    expect(binJson.retained_body).toBe(false);
    expect(binJson.retained_summary).toBe(false);
    expect(binJson.retained_digest).toBe(false);
    expect(binJson.ephemeral_digest_flushed).toBe(true);
    expect(binJson.action_proposal.action_type).toBe('mail.trash');
    expect(binJson.action_proposal.state).toBe('pending');
    expect(digestCache.get('t1', 'rec-digest-1')).toBeNull();

    // 3. Create another digest, then logout -> deterministic flush of all ephemeral digests
    await app.request('/api/v1/workflows/digest', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, ...cookieHeader },
      body: JSON.stringify({
        record_id: 'rec-digest-2',
        subject: 'Second Digest Item',
        body: 'Sentence one here. Sentence two here. Sentence three here.',
      }),
    });
    expect(digestCache.size).toBe(1);

    const logoutRes = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, ...cookieHeader },
      body: JSON.stringify({}),
    });
    expect(logoutRes.status).toBe(200);
    expect(digestCache.size).toBe(0);
  });

  it('validates verified send-as, 4 retention choices, Waiting for Reply (N days), and never sends directly', () => {
    // Reject unverified / wrong-workspace send-as
    expect(() =>
      buildComposeEmailPlan(
        {
          mode: 'new',
          workspace: 'Company',
          from_address: 'personal@example.test',
          to: ['vendor@example.test'],
          subject: 'Invoice query',
          body: 'Please share the updated GST invoice.',
          retention: 'keep_short_summary',
        },
        DEFAULT_SYNTHETIC_SEND_AS,
      ),
    ).toThrow(ComposeValidationError);

    // Don't Retain -> zero body, zero summary, minimal audit metadata only
    const dontRetain = buildComposeEmailPlan(
      {
        mode: 'new',
        workspace: 'Personal',
        from_address: 'personal@example.test',
        to: ['friend@example.test'],
        subject: 'Quick note',
        body: 'See you at 6 PM near the park.',
        retention: 'dont_retain',
        waiting_for_reply_days: 3,
      },
      DEFAULT_SYNTHETIC_SEND_AS,
      Date.parse('2026-12-23T00:00:00.000Z'),
    );
    expect(dontRetain.action_type).toBe('mail.new');
    expect(dontRetain.retained_body).toBe(false);
    expect(dontRetain.retained_summary).toBe(false);
    expect(dontRetain.canonical_retention_fields.retention_mode).toBe('ephemeral');
    expect(dontRetain.canonical_retention_fields).not.toHaveProperty('kept_summary');
    expect(dontRetain.canonical_retention_fields).not.toHaveProperty('kept_full_body');
    expect(dontRetain.due_at).toBe('2026-12-26T00:00:00.000Z');

    // Save to Gmail Drafts -> mail.save_draft
    const draft = buildComposeEmailPlan(
      {
        mode: 'reply',
        reply_to_mail_id: 'mail-99',
        workspace: 'Clinic',
        from_address: 'clinic@example.test',
        to: ['referral-desk@example.test'],
        subject: 'Re: Schedule update',
        body: 'Drafting response for Monday morning review.',
        retention: 'save_gmail_draft',
      },
      DEFAULT_SYNTHETIC_SEND_AS,
    );
    expect(draft.action_type).toBe('mail.save_draft');
    expect(draft.action_params.mail_id).toBe('mail-99');
  });

  it('enforces single source of truth (V2-25): zero duplicate ledger tables in canonical DB schema', () => {
    const exportedTableNames = Object.keys(dbSchema);
    const forbiddenParallelTables = [
      'upiLedger',
      'upiTransactions',
      'bankStatements',
      'companyNetBanking',
      'subscriptionsLedger',
      'openLoopsTable',
      'readDigests',
    ];
    for (const forbidden of forbiddenParallelTables) {
      expect(exportedTableNames).not.toContain(forbidden);
    }
    expect(exportedTableNames).toContain('records');
    expect(exportedTableNames).toContain('recordVersions');
    expect(exportedTableNames).toContain('auditEvents');
  });

  it('exposes /api/v1/workflows/upi/note with Personal workspace isolation over HTTP', async () => {
    const createProposal = vi.fn(async () => makeFakeProposal());
    const app = createApp({
      records: { createProposal } as unknown as NamBoxApi,
      workflows: {},
    });

    const badRes = await app.request('/api/v1/workflows/upi/note', {
      method: 'POST',
      headers: SAME_ORIGIN_JSON,
      body: JSON.stringify({
        record_id: 'upi-1',
        base_version_id: 'v-1',
        workspace: 'Company',
        note: 'Snacks',
        category: 'Food & Dining',
      }),
    });
    expect(badRes.status).toBe(422);
    expect(createProposal).not.toHaveBeenCalled();

    const okRes = await app.request('/api/v1/workflows/upi/note', {
      method: 'POST',
      headers: SAME_ORIGIN_JSON,
      body: JSON.stringify({
        record_id: 'upi-1',
        base_version_id: 'v-1',
        workspace: 'Personal',
        note: 'Evening tea with family',
        category: 'Food & Dining',
      }),
    });
    expect(okRes.status).toBe(200);
    expect(createProposal).toHaveBeenCalledTimes(1);
    const firstIntent = (createProposal.mock.calls[0] as unknown as [ProposalIntent])[0];
    expect(firstIntent.origin).toBe('rule');
    expect(firstIntent.origin).not.toBe('owner_edit');
  });
});

describe('GB8 adversarial review regression suite (Fixes #1–#8)', () => {
  it('Fix #1: createActionProposal params strictly pass checkActionParams and reject control chars', async () => {
    const captured: Array<{ type: ActionProposal['action_type']; params: Record<string, unknown> }> = [];
    const createActionProposal = vi.fn(async (actionType: ActionProposal['action_type'], params: Record<string, unknown>) => {
      captured.push({ type: actionType, params });
      return makeFakeActionProposal(actionType, params);
    });
    const records = { createActionProposal } as unknown as NamBoxApi;

    await proposeComposeEmail({
      request: {
        mode: 'new',
        workspace: 'Personal',
        from_address: 'personal@example.test',
        to: ['friend@example.test'],
        subject: 'Hello there',
        body: 'Quick check-in.',
        retention: 'dont_retain',
        waiting_for_reply_days: 4,
      },
      verifiedIdentities: DEFAULT_SYNTHETIC_SEND_AS,
      records,
    });

    await proposeComposeEmail({
      request: {
        mode: 'reply',
        reply_to_mail_id: 'mail-42',
        workspace: 'Company',
        from_address: 'company@example.test',
        to: ['vendor@example.test'],
        cc: ['billing@example.test'],
        subject: 'Re: Invoice 4471',
        body: 'Received, thank you.',
        retention: 'keep_short_summary',
      },
      verifiedIdentities: DEFAULT_SYNTHETIC_SEND_AS,
      records,
    });

    await proposeComposeEmail({
      request: {
        mode: 'new',
        workspace: 'Clinic',
        from_address: 'clinic@example.test',
        to: ['referral-desk@example.test'],
        subject: 'Schedule draft',
        body: 'Holding for review.',
        retention: 'save_gmail_draft',
      },
      verifiedIdentities: DEFAULT_SYNTHETIC_SEND_AS,
      records,
    });

    expect(captured).toHaveLength(3);
    for (const call of captured) {
      expect(() => checkActionParams(call.type, call.params)).not.toThrow();
    }
    // mail.new carries typed retention/workspace/waiting metadata for MailOutRunner
    expect(captured[0]!.params).toMatchObject({
      retention: 'dont_retain',
      workspace: 'Personal',
      waiting_for_reply_days: 4,
    });
    // mail.save_draft stays strictly clean without send-only metadata
    expect(captured[2]!.params).not.toHaveProperty('retention');
    expect(captured[2]!.params).not.toHaveProperty('workspace');

    // Reject CR/LF and control characters in subject and addresses
    expect(() =>
      buildComposeEmailPlan(
        {
          mode: 'new',
          workspace: 'Personal',
          from_address: 'personal@example.test',
          to: ['friend@example.test'],
          subject: 'Injected\r\nBcc: evil@example.test',
          body: 'Test body',
          retention: 'keep_short_summary',
        },
        DEFAULT_SYNTHETIC_SEND_AS,
      ),
    ).toThrow(ComposeValidationError);

    expect(() =>
      buildComposeEmailPlan(
        {
          mode: 'new',
          workspace: 'Personal',
          from_address: 'personal@example.test',
          to: ['friend@example.test\nX-Inject: 1'],
          subject: 'Clean subject',
          body: 'Test body',
          retention: 'keep_short_summary',
        },
        DEFAULT_SYNTHETIC_SEND_AS,
      ),
    ).toThrow(ComposeValidationError);
  });

  it('Fix #3: GET /workflows/send-as fails closed to [] when omitted or empty, and reflects configured identities', async () => {
    const omittedApp = createApp({ workflows: {} });
    const omittedRes = await omittedApp.request('/api/v1/workflows/send-as');
    expect(omittedRes.status).toBe(200);
    expect(await omittedRes.json()).toEqual({ identities: [] });

    const emptyApp = createApp({
      workflows: { sendAsIdentities: [] },
    });
    const emptyRes = await emptyApp.request('/api/v1/workflows/send-as');
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ identities: [] });

    const composeBlocked = await emptyApp.request('/api/v1/workflows/compose/propose', {
      method: 'POST',
      headers: SAME_ORIGIN_JSON,
      body: JSON.stringify({
        mode: 'new',
        workspace: 'Personal',
        from_address: 'personal@example.test',
        to: ['friend@example.test'],
        subject: 'Hi',
        body: 'Hello',
        retention: 'keep_short_summary',
      }),
    });
    expect(composeBlocked.status).toBe(422);

    const configuredApp = createApp({
      workflows: {
        sendAsIdentities: [
          { workspace: 'Clinic', address: 'desk@clinic.example.test', display_name: 'Clinic Desk', verified: true },
        ],
      },
    });
    const configuredRes = await configuredApp.request('/api/v1/workflows/send-as');
    expect(configuredRes.status).toBe(200);
    const configuredJson = await configuredRes.json() as { identities: Array<{ address: string }> };
    expect(configuredJson.identities).toHaveLength(1);
    expect(configuredJson.identities[0]!.address).toBe('desk@clinic.example.test');
  });

  it('Fix #4 & #8: flushes EphemeralDigestCache on invalid session 401 (not cookie-less DoS), revocation, and record.erased, and separates SSE proposal events', async () => {
    const digestCache = new EphemeralDigestCache();
    const eventBus = new EventBus();
    const seenEvents: LiveEvent[] = [];
    eventBus.subscribe((ev) => seenEvents.push(ev), { tenantId: 't1' });

    const fakeSession: AuthSession = {
      id: 'sess-1',
      passkeyId: 'pk-1',
      deviceName: 'Synthetic Mac',
      createdAt: '2026-12-23T00:00:00.000Z',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const fakeAuth = {
      verifySession: vi.fn(async (token: string) => (token === 'valid-tok' ? fakeSession : null)),
      logout: vi.fn(async () => {}),
      revokeDevice: vi.fn(async (id: string) => ({ id, name: 'Synthetic Mac', paired_at: '', last_seen_at: null, revoked_at: '2026-12-23T01:00:00.000Z' })),
    } as unknown as AuthService;

    const createProposal = vi.fn(async () => makeFakeProposal());
    const createActionProposal = vi.fn(async (actionType: ActionProposal['action_type'], params: Record<string, unknown>) =>
      makeFakeActionProposal(actionType, params),
    );

    const app = createApp({
      auth: fakeAuth,
      tenantId: 't1',
      eventBus,
      records: { createProposal, createActionProposal } as unknown as NamBoxApi,
      workflows: { digestCache, sendAsIdentities: DEFAULT_SYNTHETIC_SEND_AS },
      secureCookies: false,
    });

    // 1. record.erased flushes specific record from digestCache
    digestCache.put('t1', 'rec-erase-1', ['Bullet one', 'Bullet two', 'Bullet three']);
    digestCache.put('t1', 'rec-keep-2', ['Bullet one', 'Bullet two', 'Bullet three']);
    eventBus.publish('record.erased', 'rec-erase-1', 't1');
    expect(digestCache.get('t1', 'rec-erase-1')).toBeNull();
    expect(digestCache.get('t1', 'rec-keep-2')).not.toBeNull();

    // 1b. Cookie-less unauthenticated 401 does NOT flush another user's cached digest (Qodo #06)
    const noCookieRes = await app.request('/api/v1/workflows/send-as');
    expect(noCookieRes.status).toBe(401);
    expect(digestCache.get('t1', 'rec-keep-2')).not.toBeNull();

    // 2. Invalid/expired session cookie 401 DOES flush digestCache
    const unauthRes = await app.request('/api/v1/workflows/send-as', {
      headers: { cookie: 'nambox_session=invalid-tok' },
    });
    expect(unauthRes.status).toBe(401);
    expect(digestCache.size).toBe(0);

    // 3. Device/passkey revocation flushes digestCache
    digestCache.put('t1', 'rec-revoke-1', ['Bullet one', 'Bullet two', 'Bullet three']);
    expect(digestCache.size).toBe(1);
    const revokeRes = await app.request('/api/v1/devices/pk-1/revoke', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, cookie: 'nambox_session=valid-tok' },
      body: JSON.stringify({}),
    });
    expect(revokeRes.status).toBe(200);
    expect(digestCache.size).toBe(0);

    // 4. Fix #8: UPI note emits proposals.changed; Compose Email emits actions.changed
    seenEvents.length = 0;
    const upiRes = await app.request('/api/v1/workflows/upi/note', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, cookie: 'nambox_session=valid-tok' },
      body: JSON.stringify({
        record_id: 'upi-1',
        base_version_id: 'v-1',
        workspace: 'Personal',
        note: 'Snacks',
        category: 'Food & Dining',
      }),
    });
    expect(upiRes.status).toBe(200);
    expect(seenEvents.map((e) => e.type)).toEqual(['proposals.changed']);

    seenEvents.length = 0;
    const composeRes = await app.request('/api/v1/workflows/compose/propose', {
      method: 'POST',
      headers: { ...SAME_ORIGIN_JSON, cookie: 'nambox_session=valid-tok' },
      body: JSON.stringify({
        mode: 'new',
        workspace: 'Personal',
        from_address: 'personal@example.test',
        to: ['friend@example.test'],
        subject: 'Hello',
        body: 'Test body',
        retention: 'keep_short_summary',
      }),
    });
    expect(composeRes.status).toBe(200);
    expect(seenEvents.map((e) => e.type)).toEqual(['actions.changed']);
    digestCache.dispose();
  });

  it('Fix #5 & CR #23: classifies New sign-in, 2FA disabled, password has changed, and critical alerts as red Security Alerts', () => {
    const cases = [
      {
        sender: 'security@example-domain.test',
        subject: 'New sign-in on Mac',
        body: 'New sign-in on Mac. Verification code 482913. Was this you?',
      },
      {
        sender: 'security@example-domain.test',
        subject: 'Two-factor authentication has been disabled',
        body: 'Two-factor authentication has been disabled (code 123456).',
      },
      {
        sender: 'security@example-domain.test',
        subject: 'Your 2FA has been changed',
        body: 'Your 2FA has been changed. One-time code 654321 was used.',
      },
      {
        sender: 'security@example-domain.test',
        subject: 'Your password has changed',
        body: 'Verification code 112233 was used.',
      },
      {
        sender: 'security@example-domain.test',
        subject: 'Sign-in from a new device',
        body: 'Sign-in from a new device detected. OTP 112233.',
      },
      {
        sender: 'security@example-domain.test',
        subject: 'Critical security alert for your account',
        body: 'Critical security alert: verification code 778899.',
      },
    ];

    for (const msg of cases) {
      const parsed = parseOtpOrSecurityAlert(msg);
      expect(parsed).not.toBeNull();
      expect(parsed!.kind).toBe('security_alert');
      expect(parsed!.batchable).toBe(false);
      expect(parsed!.never_batch_with_otp).toBe(true);
    }
  });

  it('Fix #6, #7 & CR #11/#14/#15/#19-#22/#30: parser edge cases & canonical registry alignment', async () => {
    // Company NetBanking with footer contact email & explicit Beneficiary over debit source account (CR #15)
    const withFooter = parseCompanyNetBanking({
      sender: 'CompanyBank <alerts@companybank.example.test>',
      subject: 'CompanyBank NEFT Alert - ₹22,000',
      body: 'INR 22,000 debited from Account XX9901 via NEFT. Beneficiary: VendorOne Systems. Ref: CBN9920261222. Questions? Email support@companybank.example.test.',
      workspace: 'Company',
    });
    expect(withFooter).not.toBeNull();
    expect(withFooter!.amount_inr).toBe(22000);
    expect(withFooter!.counterparty).toBe('VendorOne Systems');

    // CR #14: Standalone UPI IMPS alert must not match Company NetBanking
    const upiImps = runZeroAiExtractors({
      sender: 'alerts@coastalbank.example.test',
      subject: 'UPI IMPS debit alert ₹500',
      body: 'INR 500 debited via UPI to Snack Corner on 2026-12-21.',
    });
    expect(upiImps.personal_upi).not.toBeNull();
    expect(upiImps.company_netbanking).toBeNull();

    // Qodo #11: Explicit Personal workspace bank statement stays Personal even with 'current account' text
    const personalCurrent = parseBankStatement({
      sender: 'alerts@coastalbank.example.test',
      subject: 'Monthly Current Account Statement',
      body: 'Your Current Account Statement for A/c XX4321. Closing Balance: ₹50,000.',
      workspace: 'Personal',
    });
    expect(personalCurrent).not.toBeNull();
    expect(personalCurrent!.workspace).toBe('Personal');

    // CR #30: 'See our cancellation policy' must NOT mark an Active subscription as Cancelled
    const activeWithPolicy = parseSubscription({
      sender: 'CloudNotes Billing <billing@cloudnotes.example.test>',
      subject: 'Your CloudNotes subscription is active',
      body: 'Your monthly plan (₹499/mo) will auto-renew on 2027-02-01. See our cancellation policy at https://cloudnotes.example.test/billing/manage',
    });
    expect(activeWithPolicy).not.toBeNull();
    expect(activeWithPolicy!.status).toBe('Active');
    expect(activeWithPolicy!.canonical_fields.due_at).toBe('2027-02-01T09:00:00.000Z');

    // CR #19: Open Loops selects the action URL, not a bare homepage URL
    const openLoop = parseActionLinkOpenLoop({
      sender: 'Utility <billing@utility.example.test>',
      subject: 'Electricity Bill Ready (Ref 4471)',
      body: 'Website: https://utility.example.test/\nPay bill: https://utility.example.test/pay/4471\nAmount: ₹1,840',
    });
    expect(openLoop).not.toBeNull();
    expect(openLoop!.action_link.url).toBe('https://utility.example.test/pay/4471');

    // CR #20/#21/#22: Open Loop receipt matching enforces workspace, non-empty merchant, and exact_ref over conflicting ref
    const conflictChoice = matchReceiptAndBuildClosureProposal(
      {
        record_id: 'rcpt-1',
        sender: 'receipts@utility.example.test',
        subject: 'Payment Receipt for Ref 4471',
        body: 'Paid ₹1,840 successfully.',
      },
      [
        {
          record_id: 'loop-wrong-ref',
          base_version_id: 'v-1',
          workspace: 'Personal',
          expected_merchant: '',
          action_link_domain: 'utility.example.test',
          expected_amount_inr: 1840,
          reference_id: '9988',
        },
        {
          record_id: 'loop-company',
          base_version_id: 'v-2',
          workspace: 'Company',
          expected_merchant: 'Utility',
          action_link_domain: 'utility.example.test',
          expected_amount_inr: 1840,
          reference_id: '4471',
        },
        {
          record_id: 'loop-exact',
          base_version_id: 'v-3',
          workspace: 'Personal',
          expected_merchant: 'Utility',
          action_link_domain: 'utility.example.test',
          expected_amount_inr: 1840,
          reference_id: '4471',
        },
      ],
    );
    expect(conflictChoice).not.toBeNull();
    expect(conflictChoice!.open_loop_record_id).toBe('loop-exact');
    expect(conflictChoice!.confidence).toBe('exact_ref');

    // Qodo #01 & CR #24: Short-message Read & Digest preserves available content without empty list
    expect(buildReadDigestBullets({ subject: 'FYI', body: 'Done' })).toEqual(['FYI', 'Done']);

    // Qodo #05 & CR #25/#26/#27: prepareIgnoreAndBin passes erase_content:true, unique idempotency key, and does NOT flush on failure
    const cache = new EphemeralDigestCache({ ttlMs: 30 });
    cache.put('t1', 'rec-fail', ['Line one here', 'Line two here', 'Line three here']);
    const failingRecords = {
      createActionProposal: vi.fn(async () => {
        throw new Error('transient_db_error');
      }),
    } as unknown as NamBoxApi;
    await expect(
      prepareIgnoreAndBin({ tenantId: 't1', recordId: 'rec-fail', digestCache: cache, records: failingRecords }),
    ).rejects.toThrow('transient_db_error');
    // Digest is STILL intact after transient proposal failure
    expect(cache.get('t1', 'rec-fail')).not.toBeNull();

    // Proactive idle TTL eviction clears entry without another request (CR #25)
    await new Promise((r) => setTimeout(r, 60));
    expect(cache.size).toBe(0);
    cache.dispose();

    // Qodo #03 / CR #29: Real buildProposal validates UPI note, Open Loop closure, and extracted fields against DEFAULT_BOOTSTRAP_REGISTRY
    const baseMailRecord: RecordView = {
      id: '00000000-0000-7000-8000-000000000001',
      kind: 'mail',
      current: {
        id: '00000000-0000-7000-8000-000000000002',
        record_id: '00000000-0000-7000-8000-000000000001',
        seq: 1,
        parent_version_id: null,
        fields: { workspace_tags: ['Personal'] },
        body: 'Rs. 250 debited via UPI to Snack Corner (snackcorner@upi).',
        trashed: false,
        content_hash: '0'.repeat(64),
        created_at: '2026-12-23T00:00:00.000Z',
        created_by: 'system',
        source: 'create',
      },
    };
    const buildCtx = {
      registry: DEFAULT_BOOTSTRAP_REGISTRY,
      record: (id: string) =>
        id === baseMailRecord.id
          ? { id: baseMailRecord.id, kind: baseMailRecord.kind, current_version_id: baseMailRecord.current.id }
          : undefined,
      version: (id: string) => (id === baseMailRecord.current.id ? baseMailRecord.current : undefined),
      newId: (prefix: string) => `${prefix}-test-1`,
    };
    const upiPatch = buildPersonalUpiNotePatch({ workspace: 'Personal', note: 'Tea', category: 'Food & Dining' });
    await expect(
      buildProposal(
        buildCtx,
        {
          origin: 'rule',
          rationale: 'UPI note',
          items: [{ record_id: baseMailRecord.id, base_version_id: baseMailRecord.current.id, set: upiPatch }],
        },
        new Date('2026-12-23T12:00:00.000Z'),
      ),
    ).resolves.toBeDefined();

    // Qodo #04 / CR #28: proposeExtractedFields submits valid canonical proposal
    const capturedIntents: ProposalIntent[] = [];
    const mockRec = {
      createProposal: vi.fn(async (intent: ProposalIntent) => {
        capturedIntents.push(intent);
        return makeFakeProposal();
      }),
    } as unknown as NamBoxApi;
    await proposeExtractedFields(mockRec, {
      recordId: baseMailRecord.id,
      baseVersionId: baseMailRecord.current.id,
      bundle: upiImps,
    });
    expect(capturedIntents).toHaveLength(1);
    await expect(
      buildProposal(buildCtx, capturedIntents[0]!, new Date('2026-12-23T12:00:00.000Z')),
    ).resolves.toBeDefined();

    // Fix #7: display-name <...> cannot spoof sender domain
    expect(extractEmailDomain('Coastal Utility <billing@coastalutility.example.test> <spoof@evil.example.test>'))
      .toBe('evil.example.test');
    expect(extractEmailDomain('Coastal Utility <billing@coastalutility.example.test>'))
      .toBe('coastalutility.example.test');

    // Additive registry merge preserves existing tenant options while adding missing GB8 facets
    const existingTenantRegistry = {
      kinds: [],
      facets: [
        {
          key: 'workspace_tags',
          label: 'Workspaces',
          type: 'multi_select' as const,
          cardinality: 'many' as const,
          required: false,
          sensitivity: 'normal' as const,
          applies_to: ['mail'],
          origin: 'core' as const,
          retired_at: null,
          options: [
            { key: 'Personal', label: 'Personal', position: 0 },
            { key: 'Clinic', label: 'Clinic', position: 1 },
          ],
        },
      ],
      packs: ['custom-pack'],
    };
    const mergedOnce = mergeDefaultRegistryFacets(existingTenantRegistry);
    expect(mergedOnce.changed).toBe(true);
    expect(mergedOnce.registry.kinds.some((k) => k.key === 'mail')).toBe(true);
    expect(mergedOnce.registry.facets.some((f) => f.key === 'upi_note')).toBe(true);
    expect(mergedOnce.registry.facets.some((f) => f.key === 'loop_status')).toBe(true);
    // Existing owner-customized workspace_tags options and packs remain untouched
    const wsFacet = mergedOnce.registry.facets.find((f) => f.key === 'workspace_tags');
    expect(wsFacet?.options?.map((o) => o.key)).toEqual(['Personal', 'Clinic']);
    expect(mergedOnce.registry.packs).toEqual(['custom-pack']);
    // Second merge is idempotent
    expect(mergeDefaultRegistryFacets(mergedOnce.registry).changed).toBe(false);

    // Whitespace-only reply_to_mail_id normalizes to null on mail.save_draft and passes checkActionParams
    const draftBlankReplyId = buildComposeEmailPlan(
      {
        mode: 'new',
        reply_to_mail_id: '   ',
        workspace: 'Personal',
        from_address: 'personal@example.test',
        to: ['friend@example.test'],
        subject: 'Draft note',
        body: 'Holding draft.',
        retention: 'save_gmail_draft',
      },
      DEFAULT_SYNTHETIC_SEND_AS,
    );
    expect(draftBlankReplyId.action_params.mail_id).toBeNull();
    expect(() => checkActionParams('mail.save_draft', draftBlankReplyId.action_params)).not.toThrow();

    // CR re-review #1: Bank Statement, Personal UPI, and Company NetBanking all carry 'money' tag for v_lifemap_money
    expect((personalCurrent!.canonical_fields.tags as string[])).toContain('money');
    expect((upiImps.personal_upi!.canonical_fields.tags as string[])).toContain('money');
    expect((withFooter!.canonical_fields.tags as string[])).toContain('money');

    // CR re-review #2: NEFT alert with 'For NEFT, RTGS and UPI support' footer is NOT rejected
    const neftWithUpiFooter = parseCompanyNetBanking({
      sender: 'CompanyBank <alerts@companybank.example.test>',
      subject: 'CompanyBank NEFT Alert - ₹18,000',
      body: 'INR 18,000 debited from Current A/c XX9901 via NEFT. Beneficiary: VendorOne. For NEFT, RTGS and UPI support, contact your branch.',
      workspace: 'Company',
    });
    expect(neftWithUpiFooter).not.toBeNull();
    expect(neftWithUpiFooter!.amount_inr).toBe(18000);

    // CR re-review #3: Query-based action URL on action-labelled line is accepted while bare homepage is rejected
    const queryOpenLoop = parseActionLinkOpenLoop({
      sender: 'Utility <billing@utility.example.test>',
      subject: 'Bill Ready',
      body: 'Website: https://utility.example.test/\nPay now: https://utility.example.test/?invoice=4471\nAmount: ₹900',
    });
    expect(queryOpenLoop).not.toBeNull();
    expect(queryOpenLoop!.action_link.url).toBe('https://utility.example.test/?invoice=4471');

    // CR re-review #4: Receipt with multiple refs (Txn 9988 + Invoice 4471) matches loop 4471
    const multiRefMatch = matchReceiptAndBuildClosureProposal(
      {
        record_id: 'rcpt-multi',
        sender: 'receipts@utility.example.test',
        subject: 'Payment Receipt for Txn 9988',
        body: 'Invoice 4471. Payment successful. INR 1840.',
      },
      [
        {
          record_id: 'loop-4471',
          base_version_id: 'v-1',
          workspace: 'Personal',
          expected_merchant: 'Utility',
          action_link_domain: 'utility.example.test',
          expected_amount_inr: 1840,
          reference_id: '4471',
        },
      ],
    );
    expect(multiRefMatch).not.toBeNull();
    expect(multiRefMatch!.open_loop_record_id).toBe('loop-4471');
    expect(multiRefMatch!.confidence).toBe('exact_ref');

    // CR re-review #5: Contextual 'Your subscription cancelled' is recognized as Cancelled
    const shortCancelled = parseSubscription({
      sender: 'CloudNotes <billing@cloudnotes.example.test>',
      subject: 'Your subscription cancelled',
      body: 'Your CloudNotes monthly plan is no longer active.',
    });
    expect(shortCancelled).not.toBeNull();
    expect(shortCancelled!.status).toBe('Cancelled');
  });
});
