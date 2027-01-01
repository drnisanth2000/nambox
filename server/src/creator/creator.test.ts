// End-to-end test suite for NamBox Creator Pack (Block 1)
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixtures } from '../../../web/src/api/standin/fixtures.js';
import { StandInApi } from '../../../web/src/api/standin/StandInApi.js';
import { checkActionParams } from '../../../web/src/api/core/actions.js';
import { createApp } from '../app.js';
import {
  buildDefaultAffiliateCatalog,
  buildDefaultAvatarConfig,
  buildDefaultBrandGuide,
  buildEpisodeDocxBuffer,
  buildEpisodeFolderPlan,
  createApiBackedCreatorPackStore,
  createInMemoryCreatorPackStore,
  CreatorPackService,
  MASTER_PRODUCTION_TABLE_HEADERS,
  scaffoldCreatorWorkspace,
  verifyStoryboardCitations,
  type CitationSource,
  type EpisodeIdeaInput,
} from './index.js';

const SAMPLE_TITLE = '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy';

const SYNTHETIC_SOURCES: CitationSource[] = [
  {
    id: 'SYN-HIPAA-2026',
    title: 'Synthetic Clinical De-Identification Standards for Outpatient Workflows',
    authors: 'Dr. Meera Nair, Dr. Arun Kumar',
    publication: 'Journal of Synthetic Health Informatics',
    year: 2026,
    locator: 'Section 3.2, p. 14',
    url_or_doi: 'https://example-domain.test/doi/10.0000/syn-hipaa-2026',
    passage_text:
      'Removing all 18 Safe Harbor identifiers prior to external language-model drafting eliminates direct patient re-identification while preserving clinical utility for literature synthesis.',
    status: 'verified',
  },
  {
    id: 'SYN-DPDP-2026',
    title: 'Synthetic Guide to India DPDP Act Compliance in Private Clinics',
    authors: 'Rakesh Verma',
    publication: 'Synthetic Digital Health Policy Review',
    year: 2026,
    locator: 'Chapter 4, p. 42',
    url_or_doi: 'https://example-domain.test/doi/10.0000/syn-dpdp-2026',
    passage_text:
      'Data fiduciaries in clinical settings should enforce human-in-the-loop approval before any externally drafted communication or document leaves the clinic boundary.',
    status: 'verified',
  },
  {
    id: 'SYN-WORKFLOW-2026',
    title: 'Measuring Physician Administrative Time Savings from Structured Templates',
    authors: 'Dr. Kavita Rao',
    publication: 'Synthetic Outpatient Operations Quarterly',
    year: 2026,
    locator: 'Table 2, p. 88',
    url_or_doi: 'https://example-domain.test/doi/10.0000/syn-workflow-2026',
    passage_text:
      'Clinicians using structured de-identified templates and automated citation checks reduced after-hours documentation load by 38% without increasing error rates.',
    status: 'verified',
  },
];

function buildSampleIdea(overrides: Partial<EpisodeIdeaInput> = {}): EpisodeIdeaInput {
  return {
    episode_number: 1,
    title: SAMPLE_TITLE,
    pillar: 'ai_in_healthcare',
    visual_theme: 'vox_paper',
    idea_notes:
      'Walk busy clinicians through three safe, zero-PHI ways to use AI today: de-identified literature synthesis, structured clinical-admin templates, and code-checked citations before approving any output.',
    target_duration_minutes: 8,
    year: 2027,
    sources: SYNTHETIC_SOURCES,
    brand_deal: {
      is_brand_deal: false,
      disclosure_attached: false,
    },
    sgi_disclosure_attached: true,
    course_or_book_module: {
      playlist_id: 'PL-AI-FOR-DOCTORS',
      course_or_book_title: 'AI Workflow Mastery for Busy Doctors',
      module_number: 1,
      lead_magnet_keyword: 'AIGUIDE',
    },
    target_platforms: ['youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'],
    ...overrides,
  };
}

