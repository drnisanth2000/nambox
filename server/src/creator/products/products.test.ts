// End-to-end test suite for NamBox Creator Pack (Block 6 — Book/Course/Skill Compilers & Agency Onboarding).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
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
    expect(skill.skill_md).toContain('## Important Disclaimers');
    expect(skill.skill_md).toContain('Educational content only');
    expect(skill.skill_md).toContain('## Verified References');
    expect(skill.skill_md).toContain('[1] **Synthetic Clinical De-Identification Standards**');
    expect(skill.requires_owner_approval).toBe(true);

    // Conflicting citation ID across two episodes must fail with 422
    expect(() =>
      compilePlaylistToBookManuscript({
        playlist_id: 'PL-CONFLICT',
        book_title: 'Conflicting Citation Book',
        subtitle: 'Must reject conflicting IDs',
        author_name: 'Dr. Test',
        author_credentials: 'MD',
        price_paise: 49900,
        episodes: [
          SAMPLE_EPISODES[0]!,
          {
            ...SAMPLE_EPISODES[1]!,
            verified_citations: [
              {
                ...SAMPLE_EPISODES[1]!.verified_citations[0]!,
                id: 'SYN-DPDP-2026', // Same ID as EP002, different source!
              },
            ],
          },
        ],
      }),
    ).toThrow(/Conflicting citation ID/i);
  });

  it('compiles an Astro Course Sales Page with safe is:inline JSON-LD, MDX escaping, exact paise precision, and blocks unverified/duplicate episodes', () => {
    const course = compilePlaylistToAstroCoursePage(
      {
        course_slug: 'ai-workflow-mastery-doctors',
        course_title: 'AI Workflow Mastery {process.env} </script>',
        subtitle: 'import evil from "./x"; [Read more](javascript:alert%281%29) <img src=x onerror=1>',
        instructor_name: 'Dr. Synthetic Author',
        price_paise: 1_499_950, // ₹14,999.50
        checkout_provider: 'razorpay',
        checkout_url: 'https://rzp.example-domain.test/l/ai-doctors',
        episodes: SAMPLE_EPISODES,
      },
      { now: FIXED_NOW },
    );

    expect(course.file_path).toBe('src/content/courses/ai-workflow-mastery-doctors.mdx');
    expect(course.price_display).toBe('₹14,999.50');
    expect(course.requires_owner_approval).toBe(true);
    // MDX markdown body (after frontmatter & JSON-LD script) must escape `<`, `>`, `[`, `]`, `{`, `}` and neutralize leading `import`
    const mdxMarkdown = course.mdx_content.replace(/^---\n[\s\S]+?\n---\n[\s\S]*?<script[^>]*\/>\n/, '');
    expect(mdxMarkdown).toContain('# AI Workflow Mastery &#123;process.env&#125; &lt;/script&gt;');
    expect(mdxMarkdown).toContain('&#8203;import evil');
    expect(mdxMarkdown).toContain('&#91;Read more&#93;');
    expect(mdxMarkdown).not.toContain('[Read more](javascript:');
    expect(mdxMarkdown).not.toContain('<img src=x');

    // Verify `is:inline set:html={...}` JSON-LD parses cleanly
    const ldMatch = course.mdx_content.match(
      /<script type="application\/ld\+json" is:inline set:html=\{("(?:\\.|[^"\\])*")\} \/>/,
    );
    expect(ldMatch).not.toBeNull();
    const jsonLdStr = JSON.parse(ldMatch![1]!) as string;
    const parsedLd = JSON.parse(jsonLdStr) as { '@type': string; offers: { price: string; priceCurrency: string } };
    expect(parsedLd['@type']).toBe('Course');
    expect(parsedLd.offers.price).toBe('14999.50');
    expect(parsedLd.offers.priceCurrency).toBe('INR');

    // Fail closed if verified_citations is empty EVEN when citation_check_passed is true!
    const emptyCiteEpisodes = [
      SAMPLE_EPISODES[0]!,
      { ...SAMPLE_EPISODES[1]!, citation_check_passed: true, verified_citations: [] },
    ];
    expect(() =>
      compilePlaylistToBookManuscript({
        playlist_id: 'PL-EMPTY-CITE',
        book_title: 'Blocked Book',
        subtitle: 'Must fail closed',
        author_name: 'Dr. Test',
        author_credentials: 'MD',
        price_paise: 49900,
        episodes: emptyCiteEpisodes,
      }),
    ).toThrow(/citation/i);

    // Reject duplicate module_number
    expect(() =>
      compilePlaylistToAstroCoursePage({
        course_slug: 'dup-mod-course',
        course_title: 'Duplicate Module Course',
        subtitle: 'Must fail closed',
        instructor_name: 'Dr. Test',
        price_paise: 99900,
        checkout_provider: 'zoho_billing',
        checkout_url: 'https://checkout.example-domain.test/c/1',
        episodes: [
          SAMPLE_EPISODES[0]!,
          { ...SAMPLE_EPISODES[1]!, module_number: 2 },
        ],
      }),
    ).toThrow(/Duplicate module_number/i);

    // Reject `{` in checkout_url (MDX JSX injection) and bidi-only strings
    expect(() =>
      compilePlaylistToAstroCoursePage({
        course_slug: 'bad-url-course',
        course_title: 'Bad URL Course',
        subtitle: 'Must reject braces in URL',
        instructor_name: 'Dr. Test',
        price_paise: 99900,
        checkout_provider: 'razorpay',
        checkout_url: 'https://rzp.example-domain.test/pay?a={1+1}',
        episodes: SAMPLE_EPISODES,
      }),
    ).toThrow();

    expect(() =>
      compilePlaylistToBookManuscript({
        playlist_id: 'PL-BIDI',
        book_title: '\u202e\u202e\u202e',
        subtitle: 'Valid subtitle',
        author_name: 'Dr. Test',
        author_credentials: 'MD',
        price_paise: 49900,
        episodes: SAMPLE_EPISODES,
      }),
    ).toThrow();
  });

  it('onboards agency clients atomically (race-free 409, 0o700/0o600 perms, valid year, symlink block, and client_name<=120)', async () => {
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

      // Concurrent onboarding calls: exactly 1 succeeds and 1 rejects with 409
      const settled = await Promise.allSettled([
        onboardAgencyClientWorkspace(interview, root, { now: FIXED_NOW }),
        onboardAgencyClientWorkspace(interview, root, { now: FIXED_NOW }),
      ]);
      const fulfilled = settled.filter((s) => s.status === 'fulfilled');
      const rejected = settled.filter((s) => s.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'client_workspace_exists',
      });

      const res = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof onboardAgencyClientWorkspace>>>).value;
      const dirSt = await stat(res.workspace_abs_dir);
      expect(dirSt.mode & 0o777).toBe(0o700);
      const fileSt = await stat(join(res.workspace_abs_dir, '00_brand_identity/client_profile.json'));
      expect(fileSt.mode & 0o777).toBe(0o600);

      const avatar = JSON.parse(
        await readFile(join(res.workspace_abs_dir, '00_brand_identity/avatar_config.json'), 'utf8'),
      ) as { avatar_id: string; client_likeness_consent_recorded: boolean };
      expect(avatar.avatar_id).toBe('unconfigured');
      expect(avatar.client_likeness_consent_recorded).toBe(false);

      // Invalid year (NaN / traversal string) rejected with 422 invalid_year
      await expect(
        onboardAgencyClientWorkspace({ ...interview, client_slug: 'bad-year-client' }, root, {
          year: Number.NaN,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_year' });
      await expect(
        onboardAgencyClientWorkspace({ ...interview, client_slug: 'trav-year-client' }, root, {
          year: '../../../escape' as unknown as number,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_year' });

      // client_name > 120 chars rejected (matches BrandGuideSchema)
      await expect(
        onboardAgencyClientWorkspace(
          { ...interview, client_slug: 'long-name-client', client_name: 'A'.repeat(121) },
          root,
        ),
      ).rejects.toMatchObject({ status: 422, code: 'invalid_client_interview' });

      // Pre-existing symlink at clients/<slug> rejected with 422 path_escape
      const outside = await mkdtemp(join(tmpdir(), 'nambox-outside-b6-'));
      try {
        await symlink(outside, join(root, 'clients', 'symlink-client'));
        await expect(
          onboardAgencyClientWorkspace({ ...interview, client_slug: 'symlink-client' }, root),
        ).rejects.toMatchObject({ status: 422, code: 'path_escape' });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
