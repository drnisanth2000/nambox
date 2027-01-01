// NamBox Creator Pack (Block 3) — Astro (`astro.build`) MDX GitHub API Syndication.
// Commits approved episode `blog_post.mdx` to `src/content/blog/<slug>.mdx` via GitHub Contents API
// so Cloudflare Pages auto-deploys in ~30s ($0/mo, 0 KB JS default, MedicalWebPage/FAQPage JSON-LD).
import { createHash } from 'node:crypto';
import { assertSafePublishEndpointUrl, PublishGateError } from './publishGate.js';

export interface AstroSyndicationReceipt {
  provider: 'github_api' | 'dry_run';
  repo: string;
  branch: string;
  file_path: string;
  commit_sha: string;
  commit_url: string;
  blog_url: string;
  mdx_sha256: string;
  published_at: string;
}

export interface AstroSyndicationRequest {
  episode_code: string;
  slug: string;
  title: string;
  mdx_content: string;
  youtube_url?: string;
}

export interface AstroPublisherOptions {
  dryRun?: boolean;
  repo?: string; // e.g. "owner/astro-blog"
  branch?: string;
  siteBaseUrl?: string; // e.g. "https://blog.example-domain.test"
  githubToken?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,95}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;

/**
 * Validates MDX payload before committing to Astro repo:
 * - Requires YAML frontmatter (`---`)
 * - Blocks raw inline `<script>` tags except safe `type="application/ld+json"` JSON-LD blocks
 */
export function validateAstroMdxPayload(slug: string, mdxContent: string): void {
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new PublishGateError(422, 'invalid_astro_slug', `Unsafe Astro blog slug: "${slug}"`);
  }
  const trimmed = mdxContent.trim();
  if (!trimmed.startsWith('---')) {
    throw new PublishGateError(422, 'invalid_astro_mdx', 'Astro MDX payload must start with YAML frontmatter');
  }
  const scriptMatches = trimmed.match(/<script\b[^>]*>/gi) ?? [];
  for (const tag of scriptMatches) {
    if (!/type\s*=\s*["']application\/ld\+json["']/i.test(tag)) {
      throw new PublishGateError(
        422,
        'unsafe_astro_mdx',
        'Astro MDX payload may only include application/ld+json script tags',
      );
    }
  }
}

export function createAstroSyndicator(opts: AstroPublisherOptions = {}) {
  const dryRun = opts.dryRun ?? true;
  const repo = opts.repo?.trim() || 'owner/astro-blog-synthetic';
  const branch = opts.branch?.trim() || 'main';
  const siteBaseUrl = (opts.siteBaseUrl?.trim() || 'https://blog.example-domain.test').replace(/\/+$/, '');
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const now = opts.now ?? (() => new Date());

  return {
    async syndicateMdx(req: AstroSyndicationRequest): Promise<AstroSyndicationReceipt> {
      validateAstroMdxPayload(req.slug, req.mdx_content);
      if (!SAFE_REPO_RE.test(repo)) {
        throw new PublishGateError(422, 'invalid_astro_repo', `Invalid GitHub repo format: "${repo}"`);
      }
      if (!SAFE_BRANCH_RE.test(branch) || branch.includes('..')) {
        throw new PublishGateError(422, 'invalid_astro_branch', `Invalid GitHub branch name: "${branch}"`);
      }

      const filePath = `src/content/blog/${req.slug}.mdx`;
      const mdxWithEmbed = req.youtube_url && !req.mdx_content.includes(req.youtube_url)
        ? `${req.mdx_content.trimEnd()}\n\n## Watch Full Episode\n\n[Watch on YouTube](${req.youtube_url})\n`
        : req.mdx_content;
      const mdxSha256 = createHash('sha256').update(mdxWithEmbed).digest('hex');
      const ts = now().toISOString();

      if (dryRun) {
        const fakeSha = mdxSha256.slice(0, 40);
        return {
          provider: 'dry_run',
          repo,
          branch,
          file_path: filePath,
          commit_sha: fakeSha,
          commit_url: `https://github.com/${repo}/commit/${fakeSha}`,
          blog_url: `${siteBaseUrl}/blog/${req.slug}/`,
          mdx_sha256: mdxSha256,
          published_at: ts,
        };
      }

      if (!opts.githubToken) {
        throw new PublishGateError(
          412,
          'astro_github_token_missing',
          'Live Astro MDX syndication requires a scoped GitHub token',
        );
      }

      const apiUrl = assertSafePublishEndpointUrl(
        `https://api.github.com/repos/${repo}/contents/${filePath}`,
        ['api.github.com'],
      );
      const headers = {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${opts.githubToken}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'nambox-creator-pack/1.0',
      };

      // Check if file already exists to supply `sha` for idempotent updates
      let existingSha: string | undefined;
      const getRes = await fetchFn(`${apiUrl.toString()}?ref=${encodeURIComponent(branch)}`, {
        method: 'GET',
        redirect: 'error',
        headers,
      });
      if (getRes.ok) {
        const existing = (await getRes.json()) as { sha?: string };
        existingSha = existing.sha;
      } else if (getRes.status !== 404) {
        throw new PublishGateError(
          412,
          'astro_github_lookup_failed',
          `GitHub Contents lookup failed (HTTP ${getRes.status})`,
        );
      }

      const putRes = await fetchFn(apiUrl.toString(), {
        method: 'PUT',
        redirect: 'error',
        headers: {
          ...headers,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          message: `feat(blog): syndicate ${req.episode_code} — ${req.title.slice(0, 72)}`,
          content: Buffer.from(mdxWithEmbed, 'utf8').toString('base64'),
          branch,
          ...(existingSha ? { sha: existingSha } : {}),
        }),
      });

      if (!putRes.ok) {
        throw new PublishGateError(
          412,
          'astro_github_commit_failed',
          `GitHub Contents commit failed (HTTP ${putRes.status})`,
        );
      }

      const putJson = (await putRes.json()) as {
        commit?: { sha?: string; html_url?: string };
      };
      const commitSha = putJson.commit?.sha || mdxSha256.slice(0, 40);
      const commitUrl = putJson.commit?.html_url || `https://github.com/${repo}/commit/${commitSha}`;

      return {
        provider: 'github_api',
        repo,
        branch,
        file_path: filePath,
        commit_sha: commitSha,
        commit_url: commitUrl,
        blog_url: `${siteBaseUrl}/blog/${req.slug}/`,
        mdx_sha256: mdxSha256,
        published_at: ts,
      };
    },
  };
}