describe('Creator Pack Block 1 — end-to-end sample episode', () => {
  it('scaffolds the exact cloud folder tree and brand/avatar/affiliate JSON files', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'nambox-creator-'));
    try {
      const plan = buildEpisodeFolderPlan(1, SAMPLE_TITLE, 2027);
      expect(plan.episode_code).toBe('EP001');
      expect(plan.episode_dir).toBe(
        '02_active_episodes/EP001_3-practical-ways-busy-doctors-can-use-ai-today-without-risking-patient-privacy',
      );
      expect(plan.archive_dir).toBe(
        '99_archive/2027/EP001_3-practical-ways-busy-doctors-can-use-ai-today-without-risking-patient-privacy',
      );

      const res = await scaffoldCreatorWorkspace(tempDir, { episodePlan: plan });
      expect(res.written_files).toEqual([
        '00_brand_identity/brand_guide.json',
        '00_brand_identity/avatar_config.json',
        '00_brand_identity/affiliate_catalog.json',
      ]);

      for (const rel of [
        '00_brand_identity/logos',
        '00_brand_identity/intro_outro',
        '00_brand_identity/sfx_and_music',
        '01_inbox_ideas',
        `${plan.episode_dir}/02_raw_assets/images`,
        `${plan.episode_dir}/02_raw_assets/videos`,
        `${plan.episode_dir}/02_raw_assets/audio`,
        `${plan.episode_dir}/03_vox_scenes`,
        `${plan.episode_dir}/04_final_exports`,
        '99_archive/2027',
      ]) {
        const st = await stat(join(tempDir, rel));
        expect(st.isDirectory()).toBe(true);
      }

      const brand = JSON.parse(await readFile(join(tempDir, '00_brand_identity/brand_guide.json'), 'utf8'));
      expect(brand.visual_theme).toBe('vox_paper');
      expect(brand.audio_policy.commercial_music_forbidden).toBe(true);
      expect(brand.audio_policy.voice_lufs).toBe(-14);
      expect(brand.audio_policy.sfx_db).toBe(-24);
      expect(brand.audio_policy.music_ducked_db).toBe(-30);
      expect(brand.pillars).toHaveLength(4);

      const avatar = JSON.parse(await readFile(join(tempDir, '00_brand_identity/avatar_config.json'), 'utf8'));
      expect(avatar.avatar_model).toBe('avatar_6');
      expect(avatar.voice_engine).toBe('heygen_professional_voice_clone');
      expect(avatar.monthly_credit_budget).toBe(1000);

      const catalog = JSON.parse(await readFile(join(tempDir, '00_brand_identity/affiliate_catalog.json'), 'utf8'));
      expect(catalog.products.length).toBeGreaterThanOrEqual(2);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('runs the full HTTP + Proposal Card flow end-to-end with A/B packaging, SGI, affiliates, and course module', async () => {
    const fixedNow = new Date('2027-01-01T12:00:00Z');
    const api = new StandInApi({ store: await buildFixtures(fixedNow) });
    const service = new CreatorPackService({
      store: createApiBackedCreatorPackStore(api),
      avatarConfig: buildDefaultAvatarConfig(),
      affiliateCatalog: buildDefaultAffiliateCatalog(),
      now: () => new Date('2027-01-01T12:00:00Z'),
    });
    const app = createApp({
      records: api,
      creator: { service },
    });

    const brandRes = await app.request('/api/v1/creator/brand-identity');
    expect(brandRes.status).toBe(200);
    const brandJson = await brandRes.json() as {
      brand_guide: { language: string; visual_theme: string };
      avatar_configured: boolean;
      avatar_config: { provider: string };
      affiliate_catalog: { products: unknown[] };
    };
    expect(brandJson.brand_guide.language).toBe('en');
    expect(brandJson.brand_guide.visual_theme).toBe('vox_paper');
    expect(brandJson.avatar_configured).toBe(true);
    expect(brandJson.avatar_config.provider).toBe('heygen_pro');
    expect(brandJson.affiliate_catalog.products.length).toBeGreaterThan(0);

    const draftRes = await app.request('/api/v1/creator/episodes/draft', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'Idempotency-Key': 'ep001-draft-retry-test',
      },
      body: JSON.stringify(buildSampleIdea()),
    });
    expect(draftRes.status).toBe(201);
    const draft = await draftRes.json() as {
      episode_id: string;
      approval_eligible: boolean;
      blocking_reasons: string[];
      storyboard_sha256: string;
      docx_sha256: string;
      docx_size_bytes: number;
      storyboard: {
        episode_code: string;
        visual_theme: string;
        synthetic_media: { contains_synthetic_media: boolean; sgi_disclosure_attached: boolean; youtube_altered_content_flag: boolean };
        packaging_variants: Array<{ variant: string; title: string; thumbnail_hook: string }>;
        affiliate_placements: Array<{ product_id: string; affiliate_url: string }>;
        course_or_book_module: { playlist_id: string; module_number: number; lead_magnet_keyword: string } | null;
        metrics: {
          scene_count: number;
          avatar_screen_ratio: number;
          estimated_heygen_credits: number;
          within_credit_cap: boolean;
        };
        citation_report: { passed: boolean; verified_claims: number; failed_claims: number };
      };
      proposal: { id: string; action_type: string; state: string; action_hash: string } | null;
    };

    expect(draft.approval_eligible).toBe(true);
    expect(draft.blocking_reasons).toEqual([]);
    expect(draft.storyboard.episode_code).toBe('EP001');
    expect(draft.storyboard.visual_theme).toBe('vox_paper');
    expect(draft.storyboard.packaging_variants).toHaveLength(3);
    expect(draft.storyboard.synthetic_media.contains_synthetic_media).toBe(true);
    expect(draft.storyboard.synthetic_media.sgi_disclosure_attached).toBe(true);
    expect(draft.storyboard.synthetic_media.youtube_altered_content_flag).toBe(true);
    expect(draft.storyboard.affiliate_placements.length).toBeGreaterThanOrEqual(1);
    expect(draft.storyboard.course_or_book_module?.lead_magnet_keyword).toBe('AIGUIDE');
    expect(draft.storyboard.metrics.scene_count).toBe(8);
    expect(draft.storyboard.metrics.avatar_screen_ratio).toBeGreaterThanOrEqual(0.3);
    expect(draft.storyboard.metrics.avatar_screen_ratio).toBeLessThanOrEqual(0.4);
    expect(draft.storyboard.metrics.within_credit_cap).toBe(true);
    expect(draft.storyboard.citation_report.passed).toBe(true);
    expect(draft.storyboard.citation_report.verified_claims).toBe(3);
    expect(draft.proposal).not.toBeNull();
    expect(draft.proposal?.action_type).toBe('creator.approve_production');

    const sbRes = await app.request(`/api/v1/creator/episodes/${draft.episode_id}/storyboard.json`);
    expect(sbRes.status).toBe(200);
    const sbJson = await sbRes.json() as { scenes: unknown[]; packaging_variants: unknown[] };
    expect(sbJson.scenes).toHaveLength(8);
    expect(sbJson.packaging_variants).toHaveLength(3);

    const docxRes = await app.request(`/api/v1/creator/episodes/${draft.episode_id}/script.docx`);
    expect(docxRes.status).toBe(200);
    expect(docxRes.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(docxRes.headers.get('x-content-sha256')).toBe(draft.docx_sha256);

    const docxBytes = Buffer.from(await docxRes.arrayBuffer());
    expect(docxBytes.readUInt32LE(0)).toBe(0x04034b50);
    const docxUtf8 = docxBytes.toString('utf8');
    expect(docxUtf8).toContain('[Content_Types].xml');
    expect(docxUtf8).toContain('word/document.xml');
    expect(docxUtf8).toContain('1. Episode Metadata');
    expect(docxUtf8).toContain('2. A/B Packaging Variants (YouTube Test &amp; Compare)');
    expect(docxUtf8).toContain('3. Narration Script');
    expect(docxUtf8).toContain('4. Citation Check Report');
    expect(docxUtf8).toContain('5. Affiliate Placements (ASCI/FTC Disclosed)');
    expect(docxUtf8).toContain('6. Master Production Table');
    expect(docxUtf8).toContain('AIGUIDE');
    expect(docxUtf8).toContain('<w:tbl>');
    for (const colHeader of MASTER_PRODUCTION_TABLE_HEADERS) {
      expect(docxUtf8).toContain(colHeader);
    }

    const approved = await api.approveAction(
      draft.proposal!.id,
      draft.proposal!.action_hash,
      'approve-ep001-test',
    );
    expect(approved.state).toBe('approved');
  });

  it('blocks production proposal when citations fail (retracted source or mismatched quote)', async () => {
    const retractedSources: CitationSource[] = [
      { ...SYNTHETIC_SOURCES[0]!, status: 'retracted' },
      SYNTHETIC_SOURCES[1]!,
    ];
    const service = new CreatorPackService({
      store: createInMemoryCreatorPackStore(),
      now: () => new Date('2027-01-01T12:00:00Z'),
    });

    const result = await service.createEpisodeDraft(buildSampleIdea({ sources: retractedSources }));
    expect(result.approval_eligible).toBe(false);
    expect(result.proposal).toBeNull();
    expect(result.storyboard.citation_report.passed).toBe(false);
    expect(result.blocking_reasons.some((r) => r.includes('Citation check failed'))).toBe(true);

    const badReport = verifyStoryboardCitations({
      pillar: 'ai_in_healthcare',
      scenes: result.storyboard.scenes,
      sources: SYNTHETIC_SOURCES,
      claims: [
        {
          claim_text: 'Fabricated quote test',
          citation_id: 'SYN-HIPAA-2026',
          quoted_excerpt: 'This sentence does not exist anywhere in the stored passage.',
          scene_number: 2,
        },
      ],
    });
    expect(badReport.passed).toBe(false);
    expect(badReport.failed_claims).toBe(1);
  });

  it('blocks brand-deal episodes missing ASCI/FTC disclosure and synthetic media missing ASCI SGI disclosure', async () => {
    const service = new CreatorPackService({
      store: createInMemoryCreatorPackStore(),
      now: () => new Date('2027-01-01T12:00:00Z'),
    });

    const blockedBrand = await service.createEpisodeDraft(
      buildSampleIdea({
        brand_deal: {
          is_brand_deal: true,
          sponsor_name: 'Synthetic MedTech Co',
          disclosure_attached: false,
        },
      }),
    );
    expect(blockedBrand.approval_eligible).toBe(false);
    expect(blockedBrand.proposal).toBeNull();
    expect(blockedBrand.blocking_reasons.some((r) => r.includes('ASCI'))).toBe(true);

    const blockedSgi = await service.createEpisodeDraft(
      buildSampleIdea({ sgi_disclosure_attached: false }),
    );
    expect(blockedSgi.approval_eligible).toBe(false);
    expect(blockedSgi.proposal).toBeNull();
    expect(blockedSgi.blocking_reasons.some((r) => r.includes('ASCI SGI'))).toBe(true);

    const baseParams = {
      episode_id: '01950000-0000-7000-8000-000000000001',
      episode_code: 'EP001',
      title: SAMPLE_TITLE,
      pillar: 'ai_in_healthcare',
      visual_theme: 'vox_paper',
      folder_path: '02_active_episodes/EP001_sample',
      scene_count: 8,
      total_duration_seconds: 480,
      avatar_screen_ratio: 0.36,
      estimated_heygen_credits: 57.6,
      max_credits_per_episode: 85,
      citation_check_passed: true,
      verified_citations: 3,
      is_brand_deal: false,
      disclosure_attached: false,
      contains_synthetic_media: true,
      sgi_disclosure_attached: true,
      affiliate_count: 2,
      storyboard_sha256: 'a'.repeat(64),
      docx_sha256: 'b'.repeat(64),
      target_platforms: ['youtube_16x9'],
    };

    expect(() =>
      checkActionParams('creator.approve_production', {
        ...baseParams,
        is_brand_deal: true,
        disclosure_attached: false,
      }),
    ).toThrow(/ASCI/);

    expect(() =>
      checkActionParams('creator.approve_production', {
        ...baseParams,
        contains_synthetic_media: true,
        sgi_disclosure_attached: false,
      }),
    ).toThrow(/ASCI SGI/);
  });

  it('blocks production proposal when estimated HeyGen credits exceed episode spending cap or Kill Switch is ON', async () => {
    const tightAvatar = {
      ...buildDefaultAvatarConfig(),
      max_credits_per_episode: 10,
    };
    const overCapService = new CreatorPackService({
      store: createInMemoryCreatorPackStore(),
      brandGuide: buildDefaultBrandGuide(),
      avatarConfig: tightAvatar,
    });
    const overCap = await overCapService.createEpisodeDraft(buildSampleIdea());
    expect(overCap.approval_eligible).toBe(false);
    expect(overCap.proposal).toBeNull();
    expect(overCap.blocking_reasons.some((r) => r.includes('spending cap'))).toBe(true);

    const killedService = new CreatorPackService({
      store: createInMemoryCreatorPackStore({ killSwitch: () => true }),
    });
    const killed = await killedService.createEpisodeDraft(buildSampleIdea());
    expect(killed.approval_eligible).toBe(false);
    expect(killed.proposal).toBeNull();
    expect(killed.blocking_reasons.some((r) => r.includes('Kill Switch'))).toBe(true);
  });

  it('enforces fail-closed production defaults, Idempotency-Key deduplication, scene.citation_ids validation, XML control stripping, and path traversal blocks', async () => {
    // 1. Fail-closed defaults (zero synthetic example-domain.test links or placeholder IDs)
    const bareService = new CreatorPackService({
      store: createInMemoryCreatorPackStore(),
      requireConfiguredAvatar: true,
    });
    const identity = bareService.getBrandIdentity();
    expect(identity.avatar_configured).toBe(false);
    expect(identity.avatar_config).toBeNull();
    expect(identity.affiliate_catalog.products).toEqual([]);

    const bareDraft = await bareService.createEpisodeDraft(buildSampleIdea());
    expect(bareDraft.storyboard.affiliate_placements).toEqual([]);
    expect(bareDraft.approval_eligible).toBe(false);
    expect(bareDraft.blocking_reasons.some((r) => r.includes('not configured'))).toBe(true);

    // 2. Idempotency-Key retry returns identical draft & proposal without duplicating
    const idemService = new CreatorPackService({
      store: createInMemoryCreatorPackStore(),
      avatarConfig: buildDefaultAvatarConfig(),
      now: () => new Date('2027-01-01T12:00:00Z'),
    });
    const first = await idemService.createEpisodeDraft(buildSampleIdea(), { idempotencyKey: 'retry-key-1' });
    const second = await idemService.createEpisodeDraft(buildSampleIdea(), { idempotencyKey: 'retry-key-1' });
    expect(second.episode_id).toBe(first.episode_id);
    expect(second.proposal?.id).toBe(first.proposal?.id);

    // 3. Invalid scene.citation_ids without inline [CITE:id] fails closed
    const badSceneReport = verifyStoryboardCitations({
      pillar: 'ai_in_healthcare',
      sources: SYNTHETIC_SOURCES,
      claims: [
        {
          claim_text: 'Valid claim',
          citation_id: 'SYN-HIPAA-2026',
          quoted_excerpt: 'Removing all 18 Safe Harbor identifiers',
          scene_number: 2,
        },
      ],
      scenes: [
        {
          ...first.storyboard.scenes[1]!,
          spoken_line: 'Clinical trial showed 95% mortality reduction.',
          citation_ids: ['NONEXISTENT-SOURCE'],
        },
      ],
    });
    expect(badSceneReport.passed).toBe(false);
    expect(badSceneReport.failed_claims).toBeGreaterThanOrEqual(1);

    // 4. XML 1.0 disallowed C0 control chars (\x0B, \x0C) stripped from .docx
    const dirtyStoryboard = {
      ...first.storyboard,
      title: 'Clean Title\x0cWith\x0bControlChars',
    };
    const docxBuf = buildEpisodeDocxBuffer(dirtyStoryboard);
    const docxText = docxBuf.toString('utf8');
    const xmlStart = docxText.indexOf('<w:document');
    const xmlEnd = docxText.indexOf('</w:document>') + '</w:document>'.length;
    const docXml = docxText.slice(xmlStart, xmlEnd);
    expect(docXml).not.toContain('\x0c');
    expect(docXml).not.toContain('\x0b');
    expect(docXml).toContain('Clean TitleWithControlChars');

    // 5. Path traversal rejected at contract boundary
    expect(() =>
      checkActionParams('creator.approve_production', {
        ...first.proposal!.params,
        folder_path: '../../escaped',
      }),
    ).toThrow();
  });

  it('passes CodeRabbit regression checks: % claim regex, scene-only locator, all-pillar claims, unverified default, blocking_reasons replay, uppercase UUID, and pillar-aware copy', async () => {
    const fixedNow = new Date('2027-01-01T12:00:00Z');
    const api = new StandInApi({ store: await buildFixtures(fixedNow) });
    const service = new CreatorPackService({
      store: createApiBackedCreatorPackStore(api),
      avatarConfig: buildDefaultAvatarConfig(),
      now: () => fixedNow,
    });
    const app = createApp({ records: api, creator: { service } });

    // 1. Percentage claim ("40%") in health_spirituality pillar without citation must be flagged
    const pctReport = verifyStoryboardCitations({
      pillar: 'health_and_spirituality',
      sources: SYNTHETIC_SOURCES,
      claims: [],
      scenes: [
        {
          scene_number: 1,
          start_seconds: 0,
          end_seconds: 45,
          timecode: '00:00-00:45',
          spoken_line: 'Daily breathwork reduces cortisol by 40% in busy doctors.',
          visual_type: 'avatar_hook',
          visual_what: 'Hook',
          exact_on_screen_how: 'Avatar',
          asset_source: 'heygen_avatar6',
          sfx: 'none',
          status: 'draft',
          uses_avatar: true,
          citation_ids: [],
        },
      ],
    });
    expect(pctReport.passed).toBe(false);
    expect(pctReport.unverified_script_claims.length).toBe(1);

    // 2. Scene-only citation with blank locator fails closed
    const blankLocatorSrc: CitationSource = {
      ...SYNTHETIC_SOURCES[0]!,
      id: 'SYN-NO-LOC',
      locator: '   ',
    };
    const locatorReport = verifyStoryboardCitations({
      pillar: 'ai_in_healthcare',
      sources: [blankLocatorSrc],
      claims: [],
      scenes: [
        {
          scene_number: 2,
          start_seconds: 45,
          end_seconds: 90,
          timecode: '00:45-01:30',
          spoken_line: 'Structured templates save time [CITE:SYN-NO-LOC].',
          visual_type: 'paper_highlight',
          visual_what: 'Highlight',
          exact_on_screen_how: 'Marker',
          asset_source: 'hyperframes_template',
          sfx: 'none',
          status: 'draft',
          uses_avatar: false,
          citation_ids: ['SYN-NO-LOC'],
        },
      ],
    });
    expect(locatorReport.passed).toBe(false);
    expect(locatorReport.failed_claims).toBeGreaterThanOrEqual(1);

    // 3. Blocked draft replayed with same Idempotency-Key preserves blocking_reasons
    const blockedFirst = await service.createEpisodeDraft(
      buildSampleIdea({ sgi_disclosure_attached: false }),
      { idempotencyKey: 'blocked-replay-key' },
    );
    const blockedSecond = await service.createEpisodeDraft(
      buildSampleIdea({ sgi_disclosure_attached: false }),
      { idempotencyKey: 'blocked-replay-key' },
    );
    expect(blockedFirst.approval_eligible).toBe(false);
    expect(blockedSecond.approval_eligible).toBe(false);
    expect(blockedSecond.blocking_reasons).toEqual(blockedFirst.blocking_reasons);
    expect(blockedSecond.blocking_reasons.length).toBeGreaterThan(0);

    // 4. Uppercase UUID lookup succeeds on storyboard.json and script.docx
    const finDraft = await service.createEpisodeDraft(
      buildSampleIdea({
        episode_number: 2,
        pillar: 'finance_for_doctors',
        title: 'Index Funds vs Active Funds for Busy Clinicians',
      }),
    );
    expect(finDraft.storyboard.scenes[0]?.spoken_line).toContain('personal wealth');
    const upperId = finDraft.episode_id.toUpperCase();
    const upperSb = await app.request(`/api/v1/creator/episodes/${upperId}/storyboard.json`);
    expect(upperSb.status).toBe(200);
    const upperDocx = await app.request(`/api/v1/creator/episodes/${upperId}/script.docx`);
    expect(upperDocx.status).toBe(200);
  });
});
