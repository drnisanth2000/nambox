// Wave 3 (R3-12 .. R3-15) comprehensive unit + live Postgres DB tests:
//   R3-12: Composite 3-signal safe learning fingerprint & hard breakout guard (D16)
//   R3-13: DKIM-verified 3-tier unsubscribe + strict public HTTPS SSRF guard (#4, D6, C6)
//   R3-14: Sender-grouped bulk clean-up + 50-cap + PHI/vault/held exclusion + undo (#16, D5, M2)
//   R3-15: Snooze persistence, PHI-note block, read-time SQL resurfacing, /views/snoozed & X-GM-THRID auto-unsnooze (#14, D7, D15, M1)
import type { Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkActionParams } from '../../../../web/src/api/core/actions.js';
import { ApiError } from '../../../../web/src/api/errors.js';
import { verifyAuditChain } from '../../db/audit.js';
import { changeRecord, createRecord } from '../../db/records.js';
import { createTenant, withTenant } from '../../db/tenant.js';
import { startTestDatabase, type TestDatabase } from '../../db/testDatabase.js';
import {
  computeCompositeFingerprint,
  explainCompositeRuleMatch,
  matchesCompositeRule,
} from '../../guards/compositeFingerprint.js';
import { StructuralClassifier } from '../../ml/index.js';
import { ServerApi } from '../../records/ServerApi.js';
import { SmartRouter } from '../../router/smartRouter.js';
import { ViewsService } from '../../views/service.js';
import type { BulkCleanupViewResponse, SnoozedViewResponse } from '../../views/types.js';
import { createApiRouter } from '../../web/routes.js';
import { PretendMailbox } from '../in/fixtures/pretendMailbox.js';
import { MailImporter } from '../in/import.js';
import { parseMail } from '../in/parse.js';
import { MailCleanupRunner, proposeUndoBatchTrash } from './cleanup.js';
import { MailActionRunner } from './runner.js';
import {
  assertPublicHttpsUrl,
  executeUnsubscribe,
  parseSanitizedMailto,
  UnsubscribeSsrfError,
} from './unsubscribe.js';

// ---------------------------------------------------------------------------
// 1. Unit tests (no DB required)
// ---------------------------------------------------------------------------

