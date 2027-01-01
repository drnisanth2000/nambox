// NamBox Creator Pack (Block 1) — canonical Zod schemas & types.
// Clean-room AGPL-3.0 implementation honoring Decisions 33–35, 42–47, 100, 102, 122, 137–139,
// India ASCI SGI / MeitY IT Rules (eff. Dec 29, 2026), and V2-36.
import { z } from 'zod';

export const CREATOR_PILLARS = [
  'wellness_healthcare',
  'ai_in_healthcare',
  'finance_for_doctors',
  'health_and_spirituality',
] as const;

export type CreatorPillar = (typeof CREATOR_PILLARS)[number];

export const CREATOR_PILLAR_LABELS: Readonly<Record<CreatorPillar, string>> = {
  wellness_healthcare: 'Wellness & Healthcare',
  ai_in_healthcare: 'AI in Healthcare',
  finance_for_doctors: 'Finance for Busy Healthcare Professionals',
  health_and_spirituality: 'Health & Spirituality',
};

export const VISUAL_THEMES = ['vox_paper', 'magnates_dark'] as const;
export type VisualTheme = (typeof VISUAL_THEMES)[number];

export const VISUAL_TYPES = [
  'avatar_hook',
  'paper_highlight',
  'animated_chart',
  'timeline',
  'cutout_board',
  'org_chart_nodes',
  'map_route',
  'ui_3d_card',
  'stat_callout',
  'comparison_split',
  'chapter_card',
  'broll_veo',
  'avatar_cta',
] as const;

export type VisualType = (typeof VISUAL_TYPES)[number];

export const ASSET_SOURCES = [
  'heygen_avatar6',
  'hyperframes_template',
  'google_veo_flow',
  'google_nano_banana',
  'google_whisk',
  'research_paper_pdf',
  'brand_library',
] as const;

export type AssetSource = (typeof ASSET_SOURCES)[number];

export const SCENE_STATUSES = [
  'draft',
  'approved',
  'rendering',
  'ready',
  'failed',
] as const;

export type SceneStatus = (typeof SCENE_STATUSES)[number];

export const TARGET_PLATFORMS = [
  'youtube_16x9',
  'youtube_shorts',
  'linkedin',
  'facebook',
  'x',
  'instagram_reels',
] as const;

export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];

export const BrandGuideSchema = z.object({
  schema_version: z.literal('1.0'),
  channel_name: z.string().min(1).max(120),
  language: z.literal('en'),
  visual_theme: z.enum(VISUAL_THEMES).default('vox_paper'),
  editorial_style: z.string().min(1).max(320),
  pillars: z.array(z.enum(CREATOR_PILLARS)).min(1),
  palette: z.object({
    paper_bg: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    ink_primary: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    ink_muted: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    highlight_marker: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    accent_coral: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    accent_teal: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    grid_line: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  }),
  typography: z.object({
    headline_font: z.string().min(1),
    body_font: z.string().min(1),
    mono_font: z.string().min(1),
  }),
  tone_guidelines: z.array(z.string().min(1)).min(1),
  disclaimers: z.object({
    clinical: z.string().min(1),
    financial: z.string().min(1),
    brand_deal_asci_ftc: z.string().min(1),
    sgi_synthetic_media: z.string().min(1),
    affiliate_asci_ftc: z.string().min(1),
  }),
  audio_policy: z.object({
    music_sources: z.array(z.string().min(1)).min(1),
    commercial_music_forbidden: z.literal(true),
    voice_lufs: z.number().default(-14),
    sfx_db: z.number().default(-24),
    music_ducked_db: z.number().default(-30),
  }),
});

export type BrandGuide = z.infer<typeof BrandGuideSchema>;

export const AvatarConfigSchema = z.object({
  schema_version: z.literal('1.0'),
  provider: z.literal('heygen_pro'),
  avatar_model: z.literal('avatar_6'),
  avatar_id: z.string().min(1),
  voice_engine: z.literal('heygen_professional_voice_clone'),
  voice_id: z.string().min(1),
  target_avatar_ratio_min: z.number().min(0.1).max(0.6),
  target_avatar_ratio_max: z.number().min(0.2).max(0.6),
  credits_per_avatar_minute: z.number().positive(),
  monthly_credit_budget: z.number().int().positive(),
  max_credits_per_episode: z.number().positive(),
});

