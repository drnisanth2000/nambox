// End-to-end test suite for NamBox Creator Pack (Block 6 — Book/Course/Skill Compilers & Agency Onboarding).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compilePlaylistToAstroCoursePage,
  compilePlaylistToBookManuscript,
  compilePlaylistToSkillPack,
  onboardAgencyClientWorkspace,
  type PlaylistEpisodeSource,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

const SAMPLE_EPISODES: PlaylistEpisodeSource[] = [
  {
    episode_code: 'EP002',
    module_number: 2,
    title: 'Structured Templates Without PHI Leakage',
    pillar: 'ai_in_healthcare',
    markdown_body: 'Use local de-identification before drafting structured clinical summaries.',
    verified_citations: [
      {
        id: 'SYN-DPDP-2026',
        title: 'Synthetic Guide to India DPDP Act Compliance',
        publication: 'Synthetic Digital Health Policy Review',
        year: 2026,
        locator: 'Chapter 4, p. 42',
        url_or_doi: 'https://example-domain.test/doi/10.0000/syn-dpdp-2026',
      },
    ],
    citation_check_passed: true,
    disclaimer: 'Educational content only — not personal medical advice.',
  },
  {
    episode_code: 'EP001',
    module_number: 1,
    title: 'Privacy-First Literature Synthesis for Busy Doctors',
    pillar: 'ai_in_healthcare',
    markdown_body: 'Strip all 18 Safe Harbor identifiers before external synthesis and verify every citation.',
    verified_citations: [
      {
        id: 'SYN-HIPAA-2026',
        title: 'Synthetic Clinical De-Identification Standards',
        publication: 'Journal of Synthetic Health Informatics',
        year: 2026,
        locator: 'Section 3.2, p. 14',
        url_or_doi: 'https://example-domain.test/doi/10.0000/syn-hipaa-2026',
      },
    ],
    citation_check_passed: true,
    disclaimer: 'Educational content only — not personal medical advice.',
  },
];