describe('R3-12: Composite 3-signal safe learning fingerprint (D16)', () => {
  it('computes 3-part composite fingerprint (sender, content/category, attachments)', () => {
    const promo = computeCompositeFingerprint({
      sender: 'Offers <deals@shop.example.test>',
      subject: 'Flash Sale: Save 40% today only!',
      list_id: '<weekly-deals.shop.example.test>',
      list_unsubscribe: true,
    });
    expect(promo.sender_email).toBe('deals@shop.example.test');
    expect(promo.sender_domain).toBe('shop.example.test');
    expect(promo.list_id).toBe('weekly-deals.shop.example.test');
    expect(promo.mail_category).toBe('promo');
    expect(promo.has_attachment).toBe(false);
    expect(promo.attachment_exts).toEqual([]);
    expect(promo.has_protected_document).toBe(false);
    expect(promo.has_transactional_signal).toBe(false);

    const invoice = computeCompositeFingerprint({
      sender: 'Offers <deals@shop.example.test>',
      subject: 'Tax Invoice #INV-2026-8841 for Rs. 4,500',
      attachments: [{ name: 'invoice-8841.PDF', type: 'application/pdf' }],
    });
    expect(invoice.mail_category).toBe('invoice');
    expect(invoice.has_attachment).toBe(true);
    expect(invoice.attachment_exts).toEqual(['pdf']);
    expect(invoice.has_protected_document).toBe(true);
    expect(invoice.has_transactional_signal).toBe(true);
  });

  it('hard breakout: promo bin/trash/spam/mute rule NEVER matches PDF/DOC/DOCX/XLS/XLSX or invoice/statement/OTP/security mail from same sender', () => {
    const promoRule = {
      enabled: true,
      when: {
        sender: 'alerts@coastalbank.example.test',
        mail_category: 'promo',
        has_attachment: false,
      },
      then: { add_tags: [], action: 'trash' },
    };

    // Matches another no-attachment promo from the same sender
    expect(matchesCompositeRule(promoRule, {
      sender: 'alerts@coastalbank.example.test',
      subject: 'Exclusive Credit Card Cashback Offer — Save 20%',
      list_unsubscribe: true,
    })).toBe(true);

    // NEVER matches protected document attachments (PDF, DOC, DOCX, XLS, XLSX)
    for (const filename of ['statement.pdf', 'contract.doc', 'summary.docx', 'ledger.xls', 'tax.xlsx']) {
      const res = explainCompositeRuleMatch(promoRule, {
        sender: 'alerts@coastalbank.example.test',
        subject: 'Exclusive Credit Card Cashback Offer',
        attachments: [{ name: filename }],
      });
      expect(res.matched).toBe(false);
      expect(res.breakout).toBe(true);
    }

    // NEVER matches invoice / receipt / statement / OTP / security signals
    for (const subject of [
      'Your Monthly Bank Statement is Ready',
      'Payment Receipt #98211 for INR 1,250',
      'Your OTP for login is 482910',
      'Security Alert: New sign-in detected',
      'GST Invoice #INV-4091',
    ]) {
      const res = explainCompositeRuleMatch(promoRule, {
        sender: 'alerts@coastalbank.example.test',
        subject,
      });
      expect(res.matched).toBe(false);
      expect(res.breakout).toBe(true);
    }
  });

  it('blocks sender-only destructive rules completely (including empty learned_fingerprint {})', () => {
    const senderOnlyTrash = {
      enabled: true,
      when: { sender: 'promo@vendor.example.test' },
      then: { add_tags: [], action: 'trash' },
    };
    const res = explainCompositeRuleMatch(senderOnlyTrash, {
      sender: 'promo@vendor.example.test',
      subject: 'Weekly newsletter deals',
    });
    expect(res.matched).toBe(false);
    expect(res.breakout).toBe(true);

    // Minor #12: Empty learned_fingerprint `{}` must NOT bypass sender-only destructive block
    const emptyLearned = explainCompositeRuleMatch(
      { ...senderOnlyTrash, learned_fingerprint: {} },
      { sender: 'promo@vendor.example.test', subject: 'Weekly newsletter deals' },
    );
    expect(emptyLearned.matched).toBe(false);
    expect(emptyLearned.breakout).toBe(true);
  });

  it('SmartRouter enforces composite breakout on destructive Tier 1 / Tier 2 proposals when PDF or transactional signal exists', async () => {
    const classifier = new StructuralClassifier();
    const router = new SmartRouter({
      shadowMode: false,
      rules: {
        evaluateMail: () => ({
          choice: { tags: [], action: 'trash' },
          tags_authority: null,
          action_authority: 'owner',
          suggestions: [],
          suppressed: [],
        }),
      },
      classifier,
    });

    const routed = await router.route({
      mailId: '0190e000-0000-7000-8000-000000000001',
      phi: false,
      budget: 'ordinary',
      sender: 'alerts@coastalbank.example.test',
      subject: 'Account Statement for November 2026',
      hasPdf: true,
      workspaceTags: ['Personal'],
    });
    expect(routed.chosenTier).toBe('none');
    expect(routed.proposal).toBeNull();
  });
});

