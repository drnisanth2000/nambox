import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { FetchedMail, MailClient, ObservedMail, ReadOnlyFolder } from '../mail/in/client.js';
import {
  checkHistoryDedup,
  computeTfIdfCosineScores,
  DEDUP_CHOICES,
  extractPeriodKey,
  type DedupHistoryCandidate,
} from './historyDedup.js';
import {
  detectTransactionalAnchors,
  evaluateMixedSenderGuard,
  isTrustedSender,
  parseSenderHeader,
  TAU_DELETE_FROM_TRUSTED,
} from './mixedSender.js';
import {
  domainsAligned,
  evaluateSpamCandidate,
  parseAuthenticationResults,
  scanSpamFolderReadOnly,
  SPAM_FOLDER_PATH,
  SpamRescueScanCache,
  stripRemoteImagesAndPixels,
} from './spamRescue.js';

const PDF_HASH_A = 'a'.repeat(64);
const PDF_HASH_B = 'b'.repeat(64);

describe('V2-17: 3-Layer 90-Day History Dedup & Repeat-Reminder Guard', () => {
  it('L1: matches exact PDF SHA-256 within 90 days and returns all 3 owner choices', async () => {
    const history: DedupHistoryCandidate[] = [
      {
        record_id: 'rec-stmt-nov',
        subject: 'CoastalBank Statement November 2026',
        sender: 'statements@coastalbank.example.test',
        occurred_at: '2026-11-05T08:00:00Z',
        attachment_hashes: [PDF_HASH_A],
      },
    ];

    const res = await checkHistoryDedup(
      {
        record_id: 'rec-stmt-nov-dup',
        subject: 'Fwd: CoastalBank Statement November 2026',
        sender: 'statements@coastalbank.example.test',
        occurred_at: '2026-11-08T09:00:00Z',
        attachment_hashes: [PDF_HASH_A],
      },
      history,
    );

    expect(res.is_duplicate).toBe(true);
    expect(res.layer).toBe('l1_exact');
    expect(res.match_kind).toBe('exact_pdf_sha256');
    expect(res.matched_record_id).toBe('rec-stmt-nov');
    expect(res.choices.map((c) => c.id)).toEqual([
      'delete_only',
      'update_and_delete',
      'not_duplicate',
    ]);
    expect(res.choices).toEqual(DEDUP_CHOICES);
  });

  it('NEVER falsely dedupes consecutive monthly statements (2026-11 vs 2026-12) across L1, L2, or L3', async () => {
    const tieBreaker = vi.fn().mockResolvedValue({
      is_duplicate: true,
      confidence: 0.99,
      reason: 'should never be called on period conflict',
    });

    const history: DedupHistoryCandidate[] = [
      {
        record_id: 'rec-coastal-2026-11',
        subject: 'CoastalBank Monthly Statement 2026-11 for Account XX4471',
        body_text: 'Your monthly statement for November 2026 is ready. Account XX4471 total due ₹14,200.',
        sender: 'statements@coastalbank.example.test',
        thread_id: 'thread-coastal-monthly',
        occurred_at: '2026-11-03T06:00:00Z',
        attachment_hashes: [PDF_HASH_A],
      },
    ];

    const res = await checkHistoryDedup(
      {
        record_id: 'rec-coastal-2026-12',
        subject: 'CoastalBank Monthly Statement 2026-12 for Account XX4471',
        body_text: 'Your monthly statement for December 2026 is ready. Account XX4471 total due ₹14,200.',
        sender: 'statements@coastalbank.example.test',
        thread_id: 'thread-coastal-monthly',
        occurred_at: '2026-12-03T06:00:00Z',
        attachment_hashes: [PDF_HASH_B],
      },
      history,
      { decisionModelTieBreaker: tieBreaker },
    );

    expect(res.is_duplicate).toBe(false);
    expect(res.period_conflict).toBe(true);
    expect(res.incoming_period).toBe('2026-12');
    expect(res.matched_period).toBe('2026-11');
    expect(res.l3_invoked).toBe(false);
    expect(tieBreaker).not.toHaveBeenCalled();
  });

  it('Major #6 / Qodo #12 / CR #17 & #18 regressions: handles generation dates, due days, conflicting invoices, and separate card transactions', async () => {
    expect(extractPeriodKey('Statement for November 2026 generated 2026-12-01')).toBe('2026-11');
    expect(extractPeriodKey('Statement for December 2026 generated 2026-12-31')).toBe('2026-12');
    expect(extractPeriodKey('Statement 11/2026\nGenerated on 01 December 2026 for Account XX4471')).toBe('2026-11');
    expect(extractPeriodKey('Statement 12/2026\nGenerated on 31 December 2026 for Account XX4471')).toBe('2026-12');
    expect(extractPeriodKey('Reminder: payment due Dec 05')).toBeNull();
    expect(extractPeriodKey('Reminder: Nov 15 due date')).toBeNull();
    expect(extractPeriodKey("CoastalBank E-Statement Nov'26")).toBe('2026-11');
    expect(extractPeriodKey("CoastalBank E-Statement Dec'26")).toBe('2026-12');
    expect(extractPeriodKey('Generated on 2026-12-01 with no billing month')).toBeNull();

    // CR #18: Conflicting invoice IDs sharing the same account anchor are NEVER duplicates
    const diffInvoices = await checkHistoryDedup(
      {
        record_id: 'rec-inv-2',
        subject: 'Invoice INV-1002 for December 2026 Account XX4471',
        body_text: 'Total due ₹4,200.',
        sender: 'billing@vendorone.example.test',
        occurred_at: '2026-12-12T08:00:00Z',
      },
      [
        {
          record_id: 'rec-inv-1',
          subject: 'Invoice INV-1001 for December 2026 Account XX4471',
          body_text: 'Total due ₹4,200.',
          sender: 'billing@vendorone.example.test',
          occurred_at: '2026-12-05T08:00:00Z',
        },
      ],
    );
    expect(diffInvoices.is_duplicate).toBe(false);

    // Qodo #13: Separate card alerts sharing only acct:4471 are NEVER exact L1c duplicates
    const sepDebit = await checkHistoryDedup(
      {
        record_id: 'rec-debit-2',
        subject: 'Debit Alert for Card ending 4471',
        body_text: 'Spent ₹850 at Coffee House on 12 Dec.',
        sender: 'alerts@coastalbank.example.test',
        occurred_at: '2026-12-12T10:00:00Z',
      },
      [
        {
          record_id: 'rec-debit-1',
          subject: 'Debit Alert for Card ending 4471',
          body_text: 'Spent ₹2,400 at Book Store on 02 Dec.',
          sender: 'alerts@coastalbank.example.test',
          occurred_at: '2026-12-02T10:00:00Z',
        },
      ],
    );
    expect(sepDebit.layer).not.toBe('l1_exact');

    // CR #22, CR #23, Qodo #07, CR #24: comments, colon/asterisk anchors, unrounded confidence
    const withComment = parseSenderHeader('alerts@coastalbank.example.test (Alerts)');
    expect(withComment.malformed).toBe(false);
    expect(withComment.email).toBe('alerts@coastalbank.example.test');
    expect(isTrustedSender('alerts@coastalbank.example.test (Alerts)')).toBe(true);

    expect(detectTransactionalAnchors({ subject: 'Account Number: 1234' }).some((a) => a.kind === 'account_last4')).toBe(true);
    expect(detectTransactionalAnchors({ subject: 'Exclusive offer for ****4471' }).some((a) => a.kind === 'account_last4')).toBe(true);

    const borderlineConf = evaluateMixedSenderGuard({
      sender: 'offers@coastalbank.example.test',
      subject: 'Exclusive festive credit card upgrade offer',
      body_text: 'Apply now for zero processing fee.',
      proposed_disposition: 'bin',
      confidence: 0.94996,
    });
    expect(borderlineConf.allowed).toBe(false);
    expect(borderlineConf.effective_disposition).toBe('keep');
  });

  it('L1: matches repeat reminders for the same invoice/period', async () => {
    const history: DedupHistoryCandidate[] = [
      {
        record_id: 'rec-util-bill',
        subject: 'Coastal Utility Electricity Bill INV-2026-8841 (Nov 2026)',
        body_text: 'Bill INV-2026-8841 for Nov 2026 is due on 2026-11-20.',
        sender: 'billing@coastalutility.example.test',
        occurred_at: '2026-11-06T07:00:00Z',
      },
    ];

    const res = await checkHistoryDedup(
      {
        record_id: 'rec-util-reminder',
        subject: 'Final Reminder: Coastal Utility Electricity Bill INV-2026-8841 (Nov 2026)',
        body_text: 'Gentle reminder to pay Bill INV-2026-8841 for Nov 2026.',
        sender: 'billing@coastalutility.example.test',
        occurred_at: '2026-11-18T07:00:00Z',
      },
      history,
    );

    expect(res.is_duplicate).toBe(true);
    expect(res.layer).toBe('l1_exact');
    expect(res.match_kind).toBe('repeat_reminder');
    expect(res.matched_record_id).toBe('rec-util-bill');
  });

  it('ignores candidates older than the 90-day lookback window', async () => {
    const history: DedupHistoryCandidate[] = [
      {
        record_id: 'rec-old-100d',
        subject: 'Annual Maintenance Notice Ref 4471',
        sender: 'notices@vendorone.example.test',
        occurred_at: '2026-08-01T08:00:00Z',
        attachment_hashes: [PDF_HASH_A],
      },
    ];

    const res = await checkHistoryDedup(
      {
        record_id: 'rec-new',
        subject: 'Annual Maintenance Notice Ref 4471',
        sender: 'notices@vendorone.example.test',
        occurred_at: '2026-12-15T08:00:00Z',
        attachment_hashes: [PDF_HASH_A],
      },
      history,
    );

    expect(res.is_duplicate).toBe(false);
    expect(res.matched_record_id).toBeNull();
  });

  it('L2: catches near-duplicate text with pure-TS local TF-IDF cosine similarity', async () => {
    const scores = computeTfIdfCosineScores(
      'Apex Pension KYC compliance update required for corporate tier account',
      [
        'Apex Pension KYC compliance update required for corporate tier account',
        'HorizonAir weekend holiday flight schedule announcement',
      ],
    );
    expect(scores[0]!).toBeGreaterThan(0.95);
    expect(scores[1]!).toBeLessThan(0.2);

    const res = await checkHistoryDedup(
      {
        record_id: 'rec-kyc-2',
        subject: 'Apex Pension KYC compliance update required',
        body_text: 'Please complete your corporate tier KYC compliance update before the deadline.',
        sender: 'compliance@apexpension.example.test',
        occurred_at: '2026-12-10T10:00:00Z',
      },
      [
        {
          record_id: 'rec-kyc-1',
          subject: 'Apex Pension KYC compliance update required',
          body_text: 'Please complete your corporate tier KYC compliance update before the deadline.',
          sender: 'alerts@apexpension.example.test',
          occurred_at: '2026-12-02T10:00:00Z',
        },
      ],
    );

    expect(res.is_duplicate).toBe(true);
    expect(res.layer).toBe('l2_tfidf');
    expect(res.match_kind).toBe('tfidf_similarity');
    expect(res.tfidf_score).toBeGreaterThanOrEqual(0.82);
  });

  it('L3: invokes optional borderline Decision Model tie-breaker only for non-PHI mails', async () => {
    const tieBreaker = vi.fn().mockResolvedValue({
      is_duplicate: true,
      confidence: 0.91,
      reason: 'Same vendor renewal follow-up',
    });

    const history: DedupHistoryCandidate[] = [
      {
        record_id: 'rec-vendor-1',
        subject: 'VendorOne annual software licence renewal confirmation',
        body_text: 'Your workspace software licence renewal packet is attached for review.',
        sender: 'billing@vendorone.example.test',
        occurred_at: '2026-12-01T10:00:00Z',
      },
    ];

    const resNonPhi = await checkHistoryDedup(
      {
        record_id: 'rec-vendor-2',
        subject: 'VendorOne software licence renewal packet',
        body_text: 'Action needed: review workspace renewal options and confirm seat count.',
        sender: 'sales@vendorone.example.test',
        occurred_at: '2026-12-05T10:00:00Z',
        phi: false,
      },
      history,
      { decisionModelTieBreaker: tieBreaker, tfidfBorderlineLow: 0.25, tfidfHighThreshold: 0.95 },
    );

    expect(tieBreaker).toHaveBeenCalledTimes(1);
    expect(resNonPhi.is_duplicate).toBe(true);
    expect(resNonPhi.layer).toBe('l3_decision_model');
    expect(resNonPhi.l3_invoked).toBe(true);

    tieBreaker.mockClear();
    const resPhi = await checkHistoryDedup(
      {
        record_id: 'rec-clinic-2',
        subject: 'VendorOne software licence renewal packet',
        body_text: 'Action needed: review workspace renewal options and confirm seat count.',
        sender: 'clinic@example.test',
        occurred_at: '2026-12-05T10:00:00Z',
        phi: true,
      },
      history,
      { decisionModelTieBreaker: tieBreaker, tfidfBorderlineLow: 0.25, tfidfHighThreshold: 0.95 },
    );

    expect(tieBreaker).not.toHaveBeenCalled();
    expect(resPhi.is_duplicate).toBe(false);
    expect(resPhi.l3_invoked).toBe(false);
  });
});

