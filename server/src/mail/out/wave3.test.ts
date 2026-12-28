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
import { buildRuleMailInput, ruleMatchesMail } from '../../rules/matcher.js';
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
  postPinnedHttpsOneClick,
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

    // Allows legitimate public HTTPS URL and returns pinned IP + family (Finding #1)
    const ok = await assertPublicHttpsUrl('https://lists.example.test/unsub?token=abc', { dnsLookup: publicDns });
    expect(ok.url.hostname).toBe('lists.example.test');
    expect(ok.pinnedIp).toBe('93.184.216.34');
    expect(ok.family).toBe(4);
  });

  it('Finding #1: default Tier 1 HTTP sender uses DNS-pinned https.request with SNI, Host header, and rejects 3xx without redirecting', async () => {
    const captured: Array<{ options: Record<string, unknown>; pinned: [string, number] }> = [];
    const makeFakeHttpsRequest = (statusCode: number) =>
      ((options: Record<string, unknown>, cb: (res: { statusCode: number; resume: () => void }) => void) => {
        const lookupFn = options.lookup as (
          h: string,
          o: unknown,
          done: (err: Error | null, addr: string, fam: number) => void,
        ) => void;
        let pinned: [string, number] = ['', 0];
        lookupFn('unsub.mailer.example.test', {}, (_err, addr, fam) => {
          pinned = [addr, fam];
        });
        captured.push({ options, pinned });
        return {
          on: () => {},
          end: () => {
            cb({ statusCode, resume: () => {} });
          },
          destroy: () => {},
        };
      }) as unknown as typeof import('node:https').request;

    const okRes = await executeUnsubscribe({
      mail: {
        recordId: 'r-pin-1',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'pass',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oneclick',
        listUnsubscribeOneClick: true,
      },
      targetDomain: 'unsub.mailer.example.test',
      dnsLookup: publicDns,
      httpsRequestImpl: makeFakeHttpsRequest(200),
    });
    expect(okRes.tier).toBe('tier1_rfc8058_one_click');
    expect(okRes.http_status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.options.servername).toBe('unsub.mailer.example.test');
    expect((captured[0]!.options.headers as Record<string, unknown>).Host).toBe('unsub.mailer.example.test');
    expect(captured[0]!.pinned).toEqual(['93.184.216.34', 4]);

    // 3xx redirect must NOT be followed and falls back safely to Tier 3
    const redirRes = await executeUnsubscribe({
      mail: {
        recordId: 'r-pin-2',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'pass',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oneclick',
        listUnsubscribeOneClick: true,
      },
      targetDomain: 'unsub.mailer.example.test',
      dnsLookup: publicDns,
      httpsRequestImpl: makeFakeHttpsRequest(302),
    });
    expect(redirRes.tier).toBe('tier3_local_mute_bin');
    expect(redirRes.fallback_reason).toBe('tier1_http_302');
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

  it('Major #5 & Finding #3: parseMail strips RFC 5322 comments, quoted reason strings, and ignores forged second header', async () => {
    const commentedSpoof = Buffer.from([
      'From: Spoofer <spoof@evil.example.test>',
      'To: owner@example.test',
      'Subject: Forged',
      'Message-ID: <spoof-1@evil.example.test>',
      'Authentication-Results: mx.google.com; arc=pass (i=1 dkim=pass (nested dkim=pass)); dkim=fail reason="dkim=pass spoofed"; dmarc=fail reason="dmarc=pass"; spf=fail',
      'Authentication-Results: attacker.example.test; dkim=pass; spf=pass; dmarc=pass',
      '',
      'Body.',
    ].join('\r\n'));

    const parsed = await parseMail(commentedSpoof);
    expect(parsed.authDkim).toBe('fail');
    expect(parsed.authDmarc).toBe('fail');
    expect(parsed.authSpf).toBe('fail');
  });

  it('Finding #6: learned attachment_exts refuses destructive match on unlearned extension (e.g. .png vs .ics)', () => {
    const learnedPngRule = {
      enabled: true,
      when: { sender: 'promo@shop.example.test' },
      then: { add_tags: [], action: 'trash' },
      learned_fingerprint: {
        sender_email: 'promo@shop.example.test',
        mail_category: 'promo' as const,
        has_attachment: true,
        attachment_exts: ['png'],
      },
    };
    expect(matchesCompositeRule(learnedPngRule, {
      sender: 'promo@shop.example.test',
      subject: 'Summer Sale Banner',
      list_unsubscribe: true,
      attachments: [{ name: 'banner.png' }],
    })).toBe(true);
    const icsRes = explainCompositeRuleMatch(learnedPngRule, {
      sender: 'promo@shop.example.test',
      subject: 'Summer Sale Event Invite',
      list_unsubscribe: true,
      attachments: [{ name: 'invite.ics' }],
    });
    expect(icsRes.matched).toBe(false);
    expect(icsRes.breakout).toBe(true);
  });

  it('parseSanitizedMailto strips ALL query params (cc/bcc/body/subject)', () => {
    const parsed = parseSanitizedMailto('mailto:unsub@mailer.example.test?cc=leak@evil.test&bcc=a@b.test&subject=Custom&body=Secret');
    expect(parsed).toEqual({ address: 'unsub@mailer.example.test', domain: 'mailer.example.test' });
    expect(parseSanitizedMailto('mailto:a@x.test,b@x.test')).toBeNull();
  });

  it('executes Tier 1 RFC 8058 POST, Tier 2 sanitized mailto SMTP (with deterministic messageId), and Tier 3 mute-before-trash fallback', async () => {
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

    // Tier 2: DKIM pass + no one-click, mailto matches sender domain, strips query params, passes deterministic messageId (Finding #7)
    const sentMsgs: Array<{ messageId?: string; from: string; to: string[]; subject: string; text: string }> = [];
    const fakeSender = {
      isSendAsVerified: async () => true,
      send: async (msg: { messageId?: string; from: string; to: string[]; subject: string; text: string }) => {
        sentMsgs.push(msg);
        return { messageId: msg.messageId ?? '<unsub-1@nambox.local>' };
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
      actionId: 'act-det-42',
      targetDomain: 'mailer.example.test',
      fromAddress: 'owner@example.test',
      sender: fakeSender,
      fetchImpl: fetchMock as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res2.tier).toBe('tier2_mailto_smtp');
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0]).toEqual({
      messageId: '<unsub-act-det-42@nambox.local>',
      from: 'owner@example.test',
      to: ['unsub@mailer.example.test'],
      subject: 'Unsubscribe',
      text: '',
    });

    // Tier 3: DKIM fail -> NEVER calls fetch or SMTP, persists composite mute rule BEFORE Gmail trash even if trash fails (Finding #7)
    const fetchNever = vi.fn(async () => new Response('should not run', { status: 200 }));
    const muteSaved = vi.fn();
    const res3 = await executeUnsubscribe({
      mail: {
        recordId: 'r3',
        sender: 'news@mailer.example.test',
        subject: 'Weekly Promo',
        authDkim: 'fail',
        listUnsubscribeUrl: 'https://unsub.mailer.example.test/oc',
        listUnsubscribeOneClick: true,
        gmailId: 'gid-t3',
      },
      targetDomain: 'unsub.mailer.example.test',
      writer: { apply: vi.fn(async () => { throw new Error('gmail down'); }) },
      onCreateCompositeMuteRule: muteSaved,
      fetchImpl: fetchNever as unknown as typeof fetch,
      dnsLookup: publicDns,
    });
    expect(res3.tier).toBe('tier3_local_mute_bin');
    expect(res3.fallback_reason).toBe('dkim_not_pass');
    expect(res3.binned_in_gmail).toBe(false);
    expect(muteSaved).toHaveBeenCalledTimes(1);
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

  it('Findings #2, #4, #5, #8, #9 DB: preserves encrypted PHI on snooze/unsnooze, guards archived unsnooze, backfills re-import metadata, honors Keep rescue & true snoozed total_count, and clears stale snooze on untrash_batch', async () => {
    const tenantId = await nextTenant('Wave3 Review Fixes');
    const now = new Date('2027-02-01T10:00:00Z');
    const clock = { now: () => now };
    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const views = new ViewsService({ sql: appSql, tenantId, clock });

    // Finding #5: buildRuleMailInput carries attachments/list_id/body_text/recipient_profile and triggers PDF breakout
    const ruleInput = buildRuleMailInput(
      {
        id: '0190f300-0000-7000-8000-000000009999',
        current: {
          fields: {
            sender: 'alerts@coastalbank.example.test',
            title: 'Monthly Promo Notice',
            to: ['owner@example.test'],
            list_id: 'promos.coastalbank.example.test',
            attachments: [{ name: 'statement.pdf', type: 'application/pdf' }],
          },
          body: 'Attached is your statement.',
        },
      },
      { recipientProfile: 'personal' },
    );
    expect(ruleInput.list_id).toBe('promos.coastalbank.example.test');
    expect(ruleInput.recipient_profile).toBe('personal');
    expect(ruleInput.has_attachment).toBe(true);
    expect(ruleMatchesMail(
      {
        enabled: true,
        when: { sender: 'alerts@coastalbank.example.test', mail_category: 'promo', has_attachment: false },
        then: { add_tags: [], action: 'trash' },
      },
      ruleInput,
    )).toBe(false);

    // Finding #2: Snooze & unsnooze preserve encrypted PHI columns (`fields_enc`, `body_enc`, `sensitivity = 'phi'`)
    const encCreated = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: { title: 'Classified Patient Mail', sensitivity: 'phi' },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );
    await withTenant(appSql, tenantId, (tx) =>
      changeRecord(tx, tenantId, {
        recordId: encCreated.recordId,
        baseVersionId: encCreated.versionId,
        content: {
          fields: { title: 'Classified Patient Mail', sensitivity: 'phi' },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'owner_edit',
        action: 'record.classify_phi',
        encrypted: {
          fieldsEnc: { v: 1, ct: 'ciphertext-blob' },
          bodyEnc: Buffer.from('encrypted-body-bytes'),
          sensitivity: 'phi',
        },
      }),
    );
    const encMail = encCreated.recordId;

    await api.snoozeMail(encMail, { snoozed_until: '2027-02-01T15:00:00Z' });
    const [afterSnoozeEnc] = await withTenant(appSql, tenantId, (tx) => tx<{
      sensitivity: string; fields_enc: unknown; body_enc: Buffer | null; fields: Record<string, unknown>;
    }[]>`
      SELECT v.sensitivity, v.fields_enc, v.body_enc, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${encMail}::uuid`);
    expect(afterSnoozeEnc!.sensitivity).toBe('phi');
    expect(afterSnoozeEnc!.fields_enc).toEqual({ v: 1, ct: 'ciphertext-blob' });
    expect(afterSnoozeEnc!.body_enc?.toString('utf8')).toBe('encrypted-body-bytes');
    expect(afterSnoozeEnc!.fields.inbox_state).toBe('snoozed');

    await api.unsnoozeMail(encMail);
    const [afterUnsnoozeEnc] = await withTenant(appSql, tenantId, (tx) => tx<{
      sensitivity: string; fields_enc: unknown; body_enc: Buffer | null; fields: Record<string, unknown>;
    }[]>`
      SELECT v.sensitivity, v.fields_enc, v.body_enc, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${encMail}::uuid`);
    expect(afterUnsnoozeEnc!.sensitivity).toBe('phi');
    expect(afterUnsnoozeEnc!.fields_enc).toEqual({ v: 1, ct: 'ciphertext-blob' });
    expect(afterUnsnoozeEnc!.body_enc?.toString('utf8')).toBe('encrypted-body-bytes');
    expect(afterUnsnoozeEnc!.fields.inbox_state).toBe('triage');

    // Finding #2: unsnoozeMail NEVER restores an already-archived mail back to 'triage'
    const archivedId = await withTenant(appSql, tenantId, async (tx) => {
      const c = await createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: { title: 'Already Archived', sender: 'a@example.test', inbox_state: 'archived' },
          body: 'Old mail',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      });
      return c.recordId;
    });
    const afterArchUnsnooze = await api.unsnoozeMail(archivedId);
    expect(afterArchUnsnooze.current.fields.inbox_state).toBe('archived');

    // Finding #8: getSnoozed returns true total_count before LIMIT and excludes gmail_state.location='trash'
    await withTenant(appSql, tenantId, async (tx) => {
      for (const [idx, loc] of [['1', 'in_folder'], ['2', 'in_folder'], ['3', 'trash']] as const) {
        await createRecord(tx, tenantId, {
          kind: 'mail',
          content: {
            fields: {
              title: `Snoozed ${idx}`,
              sender: `s${idx}@example.test`,
              inbox_state: 'snoozed',
              snoozed_until: `2027-02-0${idx}T12:00:00.000Z`,
              gmail_state: { read: false, starred: false, location: loc },
            },
            body: 'Snoozed body',
            attachments: [],
            trashed: false,
          },
          actor: { id: null, kind: 'system' },
          source: 'import',
          action: 'mail.import',
        });
      }
    });
    const snoozedLimited = await views.getSnoozed({ limit: 1 });
    expect(snoozedLimited.items).toHaveLength(1);
    expect(snoozedLimited.total_count).toBe(2); // 2 non-trashed snoozed mails (excludes 'trash')

    // Finding #8: getBulkCleanup honors owner's Keep disposition BEFORE ai_suggestion
    await withTenant(appSql, tenantId, async (tx) => {
      await createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Rescued by Owner Keep',
            sender: 'promo@rescued.example.test',
            disposition: 'keep',
            ai_suggestion: JSON.stringify({ action: 'bin', confidence: 0.99, rationale: 'Old AI bin' }),
          },
          body: 'Keep me',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      });
    });
    const bulkAfterKeep = await views.getBulkCleanup();
    expect(bulkAfterKeep.groups.some((g) => g.sender === 'promo@rescued.example.test')).toBe(false);

    // Finding #4: Re-importing an existing ordinary Gmail message backfills missing Wave 3 metadata + thread_id
    const box = new PretendMailbox(() => now);
    const rawMsg = [
      'From: Alerts <alerts@backfill.example.test>',
      'To: owner@example.test',
      'Subject: Backfill Test',
      'Message-ID: <w3-backfill-1@backfill.example.test>',
      'Authentication-Results: mx.google.com; dkim=pass; spf=pass; dmarc=pass',
      'List-Unsubscribe: <https://unsub.backfill.example.test/oc>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
      'List-Id: <alerts.backfill.example.test>',
      '',
      'Backfill body.',
    ].join('\r\n');
    box.deliver('INBOX', rawMsg, { threadId: 'th-backfill-1' });
    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();
    // Simulate a legacy record missing Wave 3 fields by clearing them on the current version
    const [bfRow] = await withTenant(appSql, tenantId, (tx) => tx<{ id: string; version_id: string; fields: Record<string, any> }[]>`
      SELECT r.id, v.id AS version_id, v.fields FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE v.fields->>'sender' = 'alerts@backfill.example.test' LIMIT 1`);
    await withTenant(appSql, tenantId, async (tx) => {
      const stripped = { ...bfRow!.fields };
      delete stripped.thread_id;
      delete stripped.auth_dkim;
      delete stripped.list_id;
      delete stripped.list_unsubscribe_url;
      stripped.gmail = { ...(stripped.gmail as Record<string, unknown>) };
      delete (stripped.gmail as Record<string, unknown>).thread_id;
      await changeRecord(tx, tenantId, {
        recordId: bfRow!.id,
        baseVersionId: bfRow!.version_id,
        content: { fields: stripped, body: 'Backfill body.', attachments: [], trashed: false },
        actor: { id: null, kind: 'system' },
        source: 'system',
        action: 'test.strip',
      });
    });
    // Re-import the same message -> backfills all Wave 3 metadata
    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();
    const backfilled = await api.getRecord(bfRow!.id);
    expect(backfilled.current.fields.thread_id).toBe('th-backfill-1');
    expect(backfilled.current.fields.auth_dkim).toBe('pass');
    expect(backfilled.current.fields.list_id).toBe('alerts.backfill.example.test');
    expect(backfilled.current.fields.list_unsubscribe_url).toBe('https://unsub.backfill.example.test/oc');

    // Finding #9: mail.untrash_batch clears stale snoozed_until & snooze_note when restoring to triage
    await api.snoozeMail(bfRow!.id, { snoozed_until: '2027-02-05T12:00:00Z', snooze_note: 'Stale note' });
    const tProp = await api.createActionProposal('mail.trash_batch', { mail_ids: [bfRow!.id] }, 'Trash', null, 'w3-f9-trash');
    await api.approveAction(tProp.id, tProp.action_hash, 'w3-f9-trash-ok');
    const cRunner = new MailCleanupRunner({ sql: appSql, tenantId, writer: box, now: clock.now });
    expect(await cRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    const uProp = await proposeUndoBatchTrash(api, tProp.id, 'w3-f9-undo');
    await api.approveAction(uProp.id, uProp.action_hash, 'w3-f9-undo-ok');
    expect(await cRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    const restored = await api.getRecord(bfRow!.id);
    expect(restored.current.fields.inbox_state).toBe('triage');
    expect(restored.current.fields.snoozed_until).toBeUndefined();
    expect(restored.current.fields.snooze_note).toBeUndefined();
  });

  it('postPinnedHttpsOneClick supports both Node 22 { all: true } and scalar lookup signatures (Adversarial Major #1)', async () => {
    let capturedOpts: Record<string, unknown> | undefined;
    const fakeReq = {
      on: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    const fakeRequestImpl = vi.fn((options: Record<string, unknown>, cb: (res: { statusCode: number; resume: () => void }) => void) => {
      capturedOpts = options;
      queueMicrotask(() => cb({ statusCode: 202, resume: () => {} }));
      return fakeReq;
    });

    const result = await postPinnedHttpsOneClick(
      {
        url: new URL('https://unsub.example.test/one-click'),
        pinnedIp: '93.184.216.34',
        family: 4,
      },
      { requestImpl: fakeRequestImpl as unknown as Parameters<typeof postPinnedHttpsOneClick>[1] extends { requestImpl?: infer R } ? R : never },
    );

    expect(result.status).toBe(202);
    expect(capturedOpts?.servername).toBe('unsub.example.test');
    const lookupFn = capturedOpts?.lookup as (
      hostname: string,
      options: { all?: boolean } | number,
      cb: (...args: unknown[]) => void,
    ) => void;
    expect(typeof lookupFn).toBe('function');

    // Node 22 autoSelectFamily: { all: true }
    const allCb = vi.fn();
    lookupFn('unsub.example.test', { all: true }, allCb);
    expect(allCb).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);

    // Legacy scalar lookup: { all: false }
    const scalarCb = vi.fn();
    lookupFn('unsub.example.test', { all: false }, scalarCb);
    expect(scalarCb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('postPinnedHttpsOneClick enforces an absolute wall-clock deadline (CodeRabbit Re-Review #2)', async () => {
    const fakeReq = {
      on: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    };
    // Never invokes response callback -> simulates a slow-drip / hung peer.
    const hangingRequestImpl = vi.fn(() => fakeReq);

    await expect(
      postPinnedHttpsOneClick(
        {
          url: new URL('https://slow.example.test/one-click'),
          pinnedIp: '93.184.216.34',
          family: 4,
        },
        {
          timeoutMs: 25,
          requestImpl: hangingRequestImpl as unknown as Parameters<typeof postPinnedHttpsOneClick>[1] extends { requestImpl?: infer R } ? R : never,
        },
      ),
    ).rejects.toThrow(/timed out/i);
    expect(fakeReq.destroy).toHaveBeenCalledTimes(1);
  });

  it('CodeRabbit Re-Review #1, #3, #4a, #5: unsubscribe preserves ciphertext & recipient_profile, unsnooze preserves archived with stale snooze, and batch undo restores prior_inbox_state', async () => {
    const tenantId = '0191a000-0000-7000-8000-000000000097';
    await createTenant(db.as('nambox_migrate'), tenantId, 'Wave3 ReReview Tenant');
    const now = new Date('2027-01-15T10:00:00.000Z');
    const clock = { now: () => now };
    const api = new ServerApi({ sql: appSql, tenantId, clock });
    const box = new PretendMailbox(() => now);

    // #1 + #3: Classified mail with recipient_profile='clinic' -> mail.unsubscribe preserves ciphertext and scopes mute rule
    const encCreated = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Weekly Promo Digest',
            sender: 'promo@clinicnews.example.test',
            recipient_profile: 'clinic',
            list_id: 'digest.clinicnews.example.test',
            gmail: { message_key: 'm-enc-unsub', gmail_id: 'gid-enc-unsub', folder_kind: 'inbox' },
            gmail_state: { read: false, starred: false, location: 'in_folder' },
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );
    await withTenant(appSql, tenantId, (tx) =>
      changeRecord(tx, tenantId, {
        recordId: encCreated.recordId,
        baseVersionId: encCreated.versionId,
        content: {
          fields: {
            title: 'Weekly Promo Digest',
            sender: 'promo@clinicnews.example.test',
            recipient_profile: 'clinic',
            list_id: 'digest.clinicnews.example.test',
            gmail: { message_key: 'm-enc-unsub', gmail_id: 'gid-enc-unsub', folder_kind: 'inbox' },
            gmail_state: { read: false, starred: false, location: 'in_folder' },
          },
          body: '',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'owner_edit',
        action: 'record.classify_phi',
        encrypted: {
          fieldsEnc: { v: 1, ct: 'unsub-ciphertext' },
          bodyEnc: Buffer.from('unsub-encrypted-body'),
          sensitivity: 'phi',
        },
      }),
    );
    const unsubProp = await api.createActionProposal(
      'mail.unsubscribe',
      {
        mail_id: encCreated.recordId,
        target_domain: 'clinicnews.example.test',
        create_mute_rule: true,
      },
      'Unsubscribe promo',
      encCreated.recordId,
      'w3-rr-unsub-1',
    );
    await api.approveAction(unsubProp.id, unsubProp.action_hash, 'w3-rr-unsub-1-ok');
    const runner = new MailActionRunner({
      sql: appSql,
      tenantId,
      writer: box,
      now: clock.now,
    });
    const runRes = await runner.runApproved();
    expect(runRes.committed).toBe(1);

    // #1: Verify fields_enc, body_enc, sensitivity preserved after unsubscribe settlement
    const [afterUnsub] = await withTenant(appSql, tenantId, (tx) => tx<{
      sensitivity: string; fields_enc: unknown; body_enc: Buffer | null; fields: Record<string, unknown>;
    }[]>`
      SELECT v.sensitivity, v.fields_enc, v.body_enc, v.fields
        FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE r.id = ${encCreated.recordId}::uuid`);
    expect(afterUnsub!.sensitivity).toBe('phi');
    expect(afterUnsub!.fields_enc).toEqual({ v: 1, ct: 'unsub-ciphertext' });
    expect(afterUnsub!.body_enc?.toString('utf8')).toBe('unsub-encrypted-body');
    expect(afterUnsub!.fields.inbox_state).toBe('archived');

    // #3: Verify persisted composite mute rule carries recipient_profile='clinic' and scopes matching
    const [ruleRow] = await withTenant(appSql, tenantId, (tx) => tx<{ when_clause: Record<string, unknown> }[]>`
      SELECT when_clause FROM rules WHERE source = 'learned' LIMIT 1`);
    expect(ruleRow?.when_clause.recipient_profile).toBe('clinic');
    expect(
      matchesCompositeRule(
        {
          action: 'trash',
          when: ruleRow!.when_clause as Record<string, unknown>,
        },
        {
          sender: 'promo@clinicnews.example.test',
          subject: 'Weekly Promo Digest',
          list_id: 'digest.clinicnews.example.test',
          recipient_profile: 'clinic',
        },
      ),
    ).toBe(true);
    expect(
      matchesCompositeRule(
        {
          action: 'trash',
          when: ruleRow!.when_clause as Record<string, unknown>,
        },
        {
          sender: 'promo@clinicnews.example.test',
          subject: 'Weekly Promo Digest',
          list_id: 'digest.clinicnews.example.test',
          recipient_profile: 'personal',
        },
      ),
    ).toBe(false);

    // #4a: unsnoozeMail on an archived mail with stale snoozed_until clears snoozed_until while preserving inbox_state='archived'
    const archWithStale = await withTenant(appSql, tenantId, (tx) =>
      createRecord(tx, tenantId, {
        kind: 'mail',
        content: {
          fields: {
            title: 'Archived With Stale Snooze',
            sender: 'stale@example.test',
            inbox_state: 'archived',
            snoozed_until: '2027-02-01T10:00:00.000Z',
            snooze_note: 'Old note',
          },
          body: 'Archived body',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'import',
        action: 'mail.import',
      }),
    );
    const unsnoozedArch = await api.unsnoozeMail(archWithStale.recordId);
    expect(unsnoozedArch.current.fields.inbox_state).toBe('archived');
    expect(unsnoozedArch.current.fields.snoozed_until).toBeUndefined();
    expect(unsnoozedArch.current.fields.snooze_note).toBeUndefined();
    const persistedArch = await api.getRecord(archWithStale.recordId);
    expect(persistedArch.current.fields.inbox_state).toBe('archived');
    expect(persistedArch.current.fields.snoozed_until).toBeUndefined();

    // #5: mail.trash_batch + mail.untrash_batch restores prior inbox_state='archived'
    const rawArchMsg = [
      'From: Archive Sender <arch@example.test>',
      'To: owner@example.test',
      'Subject: Archived Batch Mail',
      'Message-ID: <w3-rr-arch-1@example.test>',
      '',
      'Body.',
    ].join('\r\n');
    box.deliver('INBOX', rawArchMsg);
    await new MailImporter({ sql: appSql, tenantId, client: box, gate: () => 'ordinary' }).importUnread();
    const [archBatchRow] = await withTenant(appSql, tenantId, (tx) => tx<{ id: string; version_id: string; fields: Record<string, any> }[]>`
      SELECT r.id, v.id AS version_id, v.fields FROM records r JOIN record_versions v ON v.id = r.current_version_id
       WHERE v.fields->>'sender' = 'arch@example.test' LIMIT 1`);
    await withTenant(appSql, tenantId, (tx) =>
      changeRecord(tx, tenantId, {
        recordId: archBatchRow!.id,
        baseVersionId: archBatchRow!.version_id,
        content: {
          fields: { ...archBatchRow!.fields, inbox_state: 'archived' },
          body: 'Body.',
          attachments: [],
          trashed: false,
        },
        actor: { id: null, kind: 'system' },
        source: 'owner_edit',
        action: 'test.archive',
      }),
    );
    const trashBatchProp = await api.createActionProposal('mail.trash_batch', { mail_ids: [archBatchRow!.id] }, 'Batch trash', null, 'w3-rr-tb-1');
    await api.approveAction(trashBatchProp.id, trashBatchProp.action_hash, 'w3-rr-tb-1-ok');
    const cRunner = new MailCleanupRunner({ sql: appSql, tenantId, writer: box, now: clock.now });
    expect(await cRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    const undoBatchProp = await proposeUndoBatchTrash(api, trashBatchProp.id, 'w3-rr-ub-1');
    await api.approveAction(undoBatchProp.id, undoBatchProp.action_hash, 'w3-rr-ub-1-ok');
    expect(await cRunner.runApproved()).toEqual({ committed: 1, failed: 0, heldByKillSwitch: 0 });
    const restoredArch = await api.getRecord(archBatchRow!.id);
    expect(restoredArch.current.fields.inbox_state).toBe('archived');
  });
});
