// End-to-end test suite for NamBox Creator Pack (Block 5 — Comment-to-DM, NamBox+Listmonk CRM & Brand-Deal Analyzer).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { describe, expect, it } from 'vitest';
import {
  analyzeBrandDealProposal,
  assertSafeHttpsUrl,
  createCommentToDmEngine,
  createInMemoryCreatorCrmStore,
  createListmonkClient,
  CreatorEngagementError,
  generateOutboundAgencyPitchDraft,
  type LeadMagnetRule,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

const SAMPLE_RULES: LeadMagnetRule[] = [
  {
    keyword: 'AI',
    title: 'Zero-PHI AI Workflow Checklist for Busy Doctors',
    delivery_url: 'https://blog.example-domain.test/guides/ai-checklist',
    listmonk_list_id: 1,
    cal_booking_url: 'https://cal.example-domain.test/studio/15min',
    dm_template: 'Hi {{name}}! Here is the Zero-PHI AI Checklist: {{url}} (Book a 15-min chat: {{cal_url}})',
  },
  {
    keyword: 'TAX',
    title: 'Doctor Tax & Index-Fund Starter Blueprint',
    delivery_url: 'https://blog.example-domain.test/guides/doctor-tax',
    listmonk_list_id: 2,
    dm_template: 'Hi {{name}}! Grab your Doctor Tax Blueprint here: {{url}}',
  },
];

describe('Creator Pack Block 5 — Engagement, Comment-to-DM, CRM/Listmonk & Brand-Deal Analyzer', () => {
  it('matches Comment-to-DM keywords, captures NamBox CRM leads, deduplicates webhooks, and honors Kill Switch', async () => {
    const crmStore = createInMemoryCreatorCrmStore();
    let killSwitch = false;
    const engine = createCommentToDmEngine({
      crmStore,
      rules: SAMPLE_RULES,
      isKillSwitchOn: async () => killSwitch,
      now: () => FIXED_NOW,
    });

    const res = await engine.processComment({
      event_id: 'ig_cmt_001',
      platform: 'instagram',
      post_id: 'reel_ep001',
      author_handle: '@dr_ananya_syn',
      author_name: 'Dr. Ananya',
      comment_text: 'Please send me the AI guide!',
      received_at: FIXED_NOW.toISOString(),
    });

    expect(res.matched).toBe(true);
    expect(res.deduplicated).toBe(false);
    expect(res.keyword).toBe('AI');
    expect(res.requires_owner_approval).toBe(true);
    expect(res.dm_draft?.message_text).toContain('https://blog.example-domain.test/guides/ai-checklist');
    expect(res.crm_contact?.record_kind).toBe('creator_crm_contact');
    expect(res.crm_contact?.stage).toBe('lead');

    // Duplicate webhook -> deduplicated, no duplicate DM
    const dup = await engine.processComment({
      event_id: 'ig_cmt_001',
      platform: 'instagram',
      post_id: 'reel_ep001',
      author_handle: '@dr_ananya_syn',
      author_name: 'Dr. Ananya',
      comment_text: 'Please send me the AI guide!',
      received_at: FIXED_NOW.toISOString(),
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.dm_draft).toBeNull();

    // Kill Switch ON -> 423
    killSwitch = true;
    await expect(
      engine.processComment({
        event_id: 'ig_cmt_002',
        platform: 'instagram',
        post_id: 'reel_ep001',
        author_handle: '@dr_rohan_syn',
        author_name: 'Dr. Rohan',
        comment_text: 'TAX',
        received_at: FIXED_NOW.toISOString(),
      }),
    ).rejects.toMatchObject({ status: 423, code: 'kill_switch_on' });
  });

  it('enforces DPDP consent, SSRF safety, and fail-closed live config on Listmonk client', async () => {
    const dryClient = createListmonkClient({ dryRun: true });
    await expect(
      dryClient.subscribeWithConsent({
        email: 'doctor@example.test',
        name: 'Dr. Meera',
        list_ids: [1],
        dpdp_consent_recorded: false,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'dpdp_consent_required' });

    const dryReceipt = await dryClient.subscribeWithConsent({
      email: 'doctor@example.test',
      name: 'Dr. Meera',
      list_ids: [1],
      dpdp_consent_recorded: true,
    });
    expect(dryReceipt.provider).toBe('dry_run');
    expect(dryReceipt.subscriber_id).toBeGreaterThan(0);

    // Live mode unconfigured fails closed
    const bareLive = createListmonkClient({ dryRun: false });
    await expect(
      bareLive.subscribeWithConsent({
        email: 'doctor@example.test',
        name: 'Dr. Meera',
        list_ids: [1],
        dpdp_consent_recorded: true,
      }),
    ).rejects.toMatchObject({ status: 412, code: 'listmonk_not_configured' });

    // SSRF guard blocks http, localhost, IP literals
    expect(() => assertSafeHttpsUrl('http://listmonk.example-domain.test')).toThrow(CreatorEngagementError);
    expect(() => assertSafeHttpsUrl('https://10.0.0.5/api/subscribers')).toThrow(CreatorEngagementError);
    expect(() => assertSafeHttpsUrl('https://[::1]/api/subscribers')).toThrow(CreatorEngagementError);

    // Live Listmonk POST with mocked fetch
    let seenUrl = '';
    const liveClient = createListmonkClient({
      dryRun: false,
      baseUrl: 'https://mail.example-domain.test',
      allowedHosts: ['mail.example-domain.test'],
      apiUser: 'nambox_bot',
      apiToken: 'synthetic_token',
      fetchFn: async (input) => {
        seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        return new Response(JSON.stringify({ data: { id: 42 } }), { status: 200 });
      },
    });
    const liveReceipt = await liveClient.subscribeWithConsent({
      email: 'doctor@example.test',
      name: 'Dr. Meera',
      list_ids: [1],
      dpdp_consent_recorded: true,
    });
    expect(seenUrl).toBe('https://mail.example-domain.test/api/subscribers');
    expect(liveReceipt.provider).toBe('listmonk');
    expect(liveReceipt.subscriber_id).toBe(42);
  });

  it('analyzes brand deals for AI-likeness red flags, ASCI/FTC blockers, and rate-card floors, and generates agency pitch drafts', () => {
    const unsafeDeal = analyzeBrandDealProposal({
      sponsor_name: 'Synthetic Supplement Corp',
      contact_email: 'deals@example.test',
      deliverable: 'dedicated_youtube_video',
      offered_fee_paise: 2_500_000, // ₹25,000 (below ₹75,000 floor)
      exclusivity_days: 180,
      contract_excerpt:
        'Brand receives perpetual worldwide rights to digital likeness and may train AI models; claims 100% cure.',
      allows_asci_ftc_disclosure: false,
    });
    expect(unsafeDeal.verdict).toBe('reject_unsafe');
    expect(unsafeDeal.requires_owner_approval).toBe(true);
    expect(unsafeDeal.red_flags.some((f) => f.code === 'missing_asci_ftc_disclosure')).toBe(true);
    expect(unsafeDeal.red_flags.some((f) => f.code === 'ai_likeness_or_perpetual_rights')).toBe(true);
    expect(unsafeDeal.red_flags.some((f) => f.code === 'clinical_or_financial_ethics_red_flag')).toBe(true);
    expect(unsafeDeal.red_flags.some((f) => f.code === 'below_rate_card_floor')).toBe(true);
    expect(unsafeDeal.recommended_counter_paise).toBe(10_125_000); // ₹75,000 * 1.35

    const cleanDeal = analyzeBrandDealProposal({
      sponsor_name: 'Synthetic MedTech Tools',
      contact_email: 'partners@example.test',
      deliverable: 'youtube_60s_integration',
      offered_fee_paise: 4_000_000, // ₹40,000 (>= ₹35,000 floor)
      exclusivity_days: 30,
      contract_excerpt: 'Standard 60-second mid-roll integration with 30-day category exclusivity and clear sponsorship label.',
      allows_asci_ftc_disclosure: true,
    });
    expect(cleanDeal.verdict).toBe('approve_or_counter');
    expect(cleanDeal.red_flags).toEqual([]);

    const pitch = generateOutboundAgencyPitchDraft(
      {
        clinic_or_brand_name: 'Apex Heart & Wellness Clinic',
        contact_name: 'Dr. Vikram',
        province_or_city: 'Kochi',
        niche: 'clinic_doctor',
      },
      'https://cal.example-domain.test/studio/15min',
    );
    expect(pitch.requires_owner_approval).toBe(true);
    expect(pitch.body).toContain('https://cal.example-domain.test/studio/15min');
    expect(pitch.body).toContain('Reply "stop"');
  });

  it('passes adversarial regressions: FQDN/single-label SSRF, CRLF & $& template injection, dedup rollback, stage preservation, DPDP email change, and Unicode red-flag bypasses', async () => {
    // 1. FQDN trailing dot, single-label internal Docker host, and omitted allowedHosts in live mode
    expect(() => assertSafeHttpsUrl('https://localhost./api')).toThrow(CreatorEngagementError);
    expect(() => assertSafeHttpsUrl('https://metadata.google.internal./v1')).toThrow(CreatorEngagementError);
    expect(() => assertSafeHttpsUrl('https://presidio/analyze')).toThrow(CreatorEngagementError);

    const noAllowlistClient = createListmonkClient({
      dryRun: false,
      baseUrl: 'https://mail.example-domain.test',
      apiUser: 'nambox',
      apiToken: 'tok',
    });
    await expect(
      noAllowlistClient.subscribeWithConsent({
        email: 'doctor@example.test',
        name: 'Dr. Test',
        list_ids: [1],
        dpdp_consent_recorded: true,
      }),
    ).rejects.toMatchObject({ status: 412, code: 'listmonk_not_configured' });

    // 2. CRLF header injection stripped & single-pass DM template resists `$& {{url}}`
    const crlfDeal = analyzeBrandDealProposal({
      sponsor_name: 'Acme\r\nBcc: attacker@evil.test',
      contact_email: 'deals@example.test',
      deliverable: 'youtube_60s_integration',
      offered_fee_paise: 3_499_990, // ₹34,999.90 (exact paise formatting!)
      exclusivity_days: 30,
      contract_excerpt:
        'Grant perpetual\u200B license, AI training, voice cloning, and proceed without disclosure.',
      allows_asci_ftc_disclosure: true,
    });
    expect(crlfDeal.draft_reply_subject).not.toContain('\r');
    expect(crlfDeal.draft_reply_subject).not.toContain('\n');
    expect(crlfDeal.verdict).toBe('reject_unsafe');
    expect(crlfDeal.red_flags.filter((f) => f.code === 'ai_likeness_or_perpetual_rights').length).toBeGreaterThanOrEqual(3);
    expect(crlfDeal.red_flags.some((f) => f.code === 'clinical_or_financial_ethics_red_flag')).toBe(true);
    expect(crlfDeal.red_flags.find((f) => f.code === 'below_rate_card_floor')?.message).toContain('34,999.90');

    // 2b. Protective negated clause ("without AI training rights") is NOT falsely flagged as reject_unsafe
    const protectiveDeal = analyzeBrandDealProposal({
      sponsor_name: 'Clean MedTech Co',
      contact_email: 'partners@example.test',
      deliverable: 'youtube_60s_integration',
      offered_fee_paise: 4_000_000,
      exclusivity_days: 30,
      contract_excerpt: '60-day organic usage window without AI training rights and full ASCI/FTC disclosure.',
      allows_asci_ftc_disclosure: true,
    });
    expect(protectiveDeal.verdict).toBe('approve_or_counter');
    expect(protectiveDeal.red_flags).toEqual([]);

    // 3. Comment-to-DM: transient CRM failure rolls back dedup; existing client_won stage preserved; `#AI` matched; `$& {{url}}` not expanded
    const crmStore = createInMemoryCreatorCrmStore();
    await crmStore.upsertContact({
      name: 'Dr. Existing Client',
      handle: '@dr_client',
      platform: 'instagram',
      email: 'old@example.test',
      dpdp_consent_recorded: true,
      listmonk_subscriber_id: 99,
      stage: 'client_won',
    });

    // Updating email to a new address resets DPDP consent AND clears stale listmonk_subscriber_id
    const emailUpdated = await crmStore.upsertContact({
      name: 'Dr. Existing Client',
      handle: '@dr_client',
      platform: 'instagram',
      email: 'new@example.test',
    });
    expect(emailUpdated.dpdp_consent_recorded).toBe(false);
    expect(emailUpdated.listmonk_subscriber_id).toBeNull();

    let failOnce = true;
    const flakyStore = {
      ...crmStore,
      async upsertContact(input: Parameters<typeof crmStore.upsertContact>[0], now?: Date) {
        if (failOnce) {
          failOnce = false;
          throw new Error('Transient DB blip');
        }
        return crmStore.upsertContact(input, now);
      },
    };
    const engine = createCommentToDmEngine({
      crmStore: flakyStore,
      rules: [
        {
          keyword: '#AI',
          title: 'AI Hashtag Guide',
          delivery_url: 'https://blog.example-domain.test/guides/ai',
          listmonk_list_id: 1,
          dm_template: 'Hi {{name}} — link: {{url}}',
        },
      ],
      isKillSwitchOn: async () => false,
      now: () => FIXED_NOW,
    });

    const hostileEvent = {
      event_id: 'ig_retry_01',
      platform: 'instagram' as const,
      post_id: 'reel_1',
      author_handle: '@dr_client',
      author_name: 'Dr. $& {{url}}\nInjected',
      comment_text: 'Send me #AI please',
      received_at: FIXED_NOW.toISOString(),
    };
    await expect(engine.processComment(hostileEvent)).rejects.toThrow('Transient DB blip');
    const retryRes = await engine.processComment(hostileEvent);
    expect(retryRes.matched).toBe(true);
    expect(retryRes.deduplicated).toBe(false);
    expect(retryRes.requires_owner_approval).toBe(true);
    expect(retryRes.crm_contact?.stage).toBe('client_won'); // Not downgraded!
    expect(retryRes.dm_draft?.message_text).not.toContain('\n');
    expect(retryRes.dm_draft?.message_text).toBe('Hi Dr. $& {{url}} Injected — link: https://blog.example-domain.test/guides/ai');
  });
});