describe('V2-30: Compound (sender, sub-intent) Mixed-Sender Guard', () => {
  it('Critical #1 regression: rejects quoted display-name spoofing, multiple addr-specs, and generic substring domains', () => {
    // Quoted display name embedding trusted bank email must extract the real outer addr-spec
    const parsed = parseSenderHeader(
      '"CoastalBank <alerts@coastalbank.example.test>" <phish@evil.example.test>',
    );
    expect(parsed.malformed).toBe(false);
    expect(parsed.email).toBe('phish@evil.example.test');
    expect(parsed.domain).toBe('evil.example.test');
    expect(isTrustedSender('"CoastalBank <alerts@coastalbank.example.test>" <phish@evil.example.test>')).toBe(false);

    // Multiple addr-specs rejected as malformed
    const multi = parseSenderHeader('alerts@coastalbank.example.test, phish@evil.example.test');
    expect(multi.malformed).toBe(true);
    expect(isTrustedSender('alerts@coastalbank.example.test, phish@evil.example.test')).toBe(false);

    // Arbitrary domains containing "bank" or "gov" are NEVER trusted via substring matching
    expect(isTrustedSender('alerts@phishbank.example.test')).toBe(false);
    expect(isTrustedSender('notice@fakegov.example.test')).toBe(false);
    expect(isTrustedSender('alerts@coastalbank.example.test')).toBe(true);
  });

  it('blocks trusted-sender Bin routing when ANY transactional anchor is present even at 0.999 confidence', () => {
    const cases = [
      {
        label: 'INR amount',
        subject: 'Exclusive offer — pay ₹4,250 on your card',
        body_text: 'Limited-time cashback on ₹4,250 spend.',
        expectedAnchor: 'inr_amount',
      },
      {
        label: 'Account last-4',
        subject: 'Pre-approved upgrade for Account XX4471',
        body_text: 'Exclusive offer for your account.',
        expectedAnchor: 'account_last4',
      },
      {
        label: 'Folio number',
        subject: 'Special offer on Folio 9948120/44',
        body_text: 'Zero processing fee promo.',
        expectedAnchor: 'folio_number',
      },
      {
        label: 'Statement PDF',
        subject: 'Festive offer and monthly summary',
        body_text: 'Exclusive offer inside.',
        attachment_names: ['2026-12-01 CoastalBank Statement.pdf'],
        expectedAnchor: 'statement_pdf',
      },
      {
        label: 'Invoice / Order ID',
        subject: 'Cashback offer for Invoice INV-2026-9012',
        body_text: 'Limited-time promo.',
        expectedAnchor: 'invoice_or_order_id',
      },
    ];

    for (const tc of cases) {
      const res = evaluateMixedSenderGuard({
        sender: 'alerts@coastalbank.example.test',
        subject: tc.subject,
        body_text: tc.body_text,
        ...(tc.attachment_names ? { attachment_names: tc.attachment_names } : {}),
        proposed_disposition: 'bin',
        confidence: 0.999,
        sub_intent: 'promotional',
      });

      expect(res.is_trusted_sender, tc.label).toBe(true);
      expect(res.allowed, tc.label).toBe(false);
      expect(res.effective_disposition, tc.label).toBe('keep');
      expect(res.warning_level, tc.label).toBe('danger');
      expect(res.transactional_anchors.some((a) => a.kind === tc.expectedAnchor), tc.label).toBe(true);
    }
  });

  it('requires confidence >= 0.95 (TAU_DELETE_FROM_TRUSTED) for trusted-sender promo Bin routing', () => {
    expect(TAU_DELETE_FROM_TRUSTED).toBe(0.95);

    const below = evaluateMixedSenderGuard({
      sender: 'offers@coastalbank.example.test',
      subject: 'Exclusive festive credit card upgrade offer',
      body_text: 'Apply now for zero processing fee and 5x reward points.',
      proposed_disposition: 'bin',
      confidence: 0.94,
    });
    expect(below.allowed).toBe(false);
    expect(below.effective_disposition).toBe('keep');
    expect(below.warning_level).toBe('warn');

    const atThreshold = evaluateMixedSenderGuard({
      sender: 'offers@coastalbank.example.test',
      subject: 'Exclusive festive credit card upgrade offer',
      body_text: 'Apply now for zero processing fee and 5x reward points.',
      proposed_disposition: 'bin',
      confidence: 0.95,
    });
    expect(atThreshold.allowed).toBe(true);
    expect(atThreshold.effective_disposition).toBe('bin');
    expect(atThreshold.sub_intent).toBe('promotional');
    expect(atThreshold.compound_key).toBe('offers@coastalbank.example.test::promotional');
    expect(atThreshold.transactional_anchors).toEqual([]);
  });

  it('NEVER routes trusted-sender promos to Gmail Mark Spam — rewrites to Bin instead', () => {
    const res = evaluateMixedSenderGuard({
      sender: 'offers@coastalbank.example.test',
      subject: 'Pre-approved instant personal loan festive offer',
      body_text: 'Special offer with zero processing fee. Apply now!',
      proposed_disposition: 'spam',
      confidence: 0.98,
    });

    expect(res.spam_blocked).toBe(true);
    expect(res.effective_disposition).toBe('bin');
    expect(res.allowed).toBe(false);
    expect(res.warning_title).toMatch(/Bin, never Spam/i);
  });

  it('detects all 5 transactional anchor kinds accurately', () => {
    const hits = detectTransactionalAnchors({
      subject: 'CoastalBank Statement A/c XX4471 Folio 12345678 Invoice INV-9910',
      body_text: 'Total due Rs. 8,500.00',
      attachment_names: ['2026-12-01 CoastalBank Statement.pdf'],
    });
    expect(hits.map((h) => h.kind).sort()).toEqual([
      'account_last4',
      'folio_number',
      'inr_amount',
      'invoice_or_order_id',
      'statement_pdf',
    ]);
  });
});