describe('R3-13: SSRF guard, header parsing & 3-tier DKIM-verified unsubscribe', () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  it('assertPublicHttpsUrl blocks non-HTTPS, credentials, RFC1918, loopback, link-local, CGNAT, IPv6 ULA, and own hosts', async () => {
    await expect(assertPublicHttpsUrl('http://lists.example.test/unsub', { dnsLookup: publicDns }))
      .rejects.toThrow(UnsubscribeSsrfError);
    await expect(assertPublicHttpsUrl('https://user:pass@lists.example.test/unsub', { dnsLookup: publicDns }))
      .rejects.toThrow(UnsubscribeSsrfError);
    await expect(assertPublicHttpsUrl('https://localhost/unsub', { dnsLookup: publicDns }))
      .rejects.toThrow(UnsubscribeSsrfError);
    await expect(assertPublicHttpsUrl('https://nambox.example.test/unsub', {
      dnsLookup: publicDns,
      blockedHosts: ['nambox.example.test'],
    })).rejects.toThrow(UnsubscribeSsrfError);

    for (const privateIp of [
      '10.0.0.1',
      '172.16.5.10',
      '192.168.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '100.127.255.254',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:a9fe:a9fe',
    ]) {
      await expect(assertPublicHttpsUrl('https://lists.example.test/unsub', {
        dnsLookup: async () => [{ address: privateIp, family: privateIp.includes(':') ? 6 : 4 }],
      })).rejects.toThrow(UnsubscribeSsrfError);
    }

    // Blocks server's own egress IP
    await expect(assertPublicHttpsUrl('https://lists.example.test/unsub', {
      dnsLookup: publicDns,
      blockedIps: ['93.184.216.34'],
    })).rejects.toThrow(UnsubscribeSsrfError);

    // Allows legitimate public HTTPS URL
    const ok = await assertPublicHttpsUrl('https://lists.example.test/unsub?token=abc', { dnsLookup: publicDns });
    expect(ok.hostname).toBe('lists.example.test');
  });

  it('parseMail extracts Authentication-Results, List-Unsubscribe, List-Unsubscribe-Post, and List-Id', async () => {
    const raw = Buffer.from([
      'From: Newsletter <news@mailer.example.test>',
      'To: owner@example.test',
      'Subject: Weekly Digest',
      'Message-ID: <digest-1@mailer.example.test>',
      'Authentication-Results: mx.google.com; dkim=pass header.i=@mailer.example.test; spf=pass; dmarc=pass',
      'List-Unsubscribe: <mailto:unsub@mailer.example.test?subject=evil&cc=spy@evil.test&body=leak>, <https://unsub.mailer.example.test/oneclick?id=99>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      'List-Id: Weekly Digest <weekly.mailer.example.test>',
      '',
      'Hello subscriber.',
    ].join('\r\n'));

    const parsed = await parseMail(raw);
    expect(parsed.authSpf).toBe('pass');
    expect(parsed.authDkim).toBe('pass');
    expect(parsed.authDmarc).toBe('pass');
    expect(parsed.listUnsubscribe).toBe(true);
    expect(parsed.listUnsubscribeUrl).toBe('https://unsub.mailer.example.test/oneclick?id=99');
    expect(parsed.listUnsubscribeMailto).toBe('mailto:unsub@mailer.example.test?subject=evil&cc=spy@evil.test&body=leak');
    expect(parsed.listUnsubscribeOneClick).toBe(true);
    expect(parsed.listId).toBe('weekly.mailer.example.test');
  });

  it('Major #5: parseMail strips RFC 5322 comments and ignores forged second Authentication-Results header', async () => {
    const commentedSpoof = Buffer.from([
      'From: Spoofer <spoof@evil.example.test>',
      'To: owner@example.test',
      'Subject: Forged',
      'Message-ID: <spoof-1@evil.example.test>',
      'Authentication-Results: mx.google.com; arc=pass (i=1 dkim=pass (nested dkim=pass)); dkim=fail; spf=fail',
      'Authentication-Results: attacker.example.test; dkim=pass; spf=pass; dmarc=pass',
      '',
      'Body.',
    ].join('\r\n'));

    const parsed = await parseMail(commentedSpoof);
    expect(parsed.authDkim).toBe('fail');
    expect(parsed.authSpf).toBe('fail');
    expect(parsed.authDmarc).toBeUndefined();
  });

  it('parseSanitizedMailto strips ALL query params (cc/bcc/body/subject)', () => {
    const parsed = parseSanitizedMailto('mailto:unsub@mailer.example.test?cc=leak@evil.test&bcc=a@b.test&subject=Custom&body=Secret');
    expect(parsed).toEqual({ address: 'unsub@mailer.example.test', domain: 'mailer.example.test' });
    expect(parseSanitizedMailto('mailto:a@x.test,b@x.test')).toBeNull();
  });

  it('executes Tier 1 RFC 8058 POST, Tier 2 sanitized mailto SMTP, and Tier 3 safe fallback (never blind GET)', async () => {
    // Tier 1: DKIM pass + One-Click + matching target_domain + public HTTPS
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    const res1 = await executeUnsubscribe({
      mail: {
        recordId: 'r1',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'pass',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oc',
        listUnsubscribeOneClick: true,
      },
      targetDomain: 'unsub.mailer.example.test',
      fetchImpl: fetchMock as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res1.tier).toBe('tier1_rfc8058_one_click');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).toBe('https://unsub.mailer.example.test/oc');
    expect(calledInit.method).toBe('POST');
    expect(calledInit.body).toBe('List-Unsubscribe=One-Click');
    expect(calledInit.redirect).toBe('manual');

    // Major #7: Tier 1 HTTP POST 200 succeeds even if writer.apply(trash) throws -> stays Tier 1 with binned_in_gmail: false
    const failingWriter = {
      apply: vi.fn(async () => { throw new Error('transient IMAP error'); }),
    };
    const res1TrashErr = await executeUnsubscribe({
      mail: {
        recordId: 'r1b',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'pass',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oc',
        listUnsubscribeMailto: 'mailto:unsub@mailer.example.test',
        listUnsubscribeOneClick: true,
        gmailId: 'gid-1',
      },
      targetDomain: 'unsub.mailer.example.test',
      writer: failingWriter,
      fetchImpl: fetchMock as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res1TrashErr.tier).toBe('tier1_rfc8058_one_click');
    expect(res1TrashErr.binned_in_gmail).toBe(false);
    expect(failingWriter.apply).toHaveBeenCalledTimes(1);

    // Tier 2: DKIM pass + no one-click, mailto matches sender domain, strips query params
    const sentMsgs: Array<{ from: string; to: string[]; subject: string; text: string }> = [];
    const fakeSender = {
      isSendAsVerified: async () => true,
      send: async (msg: { from: string; to: string[]; subject: string; text: string }) => {
        sentMsgs.push(msg);
        return { messageId: '<unsub-1@nambox.local>' };
      },
      findSentCopy: async () => null,
    };
    const res2 = await executeUnsubscribe({
      mail: {
        recordId: 'r2',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'pass',
        listUnsubscribeMailto: 'mailto:unsub@mailer.example.test?cc=spy@evil.test&body=leaked',
        listUnsubscribeOneClick: false,
      },
      targetDomain: 'mailer.example.test',
      fromAddress: 'owner@example.test',
      sender: fakeSender,
      fetchImpl: fetchMock as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res2.tier).toBe('tier2_mailto_smtp');
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0]).toEqual({
      from: 'owner@example.test',
      to: ['unsub@mailer.example.test'],
      subject: 'Unsubscribe',
      text: '',
    });

    // Tier 3: DKIM fail -> NEVER calls fetch or SMTP, falls back to local mute + bin
    const fetchNever = vi.fn(async () => new Response('should not run', { status: 200 }));
    const res3 = await executeUnsubscribe({
      mail: {
        recordId: 'r3',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'fail',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oc',
        listUnsubscribeOneClick: true,
      },
      targetDomain: 'unsub.mailer.example.test',
      fetchImpl: fetchNever as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res3.tier).toBe('tier3_local_mute_bin');
    expect(res3.fallback_reason).toBe('dkim_not_pass');
    expect(fetchNever).not.toHaveBeenCalled();
  });

  it('checkActionParams enforces 1..50 cap on mail.trash_batch', () => {
    expect(() => checkActionParams('mail.trash_batch', { mail_ids: [] })).toThrow(ApiError);
    const fiftyOne = Array.from({ length: 51 }, (_, i) => `0190e000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`);
    expect(() => checkActionParams('mail.trash_batch', { mail_ids: fiftyOne })).toThrow(ApiError);
    const fifty = fiftyOne.slice(0, 50);
    expect(checkActionParams('mail.trash_batch', { mail_ids: fifty }).mail_ids).toHaveLength(50);
  });
});