export type AvatarConfig = z.infer<typeof AvatarConfigSchema>;

export const AffiliateProductSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  product_name: z.string().min(1).max(120),
  category: z.string().min(1).max(60),
  keywords: z.array(z.string().min(2).max(60)).min(1),
  pillar_fit: z.array(z.enum(CREATOR_PILLARS)).min(1),
  affiliate_url: z.string().url().max(400),
  network: z.string().min(1).max(60),
  disclosure_required: z.literal(true),
});

export type AffiliateProduct = z.infer<typeof AffiliateProductSchema>;

export const AffiliateCatalogSchema = z.object({
  schema_version: z.literal('1.0'),
  max_placements_per_episode: z.number().int().min(1).max(5).default(3),
  products: z.array(AffiliateProductSchema),
});

export type AffiliateCatalog = z.infer<typeof AffiliateCatalogSchema>;

export const AffiliatePlacementSchema = z.object({
  product_id: z.string().min(1),
  product_name: z.string().min(1),
  affiliate_url: z.string().url(),
  matched_keywords: z.array(z.string()).min(1),
  scene_numbers: z.array(z.number().int().positive()).min(1),
  disclosure_text: z.string().min(1),
});

export type AffiliatePlacement = z.infer<typeof AffiliatePlacementSchema>;

export const PackagingVariantSchema = z.object({
  variant: z.enum(['A', 'B', 'C']),
  angle: z.enum(['curiosity_hook', 'contrarian_stat', 'practical_guide']),
  title: z.string().min(5).max(100),
  thumbnail_hook: z.string().min(2).max(60),
});

export type PackagingVariant = z.infer<typeof PackagingVariantSchema>;

export const CourseOrBookModuleSchema = z.object({
  playlist_id: z.string().min(1).max(80),
  course_or_book_title: z.string().min(1).max(160),
  module_number: z.number().int().min(1).max(50),
  lead_magnet_keyword: z.string().regex(/^[A-Z0-9_-]{2,24}$/),
});

export type CourseOrBookModule = z.infer<typeof CourseOrBookModuleSchema>;

export const SyntheticMediaComplianceSchema = z.object({
  contains_synthetic_media: z.boolean(),
  youtube_altered_content_flag: z.boolean(),
  sgi_disclosure_attached: z.boolean(),
  sgi_disclosure_text: z.string().nullable(),
});

export type SyntheticMediaCompliance = z.infer<typeof SyntheticMediaComplianceSchema>;

export const CitationSourceSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{2,40}$/),
  title: z.string().min(1).max(300),
  authors: z.string().min(1).max(200),
  publication: z.string().min(1).max(200),
  year: z.number().int().min(1900).max(2100),
  locator: z.string().min(1).max(120),
  url_or_doi: z.string().min(1).max(400),
  passage_text: z.string().min(10).max(8000),
  status: z.enum(['verified', 'retracted', 'repealed', 'unverified']).default('unverified'),
});

export type CitationSource = z.infer<typeof CitationSourceSchema>;

export const ClaimCitationSchema = z.object({
  claim_text: z.string().min(1).max(1000),
  citation_id: z.string().min(1),
  quoted_excerpt: z.string().min(1).max(1000),
  scene_number: z.number().int().positive(),
});

export type ClaimCitation = z.infer<typeof ClaimCitationSchema>;

export const CitationCheckItemSchema = z.object({
  scene_number: z.number().int().positive(),
  citation_id: z.string(),
  claim_text: z.string(),
  source_title: z.string().nullable(),
  locator: z.string().nullable(),
  passed: z.boolean(),
  failure_reason: z.string().nullable(),
});

export type CitationCheckItem = z.infer<typeof CitationCheckItemSchema>;

export const CitationCheckReportSchema = z.object({
  checked_at: z.string().datetime(),
  passed: z.boolean(),
  total_claims: z.number().int().nonnegative(),
  verified_claims: z.number().int().nonnegative(),
  failed_claims: z.number().int().nonnegative(),
  unverified_script_claims: z.array(z.string()),
  items: z.array(CitationCheckItemSchema),
});

export type CitationCheckReport = z.infer<typeof CitationCheckReportSchema>;