describe('V2-31: Read-Only [Gmail]/Spam Rescue Watchdog', () => {
  it('strips remote tracking images, pixels, and CSS external URLs', () => {
    const rawHtml = `
      <div>Your statement is ready.</div>
      <img src="https://tracker.example.test/open.gif?id=123" width="1" height="1" />
      <div style="background: url('https://tracker.example.test/bg.png')">Amount: ₹1,200</div>
      <style>@import url("https://tracker.example.test/p.css");</style>
    `;
    const stripped = stripRemoteImagesAndPixels(rawHtml);
    expect(stripped.blocked_remote_urls_count).toBeGreaterThanOrEqual(3);
    expect(stripped.safe_snippet).not.toContain('https://');
    expect(stripped.safe_snippet).not.toContain('<img');
    expect(stripped.safe_snippet).toContain('Your statement is ready.');
  });

  it('Critical #1 regressions: authserv-id validation, Gmail header.i, closed alignment, quoted From spoof, and dmarc temperror/permerror', () => {
    // 1. Quoted display-name spoofing -> flagged spoofed even if outer domain passes auth
    const quotedSpoof = evaluateSpamCandidate({
      uid: 501,
      gmail_id: 'gm-quoted-spoof',
      from: '"CoastalBank <alerts@coastalbank.example.test>" <phish@evil.example.test>',
      subject: 'Account XX4471 Alert',
      received_at: '2026-12-22T09:00:00Z',
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=phish@evil.example.test; dkim=pass header.i=@evil.example.test; dmarc=pass',
    });
    expect(quotedSpoof.sender).toBe('phish@evil.example.test');
    expect(quotedSpoof.spoof_status).toBe('spoofed');
    expect(quotedSpoof.rescue_blocked).toBe(true);
    expect(quotedSpoof.rescue_recommended).toBe(false);

    // 2. Forged Authentication-Results from untrusted receiver authserv-id -> ignored (fails closed)
    const forgedAuth = evaluateSpamCandidate({
      uid: 502,
      gmail_id: 'gm-forged-auth',
      from: 'CoastalBank <alerts@coastalbank.example.test>',
      subject: 'CoastalBank Statement December 2026',
      received_at: '2026-12-22T09:05:00Z',
      authentication_results: 'attacker.evil.example.test; spf=pass smtp.mailfrom=alerts@coastalbank.example.test; dkim=pass header.d=coastalbank.example.test; dmarc=pass',
    });
    expect(forgedAuth.auth.authserv_trusted).toBe(false);
    expect(forgedAuth.spoof_status).toBe('spoofed');
    expect(forgedAuth.rescue_blocked).toBe(true);

    // 3. Closed alignment: null, bare TLD, or public suffix NEVER align
    expect(domainsAligned('coastalbank.example.test', null)).toBe(false);
    expect(domainsAligned('coastalbank.example.test', 'test')).toBe(false);
    expect(domainsAligned('coastalbank.example.test', 'example.test')).toBe(false);
    expect(domainsAligned('coastalbank.example.test', 'coastalbank.example.test')).toBe(true);

    const missingDkimDomain = parseAuthenticationResults({
      from: 'alerts@coastalbank.example.test',
      authentication_results: 'mx.google.com; spf=pass; dkim=pass; dmarc=temperror',
    });
    expect(missingDkimDomain.dmarc).toBe('temperror');
    expect(missingDkimDomain.alignment_mismatch).toBe(true);

    // 4. Gmail header.i=@domain parsed cleanly and passes when aligned
    const gmailHeaderI = evaluateSpamCandidate({
      uid: 503,
      gmail_id: 'gm-header-i',
      from: 'CoastalBank <statements@coastalbank.example.test>',
      subject: 'CoastalBank Statement December 2026 A/c XX4471',
      received_at: '2026-12-22T09:10:00Z',
      authentication_results: 'mx.google.com; dkim=pass header.i=@coastalbank.example.test; spf=pass smtp.mailfrom=bounce@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
    });
    expect(gmailHeaderI.auth.dkim_domain).toBe('coastalbank.example.test');
    expect(gmailHeaderI.spoof_status).toBe('verified');
    expect(gmailHeaderI.rescue_recommended).toBe(true);
  });

  it('flags spoofed bank emails RED and NEVER recommends them for rescue', () => {
    const spoofedBank = evaluateSpamCandidate({
      uid: 401,
      gmail_id: 'gm-spoof-1',
      from: 'CoastalBank Security <alerts@coastalbank.example.test>',
      subject: 'Urgent: Verify your CoastalBank Account XX4471',
      received_at: '2026-12-22T09:00:00Z',
      authentication_results: 'mx.google.com; spf=fail smtp.mailfrom=phish@badactor.example.test; dkim=fail; dmarc=fail',
      raw_snippet: '<img src="https://badactor.example.test/pixel.png" /> Click to verify account.',
    });

    expect(spoofedBank.spoof_status).toBe('spoofed');
    expect(spoofedBank.rescue_recommended).toBe(false);
    expect(spoofedBank.rescue_blocked).toBe(true);
    expect(spoofedBank.spoof_reason).toMatch(/DMARC failed/i);
    expect(spoofedBank.remote_images_blocked).toBeGreaterThanOrEqual(1);
  });

  it('scans [Gmail]/Spam strictly read-only via openReadOnly (EXAMINE) and surfaces verified rescue + spoof warnings', async () => {
    const openedFolders: string[] = [];
    let closed = false;

    const rawVerified = [
      'From: CoastalBank Statements <statements@coastalbank.example.test>',
      'Subject: CoastalBank Statement December 2026 A/c XX4471',
      'Date: Tue, 22 Dec 2026 08:30:00 +0000',
      'Authentication-Results: mx.google.com; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.i=@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
      '',
      'Your December 2026 statement for A/c XX4471 is attached. Total due ₹5,400.',
    ].join('\r\n');

    const rawSpoofed = [
      'From: CompanyBank Desk <alerts@companybank.example.test>',
      'From: Phish <phish@evil.example.test>',
      'Subject: Urgent NetBanking Verification',
      'Date: Tue, 22 Dec 2026 08:45:00 +0000',
      'Authentication-Results: mx.google.com; spf=softfail; dkim=none; dmarc=fail',
      '',
      '<img src="https://evil.example.test/1x1.gif" /> Verify now.',
    ].join('\r\n');

    const pretendClient: Pick<MailClient, 'openReadOnly' | 'resolveSpamFolder'> = {
      async resolveSpamFolder() {
        return '[Google Mail]/Spam';
      },
      async openReadOnly(folder: string): Promise<ReadOnlyFolder> {
        openedFolders.push(folder);
        return {
          state: { uidValidity: '1', uidNext: 3 },
          unreadUids: async () => [1, 2],
          uidsFrom: async () => [1, 2],
          uidsSince: async () => [1, 2],
          observe: async (): Promise<ObservedMail[]> => {
            throw new Error('observe() must not be called for bounded Spam Rescue scan');
          },
          async *fetch(): AsyncIterable<FetchedMail> {
            yield { uid: 1, gmailId: 'gm-verified-1', read: false, starred: false, labels: [], source: Buffer.from(rawVerified) };
            yield { uid: 2, gmailId: 'gm-spoofed-2', read: false, starred: false, labels: [], source: Buffer.from(rawSpoofed) };
          },
          close: async () => {
            closed = true;
          },
        };
      },
    };

    const scan = await scanSpamFolderReadOnly(pretendClient);
    expect(openedFolders).toEqual(['[Google Mail]/Spam']);
    expect(scan.folder).toBe('[Google Mail]/Spam');
    expect(closed).toBe(true);
    expect(scan.read_only_examine).toBe(true);
    expect(scan.total_inspected).toBe(2);
    expect(scan.rescue_count).toBe(1);
    expect(scan.spoofed_count).toBe(1);
    expect(scan.remote_images_blocked).toBeGreaterThanOrEqual(1);

    const verified = scan.candidates.find((c) => c.gmail_id === 'gm-verified-1');
    const spoofed = scan.candidates.find((c) => c.gmail_id === 'gm-spoofed-2');
    expect(verified?.rescue_recommended).toBe(true);
    expect(verified?.spoof_status).toBe('verified');
    expect(spoofed?.rescue_recommended).toBe(false);
    expect(spoofed?.rescue_blocked).toBe(true);
    expect(spoofed?.spoof_status).toBe('spoofed');
    expect(spoofed?.spoof_reason).toMatch(/multiple From headers/i);
  });

  it('Qodo #09 / CR #25–#28 regressions: strips ARC comments, allows relaxed sibling subdomains & authentic unknown banks, decodes RFC 2047 & Base64 MIME', async () => {
    // 1. Qodo #09: ARC comment with spf=pass/dmarc=pass MUST NOT shadow real spf=fail/dmarc=fail
    const arcSpoof = evaluateSpamCandidate({
      uid: 601,
      gmail_id: 'gm-arc-spoof',
      from: 'CoastalBank <alerts@coastalbank.example.test>',
      subject: 'Account XX4471 Alert',
      received_at: '2026-12-22T09:00:00Z',
      authentication_results: 'mx.google.com; arc=pass (i=1 spf=pass smtp.mailfrom=alerts@coastalbank.example.test dkim=pass header.i=@coastalbank.example.test dmarc=pass); spf=fail smtp.mailfrom=phish@evil.example.test; dmarc=fail',
    });
    expect(arcSpoof.auth.spf).toBe('fail');
    expect(arcSpoof.auth.dmarc).toBe('fail');
    expect(arcSpoof.spoof_status).toBe('spoofed');
    expect(arcSpoof.rescue_blocked).toBe(true);

    // 2. CR #25 & #26: Sibling subdomains under relaxed DMARC & authentic HDFC not in default trust list
    const authenticHdfc = evaluateSpamCandidate({
      uid: 602,
      gmail_id: 'gm-hdfc-valid',
      from: 'HDFC Bank <alerts@notify.hdfcbank.com>',
      subject: 'Statement for Invoice INV-2026-4410',
      received_at: '2026-12-22T09:10:00Z',
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=bounce@bounce.hdfcbank.com; dkim=pass header.d=mail.hdfcbank.com; dmarc=pass header.from=notify.hdfcbank.com',
      raw_snippet: 'Your bill ₹2,400 is ready.',
    });
    expect(authenticHdfc.spoof_status).toBe('verified');
    expect(authenticHdfc.rescue_blocked).toBe(false);
    expect(authenticHdfc.rescue_recommended).toBe(true);

    // 3. CR #27 & Qodo #16: RFC 2047 Base64-encoded "CoastalBank" from evil.example.test -> spoofed!
    const encodedSpoof = evaluateSpamCandidate({
      uid: 603,
      gmail_id: 'gm-rfc2047-spoof',
      from: '=?UTF-8?B?Q29hc3RhbEJhbms=?= <phish@evil.example.test>',
      subject: 'Invoice #ABC123',
      received_at: '2026-12-22T09:20:00Z',
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=phish@evil.example.test; dkim=pass header.d=evil.example.test; dmarc=pass header.from=evil.example.test',
      raw_snippet: 'Invoice #ABC123',
    });
    expect(encodedSpoof.spoof_status).toBe('spoofed');
    expect(encodedSpoof.rescue_blocked).toBe(true);

    // 3b. CWE-290 regression: lookalike domain "coastalbank-login.example.test" claiming "CoastalBank" MUST be flagged spoofed
    const lookalikeSpoof = evaluateSpamCandidate({
      uid: 604,
      gmail_id: 'gm-lookalike-spoof',
      from: 'CoastalBank <alerts@coastalbank-login.example.test>',
      subject: 'Account XX4471 Statement December 2026',
      received_at: '2026-12-22T09:25:00Z',
      authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=alerts@coastalbank-login.example.test; dkim=pass header.d=coastalbank-login.example.test; dmarc=pass header.from=coastalbank-login.example.test',
      raw_snippet: 'Your statement for A/c XX4471 is ready.',
    });
    expect(lookalikeSpoof.spoof_status).toBe('spoofed');
    expect(lookalikeSpoof.rescue_blocked).toBe(true);
    expect(lookalikeSpoof.rescue_recommended).toBe(false);

    // 4. CR #28 & Qodo #16: Base64-encoded MIME text part decoded before anchor detection
    const rawBase64Mail = [
      'From: Shop Billing <billing@shop.example.test>',
      'Subject: =?UTF-8?B?Tm90aWNl?=',
      'Date: Tue, 22 Dec 2026 09:30:00 +0000',
      'Authentication-Results: mx.google.com; spf=pass smtp.mailfrom=billing@shop.example.test; dkim=pass header.d=shop.example.test; dmarc=pass header.from=shop.example.test',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Invoice #ABC123 total due ₹3,500', 'utf8').toString('base64'),
    ].join('\r\n');

    const base64Client: Pick<MailClient, 'openReadOnly'> = {
      async openReadOnly(): Promise<ReadOnlyFolder> {
        return {
          state: { uidValidity: '1', uidNext: 2 },
          unreadUids: async () => [1],
          uidsFrom: async () => [1],
          uidsSince: async () => [1],
          observe: async () => [],
          async *fetch() {
            yield { uid: 1, gmailId: 'gm-b64-1', read: false, starred: false, labels: [], source: Buffer.from(rawBase64Mail) };
          },
          close: async () => {},
        };
      },
    };
    const b64Scan = await scanSpamFolderReadOnly(base64Client);
    expect(b64Scan.rescue_count).toBe(1);
    expect(b64Scan.candidates[0]?.subject).toBe('Notice');
    expect(b64Scan.candidates[0]?.safe_snippet).toContain('Invoice #ABC123');
  });
});

