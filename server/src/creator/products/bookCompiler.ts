// NamBox Creator Pack (Block 6) — Playlist -> Amazon KDP/Pothi Book & Sellable AI Skill Pack Compiler.
// - Enforces fail-closed citation gate (Decisions 45–47): refuses compilation if ANY episode lacks verified citations.
// - Compiles 1–24 canonical Markdown episodes (Decision 100) into a print-ready book manuscript + unified bibliography.
// - Also compiles episode playbooks into a clean-room sellable `SKILL.md` digital product bundle.
import { createHash } from 'node:crypto';
import {
  BookCompileInputSchema,
  CreatorProductsError,
  formatInrExact,
  sanitizeSingleLineText,
  type BookCompileInput,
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

function assertAllEpisodesVerified(episodes: BookCompileInput['episodes']): void {
  const unverified = episodes.filter((e) => !e.citation_check_passed);
  if (unverified.length > 0) {
    const codes = unverified.map((e) => e.episode_code).join(', ');
    throw new CreatorProductsError(
      403,
      'unverified_episode_citations',
      `Compilation blocked: episodes [${codes}] have not passed code-checked citation verification (Decisions 45–47)`,
    );
  }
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
  assertAllEpisodesVerified(input.episodes);

  const now = options.now ?? new Date();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);

  const bookTitle = sanitizeSingleLineText(input.book_title);
  const subtitle = sanitizeSingleLineText(input.subtitle);
  const authorName = sanitizeSingleLineText(input.author_name);
  const authorCreds = sanitizeSingleLineText(input.author_credentials);

  const citationsById = new Map<string, VerifiedCitationRef>();
  const disclaimers = new Set<string>();
  for (const ep of sorted) {
    disclaimers.add(ep.disclaimer.trim());
    for (const c of ep.verified_citations) {
      if (!citationsById.has(c.id)) citationsById.set(c.id, c);
    }
  }

  const lines: string[] = [
    `# ${bookTitle}`,
    `## ${subtitle}`,
    '',
    `**Author:** ${authorName} (${authorCreds})`,
    ...(input.isbn_optional ? [`**ISBN:** ${input.isbn_optional}`] : []),
    `**List Price:** ${formatInrExact(input.price_paise)}`,
    `**Compiled From Playlist:** ${sanitizeSingleLineText(input.playlist_id)} (${sorted.length} chapters)`,
    '',
    '---',
    '',
    '## Important Disclaimers',
    '',
    ...[...disclaimers].map((d) => `- ${d}`),
    '',
    '## Table of Contents',
    '',
    ...sorted.map((ep, idx) => `${idx + 1}. Chapter ${idx + 1}: ${sanitizeSingleLineText(ep.title)} (${ep.episode_code})`),
    '',
    '---',
    '',
  ];

  sorted.forEach((ep, idx) => {
    lines.push(`## Chapter ${idx + 1}: ${sanitizeSingleLineText(ep.title)}`);
    lines.push('');
    lines.push(ep.markdown_body.trim());
    lines.push('');
    lines.push('---');
    lines.push('');
  });

  lines.push('## Verified References & Bibliography', '');
  const allCitations = [...citationsById.values()];
  if (allCitations.length === 0) {
    lines.push('_No external citations referenced in this volume._', '');
  } else {
    allCitations.forEach((c, idx) => {
      lines.push(
        `${idx + 1}. **${sanitizeSingleLineText(c.title)}** — ${sanitizeSingleLineText(c.publication)} (${c.year}), ${sanitizeSingleLineText(c.locator)}. ${c.url_or_doi}`,
      );
    });
    lines.push('');
  }

  const manuscript = lines.join('\n');
  const sha = createHash('sha256').update(manuscript).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'kdp_pothi_book',
    playlist_id: input.playlist_id,
    book_title: bookTitle,
    subtitle,
    author_name: authorName,
    price_paise: input.price_paise,
    price_display: formatInrExact(input.price_paise),
    chapter_count: sorted.length,
    total_citations: allCitations.length,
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
  assertAllEpisodesVerified(input.episodes);

  const now = options.now ?? new Date();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);
  const title = sanitizeSingleLineText(input.book_title);
  const skillSlug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'creator-skill-pack';

  const lines: string[] = [
    '---',
    `name: ${JSON.stringify(skillSlug)}`,
    `description: ${JSON.stringify(sanitizeSingleLineText(input.subtitle))}`,
    '---',
    '',
    `# ${title} — Playbook & Skill Pack`,
    '',
    `Author: ${sanitizeSingleLineText(input.author_name)}`,
    '',
    '## Included Workflows',
    '',
    ...sorted.flatMap((ep, idx) => [
      `### Module ${idx + 1}: ${sanitizeSingleLineText(ep.title)}`,
      '',
      ep.markdown_body.trim(),
      '',
    ]),
  ];

  const skillMd = lines.join('\n');
  const sha = createHash('sha256').update(skillMd).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'ai_skill_pack',
    skill_slug: skillSlug,
    title,
    price_paise: input.price_paise,
    price_display: formatInrExact(input.price_paise),
    skill_md: skillMd,
    skill_sha256: sha,
    compiled_at: now.toISOString(),
    requires_owner_approval: true,
  };
}
