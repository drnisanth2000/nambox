// NamBox Creator Pack (Block 6) — Playlist -> Astro (`astro.build`) Course Sales Page Compiler.
// Outputs a ready-to-commit `.mdx` file (`src/content/courses/<slug>.mdx`) with:
//   - JSON-escaped YAML frontmatter (zero YAML injection)
//   - Validated `Course` Schema.org JSON-LD emitted via `is:inline set:html={...}` (zero JSX eval)
//   - MDX-escaped body text (escapes `<`, `>`, `{`, `}`, `\`, and neutralizes leading `import`/`export`)
//   - Exact BigInt paise decimal pricing + Razorpay / Zoho Billing checkout link
//   - Fail-closed citation & module uniqueness verification across all included playlist modules
import { createHash } from 'node:crypto';
import {
  assertEpisodesVerifiedAndUnique,
  assertSafePublicHttpsUrl,
  CourseSalesPageInputSchema,
  CreatorProductsError,
  formatInrExact,
  formatPaiseAsDecimalString,
} from './types.js';

export interface CompiledAstroCoursePage {
  schema_version: '1.0';
  product_type: 'astro_course_page';
  course_slug: string;
  file_path: string;
  course_title: string;
  price_paise: number;
  price_display: string;
  checkout_provider: 'razorpay' | 'zoho_billing';
  checkout_url: string;
  module_count: number;
  mdx_content: string;
  mdx_sha256: string;
  compiled_at: string;
  requires_owner_approval: true;
}

function safeJsonLd(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Escapes arbitrary text for safe interpolation inside an Astro `.mdx` body:
 * prevents JSX `{expr}` evaluation, raw HTML/script tags, and top-level MDX `import`/`export` statements.
 */
export function escapeMdxText(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
  return /^\s*(?:import|export)\b/i.test(escaped) ? `&#8203;${escaped}` : escaped;
}

export function compilePlaylistToAstroCoursePage(
  rawInput: unknown,
  options: { now?: Date } = {},
): CompiledAstroCoursePage {
  const parsed = CourseSalesPageInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'course'}: ${i.message}`).join('; ');
    throw new CreatorProductsError(422, 'invalid_course_input', msg);
  }
  const input = parsed.data;
  assertEpisodesVerifiedAndUnique(input.episodes);

  const now = options.now ?? new Date();
  const safeCheckoutUrl = assertSafePublicHttpsUrl(input.checkout_url).toString();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);

  const priceDisplay = formatInrExact(input.price_paise);
  const priceDecimalString = formatPaiseAsDecimalString(input.price_paise);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Course',
    name: input.course_title,
    description: input.subtitle,
    provider: {
      '@type': 'Person',
      name: input.instructor_name,
    },
    offers: {
      '@type': 'Offer',
      price: priceDecimalString,
      priceCurrency: 'INR',
      url: safeCheckoutUrl,
      availability: 'https://schema.org/InStock',
    },
    hasCourseInstance: {
      '@type': 'CourseInstance',
      courseMode: 'online',
    },
  };

  const disclaimers = [...new Set(sorted.map((e) => e.disclaimer))];

  const lines: string[] = [
    '---',
    `title: ${JSON.stringify(input.course_title)}`,
    `subtitle: ${JSON.stringify(input.subtitle)}`,
    `instructor: ${JSON.stringify(input.instructor_name)}`,
    `priceDisplay: ${JSON.stringify(priceDisplay)}`,
    `pricePaise: ${input.price_paise}`,
    `checkoutProvider: ${JSON.stringify(input.checkout_provider)}`,
    `checkoutUrl: ${JSON.stringify(safeCheckoutUrl)}`,
    `moduleCount: ${sorted.length}`,
    `compiledAt: ${JSON.stringify(now.toISOString())}`,
    '---',
    '',
    `<script type="application/ld+json" is:inline set:html={${JSON.stringify(safeJsonLd(jsonLd))}} />`,
    '',
    `# ${escapeMdxText(input.course_title)}`,
    '',
    escapeMdxText(input.subtitle),
    '',
    `**Instructor:** ${escapeMdxText(input.instructor_name)} · **Investment:** ${priceDisplay} · **Modules:** ${sorted.length}`,
    '',
    `[Enroll Now (${priceDisplay})](${safeCheckoutUrl})`,
    '',
    '## Course Curriculum',
    '',
    ...sorted.map(
      (ep, idx) =>
        `${idx + 1}. **Module ${idx + 1}: ${escapeMdxText(ep.title)}** (${ep.episode_code} — ${ep.verified_citations.length} verified sources)`,
    ),
    '',
    '## Disclaimers',
    '',
    ...disclaimers.map((d) => `- ${escapeMdxText(d)}`),
    '',
  ];

  const mdxContent = lines.join('\n');
  const mdxSha256 = createHash('sha256').update(mdxContent).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'astro_course_page',
    course_slug: input.course_slug,
    file_path: `src/content/courses/${input.course_slug}.mdx`,
    course_title: input.course_title,
    price_paise: input.price_paise,
    price_display: priceDisplay,
    checkout_provider: input.checkout_provider,
    checkout_url: safeCheckoutUrl,
    module_count: sorted.length,
    mdx_content: mdxContent,
    mdx_sha256: mdxSha256,
    compiled_at: now.toISOString(),
    requires_owner_approval: true,
  };
}
