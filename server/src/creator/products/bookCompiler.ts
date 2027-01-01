// NamBox Creator Pack (Block 6) — Playlist -> Amazon KDP/Pothi Book & Sellable AI Skill Pack Compiler.
// - Enforces fail-closed citation & uniqueness gate (Decisions 45–47) across all included episodes.
// - Rejects conflicting citation IDs across episodes (same id, different url_or_doi/title) -> 422.
// - Resolves inline `[CITE:<id>]` tags to numbered `[N]` bibliography links in both Book and Skill Pack outputs.
// - Preserves episode disclaimers and verified references in both Book manuscripts and `SKILL.md` bundles.
import { createHash } from 'node:crypto';
import {
  assertEpisodesVerifiedAndUnique,
  BookCompileInputSchema,
  CreatorProductsError,
  formatInrExact,
  type PlaylistEpisodeSource,
  type VerifiedCitationRef,
} from './types.js';

export interface CompiledBookManuscript {
  schema_version: '1.0';
  product_type: 'kdp_pothi_book';
  playlist_id: string;
  book_title: string;
  subtitle: string;
  author_name: string;
  price_paise: number;
  price_display: string;
  chapter_count: number;
  total_citations: number;
  manuscript_markdown: string;
  manuscript_sha256: string;
  compiled_at: string;
  requires_owner_approval: true;
}

export interface CompiledSkillPack {
  schema_version: '1.0';
  product_type: 'ai_skill_pack';
  skill_slug: string;
  title: string;
  price_paise: number;
  price_display: string;
  skill_md: string;
  skill_sha256: string;
  compiled_at: string;
  requires_owner_approval: true;
}

function collectUnifiedCitationsAndDisclaimers(sorted: readonly PlaylistEpisodeSource[]): {
  citations: VerifiedCitationRef[];
  citationNumberById: Map<string, number>;
  disclaimers: string[];
} {
  const citationsById = new Map<string, VerifiedCitationRef>();
  const disclaimers = new Set<string>();

  for (const ep of sorted) {
    disclaimers.add(ep.disclaimer);
    for (const c of ep.verified_citations) {
      const prev = citationsById.get(c.id);
      if (prev) {
        if (prev.url_or_doi !== c.url_or_doi || prev.title !== c.title) {
          throw new CreatorProductsError(
            422,
            'conflicting_citation_id',
            `Conflicting citation ID "${c.id}" across episodes ("${prev.title}" vs "${c.title}")`,
          );
        }
      } else {
        citationsById.set(c.id, c);
      }
    }
  }

  const citations = [...citationsById.values()];
  const citationNumberById = new Map<string, number>();
  citations.forEach((c, idx) => citationNumberById.set(c.id, idx + 1));

  return {
    citations,
    citationNumberById,
    disclaimers: [...disclaimers],
  };
}

function resolveInlineCitations(body: string, citationNumberById: Map<string, number>): string {
  return body.replace(/\[CITE:([A-Za-z0-9_-]+)\]/g, (full, id: string) => {
    const num = citationNumberById.get(id);
    return num !== undefined ? `[${num}]` : full;
  });
}

export function compilePlaylistToBookManuscript(
  rawInput: unknown,
  options: { now?: Date } = {},
): CompiledBookManuscript {
  const parsed = BookCompileInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'book'}: ${i.message}`).join('; ');
    throw new CreatorProductsError(422, 'invalid_book_input', msg);
  }
  const input = parsed.data;
  assertEpisodesVerifiedAndUnique(input.episodes);

  const now = options.now ?? new Date();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);
  const { citations, citationNumberById, disclaimers } = collectUnifiedCitationsAndDisclaimers(sorted);

  const lines: string[] = [
    `# ${input.book_title}`,
    `## ${input.subtitle}`,
    '',
    `**Author:** ${input.author_name} (${input.author_credentials})`,
    ...(input.isbn_optional ? [`**ISBN:** ${input.isbn_optional}`] : []),
    `**List Price:** ${formatInrExact(input.price_paise)}`,
    `**Compiled From Playlist:** ${input.playlist_id} (${sorted.length} chapters)`,
    '',
    '---',
    '',
    '## Important Disclaimers',
    '',
    ...disclaimers.map((d) => `- ${d}`),
    '',
    '## Table of Contents',
    '',
    ...sorted.map((ep, idx) => `${idx + 1}. Chapter ${idx + 1}: ${ep.title} (${ep.episode_code})`),
    '',
    '---',
    '',
  ];

  sorted.forEach((ep, idx) => {
    lines.push(`## Chapter ${idx + 1}: ${ep.title}`);
    lines.push('');
    lines.push(resolveInlineCitations(ep.markdown_body.trim(), citationNumberById));
    lines.push('');
    lines.push('---');
    lines.push('');
  });

  lines.push('## Verified References & Bibliography', '');
  citations.forEach((c, idx) => {
    lines.push(
      `[${idx + 1}] **${c.title}** — ${c.publication} (${c.year}), ${c.locator}. ${c.url_or_doi}`,
    );
  });
  lines.push('');

  const manuscript = lines.join('\n');
  const sha = createHash('sha256').update(manuscript).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'kdp_pothi_book',
    playlist_id: input.playlist_id,
    book_title: input.book_title,
    subtitle: input.subtitle,
    author_name: input.author_name,
    price_paise: input.price_paise,
    price_display: formatInrExact(input.price_paise),
    chapter_count: sorted.length,
    total_citations: citations.length,
    manuscript_markdown: manuscript,
    manuscript_sha256: sha,
    compiled_at: now.toISOString(),
    requires_owner_approval: true,
  };
}

export function compilePlaylistToSkillPack(
  rawInput: unknown,
  options: { now?: Date } = {},
): CompiledSkillPack {
  const parsed = BookCompileInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'skill'}: ${i.message}`).join('; ');
    throw new CreatorProductsError(422, 'invalid_skill_input', msg);
  }
  const input = parsed.data;
  assertEpisodesVerifiedAndUnique(input.episodes);

  const now = options.now ?? new Date();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);
  const { citations, citationNumberById, disclaimers } = collectUnifiedCitationsAndDisclaimers(sorted);
  const skillSlug =
    input.book_title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'creator-skill-pack';

  const lines: string[] = [
    '---',
    `name: ${JSON.stringify(skillSlug)}`,
    `description: ${JSON.stringify(input.subtitle)}`,
    '---',
    '',
    `# ${input.book_title} — Playbook & Skill Pack`,
    '',
    `Author: ${input.author_name}`,
    '',
    '## Important Disclaimers',
    '',
    ...disclaimers.map((d) => `- ${d}`),
    '',
    '## Included Workflows',
    '',
    ...sorted.flatMap((ep, idx) => [
      `### Module ${idx + 1}: ${ep.title}`,
      '',
      resolveInlineCitations(ep.markdown_body.trim(), citationNumberById),
      '',
    ]),
    '## Verified References',
    '',
    ...citations.map(
      (c, idx) => `[${idx + 1}] **${c.title}** — ${c.publication} (${c.year}), ${c.locator}. ${c.url_or_doi}`,
    ),
    '',
  ];

  const skillMd = lines.join('\n');
  const sha = createHash('sha256').update(skillMd).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'ai_skill_pack',
    skill_slug: skillSlug,
    title: input.book_title,
    price_paise: input.price_paise,
    price_display: formatInrExact(input.price_paise),
    skill_md: skillMd,
    skill_sha256: sha,
    compiled_at: now.toISOString(),
    requires_owner_approval: true,
  };
}
