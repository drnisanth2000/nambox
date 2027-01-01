// End-to-end test suite for NamBox Creator Pack (Block 3 — Publisher, Astro MDX Syndication & Auto-Archive).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  scaffoldCreatorWorkspace,
  type CitationSource,
  type EpisodeIdeaInput,
} from '../index.js';
import {
  createApiPublishProposalCreator,
  createInMemoryCreditLedger,
  runCloudProductionJob,
} from '../worker/index.js';
import {
  assertSafePublishEndpointUrl,
  createAstroSyndicator,
  createMultiPlatformPublisher,
  PublishGateError,
  runEpisodePublishPipeline,
  validateAstroMdxPayload,
} from './index.js';

const FIXED_NOW = new Date('2027-01-01T12:00:00Z');

const SYNTHETIC_SOURCES: CitationSource[] = [
  {
    id: 'SYN-HIPAA-2026',
    title: 'Synthetic Clinical De-Identification Standards',
    authors: 'Dr. Meera Nair',
    publication: 'Journal of Synthetic Health Informatics',
    year: 2026,
    locator: 'Section 3.2, p. 14',
    url_or_doi: 'https://example-domain.test/doi/10.0000/syn-hipaa-2026',
    passage_text:
      'Removing all 18 Safe Harbor identifiers prior to external drafting eliminates direct patient re-identification.',
    status: 'verified',
  },
];

function buildSampleIdea(overrides: Partial<EpisodeIdeaInput> = {}): EpisodeIdeaInput {
  return {
    episode_number: 1,
    title: '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
    pillar: 'ai_in_healthcare',
    visual_theme: 'vox_paper',
    idea_notes: 'De-identified literature synthesis, structured templates, and code-checked citations.',
    target_duration_minutes: 8,
    year: 2027,
    sources: SYNTHETIC_SOURCES,
    brand_deal: { is_brand_deal: false, disclosure_attached: false },
    sgi_disclosure_attached: true,
    target_platforms: ['youtube_16x9', 'youtube_shorts', 'linkedin', 'facebook', 'x', 'instagram_reels'],
    ...overrides,
  };
}

async function produceApprovedPublishProposal(workspaceRoot: string) {
  const api = new StandInApi({ store: await buildFixtures(FIXED_NOW) });
  const service = new CreatorPackService({
    store: createApiBackedCreatorPackStore(api),
    brandGuide: buildDefaultBrandGuide(),
    avatarConfig: buildDefaultAvatarConfig(),
    affiliateCatalog: buildDefaultAffiliateCatalog(),
    now: () => FIXED_NOW,
  });

  const draft = await service.createEpisodeDraft(buildSampleIdea());
  await scaffoldCreatorWorkspace(workspaceRoot, { episodePlan: draft.folder_plan });

  const approvedProd = await api.approveAction(
    draft.proposal!.id,
    draft.proposal!.action_hash,
    'approve-prod-b3-test',
  );

  const prodResult = await runCloudProductionJob({
    workspace_root: workspaceRoot,
    proposal: { ...approvedProd, outcome: null },
    storyboard: draft.storyboard,
    brand_guide: buildDefaultBrandGuide(),
    avatar_config: buildDefaultAvatarConfig(),
    credit_ledger: createInMemoryCreditLedger(0),
    is_kill_switch_on: async () => (await api.getKillSwitch()).on,
    publish_proposal_creator: createApiPublishProposalCreator(api),
    now: FIXED_NOW,
  });

  const approvedPublish = await api.approveAction(
    prodResult.publish_proposal.id,
    prodResult.publish_proposal.action_hash,
    'approve-pub-b3-test',
  );

  return { api, draft, prodResult, approvedPublish: { ...approvedPublish, outcome: null } };
}