describe('Creator Pack Block 6 — Book/Course/Skill Compilers & Multi-Client Agency Onboarding', () => {
  it('compiles a verified playlist into a KDP/Pothi book manuscript + unified bibliography and AI Skill Pack', () => {
    const book = compilePlaylistToBookManuscript(
      {
        playlist_id: 'PL-AI-FOR-DOCTORS',
        book_title: 'AI Workflow Mastery for Busy Doctors',
        subtitle: 'Evidence-Backed, Privacy-First Clinical Admin Playbook',
        author_name: 'Dr. Synthetic Author',
        author_credentials: 'MD, Digital Health Educator',
        price_paise: 49900, // ₹499
        episodes: SAMPLE_EPISODES,
      },
      { now: FIXED_NOW },
    );

    expect(book.chapter_count).toBe(2);
    expect(book.total_citations).toBe(2);
    expect(book.price_display).toBe('₹499');
    expect(book.requires_owner_approval).toBe(true);
    // Chapter 1 must be module_number 1 (EP001), even though passed second
    const ch1Idx = book.manuscript_markdown.indexOf('Chapter 1: Privacy-First Literature Synthesis');
    const ch2Idx = book.manuscript_markdown.indexOf('Chapter 2: Structured Templates Without PHI Leakage');
    expect(ch1Idx).toBeGreaterThan(-1);
    expect(ch2Idx).toBeGreaterThan(ch1Idx);
    expect(book.manuscript_markdown).toContain('Verified References & Bibliography');

    const skill = compilePlaylistToSkillPack(
      {
        playlist_id: 'PL-AI-FOR-DOCTORS',
        book_title: 'AI Workflow Mastery for Busy Doctors',
        subtitle: 'Reusable zero-PHI clinical admin workflows',
        author_name: 'Dr. Synthetic Author',
        author_credentials: 'MD',
        price_paise: 99900,
        episodes: SAMPLE_EPISODES,
      },
      { now: FIXED_NOW },
    );
    expect(skill.skill_slug).toBe('ai-workflow-mastery-for-busy-doctors');
    expect(skill.skill_md).toContain('---');
    expect(skill.requires_owner_approval).toBe(true);
  });

  it('compiles an Astro Course Sales Page with valid Course JSON-LD and blocks unverified citations or unsafe checkout URLs', () => {
    const course = compilePlaylistToAstroCoursePage(
      {
        course_slug: 'ai-workflow-mastery-doctors',
        course_title: 'AI Workflow Mastery for Doctors </script>',
        subtitle: 'Save 5 hours a week with zero-PHI clinical workflows',
        instructor_name: 'Dr. Synthetic Author',
        price_paise: 1_499_900, // ₹14,999
        checkout_provider: 'razorpay',
        checkout_url: 'https://rzp.example-domain.test/l/ai-doctors',
        episodes: SAMPLE_EPISODES,
      },
      { now: FIXED_NOW },
    );

    expect(course.file_path).toBe('src/content/courses/ai-workflow-mastery-doctors.mdx');
    expect(course.price_display).toBe('₹14,999');
    expect(course.requires_owner_approval).toBe(true);
    // Verify JSON-LD script block parses cleanly and escaped `</script>`
    const ldMatch = course.mdx_content.match(
      /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
    );
    expect(ldMatch).not.toBeNull();
    const parsedLd = JSON.parse(ldMatch![1]!) as { '@type': string; offers: { price: number; priceCurrency: string } };
    expect(parsedLd['@type']).toBe('Course');
    expect(parsedLd.offers.price).toBe(14999);
    expect(parsedLd.offers.priceCurrency).toBe('INR');

    // Fail closed if ANY episode failed citation verification (Decisions 45–47)
    const unverifiedEpisodes = [
      SAMPLE_EPISODES[0]!,
      { ...SAMPLE_EPISODES[1]!, citation_check_passed: false },
    ];
    expect(() =>
      compilePlaylistToBookManuscript({
        playlist_id: 'PL-UNVERIFIED',
        book_title: 'Blocked Book',
        subtitle: 'Must fail closed',
        author_name: 'Dr. Test',
        author_credentials: 'MD',
        price_paise: 49900,
        episodes: unverifiedEpisodes,
      }),
    ).toThrow(/citation verification/i);

    expect(() =>
      compilePlaylistToAstroCoursePage({
        course_slug: 'blocked-course',
        course_title: 'Blocked Course',
        subtitle: 'Must fail closed',
        instructor_name: 'Dr. Test',
        price_paise: 99900,
        checkout_provider: 'zoho_billing',
        checkout_url: 'https://checkout.example-domain.test/c/1',
        episodes: unverifiedEpisodes,
      }),
    ).toThrow(/citation verification/i);

    // Unsafe checkout URL rejected
    expect(() =>
      compilePlaylistToAstroCoursePage({
        course_slug: 'bad-url-course',
        course_title: 'Bad URL Course',
        subtitle: 'Must reject http',
        instructor_name: 'Dr. Test',
        price_paise: 99900,
        checkout_provider: 'razorpay',
        checkout_url: 'http://127.0.0.1/pay',
        episodes: SAMPLE_EPISODES,
      }),
    ).toThrow();
  });

  it('onboards a new agency client via 10-question interview into an isolated workspace with fail-closed avatar config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b6-'));
    try {
      const interview = {
        client_name: 'Sunrise Cardiology Clinic',
        client_slug: 'sunrise-cardiology',
        contact_name: 'Dr. Arvind Menon',
        contact_email: 'arvind@example.test',
        province_or_city: 'Kochi',
        primary_pillars: ['wellness_healthcare', 'ai_in_healthcare'],
        visual_theme: 'vox_paper',
        brand_primary_hex: '#2A7B6F',
        monthly_episode_cadence: 8,
        heygen_credit_cap_per_episode: 80,
      };

      const res = await onboardAgencyClientWorkspace(interview, root, { now: FIXED_NOW });
      expect(res.workspace_rel_dir).toBe('clients/sunrise-cardiology');
      expect(res.written_files).toEqual([
        '00_brand_identity/brand_guide.json',
        '00_brand_identity/avatar_config.json',
        '00_brand_identity/client_profile.json',
      ]);

      const st = await stat(join(res.workspace_abs_dir, '99_archive/2027'));
      expect(st.isDirectory()).toBe(true);

      const avatar = JSON.parse(
        await readFile(join(res.workspace_abs_dir, '00_brand_identity/avatar_config.json'), 'utf8'),
      ) as { avatar_id: string; client_likeness_consent_recorded: boolean; monthly_credit_budget: number };
      expect(avatar.avatar_id).toBe('unconfigured');
      expect(avatar.client_likeness_consent_recorded).toBe(false);
      expect(avatar.monthly_credit_budget).toBe(640);

      // Second onboarding for same slug fails with 409 (never clobbers existing client)
      await expect(onboardAgencyClientWorkspace(interview, root, { now: FIXED_NOW })).rejects.toMatchObject({
        status: 409,
        code: 'client_workspace_exists',
      });

      // Traversal slug rejected at schema boundary
      await expect(
        onboardAgencyClientWorkspace({ ...interview, client_slug: '../escape' }, root),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_client_interview' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
