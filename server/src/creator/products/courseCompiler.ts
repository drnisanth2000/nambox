// NamBox Creator Pack (Block 6) — Playlist -> Astro (`astro.build`) Course Sales Page Compiler.
// Outputs a ready-to-commit `.mdx` file (`src/content/courses/<slug>.mdx`) with:
//   - JSON-escaped YAML frontmatter (zero YAML injection)
//   - Validated `Course` Schema.org JSON-LD (`</script` escaped via `\u003c/script`)
//   - Exact INR paise pricing + Razorpay / Zoho Billing checkout link
//   - Fail-closed citation verification across all included playlist modules
import { createHash } from 'node:crypto';
import {
  assertSafePublicHttpsUrl,
  CourseSalesPageInputSchema,
  CreatorProductsError,
  formatInrExact,
  sanitizeSingleLineText,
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
    .replace(/&/g, '\\u0026');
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

  const unverified = input.episodes.filter((e) => !e.citation_check_passed);
  if (unverified.length > 0) {
    const codes = unverified.map((e) => e.episode_code).join(', ');
    throw new CreatorProductsError(
      403,
      'unverified_episode_citations',
      `Course compilation blocked: episodes [${codes}] failed citation verification (Decisions 45–47)`,
    );
  }

  const now = options.now ?? new Date();
  const safeCheckoutUrl = assertSafePublicHttpsUrl(input.checkout_url).toString();
  const sorted = [...input.episodes].sort((a, b) => a.module_number - b.module_number);

  const courseTitle = sanitizeSingleLineText(input.course_title);
  const subtitle = sanitizeSingleLineText(input.subtitle);
  const instructor = sanitizeSingleLineText(input.instructor_name);
  const priceDisplay = formatInrExact(input.price_paise);
  const priceInrNumeric = Number((input.price_paise / 100).toFixed(2));

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Course',
    name: courseTitle,
    description: subtitle,
    provider: {
      '@type': 'Person',
      name: instructor,
    },
    offers: {
      '@type': 'Offer',
      price: priceInrNumeric,
      priceCurrency: 'INR',
      url: safeCheckoutUrl,
      availability: 'https://schema.org/InStock',
    },
    hasCourseInstance: {
      '@type': 'CourseInstance',
      courseMode: 'online',
    },
  };

  const disclaimers = [...new Set(sorted.map((e) => sanitizeSingleLineText(e.disclaimer)))];

  const lines: string[] = [
    '---',
    `title: ${JSON.stringify(courseTitle)}`,
    `subtitle: ${JSON.stringify(subtitle)}`,
    `instructor: ${JSON.stringify(instructor)}`,
    `priceDisplay: ${JSON.stringify(priceDisplay)}`,
    `pricePaise: ${input.price_paise}`,
    `checkoutProvider: ${JSON.stringify(input.checkout_provider)}`,
    `checkoutUrl: ${JSON.stringify(safeCheckoutUrl)}`,
    `moduleCount: ${sorted.length}`,
    `compiledAt: ${JSON.stringify(now.toISOString())}`,
    '---',
    '',
    `<script type="application/ld+json">${safeJsonLd(jsonLd)}</script>`,
    '',
    `# ${courseTitle}`,
    '',
    subtitle,
    '',
    `**Instructor:** ${instructor} · **Investment:** ${priceDisplay} · **Modules:** ${sorted.length}`,
    '',
    `[Enroll Now (${priceDisplay})](${safeCheckoutUrl})`,
    '',
    '## Course Curriculum',
    '',
    ...sorted.map(
      (ep, idx) =>
        `${idx + 1}. **Module ${idx + 1}: ${sanitizeSingleLineText(ep.title)}** (${ep.episode_code} — ${ep.verified_citations.length} verified sources)`,
    ),
    '',
    '## Disclaimers',
    '',
    ...disclaimers.map((d) => `- ${d}`),
    '',
  ];

  const mdxContent = lines.join('\n');
  const mdxSha256 = createHash('sha256').update(mdxContent).digest('hex');

  return {
    schema_version: '1.0',
    product_type: 'astro_course_page',
    course_slug: input.course_slug,
    file_path: `src/content/courses/${input.course_slug}.mdx`,
    course_title: courseTitle,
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
