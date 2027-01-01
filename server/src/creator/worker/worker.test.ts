// End-to-end test suite for NamBox Creator Pack (Block 2 — Cloud Production Worker).
// Uses 100% synthetic fixtures and zero-credit dry-run clients (AGENTS.md Rule 1).
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixtures } from '../../../../web/src/api/standin/fixtures.js';
import { StandInApi } from '../../../../web/src/api/standin/StandInApi.js';
import {
  buildDefaultAffiliateCatalog,
  buildDefaultAvatarConfig,
  buildDefaultBrandGuide,
  createApiBackedCreatorPackStore,
  CreatorPackService,
  type CitationSource,
} from '../index.js';
import {
  assertSafeMediaDownloadUrl,
  buildAstroBlogMdx,
  buildFfmpeg3LayerFilterComplex,
  buildHyperframesSceneHtml,
  createApiPublishProposalCreator,
  createInMemoryCreditLedger,
  DryRunHeyGenClient,
  HttpGoogleMediaClient,
  ProductionGateError,
  runCloudProductionJob,
  runHyperframesCheck,
  type HeyGenClient,
  type HyperframesRenderer,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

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
];

async function createApprovedEpisodeFixture() {
  const api = new StandInApi({ store: await buildFixtures(FIXED_NOW) });
  const service = new CreatorPackService({
    store: createApiBackedCreatorPackStore(api),
    avatarConfig: buildDefaultAvatarConfig(),
    affiliateCatalog: buildDefaultAffiliateCatalog(),
    now: () => FIXED_NOW,
  });

  const draft = await service.createEpisodeDraft({
    episode_number: 1,
    title: '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
    pillar: 'ai_in_healthcare',
    visual_theme: 'vox_paper',
    idea_notes:
      'Three safe zero-PHI workflows for busy clinicians: de-identified literature synthesis, structured template drafting, and code-checked citations.',
    target_duration_minutes: 8,
    year: 2027,
    sources: SYNTHETIC_SOURCES,
    sgi_disclosure_attached: true,
    course_or_book_module: {
      playlist_id: 'PL-AI-FOR-DOCTORS',
      course_or_book_title: 'AI Workflow Mastery for Busy Doctors',
      module_number: 1,
      lead_magnet_keyword: 'AIGUIDE',
    },
  });

  const approvedRaw = await api.approveAction(
    draft.proposal!.id,
    draft.proposal!.action_hash,
    'approve-block2-gate1',
  );
  // Mirror ServerApi._run(), which leaves creator.approve_production at outcome = null until Block 2 runs.
  const approved = { ...approvedRaw, outcome: null };

  return { api, draft, approved };
}

