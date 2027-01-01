// End-to-end test suite for NamBox Creator Pack (Block 3 — Publisher, Astro MDX Syndication & Auto-Archive).
// Uses 100% synthetic fixtures (AGENTS.md Rule 1).
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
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
  assertSafeYoutubeUrl,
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
  it('publishes all 6 platforms using Block 2 tailored copy + Astro MDX and auto-archives to 99_archive/2027/', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-'));
    try {
      const { api, draft, approvedPublish } = await produceApprovedPublishProposal(root);
      const basePublisher = createMultiPlatformPublisher({ dryRun: true, now: () => FIXED_NOW });
      const capturedCaptions = new Map<string, string>();

      const spyPublisher = {
        isDryRun: true,
        async publishToPlatform(req: Parameters<typeof basePublisher.publishToPlatform>[0]) {
          capturedCaptions.set(req.platform, req.caption);
          return basePublisher.publishToPlatform(req);
        },
      };

      let settledOutcome: string | null = null;
      const result = await runEpisodePublishPipeline({
        proposal: approvedPublish,
        workspaceRoot: root,
        isKillSwitchOn: async () => (await api.getKillSwitch()).on,
        publisher: spyPublisher,
        astroOptions: { dryRun: true, repo: 'owner/astro-blog', siteBaseUrl: 'https://blog.example-domain.test' },
        allowDryRunArchive: true,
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

      // Verify Block 2 social_posts.json shapes (description/body/thread) were preserved, NOT dropped
      expect(capturedCaptions.get('youtube_16x9')).toContain('Verified Sources:');
      expect(capturedCaptions.get('linkedin')).toContain(draft.storyboard.title);
      expect(capturedCaptions.get('x')).toContain('1/');

      const yt16 = result.manifest.platforms.find((p) => p.platform === 'youtube_16x9');
      expect(yt16?.contains_synthetic_media).toBe(true);
      expect(yt16?.youtube_altered_content_flag).toBe(true);
      expect(result.manifest.astro_blog?.file_path).toMatch(/^src\/content\/blog\/.+\.mdx$/);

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

  it('persists partial manifest on mid-run Kill Switch and resumes without double-posting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-kill-'));
    try {
      const { approvedPublish } = await produceApprovedPublishProposal(root);
      const basePublisher = createMultiPlatformPublisher({ dryRun: true, now: () => FIXED_NOW });
      const callCounts = new Map<string, number>();
      let publishedCount = 0;
      let killSwitch = false;

      const publisher = {
        isDryRun: true,
        async publishToPlatform(req: Parameters<typeof basePublisher.publishToPlatform>[0]) {
          callCounts.set(req.platform, (callCounts.get(req.platform) ?? 0) + 1);
          const res = await basePublisher.publishToPlatform(req);
          publishedCount += 1;
          if (publishedCount === 2) killSwitch = true; // Flip Kill Switch ON after 2 platforms
          return res;
        },
      };

      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => killSwitch,
          publisher,
          astroOptions: { dryRun: true },
          now: () => FIXED_NOW,
        }),
      ).rejects.toMatchObject({ status: 423, code: 'kill_switch_on' });

      // Turn Kill Switch OFF and resume -> first 2 platforms must NOT be double-posted!
      killSwitch = false;
      const resumed = await runEpisodePublishPipeline({
        proposal: approvedPublish,
        workspaceRoot: root,
        isKillSwitchOn: async () => killSwitch,
        publisher,
        astroOptions: { dryRun: true },
        allowDryRunArchive: true,
        now: () => FIXED_NOW,
      });

      expect(resumed.manifest.all_targets_succeeded).toBe(true);
      expect(resumed.manifest.archived).toBe(true);
      expect(callCounts.get('youtube_16x9')).toBe(1);
      expect(callCounts.get('youtube_shorts')).toBe(1);
      expect(callCounts.get('linkedin')).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects tampered social_posts.json, tampered blog_post.mdx, symlinks, pre-existing archive dir, SSRF IPs, and MDX XSS', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nambox-creator-b3-sec-'));
    try {
      const { draft, approvedPublish } = await produceApprovedPublishProposal(root);
      const epDir = join(root, draft.folder_plan.episode_dir);

      // 1. Tamper social_posts.json -> 412 artifact_hash_mismatch
      const socialPath = join(epDir, '04_final_exports/social_posts.json');
      const origSocial = await readFile(socialPath);
      await writeFile(socialPath, Buffer.from('{"platforms":{}}'));
      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => false,
        }),
      ).rejects.toMatchObject({ status: 412, code: 'artifact_hash_mismatch' });
      await writeFile(socialPath, origSocial);

      // 2. Tamper blog_post.mdx -> 412 artifact_hash_mismatch
      const mdxPath = join(epDir, '04_final_exports/blog_post.mdx');
      const origMdx = await readFile(mdxPath);
      await writeFile(mdxPath, Buffer.from('---\ntitle: "Tampered"\n---\nEvil'));
      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => false,
        }),
      ).rejects.toMatchObject({ status: 412, code: 'artifact_hash_mismatch' });
      await writeFile(mdxPath, origMdx);

      // 3. Symlink escape on blog_post.mdx -> 422 path_escape
      const outsideFile = join(tmpdir(), `nambox-outside-${Date.now()}.txt`);
      await writeFile(outsideFile, 'secret');
      try {
        await unlink(mdxPath);
        await symlink(outsideFile, mdxPath);
        await expect(
          runEpisodePublishPipeline({
            proposal: approvedPublish,
            workspaceRoot: root,
            isKillSwitchOn: async () => false,
          }),
        ).rejects.toMatchObject({ status: 422, code: 'path_escape' });
      } finally {
        await unlink(mdxPath).catch(() => {});
        await writeFile(mdxPath, origMdx);
        await rm(outsideFile, { force: true });
      }

      // 4. Pre-existing archive directory -> 409 archive_destination_exists (manifest stays archived: false)
      await mkdir(join(root, draft.folder_plan.archive_dir), { recursive: true });
      await expect(
        runEpisodePublishPipeline({
          proposal: approvedPublish,
          workspaceRoot: root,
          isKillSwitchOn: async () => false,
          astroOptions: { dryRun: true },
          allowDryRunArchive: true,
        }),
      ).rejects.toMatchObject({ status: 409, code: 'archive_destination_exists' });
      const activeManifest = JSON.parse(await readFile(join(epDir, 'publish_manifest.json'), 'utf8')) as {
        archived: boolean;
      };
      expect(activeManifest.archived).toBe(false);

      // 5. Hardened SSRF guard: IPv6 [::1], private IPs, non-443 ports
      expect(() => assertSafePublishEndpointUrl('https://[::1]/v1', ['::1'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://127.0.0.2/v1', ['127.0.0.2'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://10.0.0.1/v1', ['10.0.0.1'])).toThrow(PublishGateError);
      expect(() => assertSafePublishEndpointUrl('https://api.github.com:8443/repos', ['api.github.com'])).toThrow(PublishGateError);

      // 6. Hardened MDX XSS & YouTube URL checks (and valid prose 'Patient data: safe AI' allowed)
      expect(() =>
        validateAstroMdxPayload('patient-data-ai', '---\ntitle: "Patient data: safe AI workflows"\n---\nSafe body.'),
      ).not.toThrow();
      expect(() => validateAstroMdxPayload('slug', '---\ntitle: "Unclosed')).toThrow(PublishGateError);
      expect(() =>
        validateAstroMdxPayload('slug', '---\ntitle: "X"\n---\n<script type="application/ld+json">{alert(1)}</script>'),
      ).toThrow(PublishGateError);
      expect(() =>
        validateAstroMdxPayload('slug', '---\ntitle: "X"\n---\n<img src="x" onerror="alert(1)" />'),
      ).toThrow(PublishGateError);
      expect(() =>
        validateAstroMdxPayload('slug', '---\ntitle: "X"\n---\n[click](javascript:alert(1))'),
      ).toThrow(PublishGateError);
      expect(() =>
        validateAstroMdxPayload('slug', '---\ntitle: "X"\n---\nimport evil from "./evil"'),
      ).toThrow(PublishGateError);
      expect(() => assertSafeYoutubeUrl('https://evil.example-domain.test/watch?v=1')).toThrow(PublishGateError);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('commits Astro MDX via GitHub Contents API in live mode and fails closed when live repo is unconfigured', async () => {
    const unconfigured = createAstroSyndicator({ dryRun: false, githubToken: 'tok' });
    await expect(
      unconfigured.syndicateMdx({
        episode_code: 'EP001',
        slug: 'ai-for-doctors',
        title: 'AI for Doctors',
        mdx_content: '---\ntitle: "AI for Doctors"\n---\nHello.',
      }),
    ).rejects.toMatchObject({ status: 412, code: 'astro_not_configured' });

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
    expect(requests).toHaveLength(2);
    const putBody = JSON.parse(requests[1]!.body!) as { sha?: string; content: string };
    expect(putBody.sha).toBe('existing_blob_sha_123');
    expect(Buffer.from(putBody.content, 'base64').toString('utf8')).toContain('https://youtube.com/watch?v=dry_test');
  });
});