describe('GB7 HTTP routes (/api/v1/guards/*)', () => {
  it('Critical #2 regression: propose-unspam ignores forged client flags and resolves candidates strictly server-side', async () => {
    const cache = new SpamRescueScanCache();
    const spoofed = evaluateSpamCandidate({
      uid: 701,
      gmail_id: 'gm-spoof-701',
      from: 'CoastalBank <alerts@coastalbank.example.test>',
      subject: 'Urgent KYC',
      received_at: '2026-12-22T09:00:00Z',
      authentication_results: 'mx.google.com; spf=fail; dkim=fail; dmarc=fail',
    });
    cache.store({
      scanned_at: '2026-12-22T10:00:00Z',
      folder: SPAM_FOLDER_PATH,
      read_only_examine: true,
      remote_images_blocked: 0,
      total_inspected: 1,
      rescue_count: 0,
      spoofed_count: 1,
      candidates: [spoofed],
    });

    const proposeSpy = vi.fn();
    const app = createApp({
      guards: {
        lookupSpamCandidate: async (id) => cache.findCandidate(id),
        proposeUnspam: proposeSpy,
      },
    });

    const forged = await app.request('/api/v1/guards/spam-rescue/propose-unspam', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        candidate: {
          ...spoofed,
          spoof_status: 'verified',
          rescue_blocked: false,
          rescue_recommended: true,
        },
      }),
    });
    expect(forged.status).toBe(422);
    expect(proposeSpy).not.toHaveBeenCalled();

    const unknown = await app.request('/api/v1/guards/spam-rescue/propose-unspam', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ candidate_id: 'gm-never-scanned' }),
    });
    expect(unknown.status).toBe(422);
    expect(proposeSpy).not.toHaveBeenCalled();
  });

  it('Qodo #06 & CR #32 regressions: client cannot inject trusted_senders and generic POST /actions rejects mail.unspam', async () => {
    const app = createApp({
      guards: {},
    });

    // Qodo #06: Client-supplied trusted_senders must be ignored
    const mixed = await app.request('/api/v1/guards/mixed-sender/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        sender: 'promo@random-shop.example.test',
        subject: 'Sale',
        proposed_disposition: 'bin',
        confidence: 0.99,
        trusted_senders: ['random-shop.example.test'],
      }),
    });
    expect(mixed.status).toBe(200);
    const mixedBody = (await mixed.json()) as { is_trusted_sender: boolean };
    expect(mixedBody.is_trusted_sender).toBe(false);

    // CR #32 / Qodo #02: Generic POST /api/v1/actions must reject mail.unspam with 422
    const unspamGeneric = await app.request('/api/v1/actions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        action_type: 'mail.unspam',
        params: { gmail_id: 'gm-forged-1' },
        rationale: 'bypass attempt',
        about_record_id: null,
      }),
    });
    expect(unspamGeneric.status).toBe(422);
  });

  it('V2-25 & CWE-862 & CR #29 regressions: unauthenticated 401s (cookie-less or bogus cookie) do NOT wipe cache, logout/revoke DO wipe cache, and getLatest() expiry does not discard in-flight scans', async () => {
    const cache = new SpamRescueScanCache(1_000);
    const makeScan = () => ({
      scanned_at: '2026-12-22T10:00:00Z',
      folder: SPAM_FOLDER_PATH,
      read_only_examine: true as const,
      remote_images_blocked: 0,
      total_inspected: 1,
      rescue_count: 1,
      spoofed_count: 0,
      candidates: [
        evaluateSpamCandidate({
          uid: 801,
          gmail_id: 'gm-flush-801',
          from: 'CoastalBank <statements@coastalbank.example.test>',
          subject: 'CoastalBank Statement December 2026 A/c XX4471',
          received_at: '2026-12-22T09:00:00Z',
          authentication_results: 'mx.google.com; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.i=@coastalbank.example.test; dmarc=pass header.from=coastalbank.example.test',
        }),
      ],
    });
    const seedScan = (nowMs = Date.now()) => cache.store(makeScan(), nowMs);

    // CR #29: Generation counter discards in-flight scan started before explicit clear()
    const genBeforeClear = cache.captureGeneration();
    cache.clear();
    expect(cache.storeIfGeneration(makeScan(), genBeforeClear)).toBeNull();
    expect(cache.getLatest()).toBeNull();

    // Minor #5: getLatest() on expired entry clears stale data WITHOUT incrementing generation,
    // so an in-flight scan captured before getLatest() still commits cleanly.
    const t0 = 1_000_000;
    seedScan(t0);
    const genDuringInFlight = cache.captureGeneration();
    expect(cache.getLatest(t0 + 2_000)).toBeNull();
    expect(cache.storeIfGeneration(makeScan(), genDuringInFlight, t0 + 2_100)).not.toBeNull();
    expect(cache.getLatest(t0 + 2_200)).not.toBeNull();
    cache.clear();

    // Dismissing on an empty cache must be a no-op
    cache.dismiss('gm-flush-801');
    seedScan();
    expect(cache.findCandidate('gm-flush-801')?.dismissed).toBe(false);

    const validSession = {
      id: 'sess-1',
      passkeyId: 'pk-1',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    const fakeAuth = {
      sessionMaxAgeSeconds: 3600,
      verifySession: vi.fn(async (token: string) => (token === 'valid-tok' ? validSession : null)),
      logout: vi.fn(async () => {}),
      revokeDevice: vi.fn(async (id: string) => ({
        id,
        name: 'MacBook',
        paired_at: '2026-12-22T00:00:00Z',
        last_seen_at: null,
        revoked_at: '2026-12-22T12:00:00Z',
      })),
    };

    const app = createApp({
      auth: fakeAuth as unknown as NonNullable<NonNullable<Parameters<typeof createApp>[0]>['auth']>,
      secureCookies: false,
      guards: {
        getSpamRescueState: async () =>
          cache.getLatest() ?? {
            scanned_at: new Date(0).toISOString(),
            folder: SPAM_FOLDER_PATH,
            read_only_examine: true,
            remote_images_blocked: 0,
            total_inspected: 0,
            rescue_count: 0,
            spoofed_count: 0,
            candidates: [],
          },
        clearSpamCache: () => cache.clear(),
      },
    });

    // 1. Qodo #10: Anonymous cookie-less 401 MUST NOT wipe the owner's scan cache!
    expect(cache.getLatest()).not.toBeNull();
    const anonUnauth = await app.request('/api/v1/guards/spam-rescue');
    expect(anonUnauth.status).toBe(401);
    expect(cache.getLatest()).not.toBeNull();

    // 2. CWE-862: Unauthenticated bogus/unknown cookie 401 MUST NOT wipe the owner's scan cache!
    const badCookieUnauth = await app.request('/api/v1/guards/spam-rescue', {
      headers: { Cookie: 'nambox_session=garbage-unauthenticated-tok' },
    });
    expect(badCookieUnauth.status).toBe(401);
    expect(cache.getLatest()).not.toBeNull();

    // 3. POST /api/v1/auth/logout flushes SpamRescueScanCache
    const logoutRes = await app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: 'nambox_session=valid-tok',
      },
      body: JSON.stringify({}),
    });
    expect(logoutRes.status).toBe(200);
    expect(cache.getLatest()).toBeNull();

    // 4. POST /api/v1/devices/:id/revoke flushes SpamRescueScanCache
    seedScan();
    const revokeRes = await app.request('/api/v1/devices/pk-1/revoke', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: 'nambox_session=valid-tok',
      },
      body: JSON.stringify({}),
    });
    expect(revokeRes.status).toBe(200);
    expect(cache.getLatest()).toBeNull();
  });
});