describe('Creator Pack Block 2 — Cloud Production Worker end-to-end', () => {
  it('runs Gate #1 -> HeyGen + Google Ultra (Nano Banana & Veo) + HyperFrames + FFmpeg 3-layer mix -> Gate #2', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'nambox-creator-b2-'));
    try {
      const { api, draft, approved } = await createApprovedEpisodeFixture();
      const creditLedger = createInMemoryCreditLedger(100);

      const result = await runCloudProductionJob({
        workspace_root: tempDir,
        proposal: approved,
        storyboard: draft.storyboard,
        brand_guide: buildDefaultBrandGuide(),
        avatar_config: buildDefaultAvatarConfig(),
        credit_ledger: creditLedger,
        is_kill_switch_on: async () => false,
        publish_proposal_creator: createApiPublishProposalCreator(api),
        now: FIXED_NOW,
      });

      // 1. HeyGen rendered strictly the 3 avatar scenes (~36% of 8 scenes)
      expect(result.heygen_renders).toHaveLength(3);
      expect(result.heygen_renders.some((r) => r.alpha_matte)).toBe(true);
      expect(result.gate_ticket.reserved_credits).toBe(draft.storyboard.metrics.estimated_heygen_credits);
      expect(await creditLedger.getMonthlyCreditsUsed('2027-01')).toBeCloseTo(
        100 + draft.storyboard.metrics.estimated_heygen_credits,
        2,
      );

      // 2. Google AI Ultra assets: 3 Nano Banana A/B thumbnails + cutouts + Veo/Flow B-roll
      expect(result.thumbnails).toHaveLength(3);
      expect(result.thumbnails.every((t) => t.model === 'google_nano_banana')).toBe(true);
      expect(result.cutouts.length).toBeGreaterThanOrEqual(1);
      expect(result.veo_broll).toHaveLength(1);
      expect(result.veo_broll[0]?.model).toBe('google_veo_flow');

      // 3. HyperFrames rendered all 8 scenes + 7 LinkedIn/IG 1080x1350 carousel slides
      expect(result.hyperframes_scenes).toHaveLength(8);
      expect(result.hyperframes_scenes.every((s) => s.check_passed)).toBe(true);
      expect(result.carousel_slide_paths).toHaveLength(7);

      // 4. FFmpeg 3-layer audio mix & 35mm film grain verified
      expect(result.stitch.filter_complex).toContain('loudnorm=I=-14');
      expect(result.stitch.filter_complex).toContain('volume=-24dB');
      expect(result.stitch.filter_complex).toContain('volume=-30dB');
      expect(result.stitch.filter_complex).toContain('sidechaincompress');
      expect(result.stitch.filter_complex).toContain('noise=alls=6');
      expect(result.stitch.shorts_9x16_paths).toHaveLength(2);

      // 5. Verify generated files on disk: captions.srt, social_posts.json, Astro blog_post.mdx
      expect((await stat(result.stitch.youtube_16x9_path)).isFile()).toBe(true);
      const srt = await readFile(result.stitch.captions_srt_path, 'utf8');
      expect(srt).toContain('00:00:00,000 -->');

      const social = JSON.parse(await readFile(result.stitch.social_posts_path, 'utf8')) as {
        contains_synthetic_media: boolean;
        platforms: { youtube_16x9: { containsSyntheticMedia: boolean; description: string } };
      };
      expect(social.contains_synthetic_media).toBe(true);
      expect(social.platforms.youtube_16x9.containsSyntheticMedia).toBe(true);
      expect(social.platforms.youtube_16x9.description).toContain('AIGUIDE');

      const astroMdx = await readFile(result.stitch.astro_blog_mdx_path, 'utf8');
      expect(astroMdx).toContain('is:inline set:html=');
      expect(astroMdx).toContain('MedicalWebPage');
      expect(astroMdx).toContain('containsSyntheticMedia: true');
      expect(astroMdx).toContain('## Verified References');

      // 6. Approval Gate #2 (`creator.publish_episode`) created and approvable via exact action_hash
      expect(result.publish_proposal.action_type).toBe('creator.publish_episode');
      expect(result.publish_proposal.state).toBe('pending');
      const approvedPublish = await api.approveAction(
        result.publish_proposal.id,
        result.publish_proposal.action_hash,
        'approve-block2-gate2',
      );
      expect(approvedPublish.state).toBe('approved');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('supports both vox_paper and magnates_dark themes and passes hyperframes check', async () => {
    const { draft } = await createApprovedEpisodeFixture();
    const brand = buildDefaultBrandGuide();
    const darkDoc = { ...draft.storyboard, visual_theme: 'magnates_dark' as const };

    const lightHtml = buildHyperframesSceneHtml(draft.storyboard, draft.storyboard.scenes[1]!, brand);
    const darkHtml = buildHyperframesSceneHtml(darkDoc, darkDoc.scenes[1]!, brand);

    expect(runHyperframesCheck(lightHtml).passed).toBe(true);
    expect(runHyperframesCheck(darkHtml).passed).toBe(true);
    expect(darkHtml).toContain('data-hf-theme="magnates_dark"');
    expect(darkHtml).toContain('#141619');

    const filter = buildFfmpeg3LayerFilterComplex({
      voice_lufs: -14,
      sfx_db: -24,
      music_ducked_db: -30,
      add_35mm_grain: false,
    });
    expect(filter).not.toContain('noise=alls=6');
  });

  it('fails closed on unapproved proposal, tampered storyboard, monthly credit cap, Kill Switch, and releases credits on error', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'nambox-creator-b2-guard-'));
    try {
      const { api, draft, approved } = await createApprovedEpisodeFixture();
      const brand = buildDefaultBrandGuide();
      const avatar = buildDefaultAvatarConfig();
      const pubCreator = createApiPublishProposalCreator(api);

      // 1. Pending (unapproved) proposal rejected
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: draft.proposal!,
          storyboard: draft.storyboard,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(),
          is_kill_switch_on: async () => false,
          publish_proposal_creator: pubCreator,
        }),
      ).rejects.toMatchObject({ code: 'not_approved' } satisfies Partial<ProductionGateError>);

      // 2. Tampered storyboard after approval rejected
      const tampered = { ...draft.storyboard, title: 'Tampered Title After Approval' };
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: tampered,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(),
          is_kill_switch_on: async () => false,
          publish_proposal_creator: pubCreator,
        }),
      ).rejects.toMatchObject({ code: 'storyboard_hash_mismatch' });

      // 3. Monthly HeyGen credit budget exceeded rejected
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: draft.storyboard,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(980), // 980 + 57.6 > 1000
          is_kill_switch_on: async () => false,
          publish_proposal_creator: pubCreator,
          now: FIXED_NOW,
        }),
      ).rejects.toMatchObject({ code: 'monthly_credit_budget_exceeded' });

      // 4. Kill Switch ON rejected (423)
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: draft.storyboard,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(),
          is_kill_switch_on: async () => true,
          publish_proposal_creator: pubCreator,
        }),
      ).rejects.toMatchObject({ code: 'kill_switch_on', status: 423 });

      // 5. Downstream render failure retains already-spent HeyGen credits (does NOT erase them from monthly budget)
      const ledger = createInMemoryCreditLedger(50);
      const failingRenderer: HyperframesRenderer = {
        async renderScene() {
          throw new Error('Simulated cloud render timeout');
        },
      };
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: draft.storyboard,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: ledger,
          is_kill_switch_on: async () => false,
          publish_proposal_creator: pubCreator,
          hyperframes_renderer: failingRenderer,
          now: FIXED_NOW,
        }),
      ).rejects.toThrow('Simulated cloud render timeout');

      // All 3 HeyGen avatar scenes completed before HyperFrames failed -> credits remain accounted for
      expect(await ledger.getMonthlyCreditsUsed('2027-01')).toBeCloseTo(
        50 + draft.storyboard.metrics.estimated_heygen_credits,
        1,
      );

      // 6. Mid-run Kill Switch halts after Scene 1 without calling HeyGen for Scene 2
      let ksOn = false;
      let heygenCalls = 0;
      const dryHg = new DryRunHeyGenClient();
      const spyHeygen: HeyGenClient = {
        async renderAvatarScene(req) {
          heygenCalls += 1;
          const res = await dryHg.renderAvatarScene(req);
          ksOn = true; // Flip Kill Switch ON after Scene 1
          return res;
        },
      };
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: draft.storyboard,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(0),
          is_kill_switch_on: async () => ksOn,
          publish_proposal_creator: pubCreator,
          heygen_client: spyHeygen,
          now: FIXED_NOW,
        }),
      ).rejects.toMatchObject({ code: 'kill_switch_on', status: 423 });
      expect(heygenCalls).toBe(1);

      // 7. Path traversal rejected before any folder creation
      const escapedDoc = { ...draft.storyboard, folder_path: '../../escaped' };
      await expect(
        runCloudProductionJob({
          workspace_root: tempDir,
          proposal: approved,
          storyboard: escapedDoc,
          brand_guide: brand,
          avatar_config: avatar,
          credit_ledger: createInMemoryCreditLedger(0),
          is_kill_switch_on: async () => false,
          publish_proposal_creator: pubCreator,
        }),
      ).rejects.toMatchObject({ code: 'invalid_folder_path', status: 422 });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('blocks SSRF/unallowlisted media URLs, fails closed on incomplete Veo LRO, and escapes Astro MDX XSS', async () => {
    expect(() => assertSafeMediaDownloadUrl('http://169.254.169.254/latest/meta-data', ['googleapis.com'])).toThrow(
      /https:/,
    );
    expect(() => assertSafeMediaDownloadUrl('https://evil.example.test/video.mp4', ['googleapis.com'])).toThrow(
      /not allowlisted/,
    );

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ name: 'models/veo/operations/123', done: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const client = new HttpGoogleMediaClient({
      apiKey: 'synthetic-test-key',
      pollIntervalMs: 1,
      maxPollAttempts: 1,
      fetchImpl: mockFetch,
    });
    const { draft } = await createApprovedEpisodeFixture();
    await expect(
      client.generateVeoBroll({
        episode_code: 'EP001',
        scene: draft.storyboard.scenes[6]!,
        theme: 'vox_paper',
        output_dir: tmpdir(),
      }),
    ).rejects.toThrow(/downloadable video URI/);

    const xssDoc = {
      ...draft.storyboard,
      title: 'Test </script><script>alert(1)</script>',
      sources: [
        {
          ...draft.storyboard.sources[0]!,
          url_or_doi: 'javascript:alert(1)',
        },
      ],
    };
    const mdx = buildAstroBlogMdx(xssDoc, buildDefaultBrandGuide());
    const ldMatch = mdx.match(/<script type="application\/ld\+json" is:inline set:html=\{("(?:\\.|[^"\\])*")\} \/>/);
    expect(ldMatch).not.toBeNull();
    const jsonLdStr = JSON.parse(ldMatch![1]!) as string;
    expect(jsonLdStr).not.toContain('</script>');
    expect(jsonLdStr).toContain('\\u003c/script\\u003e');
    expect(mdx).not.toContain('[Source](javascript:');
  });
});