// ---------------------------------------------------------------------------
// 2. Live Postgres DB integration tests (R3-13, R3-14, R3-15)
// ---------------------------------------------------------------------------

describe('Wave 3 DB integration: mail.unsubscribe, bulk cleanup, and snooze resurfacing', () => {
  let db: TestDatabase;
  let appSql: Sql;
  let tenantCounter = 0;

  beforeAll(async () => {
    db = await startTestDatabase();
    appSql = db.as('nambox_app');
  }, 180_000);

  afterAll(async () => {
    await db?.stop();
  });

  async function nextTenant(label: string): Promise<string> {
    tenantCounter += 1;
    const id = `0190f300-0000-7000-8000-${tenantCounter.toString(16).padStart(12, '0')}`;
    await createTenant(db.as('nambox_migrate'), id, label);
    return id;
  }

  it('R3-13 DB: mail.unsubscribe stays approved for MailActionRunner, runs Tier 1 POST, updates mail & audit chain', async () => {
    const tenantId = await nextTenant('Wave3 Unsubscribe');
    const box = new PretendMailbox();
    box.deliver('INBOX', [
      'From: Digest <news@digest.example.test>',
      'To: owner@example.test',
      'Subject: Daily Digest Deals',
      'Message-ID: <w3-unsub-1@digest.example.test>',
      'Authentication-Results: mx.google.com; dkim=pass; spf=pass; dmarc=pass',
      'List-Unsubscribe: <https://unsub.digest.example.test/oneclick>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      'List-Id: <daily.digest.example.test>',
      '',
      'Daily deals body.',
    ].join('\r\n'));

    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();
    const [imported] = await withTenant(appSql, tenantId, (tx) => tx<{ id: string; fields: Record<string, unknown> }[]>`
      SELECT r.id, v.fields FROM records r JOIN record_versions v ON v.id = r.current_version_id WHERE r.kind = 'mail'`);
    expect(imported!.fields.auth_dkim).toBe('pass');
    expect(imported!.fields.list_unsubscribe_one_click).toBe(true);
    expect(imported!.fields.list_id).toBe('daily.digest.example.test');

    const clock = { now: () => new Date('2027-02-01T10:00:00Z') };
    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const router = createApiRouter({ records: api, tenantId });

    // Critical #1: POST /actions + POST /actions/:id/approve for mail.unsubscribe over HTTP
    const createRes = await router.request('http://localhost/actions', {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'idempotency-key': 'w3-unsub-http-create',
      },
      body: JSON.stringify({
        action_type: 'mail.unsubscribe',
        params: { mail_id: imported!.id, target_domain: 'unsub.digest.example.test' },
        rationale: 'Unsubscribe from daily digest',
        about_record_id: imported!.id,
      }),
    });
    expect(createRes.status).toBe(200);
    const prop = (await createRes.json()) as { id: string; action_hash: string };

    const approveRes = await router.request(`http://localhost/actions/${prop.id}/approve`, {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        'content-type': 'application/json',
        'idempotency-key': 'w3-unsub-http-approve',
      },
      body: JSON.stringify({ shown_action_hash: prop.action_hash }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as { state: string; outcome: string | null };
    // Must wait for MailActionRunner (never fake-committed in ServerApi._run!)
    expect(approved.state).toBe('approved');
    expect(approved.outcome).toBeNull();

    const fetchMock = vi.fn(async () => new Response('unsubscribed', { status: 200 }));
    const runner = new MailActionRunner({
      sql: appSql,
      tenantId,
      writer: box,
      fetchImpl: fetchMock as unknown as typeof fetch,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      now: clock.now,
    });
    const report = await runner.runApproved();
    expect(report).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const actions = await api.listActionProposals({ include: 'all' });
    const settled = actions.find((a) => a.id === prop.id)!;
    expect(settled.outcome).toBe('committed');
    expect(settled.receipt?.tier).toBe('tier1_rfc8058_one_click');
    expect(settled.receipt?.binned_in_gmail).toBe(true);
    expect(typeof settled.receipt?.mute_rule_id).toBe('string');

    // Major #6: Composite mute rule is persisted in `rules` table
    const persistedRules = await withTenant(appSql, tenantId, (tx) => tx<{
      id: string; source: string; when_clause: Record<string, unknown>; then_clause: Record<string, unknown>;
    }[]>`SELECT id, source, when_clause, then_clause FROM rules WHERE id = ${settled.receipt!.mute_rule_id as string}::uuid`);
    expect(persistedRules).toHaveLength(1);
    expect(persistedRules[0]!.source).toBe('learned');
    expect(persistedRules[0]!.when_clause.sender).toBe('news@digest.example.test');
    expect(persistedRules[0]!.when_clause.mail_category).toBe('promo');
    expect(persistedRules[0]!.when_clause.has_attachment).toBe(false);
    expect(persistedRules[0]!.then_clause.action).toBe('trash');

    const verify = await withTenant(appSql, tenantId, (tx) => verifyAuditChain(tx));
    expect(verify.ok).toBe(true);
  });

  it('R3-14 DB: mail.trash_batch rejects PHI/held records (422 protected_record_excluded), trashes eligible mail, excludes from Inbox/BulkCleanup, supports undo', async () => {
    const tenantId = await nextTenant('Wave3 Bulk Cleanup');
    const now = new Date('2027-02-01T10:00:00Z');
    const clock = { now: () => now };
    const box = new PretendMailbox(() => now);

    // Deliver 2 promo mails + 1 held patient mail
    box.deliver('INBOX', [
      'From: Deals <deals@shop.example.test>',
      'To: owner@example.test',
      'Subject: 50% Off Today',
      'Message-ID: <w3-bulk-1@shop.example.test>',
      '',
      'Shop promo 1',
    ].join('\r\n'));
    box.deliver('INBOX', [
      'From: Deals <deals@shop.example.test>',
      'To: owner@example.test',
      'Subject: 60% Off Tomorrow',
      'Message-ID: <w3-bulk-2@shop.example.test>',
      '',
      'Shop promo 2',
    ].join('\r\n'));
    box.deliver('INBOX', [
      'From: Patient <patient@clinic.example.test>',
      'To: owner@example.test',
      'Subject: Lab report follow-up',
      'Message-ID: <w3-bulk-phi@clinic.example.test>',
      '',
      'Sensitive medical note',
    ].join('\r\n'));

    await new MailImporter({
      sql: appSql,
      tenantId,
      client: box,
      gate: (m) => (m.from.includes('clinic') ? 'patient' : 'ordinary'),
    }).importUnread();

    const rows = await withTenant(appSql, tenantId, (tx) => tx<{ id: string; version_id: string; fields: Record<string, any> }[]>`
      SELECT r.id, v.id AS version_id, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.kind = 'mail'
       ORDER BY (v.fields->'gmail'->>'uid')::int`);
    expect(rows).toHaveLength(3);
    const [promo1, promo2, heldMail] = rows;

    // Annotate promo1 & promo2 with AI bin proposals
    await withTenant(appSql, tenantId, async (tx) => {
      for (const p of [promo1!, promo2!]) {
        await changeRecord(tx, tenantId, {
          recordId: p.id,
          baseVersionId: p.version_id,
          content: {
            fields: {
              ...p.fields,
              ai_suggestion: JSON.stringify({ action: 'bin', confidence: 0.96, rationale: 'Promotional newsletter' }),
            },
            body: 'Promo',
            attachments: [],
            trashed: false,
          },
          actor: { id: null, kind: 'system' },
          source: 'system',
          action: 'ai.suggest',
        });
      }
    });

    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const views = new ViewsService({ sql: appSql, tenantId, clock });
    const router = createApiRouter({ records: api, views: { service: views }, tenantId });

    // GET /views/bulk-cleanup returns the 2 promos grouped by sender, excluding held/PHI
    const bulkRes = await router.request('/views/bulk-cleanup');
    expect(bulkRes.status).toBe(200);
    const bulkData = (await bulkRes.json()) as BulkCleanupViewResponse;
    expect(bulkData.total_mails).toBe(2);
    expect(bulkData.max_batch_size).toBe(50);
    expect(bulkData.groups).toHaveLength(1);
    expect(bulkData.groups[0]!.sender).toBe('deals@shop.example.test');
    expect(bulkData.groups[0]!.count).toBe(2);
    expect(bulkData.groups[0]!.proposal_reason).toBe('Promotional newsletter');

    // Including held/PHI mail in mail.trash_batch MUST fail with 422 protected_record_excluded
    await expect(
      api.createActionProposal('mail.trash_batch', { mail_ids: [promo1!.id, heldMail!.id] }, 'Bulk clean', null, 'w3-bulk-phi-block'),
    ).rejects.toMatchObject({ status: 422, code: 'protected_record_excluded' });

    // Eligible batch trashes cleanly
    const trashProp = await api.createActionProposal(
      'mail.trash_batch',
      { mail_ids: [promo1!.id, promo2!.id] },
      'Bulk clean shop promos',
      null,
      'w3-bulk-ok',
    );
    await api.approveAction(trashProp.id, trashProp.action_hash, 'w3-bulk-ok-approve');

    // Major #8: Approved unsettled mail.trash_batch immediately hides trashed mail from Inbox, counts, and bulk-cleanup
    expect((await api.queryRecordsSlim({ kinds: ['mail'], inbox_only: true })).items.map((i) => i.id)).toEqual([heldMail!.id]);
    expect((await api.getBootstrapCounts()).inbox).toBe(1);
    expect((await views.getBulkCleanup()).total_mails).toBe(0);

    const cleanupRunner = new MailCleanupRunner({ sql: appSql, tenantId, writer: box, now: clock.now });
    expect(await cleanupRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });

    // Major #8: After runner commits, mail stays out of Inbox, counts, and bulk-cleanup
    expect((await api.queryRecordsSlim({ kinds: ['mail'], inbox_only: true })).items.map((i) => i.id)).toEqual([heldMail!.id]);
    expect((await api.getBootstrapCounts()).inbox).toBe(1);
    expect((await views.getBulkCleanup()).total_mails).toBe(0);

    // Undo restores them cleanly
    const undoProp = await proposeUndoBatchTrash(api, trashProp.id, 'w3-bulk-undo');
    await api.approveAction(undoProp.id, undoProp.action_hash, 'w3-bulk-undo-approve');
    expect(await cleanupRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    expect((await api.getBootstrapCounts()).inbox).toBe(3);
  });

  it('R3-15 DB: Snooze persistence, PHI note block, malformed snoozed_until resilience, read-time SQL resurfacing, /views/snoozed & X-GM-THRID auto-unsnooze', async () => {
    const tenantId = await nextTenant('Wave3 Snooze');
    let currentTime = new Date('2027-02-01T10:00:00Z');
    const clock = { now: () => currentTime };
    const box = new PretendMailbox(() => currentTime);

    // Deliver ordinary mail in thread 'th-9001' + held patient mail
    box.deliver('INBOX', [
      'From: Colleague <colleague@work.example.test>',
      'To: owner@example.test',
      'Subject: Project Plan Review',
      'Message-ID: <w3-snz-1@work.example.test>',
      '',
      'Please review this next week.',
    ].join('\r\n'), { threadId: 'th-9001' });

    box.deliver('INBOX', [
      'From: Clinic <nurse@clinic.example.test>',
      'To: owner@example.test',
      'Subject: Patient update',
      'Message-ID: <w3-snz-phi@clinic.example.test>',
      '',
      'Sensitive details.',
    ].join('\r\n'));

    await new MailImporter({
      sql: appSql,
      tenantId,
      client: box,
      gate: (m) => (m.from.includes('clinic') ? 'patient' : 'ordinary'),
    }).importUnread();

    const rows = await withTenant(appSql, tenantId, (tx) => tx<{ id: string; fields: Record<string, any> }[]>`
      SELECT r.id, v.fields FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.kind = 'mail' ORDER BY (v.fields->'gmail'->>'uid')::int`);
    const [normalMail, heldMail] = rows;
    expect(normalMail!.fields.thread_id).toBe('th-9001');

    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const views = new ViewsService({ sql: appSql, tenantId, clock });
    const router = createApiRouter({ records: api, views: { service: views }, tenantId });

    const postJson = (path: string, body: unknown = {}) =>
      router.request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    // 1. Past timestamp rejected with 422
    const pastRes = await postJson(`/mail/${normalMail!.id}/snooze`, { snoozed_until: '2027-02-01T09:00:00Z' });
    expect(pastRes.status).toBe(422);

    // 2. Plaintext snooze_note on held/PHI mail rejected with 422
    const phiNoteRes = await postJson(`/mail/${heldMail!.id}/snooze`, {
      snoozed_until: '2027-02-02T10:00:00Z',
      snooze_note: 'Follow up with patient',
    });
    expect(phiNoteRes.status).toBe(422);

    // 3. Snooze normalMail until 12:00Z
    const snzRes = await postJson(`/mail/${normalMail!.id}/snooze`, {
      snoozed_until: '2027-02-01T12:00:00Z',
      snooze_note: 'Check after lunch',
    });
    expect(snzRes.status).toBe(200);

    // Hidden from Inbox & bootstrap counts, visible in /views/snoozed
    const inboxWhileSnoozed = await api.queryRecordsSlim({ kinds: ['mail'], inbox_only: true });
    expect(inboxWhileSnoozed.items.some((i) => i.id === normalMail!.id)).toBe(false);
    const countsWhileSnoozed = await api.getBootstrapCounts();
    expect(countsWhileSnoozed.inbox).toBe(1); // only heldMail remains

    const snoozedListRes = await router.request('/views/snoozed');
    expect(snoozedListRes.status).toBe(200);
    const snoozedList = (await snoozedListRes.json()) as SnoozedViewResponse;
    expect(snoozedList.total_count).toBe(1);
    expect(snoozedList.items[0]!.id).toBe(normalMail!.id);
    expect(snoozedList.items[0]!.snooze_note).toBe('Check after lunch');

    // 4. Advance clock past snoozed_until -> instantaneous read-time SQL resurfacing (zero sweeper!)
    currentTime = new Date('2027-02-01T12:05:00Z');
    const inboxAfterExpiry = await api.queryRecordsSlim({ kinds: ['mail'], inbox_only: true });
    expect(inboxAfterExpiry.items.some((i) => i.id === normalMail!.id)).toBe(true);
    const countsAfterExpiry = await api.getBootstrapCounts();
    expect(countsAfterExpiry.inbox).toBe(2);

    const snoozedAfterExpiry = (await (await router.request('/views/snoozed')).json()) as SnoozedViewResponse;
    expect(snoozedAfterExpiry.total_count).toBe(0);

    // 5. Critical #3: Malformed snoozed_until ('2026-99-99Tbad') MUST NOT trigger Postgres 22007 on any of the 4 queries
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Malformed Snooze Mail',
            sender: 'weird@example.test',
            inbox_state: 'snoozed',
            snoozed_until: '2026-99-99Tbad',
          },
          body: 'Test malformed timestamp',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      });
    });
    expect((await api.queryRecordsSlim({ kinds: ['mail'], inbox_only: true })).items.length).toBeGreaterThanOrEqual(2);
    expect((await api.getBootstrapCounts()).inbox).toBeGreaterThanOrEqual(2);
    expect((await views.getSnoozed()).total_count).toBe(0);
    expect((await views.getBulkCleanup()).total_mails).toBe(0);

    // 6. Re-snooze normalMail until 18:00Z, then import an incoming reply in the SAME thread 'th-9001' -> auto-unsnooze!
    const reSnz = await postJson(`/mail/${normalMail!.id}/snooze`, { snoozed_until: '2027-02-01T18:00:00Z' });
    expect(reSnz.status).toBe(200);

    box.deliver('INBOX', [
      'From: Colleague <colleague@work.example.test>',
      'To: owner@example.test',
      'Subject: Re: Project Plan Review',
      'Message-ID: <w3-snz-2@work.example.test>',
      '',
      'Urgent update before 18:00!',
    ].join('\r\n'), { threadId: 'th-9001' });

    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();

    const updatedRec = await api.getRecord(normalMail!.id);
    expect(updatedRec.current.fields.inbox_state).toBe('triage');
    expect(updatedRec.current.fields.snoozed_until).toBeUndefined();

    // 7. Manual POST /mail/:id/unsnooze works cleanly too
    await api.snoozeMail(normalMail!.id, { snoozed_until: '2027-02-01T20:00:00Z' });
    const unsnzRes = await postJson(`/mail/${normalMail!.id}/unsnooze`);
    expect(unsnzRes.status).toBe(200);
    const afterManual = await api.getRecord(normalMail!.id);
    expect(afterManual.current.fields.inbox_state).toBe('triage');
  });
});
