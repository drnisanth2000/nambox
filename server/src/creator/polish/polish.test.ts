// End-to-end test suite for NamBox Creator Pack (Block 7A — Looping Media, Multi-Language Dubbing,
// Publishing Enhancements, 6-Way Engagement Triage & Full Content+Audience+AI Analytics).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { describe, expect, it } from 'vitest';
import {
  assertDmTriggerArmedBeforePublish,
  buildCarouselExportBundle,
  buildFirstComment,
  buildFullAiLearningReport,
  buildGoldenHourPing,
  buildLoopingMotionCardPlan,
  buildStaggeredPublishSchedule,
  checkVerticalSafeZones,
  classifyEngagementMessage,
  detectCommentLanguage,
  detectDuplicateIdea,
  planMultiLanguageDubs,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

describe('Creator Pack Block 7A — Looping GIF/MP4, Multi-Language Dubbing, Triage & Full Analytics', () => {
  it('plans 5s looping GIF + 1080x1350 MP4, enforces 9:16 Safe Zones, and builds 1080x1350 IG PNG + LinkedIn PDF carousel', () => {
    const xPlan = buildLoopingMotionCardPlan({
      source_scene_mp4: '03_vox_scenes/scene_03_chart.mp4',
      output_gif_path: '04_final_exports/loop_motion_card.gif',
      output_mp4_4x5_path: '04_final_exports/loop_motion_card_4x5.mp4',
      preset: 'x_feed',
      headline: 'How Doctors Save 38% Admin Time With Zero-PHI AI',
      duration_seconds: 5,
    });
    expect(xPlan.width_px).toBe(1200);
    expect(xPlan.max_bytes).toBe(8 * 1024 * 1024);
    expect(xPlan.ffmpeg_gif_args.join(' ')).toContain('palettegen');
    expect(xPlan.ffmpeg_mp4_4x5_args.join(' ')).toContain('1080:1350');
    expect(xPlan.alt_text).toContain('5s loop');

    const emailPlan = buildLoopingMotionCardPlan({
      source_scene_mp4: '03_vox_scenes/scene_02_paper.mp4',
      output_gif_path: '04_final_exports/loop_email.gif',
      output_mp4_4x5_path: '04_final_exports/loop_email_4x5.mp4',
      preset: 'email_blog',
      headline: 'Key PubMed Stat Highlight',
    });
    expect(emailPlan.max_bytes).toBe(2 * 1024 * 1024);

    // 9:16 Safe-Zone QA check
    const safeOk = checkVerticalSafeZones([
      { id: 'main_caption', x_pct: 10, y_pct: 25, width_pct: 70, height_pct: 30 },
    ]);
    expect(safeOk.passed).toBe(true);

    const safeFail = checkVerticalSafeZones([
      { id: 'top_badge', x_pct: 10, y_pct: 5, width_pct: 40, height_pct: 8 },
      { id: 'bottom_cta', x_pct: 10, y_pct: 70, width_pct: 80, height_pct: 20 },
    ]);
    expect(safeFail.passed).toBe(false);
    expect(safeFail.violations.some((v) => v.zone === 'top_status_bar')).toBe(true);
    expect(safeFail.violations.some((v) => v.zone === 'bottom_caption_ui')).toBe(true);
    expect(safeFail.violations.some((v) => v.zone === 'right_action_rail')).toBe(true);

    // 1080x1350 Carousel bundle with micro-hooks & LinkedIn PDF
    const carousel = buildCarouselExportBundle('EP001', [
      'Why Doctors Lose 2 Hours Daily',
      'The Privacy Trap in Public AI',
      'Workflow 1: Local De-Identification',
      'Comment AIGUIDE for the Checklist',
    ]);
    expect(carousel.format).toBe('1080x1350_4x5');
    expect(carousel.instagram_png_files).toHaveLength(4);
    expect(carousel.linkedin_pdf_file).toBe('ep001_carousel_1080x1350.pdf');
    expect(carousel.slides[0]?.micro_hook).toContain('Next:');
    expect(carousel.slides[3]?.micro_hook).toBeNull();
  });

  it('plans multi-language dubs with HeyGen Video Translate / YT Multi-Audio and enforces physician translation gate + credit cap', () => {
    // Unapproved translation fails closed (403)
    expect(() =>
      planMultiLanguageDubs({
        episode_code: 'EP001',
        target_languages: ['hi', 'ml'],
        provider: 'heygen_video_translate',
        episode_duration_minutes: 8,
        translation_approved: false,
      }),
    ).toThrow(/translation accuracy review/i);

    // Exceeding credit cap fails closed (403)
    expect(() =>
      planMultiLanguageDubs({
        episode_code: 'EP001',
        target_languages: ['hi', 'ml', 'ta'],
        provider: 'heygen_video_translate',
        episode_duration_minutes: 8,
        credits_per_minute: 15,
        max_dubbing_credits: 100,
        translation_approved: true,
      }),
    ).toThrow(/exceed cap/i);

    // Approved YouTube Multi-Audio dubbing ($0 credits) succeeds
    const ytPlan = planMultiLanguageDubs({
      episode_code: 'EP001',
      target_languages: ['hi', 'ml'],
      provider: 'youtube_multi_audio',
      episode_duration_minutes: 8,
      translation_approved: true,
    });
    expect(ytPlan.total_estimated_credits).toBe(0);
    expect(ytPlan.tracks).toHaveLength(2);
    expect(ytPlan.tracks[0]?.youtube_audio_track_mode).toBe('multi_language_track');
  });

  it('checks duplicate ideas, builds first_comment & staggered schedule, enforces DM-armed gate, and builds Golden-Hour ping', () => {
    const dup = detectDuplicateIdea('3 Practical Ways Busy Doctors Use AI Without Risking Privacy', [
      '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
      'Index Funds vs Active Funds for Doctors',
    ]);
    expect(dup.is_duplicate).toBe(true);
    expect(dup.highest_similarity).toBeGreaterThanOrEqual(0.65);

    const firstComment = buildFirstComment({
      episode_code: 'EP001',
      astro_blog_url: 'https://blog.example-domain.test/blog/ai-doctors',
      lead_magnet_keyword: 'aiguide',
      verified_source_count: 3,
    });
    expect(firstComment).toContain('https://blog.example-domain.test/blog/ai-doctors');
    expect(firstComment).toContain('Comment "AIGUIDE"');

    // Pre-publish DM trigger armed gate
    expect(() => assertDmTriggerArmedBeforePublish('AIGUIDE', ['TAX', 'BOOK'])).toThrow(/not armed/i);
    expect(assertDmTriggerArmedBeforePublish('AIGUIDE', ['aiguide', 'tax']).armed).toBe(true);

    // Staggered per-platform schedule with explicit account_id & manual_publish_ready fallback
    const schedule = buildStaggeredPublishSchedule({
      episode_code: 'EP001',
      account_id: 'acct_creator_synthetic_main',
      base_publish_at: FIXED_NOW,
      funnel_intent: 'trust',
      targets: ['youtube_16x9', 'linkedin_pdf_carousel', 'x_loop_gif', 'whatsapp_channel'],
      tags: ['HealthAI', 'Doctors'],
      location: 'Synthetic City, India',
      reactive_slot_count: 2,
    });
    expect(schedule.slots).toHaveLength(4);
    expect(schedule.slots.find((s) => s.target === 'whatsapp_channel')?.delivery_mode).toBe('manual_publish_ready');
    expect(schedule.slots.find((s) => s.target === 'x_loop_gif')?.delivery_mode).toBe('direct_api');
    expect(schedule.reserved_reactive_slots).toHaveLength(2);

    const ping = buildGoldenHourPing({
      episode_code: 'EP001',
      platform: 'YouTube',
      live_url: 'https://youtube.com/watch?v=syn123',
    });
    expect(ping.window_minutes).toBe(45);
    expect(ping.message).toContain('Golden Hour');
  });

  it('classifies engagement into 6 intents, detects Indian scripts, and hard-escalates clinical/legal/press messages', () => {
    expect(detectCommentLanguage('വളരെ ഉപകാരപ്രദം')).toBe('ml');
    expect(detectCommentLanguage('बहुत अच्छी जानकारी')).toBe('hi');

    const clinical = classifyEngagementMessage(
      'My father BP is 175/100, what dose of telmisartan should I give him?',
    );
    expect(clinical.intent).toBe('escalate_human_only');
    expect(clinical.suppress_auto_dm).toBe(true);
    expect(clinical.priority).toBe('urgent_human');
    expect(clinical.requires_owner_approval).toBe(true);

    const spam = classifyEngagementMessage('Click my bio link for guaranteed bitcoin crypto signals');
    expect(spam.intent).toBe('spam');
    expect(spam.suppress_auto_dm).toBe(true);

    const lead = classifyEngagementMessage('I want to hire your agency for our clinic videos');
    expect(lead.intent).toBe('lead');
    expect(lead.suppress_auto_dm).toBe(false);

    const challenge = classifyEngagementMessage('This information is incorrect, where is your proof?');
    expect(challenge.intent).toBe('disagreement');
    expect(challenge.suppress_auto_dm).toBe(true);
  });

  it('builds full Content + Audience + AI-Learning report including best posting hour and FAQ cluster follow-ups', () => {
    const report = buildFullAiLearningReport(
      [
        {
          episode_code: 'EP001',
          pillar: 'ai_in_healthcare',
          format: 'carousel_4x5',
          hook_angle: 'practical_guide',
          posting_hour_ist: 19,
          reach: 25000,
          impressions: 34000,
          views: 18000,
          three_sec_hold_pct: 74,
          avg_watch_time_sec: 280,
          likes: 1200,
          shares: 450,
          saves: 890,
          carousel_swipe_through_pct: 68,
          comments_count: 110,
          ctr_pct: 7.8,
          follower_growth: 320,
          dms_received: 65,
          enquiries_generated: 12,
          avg_response_time_minutes: 35,
          unanswered_messages: 0,
          positive_sentiment_pct: 92,
          negative_sentiment_pct: 3,
        },
        {
          episode_code: 'EP002',
          pillar: 'finance_for_doctors',
          format: 'short_9x16',
          hook_angle: 'contrarian_stat',
          posting_hour_ist: 11,
          reach: 12000,
          impressions: 16000,
          views: 9500,
          three_sec_hold_pct: 58,
          avg_watch_time_sec: 32,
          likes: 410,
          shares: 90,
          saves: 120,
          comments_count: 28,
          ctr_pct: 5.2,
          follower_growth: 85,
          dms_received: 18,
          enquiries_generated: 3,
          avg_response_time_minutes: 50,
          unanswered_messages: 0,
          positive_sentiment_pct: 88,
          negative_sentiment_pct: 4,
        },
      ],
      [
        'How do doctors de-identify clinical notes safely?',
        'Can you explain how to de-identify clinical notes before AI?',
        'Best way to de-identify clinical notes without leaking PHI?',
        'Which mic do you use?',
      ],
      { minFaqClusterSize: 3, now: FIXED_NOW },
    );

    expect(report.posts_analyzed).toBe(2);
    expect(report.best_pillar).toBe('ai_in_healthcare');
    expect(report.best_hook_angle).toBe('practical_guide');
    expect(report.most_shared_and_saved_format).toBe('carousel_4x5');
    expect(report.best_posting_hour_ist).toBe(19);
    expect(report.response_sla_24h_met).toBe(true);
    expect(report.faq_followup_suggestions).toHaveLength(1);
    expect(report.faq_followup_suggestions[0]?.question_count).toBe(3);
  });

  it('enforces adversarial hardening: path traversal, safe-zone bounds, invisible Unicode bypass, zero credit rate, and per-post average ranking', () => {
    // Finding 2: absolute/dot/trailing-slash paths rejected
    for (const badPath of ['/etc/passwd', '//tmp/out.gif', '04_final_exports/', '.', 'dir/-flag.mp4']) {
      expect(() =>
        buildLoopingMotionCardPlan({
          source_scene_mp4: badPath,
          output_gif_path: '04_final_exports/out.gif',
          output_mp4_4x5_path: '04_final_exports/out.mp4',
          preset: 'x_feed',
          headline: 'Synthetic test',
        }),
      ).toThrow(/Unsafe/i);
    }

    // Finding 4: negative/out-of-bounds safe-zone coordinates rejected
    expect(() =>
      checkVerticalSafeZones([{ id: 'neg_w', x_pct: 90, y_pct: 50, width_pct: -10, height_pct: 10 }]),
    ).toThrow(/out-of-bounds/i);
    expect(() =>
      checkVerticalSafeZones([{ id: 'offscreen', x_pct: -5, y_pct: 30, width_pct: 20, height_pct: 10 }]),
    ).toThrow(/out-of-bounds/i);

    // Finding 3: invisible Unicode / BiDi chars cannot bypass clinical escalation
    const zwBypass = classifyEngagementMessage(
      'My\u200b father BP is 175/100, what\u200b dose should I give? Book a call',
    );
    expect(zwBypass.intent).toBe('escalate_human_only');
    expect(zwBypass.suppress_auto_dm).toBe(true);
    const bidiBypass = classifyEngagementMessage('che\u202est pain — want to enroll');
    expect(bidiBypass.intent).toBe('escalate_human_only');
    expect(bidiBypass.suppress_auto_dm).toBe(true);

    // Finding 5: empty/whitespace saved-reply keywords cannot hijack replies
    const leadWithEmptySaved = classifyEngagementMessage('I want to book a call for clinic videos', [
      { id: 'bad_tpl', intent: 'lead', keywords: ['', '   ', 'a'], reply_text: 'Hijacked!' },
    ]);
    expect(leadWithEmptySaved.matched_saved_reply_id).toBeNull();

    // Finding 7: paid dubbing with credits_per_minute: 0 throws 422
    expect(() =>
      planMultiLanguageDubs({
        episode_code: 'EP001',
        target_languages: ['hi'],
        provider: 'heygen_video_translate',
        episode_duration_minutes: 10,
        credits_per_minute: 0,
        max_dubbing_credits: 10,
        translation_approved: true,
      }),
    ).toThrow(/credits_per_minute must be > 0/i);

    // Finding 8 & 10 & 11: prototype target lookup, Indic duplicate detection, and first_comment validation
    expect(() =>
      buildStaggeredPublishSchedule({
        episode_code: 'EP001',
        account_id: 'acct_creator_synthetic_main',
        base_publish_at: FIXED_NOW,
        funnel_intent: 'reach',
        targets: ['toString' as never],
      }),
    ).toThrow(/Unsupported publish target/i);

    const indicDup = detectDuplicateIdea('ഡോക്ടർമാർക്ക് എഐ എങ്ങനെ ഉപയോഗിക്കാം', [
      'ഡോക്ടർമാർക്ക് എഐ എങ്ങനെ ഉപയോഗിക്കാം',
    ]);
    expect(indicDup.is_duplicate).toBe(true);

    expect(() =>
      buildFirstComment({
        episode_code: 'EP001',
        verified_source_count: -1,
      }),
    ).toThrow(/non-negative integer/i);
    const blankKwComment = buildFirstComment({
      episode_code: 'EP001',
      lead_magnet_keyword: '   ',
      verified_source_count: 2,
    });
    expect(blankKwComment).not.toContain('Comment ""');

    // Finding 6 & 9: per-post average wins over high-volume low-performing bucket, and sentiment > 100 throws CreatorPolishError
    const lowPost = (ep: string) => ({
      episode_code: ep,
      pillar: 'wellness_healthcare' as const,
      format: 'short_9x16' as const,
      hook_angle: 'practical_guide' as const,
      posting_hour_ist: 11,
      reach: 10000,
      impressions: 12000,
      views: 4000,
      three_sec_hold_pct: 20,
      avg_watch_time_sec: 15,
      likes: 50,
      shares: 5,
      saves: 5,
      comments_count: 2,
      ctr_pct: 2,
      follower_growth: 5,
      dms_received: 1,
      enquiries_generated: 0,
      avg_response_time_minutes: 30,
      unanswered_messages: 0,
      positive_sentiment_pct: 80,
      negative_sentiment_pct: 10,
    });
    const avgReport = buildFullAiLearningReport(
      [
        ...Array.from({ length: 15 }, (_, i) => lowPost(`EP1${String(i).padStart(2, '0')}`)),
        {
          ...lowPost('EP013'),
          pillar: 'ai_in_healthcare',
          hook_angle: 'contrarian_stat',
          posting_hour_ist: 19,
          three_sec_hold_pct: 80,
          ctr_pct: 12,
          shares: 40,
          saves: 60,
          enquiries_generated: 4,
        },
      ],
      ['वीडियो कैसे बनाएं?', 'वीडियो कैसे बनाएं?', 'वीडियो कैसे बनाएं?'],
      { minFaqClusterSize: 3, now: FIXED_NOW },
    );
    expect(avgReport.best_pillar).toBe('ai_in_healthcare');
    expect(avgReport.best_hook_angle).toBe('contrarian_stat');
    expect(avgReport.best_posting_hour_ist).toBe(19);
    // Hindi combining marks preserved in FAQ clustering
    expect(avgReport.faq_followup_suggestions).toHaveLength(1);
    expect(avgReport.faq_followup_suggestions[0]?.question_count).toBe(3);

    // Unrounded SLA check: 1440.04 min exceeds 1440 min (24h)
    const slaBreach = buildFullAiLearningReport(
      [{ ...lowPost('EP015'), avg_response_time_minutes: 1440.04 }],
      [],
      { now: FIXED_NOW },
    );
    expect(slaBreach.response_sla_24h_met).toBe(false);
    expect(slaBreach.actionable_insights.some((i) => i.includes('SLA alert'))).toBe(true);

    // Tamil combining marks preserved in duplicate title detection
    expect(detectDuplicateIdea('நீரிழிவு நோய்', ['நீரிழிவு நோய்']).is_duplicate).toBe(true);

    // Canonical DM keyword normalization matches emitted first_comment keyword
    const canonicalFirst = buildFirstComment({
      episode_code: 'EP001',
      lead_magnet_keyword: "AI'GUIDE",
      verified_source_count: 2,
    });
    expect(canonicalFirst).toContain('Comment "AIGUIDE"');
    expect(assertDmTriggerArmedBeforePublish("AI'GUIDE", ['AIGUIDE']).keyword).toBe('AIGUIDE');

    // Invisible U+2060 & U+034F cannot bypass clinical escalation
    expect(classifyEngagementMessage('I have che\u2060st pain, contact me').intent).toBe('escalate_human_only');
    expect(classifyEngagementMessage('I have che\u034fst pain, contact me').intent).toBe('escalate_human_only');

    // Ordinary clinical phrasing, plural press, and Hindi clinical questions escalate fail-closed;
    // course requests remain commercial leads
    expect(classifyEngagementMessage('Can I take metformin while pregnant?').intent).toBe('escalate_human_only');
    expect(classifyEngagementMessage('Can I take your course? Please share the course link').intent).toBe('lead');
    expect(classifyEngagementMessage('मुझे सीने में दर्द है, क्या करूँ?').intent).toBe('escalate_human_only');
    expect(classifyEngagementMessage('We are journalists requesting an interview').intent).toBe('escalate_human_only');

    // NFC vs NFD Unicode normalization clusters café and cafe\u0301 together,
    // and weighted response times reflect responses_sent counts
    const weightedSla = buildFullAiLearningReport(
      [
        { ...lowPost('EP016'), responses_sent: 99, avg_response_time_minutes: 2880 },
        { ...lowPost('EP017'), responses_sent: 1, avg_response_time_minutes: 0 },
      ],
      ['Best café habits for doctors?', 'Best cafe\u0301 habits for doctors?', 'Best café habits for doctors?'],
      { minFaqClusterSize: 3, now: FIXED_NOW },
    );
    expect(weightedSla.avg_response_time_minutes).toBe(2851.2);
    expect(weightedSla.response_sla_24h_met).toBe(false);
    expect(weightedSla.faq_followup_suggestions).toHaveLength(1);

    expect(() =>
      buildFullAiLearningReport(
        [{ ...lowPost('EP014'), positive_sentiment_pct: 90, negative_sentiment_pct: 30 }],
        [],
        { now: FIXED_NOW },
      ),
    ).toThrow(/positive_sentiment_pct \+ negative_sentiment_pct/i);
  });
});
