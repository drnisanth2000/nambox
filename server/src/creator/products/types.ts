// NamBox Creator Pack (Block 6) — Playlist -> Book/Course/Skill Compiler & Agency Onboarding types.
import { isIP } from 'node:net';
import { z } from 'zod';
import { CREATOR_PILLARS, VISUAL_THEMES } from '../types.js';

export const PRODUCT_TYPES = [
  'kdp_pothi_book',
  'paid_pdf_guide',
  'ai_skill_pack',
  'astro_course_page',
] as const;
export type ProductType = (typeof PRODUCT_TYPES)[number];

export const CHECKOUT_PROVIDERS = ['razorpay', 'zoho_billing'] as const;
export type CheckoutProvider = (typeof CHECKOUT_PROVIDERS)[number];

export class CreatorProductsError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 422,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CreatorProductsError';
  }
}

export function sanitizeSingleLineText(value: string): string {
  return value
    .replace(/[\r\n\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const FORBIDDEN_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
];

export function assertSafePublicHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CreatorProductsError(422, 'unsafe_url', 'URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new CreatorProductsError(422, 'unsafe_url', `URL must use https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new CreatorProductsError(422, 'unsafe_url', 'URL must not contain embedded credentials');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new CreatorProductsError(422, 'unsafe_url', `URL must use standard HTTPS port 443 (got ${parsed.port})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host.endsWith('.')) {
    throw new CreatorProductsError(422, 'unsafe_url', `FQDN trailing-dot host "${host}" is forbidden`);
  }
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bare) !== 0 || !bare.includes('.')) {
    throw new CreatorProductsError(422, 'unsafe_url', `Host "${host}" is forbidden`);
  }
  if (bare === 'localhost' || FORBIDDEN_SUFFIXES.some((s) => bare.endsWith(s))) {
    throw new CreatorProductsError(422, 'unsafe_url', `Host "${host}" is forbidden`);
  }
  if (/[\s()<>[\]"'`]/.test(parsed.toString())) {
    throw new CreatorProductsError(422, 'unsafe_url', 'URL contains unsafe Markdown/HTML characters');
  }
  return parsed;
}

const SafePublicHttpsUrlSchema = z.string().url().refine((u) => {
  try {
    assertSafePublicHttpsUrl(u);
    return true;
  } catch {
    return false;
  }
}, 'URL must be a safe public https: URL');

export const VerifiedCitationRefSchema = z.object({
  id: z.string().trim().min(2).max(60),
  title: z.string().trim().min(3).max(240),
  publication: z.string().trim().min(2).max(160),
  year: z.number().int().min(1900).max(2100),
  locator: z.string().trim().min(1).max(120),
  url_or_doi: SafePublicHttpsUrlSchema,
});
export type VerifiedCitationRef = z.infer<typeof VerifiedCitationRefSchema>;

export const PlaylistEpisodeSourceSchema = z.object({
  episode_code: z.string().regex(/^EP\d{3,}$/),
  module_number: z.number().int().min(1).max(100),
  title: z.string().trim().min(3).max(160),
  pillar: z.enum(CREATOR_PILLARS),
  markdown_body: z.string().trim().min(20).max(100_000),
  verified_citations: z.array(VerifiedCitationRefSchema),
  citation_check_passed: z.boolean(),
  disclaimer: z.string().trim().min(10).max(1000),
});
export type PlaylistEpisodeSource = z.infer<typeof PlaylistEpisodeSourceSchema>;

export const BookCompileInputSchema = z.object({
  playlist_id: z.string().trim().min(2).max(80),
  book_title: z.string().trim().min(3).max(160),
  subtitle: z.string().trim().min(3).max(200),
  author_name: z.string().trim().min(2).max(120),
  author_credentials: z.string().trim().min(2).max(160),
  isbn_optional: z.string().trim().regex(/^[0-9X-]{10,17}$/).optional(),
  price_paise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  episodes: z.array(PlaylistEpisodeSourceSchema).min(1).max(24),
});
export type BookCompileInput = z.infer<typeof BookCompileInputSchema>;

export const CourseSalesPageInputSchema = z.object({
  course_slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/),
  course_title: z.string().trim().min(3).max(160),
  subtitle: z.string().trim().min(3).max(220),
  instructor_name: z.string().trim().min(2).max(120),
  price_paise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  checkout_provider: z.enum(CHECKOUT_PROVIDERS),
  checkout_url: SafePublicHttpsUrlSchema,
  episodes: z.array(PlaylistEpisodeSourceSchema).min(1).max(24),
});
export type CourseSalesPageInput = z.infer<typeof CourseSalesPageInputSchema>;

/** 10-question Client Onboarding Interview for isolated Agency Client Workspaces. */
export const AgencyClientInterviewSchema = z.object({
  client_name: z.string().trim().min(2).max(140),
  client_slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
  contact_name: z.string().trim().min(2).max(120),
  contact_email: z.string().email().max(254),
  province_or_city: z.string().trim().min(2).max(100),
  primary_pillars: z.array(z.enum(CREATOR_PILLARS)).min(1).max(4),
  visual_theme: z.enum(VISUAL_THEMES),
  brand_primary_hex: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  monthly_episode_cadence: z.number().int().min(1).max(30),
  heygen_credit_cap_per_episode: z.number().int().min(20).max(200),
});
export type AgencyClientInterview = z.infer<typeof AgencyClientInterviewSchema>;

export function formatInrExact(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const rem = Math.abs(paise % 100);
  const base = `₹${rupees.toLocaleString('en-IN')}`;
  return rem === 0 ? base : `${base}.${String(rem).padStart(2, '0')}`;
}
