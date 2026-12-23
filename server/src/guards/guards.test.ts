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
  TAU_DELETE_FROM_TRUSTED,
} from './mixedSender.js';
import {
  evaluateSpamCandidate,
  parseAuthenticationResults,
  scanSpamFolderReadOnly,
  SPAM_FOLDER_PATH,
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

    // Non-PHI borderline match -> L3 invoked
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

    // PHI borderline match -> L3 strictly skipped (V2-01)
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

  it('extracts normalized periods from ISO, month names, quarters, and India FY', () => {
    expect(extractPeriodKey('Statement 2026-11')).toBe('2026-11');
    expect(extractPeriodKey('Bill for December 2026')).toBe('2026-12');
    expect(extractPeriodKey('Tax Pack FY2026-27')).toBe('FY2026-27');
    expect(extractPeriodKey('Quarterly report Q3 2026')).toBe('2026-Q3');
  });
});

describe('V2-30: Compound (sender, sub-intent) Mixed-Sender Guard', () => {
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

  it('flags spoofed bank emails RED and NEVER recommends them for rescue', () => {
    const spoofedBank = evaluateSpamCandidate({
      uid: 401,
      gmail_id: 'gm-spoof-1',
      from: 'CoastalBank Security <alerts@coastalbank.example.test>',
      subject: 'Urgent: Verify your CoastalBank Account XX4471',
      received_at: '2026-12-22T09:00:00Z',
      authentication_results: 'mx.example.test; spf=fail smtp.mailfrom=phish@badactor.example.test; dkim=fail; dmarc=fail',
      raw_snippet: '<img src="https://badactor.example.test/pixel.png" /> Click to verify account.',
    });

    expect(spoofedBank.spoof_status).toBe('spoofed');
    expect(spoofedBank.rescue_recommended).toBe(false);
    expect(spoofedBank.rescue_blocked).toBe(true);
    expect(spoofedBank.spoof_reason).toMatch(/DMARC failed/i);
    expect(spoofedBank.remote_images_blocked).toBeGreaterThanOrEqual(1);
  });

  it('flags display-name bank impersonation from untrusted domain as spoofed', () => {
    const auth = parseAuthenticationResults({
      from: 'CoastalBank Alerts <notice@random-promo.example.test>',
      authentication_results: 'mx.example.test; spf=pass smtp.mailfrom=notice@random-promo.example.test; dkim=pass header.d=random-promo.example.test; dmarc=pass',
    });
    expect(auth.dmarc).toBe('pass');

    const candidate = evaluateSpamCandidate({
      uid: 402,
      gmail_id: 'gm-impersonate-2',
      from: 'CoastalBank Alerts <notice@random-promo.example.test>',
      subject: 'Update KYC immediately',
      received_at: '2026-12-22T09:15:00Z',
      authentication_results: 'mx.example.test; spf=pass smtp.mailfrom=notice@random-promo.example.test; dkim=pass header.d=random-promo.example.test; dmarc=pass',
    });
    expect(candidate.spoof_status).toBe('spoofed');
    expect(candidate.rescue_recommended).toBe(false);
    expect(candidate.rescue_blocked).toBe(true);
  });

  it('scans [Gmail]/Spam strictly read-only via openReadOnly (EXAMINE) and surfaces verified rescue + spoof warnings', async () => {
    const openedFolders: string[] = [];
    let closed = false;

    const rawVerified = [
      'From: CoastalBank Statements <statements@coastalbank.example.test>',
      'Subject: CoastalBank Statement December 2026 A/c XX4471',
      'Date: Tue, 22 Dec 2026 08:30:00 +0000',
      'Authentication-Results: mx.example.test; spf=pass smtp.mailfrom=statements@coastalbank.example.test; dkim=pass header.d=coastalbank.example.test; dmarc=pass',
      '',
      'Your December 2026 statement for A/c XX4471 is attached. Total due ₹5,400.',
    ].join('\r\n');

    const rawSpoofed = [
      'From: CompanyBank Desk <alerts@companybank.example.test>',
      'Subject: Urgent NetBanking Verification',
      'Date: Tue, 22 Dec 2026 08:45:00 +0000',
      'Authentication-Results: mx.example.test; spf=softfail; dkim=none; dmarc=fail',
      '',
      '<img src="https://evil.example.test/1x1.gif" /> Verify now.',
    ].join('\r\n');

    const pretendClient: Pick<MailClient, 'openReadOnly'> = {
      async openReadOnly(folder: string): Promise<ReadOnlyFolder> {
        openedFolders.push(folder);
        return {
          state: { uidValidity: '1', uidNext: 3 },
          unreadUids: async () => [1, 2],
          uidsFrom: async () => [1, 2],
          uidsSince: async () => [1, 2],
          observe: async (): Promise<ObservedMail[]> => [
            { uid: 1, gmailId: 'gm-verified-1', read: false, starred: false, labels: [] },
            { uid: 2, gmailId: 'gm-spoofed-2', read: false, starred: false, labels: [] },
          ],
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
    expect(openedFolders).toEqual([SPAM_FOLDER_PATH]);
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
  });
});

describe('GB7 HTTP routes (/api/v1/guards/*)', () => {
  it('mounts dedup, mixed-sender, and spam-rescue endpoints with §11.7 boundary checks', async () => {
    const app = createApp({
      guards: {
        getSpamRescueState: async () => ({
          scanned_at: '2026-12-22T10:00:00Z',
          folder: SPAM_FOLDER_PATH,
          read_only_examine: true,
          remote_images_blocked: 2,
          total_inspected: 2,
          rescue_count: 1,
          spoofed_count: 1,
          candidates: [],
        }),
      },
    });

    // Cross-site POST must be rejected with 403 (§11.7)
    const crossSite = await app.request('/api/v1/guards/mixed-sender/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({
        sender: 'offers@coastalbank.example.test',
        subject: 'Exclusive offer',
        proposed_disposition: 'spam',
        confidence: 0.98,
      }),
    });
    expect(crossSite.status).toBe(403);

    // Same-origin mixed-sender check
    const mixedRes = await app.request('/api/v1/guards/mixed-sender/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        sender: 'offers@coastalbank.example.test',
        subject: 'Exclusive festive offer',
        body_text: 'Zero processing fee apply now',
        proposed_disposition: 'spam',
        confidence: 0.98,
      }),
    });
    expect(mixedRes.status).toBe(200);
    const mixedBody = (await mixedRes.json()) as { spam_blocked: boolean; effective_disposition: string };
    expect(mixedBody.spam_blocked).toBe(true);
    expect(mixedBody.effective_disposition).toBe('bin');

    // Same-origin dedup check
    const dedupRes = await app.request('/api/v1/guards/dedup/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({
        incoming: {
          record_id: 'm2',
          subject: 'CoastalBank Statement 2026-12',
          sender: 'statements@coastalbank.example.test',
          occurred_at: '2026-12-03T08:00:00Z',
        },
        history: [
          {
            record_id: 'm1',
            subject: 'CoastalBank Statement 2026-11',
            sender: 'statements@coastalbank.example.test',
            occurred_at: '2026-11-03T08:00:00Z',
          },
        ],
      }),
    });
    expect(dedupRes.status).toBe(200);
    const dedupBody = (await dedupRes.json()) as { is_duplicate: boolean; period_conflict: boolean };
    expect(dedupBody.is_duplicate).toBe(false);
    expect(dedupBody.period_conflict).toBe(true);

    // GET spam-rescue
    const spamRes = await app.request('/api/v1/guards/spam-rescue');
    expect(spamRes.status).toBe(200);
    const spamBody = (await spamRes.json()) as { read_only_examine: boolean };
    expect(spamBody.read_only_examine).toBe(true);
  });
});