export const StoryboardSceneSchema = z.object({
  scene_number: z.number().int().positive(),
  start_seconds: z.number().int().nonnegative(),
  end_seconds: z.number().int().positive(),
  timecode: z.string().min(3),
  spoken_line: z.string().min(1),
  visual_type: z.enum(VISUAL_TYPES),
  visual_what: z.string().min(1),
  exact_on_screen_how: z.string().min(1),
  asset_source: z.enum(ASSET_SOURCES),
  sfx: z.string().min(1),
  status: z.enum(SCENE_STATUSES),
  uses_avatar: z.boolean(),
  citation_ids: z.array(z.string()).default([]),
});

export type StoryboardScene = z.infer<typeof StoryboardSceneSchema>;

export const BrandDealInfoSchema = z.object({
  is_brand_deal: z.boolean().default(false),
  sponsor_name: z.string().max(120).optional(),
  disclosure_attached: z.boolean().default(false),
  disclosure_text: z.string().max(500).optional(),
});

export type BrandDealInfo = z.infer<typeof BrandDealInfoSchema>;

export const EpisodeIdeaInputSchema = z.object({
  episode_number: z.number().int().min(1).max(9999),
  title: z.string().trim().min(5).max(180),
  pillar: z.enum(CREATOR_PILLARS),
  visual_theme: z.enum(VISUAL_THEMES).optional(),
  idea_notes: z.string().trim().min(10).max(4000),
  target_duration_minutes: z.number().min(3).max(20).default(8),
  year: z.number().int().min(2025).max(2100).default(2027),
  sources: z.array(CitationSourceSchema).default([]),
  claims: z.array(ClaimCitationSchema).optional(),
  brand_deal: BrandDealInfoSchema.default({ is_brand_deal: false, disclosure_attached: false }),
  sgi_disclosure_attached: z.boolean().default(true),
  course_or_book_module: CourseOrBookModuleSchema.optional(),
  target_platforms: z.array(z.enum(TARGET_PLATFORMS)).min(1).default([...TARGET_PLATFORMS]),
});

export type EpisodeIdeaInput = z.infer<typeof EpisodeIdeaInputSchema>;

export const StoryboardDocumentSchema = z.object({
  schema_version: z.literal('1.0'),
  episode_id: z.string().min(1),
  episode_code: z.string().regex(/^EP\d{3,}$/),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1),
  pillar: z.enum(CREATOR_PILLARS),
  pillar_label: z.string().min(1),
  visual_theme: z.enum(VISUAL_THEMES),
  created_at: z.string().datetime(),
  folder_path: z.string().min(1),
  archive_path: z.string().min(1),
  disclaimer: z.string().min(1),
  brand_deal: BrandDealInfoSchema,
  synthetic_media: SyntheticMediaComplianceSchema,
  course_or_book_module: CourseOrBookModuleSchema.nullable(),
  packaging_variants: z.array(PackagingVariantSchema).length(3),
  affiliate_placements: z.array(AffiliatePlacementSchema),
  target_platforms: z.array(z.enum(TARGET_PLATFORMS)).min(1),
  metrics: z.object({
    scene_count: z.number().int().positive(),
    total_duration_seconds: z.number().int().positive(),
    avatar_duration_seconds: z.number().int().nonnegative(),
    avatar_screen_ratio: z.number().min(0).max(1),
    estimated_heygen_credits: z.number().nonnegative(),
    max_credits_per_episode: z.number().positive(),
    within_credit_cap: z.boolean(),
  }),
  citation_report: CitationCheckReportSchema,
  sources: z.array(CitationSourceSchema),
  scenes: z.array(StoryboardSceneSchema).min(1),
});

export type StoryboardDocument = z.infer<typeof StoryboardDocumentSchema>;

export const PublishManifestSchema = z.object({
  schema_version: z.literal('1.0'),
  episode_code: z.string().regex(/^EP\d{3,}$/),
  slug: z.string().min(1),
  archived: z.boolean().default(false),
  archived_at: z.string().datetime().nullable().default(null),
  platforms: z.record(
    z.enum(TARGET_PLATFORMS),
    z.object({
      status: z.enum(['pending', 'scheduled', 'published', 'failed']),
      post_id: z.string().nullable(),
      live_url: z.string().nullable(),
      published_at: z.string().datetime().nullable(),
    }),
  ),
});

export type PublishManifest = z.infer<typeof PublishManifestSchema>;