describe('Creator Pack Block 3 — Multi-Platform Publisher, Astro MDX & Auto-Archive', () => {
  it('publishes to all 6 platforms + Astro MDX and auto-archives episode to 99_archive/2027/', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-'));
    try {
      const { api, draft, approvedPublish } = await produceApprovedPublishProposal(root);

      let settledOutcome: string | null = null;
      const result = await runEpisodePublishPipeline({
        proposal: approvedPublish,
        workspaceRoot: root,
        isKillSwitchOn: async () => (await api.getKillSwitch()).on,
        postizOptions: { dryRun: true },
        astroOptions: { dryRun: true, repo: 'owner/astro-blog', siteBaseUrl: 'https://blog.example-domain.test' },
        now: () => FIXED_NOW,
        onSettled: async ({ outcome }) => {
          settledOutcome = outcome;
        },
      });

      expect(settledOutcome).toBe('done');
      expect(result.manifest.all_targets_succeeded).toBe(true);
      expect(result.manifest.archived).toBe(true);
      expect(result.manifest.archived_to).toBe(draft.folder_plan.archive_dir);
      expect(result.manifest.platforms).toHaveLength(6);

      const yt16 = result.manifest.platforms.find((p) => p.platform === 'youtube_16x9');
      expect(yt16?.contains_synthetic_media).toBe(true);
      expect(yt16?.youtube_altered_content_flag).toBe(true);
      expect(result.manifest.astro_blog?.file_path).toMatch(/^src\/content\/blog\/.+\.mdx$/);

      // Verify episode moved out of 02_active_episodes/ and into 99_archive/2027/
      await expect(access(join(root, draft.folder_plan.episode_dir))).rejects.toThrow();
      const archivedManifest = JSON.parse(await readFile(result.manifest_path, 'utf8')) as {
        archived: boolean;
        platforms: unknown[];
      };
      expect(archivedManifest.archived).toBe(true);
      expect(archivedManifest.platforms).toHaveLength(6);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does NOT archive on partial failure and resumes idempotently without double-posting succeeded platforms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-resume-'));
    try {
      const { api, draft, approvedPublish } = await produceApprovedPublishProposal(root);
      const basePublisher = createMultiPlatformPublisher({ dryRun: true, now: () => FIXED_NOW });
      const callCounts = new Map<string, number>();
      let shouldFailLinkedin = true;

      const flakyPublisher = {
        async publishToPlatform(req: Parameters<typeof basePublisher.publishToPlatform>[0]) {
          callCounts.set(req.platform, (callCounts.get(req.platform) ?? 0) + 1);
          if (req.platform === 'linkedin' && shouldFailLinkedin) {
            throw new Error('Transient LinkedIn API 503');
          }
          return basePublisher.publishToPlatform(req);
        },
      };

      // First run: LinkedIn fails -> must NOT archive
      const firstRun = await runEpisodePublishPipeline({
        proposal: approvedPublish,
        workspaceRoot: root,
        isKillSwitchOn: async () => false,
        publisher: flakyPublisher,
        astroOptions: { dryRun: true },
        now: () => FIXED_NOW,
      });
      expect(firstRun.manifest.all_targets_succeeded).toBe(false);
      expect(firstRun.manifest.archived).toBe(false);
      expect(firstRun.manifest.platforms).toHaveLength(5);
      expect(firstRun.manifest.failed_platforms).toEqual([
        { platform: 'linkedin', error: 'Transient LinkedIn API 503' },
      ]);
      // Still in active folder
      await expect(access(join(root, draft.folder_plan.episode_dir))).resolves.toBeUndefined();

      // Second run: LinkedIn succeeds -> only LinkedIn is called; other 5 are NOT double-posted!
      shouldFailLinkedin = false;
      const secondRun = await runEpisodePublishPipeline({
        proposal: approvedPublish,
        workspaceRoot: root,
        isKillSwitchOn: async () => false,
        publisher: flakyPublisher,
        astroOptions: { dryRun: true },
        now: () => FIXED_NOW,
      });
      expect(secondRun.manifest.all_targets_succeeded).toBe(true);
      expect(secondRun.manifest.archived).toBe(true);
      expect(secondRun.manifest.platforms).toHaveLength(6);
      expect(callCounts.get('youtube_16x9')).toBe(1);
      expect(callCounts.get('x')).toBe(1);
      expect(callCounts.get('linkedin')).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed on Kill Switch, tampered youtube_16x9.mp4, tampered action_hash, SSRF URLs, and unsafe MDX scripts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-gates-'));
    try {
      const { draft, approvedPublish } = await produceApprovedPublishProposal(root);

      // 1. Kill Switch ON -> 423
      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => true,
        }),
      ).rejects.toMatchObject({ status: 423, code: 'kill_switch_on' });

      // 2. Tampered action_hash -> 403
      await expect(
        runEpisodePublishPipeline({
          proposal: { ...approvedPublish, action_hash: '0'.repeat(64) },
          workspaceRoot: root,
          isKillSwitchOn: async () => false,
        }),
      ).rejects.toMatchObject({ status: 403, code: 'action_hash_mismatch' });

      // 3. Tampered video artifact on disk -> 412
      const mp4Path = join(root, draft.folder_plan.episode_dir, '04_final_exports/youtube_16x9.mp4');
      await writeFile(mp4Path, Buffer.from('tampered-video-bytes'));
      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => false,
        }),
      ).rejects.toMatchObject({ status: 412, code: 'artifact_hash_mismatch' });

      // 4. SSRF guard rejects http://, localhost, cloud metadata, and unallowlisted hosts
      expect(() => assertSafePublishEndpointUrl('http://api.postiz.com/public/v1/posts', ['api.postiz.com'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://localhost/public/v1/posts', ['localhost'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://169.254.169.254/latest/meta-data/', ['api.github.com'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://evil.example-domain.test/v1', ['api.github.com'])).toThrow(PublishGateError);

      // 5. Unsafe MDX script injection rejected
      expect(() =>
        validateAstroMdxPayload('safe-slug', '---\ntitle: "Test"\n---\n<script>alert(1)</script>'),
      ).toThrow(PublishGateError);
      expect(() =>
        validateAstroMdxPayload('../escape', '---\ntitle: "Test"\n---\nHello'),
      ).toThrow(PublishGateError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('commits Astro MDX via GitHub Contents API with idempotent sha lookup in live mode', async () => {
    const requests: Array<{ method: string; url: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      requests.push({ method, url, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
      if (method === 'GET') {
        return new Response(JSON.stringify({ sha: 'existing_blob_sha_123' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          commit: {
            sha: 'new_commit_sha_456',
            html_url: 'https://github.com/owner/astro-blog/commit/new_commit_sha_456',
          },
        }),
        { status: 200 },
      );
    };

    const syndicator = createAstroSyndicator({
      dryRun: false,
      repo: 'owner/astro-blog',
      branch: 'main',
      siteBaseUrl: 'https://blog.example-domain.test',
      githubToken: 'synthetic_test_token',
      fetchFn: mockFetch,
      now: () => FIXED_NOW,
    });

    const receipt = await syndicator.syndicateMdx({
      episode_code: 'EP001',
      slug: 'ai-for-busy-doctors',
      title: 'AI for Busy Doctors',
      mdx_content: '---\ntitle: "AI for Busy Doctors"\n---\n<script type="application/ld+json">{"@type":"MedicalWebPage"}</script>\nBody text.',
      youtube_url: 'https://youtube.com/watch?v=dry_test',
    });

    expect(receipt.provider).toBe('github_api');
    expect(receipt.commit_sha).toBe('new_commit_sha_456');
    expect(receipt.blog_url).toBe('https://blog.example-domain.test/blog/ai-for-busy-doctors/');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[1]?.method).toBe('PUT');
    const putBody = JSON.parse(requests[1]!.body!) as { sha?: string; content: string };
    expect(putBody.sha).toBe('existing_blob_sha_123');
    expect(Buffer.from(putBody.content, 'base64').toString('utf8')).toContain('https://youtube.com/watch?v=dry_test');
  });
});
