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
  timeoutMs?: number;
  now?: () => Date;
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,95}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const CLOSED_FRONTMATTER_RE = /^---\r?\n[\s\S]+?\r?\n---(?:\r?\n|$)/;
const STRICT_JSON_LD_SCRIPT_RE = /<script\s+type=["']application\/ld\+json["']\s*>([\s\S]*?)<\/script>/gi;
const STRICT_ASTRO_INLINE_JSON_LD_RE =
  /<script\s+type=["']application\/ld\+json["']\s+is:inline\s+set:html=\{("(?:\\.|[^"\\])*")\}\s*\/>/gi;
const DANGEROUS_HTML_TAG_RE = /<(?:iframe|object|embed|svg|style|form|base|meta|link)\b/i;
const INLINE_EVENT_HANDLER_RE = /\bon[a-z]+\s*=/i;
const DANGEROUS_URI_RE =
  /(?:\]\(\s*|\b(?:href|src|action|formaction)\s*=\s*["']?\s*)(?:javascript|vbscript|data)\s*:/i;
const MDX_ESM_RE = /^\s*(?:import|export)\s+/m;

/**
 * Validates YouTube URL before embedding into Astro MDX.
 */
export function assertSafeYoutubeUrl(rawUrl: string): string {
  const parsed = assertSafePublishEndpointUrl(rawUrl, ['youtube.com', 'youtu.be']);
  const str = parsed.toString();
  if (/[\s()<>[\]"'`]/.test(str)) {
    throw new PublishGateError(422, 'unsafe_youtube_url', 'YouTube URL contains unsafe Markdown characters');
  }
  return str;
}

function assertValidJsonLdBody(jsonBody: string): void {
  if (!jsonBody || /<\/script/i.test(jsonBody)) {
    throw new PublishGateError(422, 'unsafe_astro_mdx', 'Invalid JSON-LD script block in Astro MDX');
  }
  try {
    const parsed: unknown = JSON.parse(jsonBody);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('JSON-LD must be an object or array');
    }
  } catch {
    throw new PublishGateError(
      422,
      'unsafe_astro_mdx',
      'JSON-LD script block in Astro MDX must be strictly valid JSON',
    );
  }
}

/**
 * Validates MDX payload before committing to Astro repo:
 * - Requires closed YAML frontmatter (`---\n...\n---`)
 * - Allows ONLY `<script type="application/ld+json">` (or Astro `is:inline set:html={...}`) with valid `JSON.parse()` body
 * - Blocks raw `<script>`, `<iframe`, `<svg`, `<style`, inline `on*=` handlers, `javascript:`/`data:` URIs,
 *   and top-level MDX `import`/`export` statements.
 */
export function validateAstroMdxPayload(slug: string, mdxContent: string): void {
  if (!SAFE_SLUG_RE.test(slug)) {
    throw new PublishGateError(422, 'invalid_astro_slug', `Unsafe Astro blog slug: "${slug}"`);
  }
  const trimmed = mdxContent.trim();
  if (!CLOSED_FRONTMATTER_RE.test(trimmed)) {
    throw new PublishGateError(
      422,
      'invalid_astro_mdx',
      'Astro MDX payload must contain closed YAML frontmatter (--- ... ---)',
    );
  }

  // Strip & validate allowed JSON-LD script blocks first
  const strippedInline = trimmed.replace(STRICT_ASTRO_INLINE_JSON_LD_RE, (_full, encodedJsonStr: string) => {
    let decoded: unknown;
    try {
      decoded = JSON.parse(encodedJsonStr);
    } catch {
      throw new PublishGateError(422, 'unsafe_astro_mdx', 'Invalid set:html JSON-LD string literal in Astro MDX');
    }
    if (typeof decoded !== 'string') {
      throw new PublishGateError(422, 'unsafe_astro_mdx', 'Invalid set:html JSON-LD string literal in Astro MDX');
    }
    assertValidJsonLdBody(decoded.trim());
    return '';
  });

  const stripped = strippedInline.replace(STRICT_JSON_LD_SCRIPT_RE, (_full, inner: string) => {
    assertValidJsonLdBody(inner.trim());
    return '';
  });

  if (/<script\b/i.test(stripped)) {
    throw new PublishGateError(
      422,
      'unsafe_astro_mdx',
      'Astro MDX payload may only include strict <script type="application/ld+json"> blocks',
    );
  }
  if (DANGEROUS_HTML_TAG_RE.test(stripped)) {
    throw new PublishGateError(422, 'unsafe_astro_mdx', 'Astro MDX payload contains forbidden HTML tag');
  }
  if (INLINE_EVENT_HANDLER_RE.test(stripped)) {
    throw new PublishGateError(422, 'unsafe_astro_mdx', 'Astro MDX payload contains inline event handler');
  }
  if (DANGEROUS_URI_RE.test(stripped)) {
    throw new PublishGateError(422, 'unsafe_astro_mdx', 'Astro MDX payload contains forbidden URI scheme');
  }
  // Check body after frontmatter for top-level MDX ESM import/export
  const bodyAfterFrontmatter = stripped.replace(CLOSED_FRONTMATTER_RE, '');
  if (MDX_ESM_RE.test(bodyAfterFrontmatter)) {
    throw new PublishGateError(422, 'unsafe_astro_mdx', 'Astro MDX payload must not contain MDX import/export statements');
  }
}

export function createAstroSyndicator(opts: AstroPublisherOptions = {}) {
  const dryRun = opts.dryRun ?? true;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const now = opts.now ?? (() => new Date());

  return {
    isDryRun: dryRun,
    async syndicateMdx(req: AstroSyndicationRequest): Promise<AstroSyndicationReceipt> {
      const repo = dryRun
        ? (opts.repo?.trim() || 'owner/astro-blog-synthetic')
        : (opts.repo?.trim() || '');
      const branch = opts.branch?.trim() || 'main';
      const rawSiteBaseUrl = dryRun
        ? (opts.siteBaseUrl?.trim() || 'https://blog.example-domain.test')
        : (opts.siteBaseUrl?.trim() || '');

      if (!dryRun && (!repo || !rawSiteBaseUrl)) {
        throw new PublishGateError(
          412,
          'astro_not_configured',
          'Live Astro MDX syndication requires explicit `repo` and `siteBaseUrl` configuration',
        );
      }
      if (!SAFE_REPO_RE.test(repo)) {
        throw new PublishGateError(422, 'invalid_astro_repo', `Invalid GitHub repo format: "${repo}"`);
      }
      if (!SAFE_BRANCH_RE.test(branch) || branch.includes('..')) {
        throw new PublishGateError(422, 'invalid_astro_branch', `Invalid GitHub branch name: "${branch}"`);
      }

      const siteBaseUrl = rawSiteBaseUrl.replace(/\/+$/, '');
      if (!dryRun) {
        const parsedSite = new URL(siteBaseUrl);
        if (parsedSite.protocol !== 'https:') {
          throw new PublishGateError(422, 'unsafe_endpoint_url', 'Astro siteBaseUrl must use https:');
        }
      }

      const safeYoutubeUrl = req.youtube_url ? assertSafeYoutubeUrl(req.youtube_url) : undefined;
      const mdxWithEmbed = safeYoutubeUrl && !req.mdx_content.includes(safeYoutubeUrl)
        ? `${req.mdx_content.trimEnd()}\n\n## Watch Full Episode\n\n[Watch on YouTube](${safeYoutubeUrl})\n`
        : req.mdx_content;

      // Validate the FINAL MDX payload (including appended YouTube link)
      validateAstroMdxPayload(req.slug, mdxWithEmbed);

      const filePath = `src/content/blog/${req.slug}.mdx`;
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

      let existingSha: string | undefined;
      const getRes = await fetchFn(`${apiUrl.toString()}?ref=${encodeURIComponent(branch)}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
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
        signal: AbortSignal.timeout(timeoutMs),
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
