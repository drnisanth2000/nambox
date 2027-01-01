// NamBox Creator Pack (Block 1) — Brand Identity defaults & Cloud Folder / Archive scaffold.
// Produces the exact Google Drive / Storage tree locked on 2027-01-01:
//   00_brand_identity/ (brand_guide.json, avatar_config.json, affiliate_catalog.json, logos/, intro_outro/, sfx_and_music/)
//   01_inbox_ideas/
//   02_active_episodes/EP###_<slug>/
//   99_archive/<year>/EP###_<slug>/
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildDefaultAffiliateCatalog } from './affiliates.js';
import {
  AvatarConfigSchema,
  BrandGuideSchema,
  CREATOR_PILLARS,
  type AffiliateCatalog,
  type AvatarConfig,
  type BrandGuide,
} from './types.js';

export const CREATOR_ROOT_FOLDERS = [
  '00_brand_identity',
  '00_brand_identity/logos',
  '00_brand_identity/intro_outro',
  '00_brand_identity/sfx_and_music',
  '01_inbox_ideas',
  '02_active_episodes',
  '99_archive',
] as const;

export interface EpisodeFolderPlan {
  episode_code: string;
  slug: string;
  episode_dir: string;
  archive_dir: string;
  script_docx_path: string;
  storyboard_json_path: string;
  publish_manifest_path: string;
  directories: string[];
}

export function slugifyEpisodeTitle(title: string): string {
  const full = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!full) return 'untitled-episode';
  if (full.length <= 96) return full;
  const cut = full.slice(0, 96);
  const lastDash = cut.lastIndexOf('-');
  return (lastDash > 24 ? cut.slice(0, lastDash) : cut).replace(/-+$/g, '') || 'untitled-episode';
}

export function formatEpisodeCode(episodeNumber: number): string {
  const safe = Math.max(1, Math.floor(episodeNumber));
  return `EP${String(safe).padStart(3, '0')}`;
}

export function buildEpisodeFolderPlan(
  episodeNumber: number,
  title: string,
  year = 2027,
): EpisodeFolderPlan {
  const episode_code = formatEpisodeCode(episodeNumber);
  const slug = slugifyEpisodeTitle(title);
  const folderName = `${episode_code}_${slug}`;
  const episode_dir = `02_active_episodes/${folderName}`;
  const archive_dir = `99_archive/${year}/${folderName}`;

  const directories = [
    ...CREATOR_ROOT_FOLDERS,
    `99_archive/${year}`,
    episode_dir,
    `${episode_dir}/02_raw_assets`,
    `${episode_dir}/02_raw_assets/images`,
    `${episode_dir}/02_raw_assets/videos`,
    `${episode_dir}/02_raw_assets/audio`,
    `${episode_dir}/03_vox_scenes`,
    `${episode_dir}/04_final_exports`,
  ];

  return {
    episode_code,
    slug,
    episode_dir,
    archive_dir,
    script_docx_path: `${episode_dir}/01_script_and_storyboard.docx`,
    storyboard_json_path: `${episode_dir}/storyboard.json`,
    publish_manifest_path: `${episode_dir}/publish_manifest.json`,
    directories,
  };
}

export function buildDefaultBrandGuide(): BrandGuide {
  return BrandGuideSchema.parse({
    schema_version: '1.0',
    channel_name: 'NamBox Editorial Studio',
    language: 'en',
    visual_theme: 'vox_paper',
    editorial_style:
      'Vox / Johnny Harris / Nitish Rajput editorial documentary — warm archival paper and subtle grid textures, marker highlights over cited papers, animated charts, timelines, cutout boards with directional arrows, and understated tactile SFX.',
    pillars: [...CREATOR_PILLARS],
    palette: {
      paper_bg: '#F6F1E7',
      ink_primary: '#1E1D1B',
      ink_muted: '#5D5850',
      highlight_marker: '#F4D35E',
      accent_coral: '#D95D39',
      accent_teal: '#2A7B76',
      grid_line: '#DDD4C4',
    },
    typography: {
      headline_font: 'Playfair Display / Editorial Serif',
      body_font: 'Inter / Clean Sans',
      mono_font: 'JetBrains Mono / Data Labels',
    },
    tone_guidelines: [
      'Calm, evidence-first, and practical for busy clinicians and thoughtful professionals.',
      'Cite every clinical or financial claim directly on screen with paper/guideline locators.',
      'Zero hype, zero fear-mongering, zero unverified shortcuts.',
    ],
    disclaimers: {
      clinical:
        'Educational content only — not personal medical advice. Always apply clinical judgment and institutional privacy policies.',
      financial:
        'Educational discussion only — not SEBI-registered investment or tax advice. Consult a qualified advisor before acting.',
      brand_deal_asci_ftc:
        'Paid partnership disclosure (ASCI India / FTC US): This episode includes a sponsored collaboration. Editorial conclusions remain independent.',
      sgi_synthetic_media:
        'AI / Synthetic Media Disclosure (ASCI SGI & MeitY IT Rules): This video uses an owner-authorized AI digital presenter and/or synthetic illustrative visuals.',
      affiliate_asci_ftc:
        'Affiliate disclosure (ASCI India / FTC US): Some links below are affiliate links; we may earn a small commission at no extra cost to you.',
    },
    audio_policy: {
      music_sources: ['YouTube Audio Library (Royalty-Free)', 'Google Lyria (Original Bed)'],
      commercial_music_forbidden: true,
      voice_lufs: -14,
      sfx_db: -24,
      music_ducked_db: -30,
    },
  });
}

export function buildDefaultAvatarConfig(): AvatarConfig {
  return AvatarConfigSchema.parse({
    schema_version: '1.0',
    provider: 'heygen_pro',
    avatar_model: 'avatar_6',
    avatar_id: 'placeholder_avatar_6_id',
    voice_engine: 'heygen_professional_voice_clone',
    voice_id: 'placeholder_pvc_voice_id',
    target_avatar_ratio_min: 0.3,
    target_avatar_ratio_max: 0.4,
    credits_per_avatar_minute: 20,
    monthly_credit_budget: 1000,
    max_credits_per_episode: 85,
  });
}

export interface ScaffoldedWorkspaceResult {
  root_dir: string;
  created_directories: string[];
  written_files: string[];
}

/**
 * Materializes the Creator Pack folder tree and `00_brand_identity/*.json` files
 * under a safe local directory (for synthetic testing or local mirror).
 */
export async function scaffoldCreatorWorkspace(
  rootDir: string,
  options: {
    episodePlan?: EpisodeFolderPlan;
    brandGuide?: BrandGuide;
    avatarConfig?: AvatarConfig;
    affiliateCatalog?: AffiliateCatalog;
  } = {},
): Promise<ScaffoldedWorkspaceResult> {
  const absRoot = resolve(rootDir);
  const brandGuide = options.brandGuide ?? buildDefaultBrandGuide();
  const avatarConfig = options.avatarConfig ?? buildDefaultAvatarConfig();
  const affiliateCatalog = options.affiliateCatalog ?? buildDefaultAffiliateCatalog();
  const dirs = options.episodePlan ? options.episodePlan.directories : [...CREATOR_ROOT_FOLDERS];

  for (const rel of dirs) {
    await mkdir(join(absRoot, rel), { recursive: true });
  }

  const brandGuidePath = '00_brand_identity/brand_guide.json';
  const avatarConfigPath = '00_brand_identity/avatar_config.json';
  const affiliateCatalogPath = '00_brand_identity/affiliate_catalog.json';

  await writeFile(join(absRoot, brandGuidePath), `${JSON.stringify(brandGuide, null, 2)}\n`, 'utf8');
  await writeFile(join(absRoot, avatarConfigPath), `${JSON.stringify(avatarConfig, null, 2)}\n`, 'utf8');
  await writeFile(join(absRoot, affiliateCatalogPath), `${JSON.stringify(affiliateCatalog, null, 2)}\n`, 'utf8');

  return {
    root_dir: absRoot,
    created_directories: dirs,
    written_files: [brandGuidePath, avatarConfigPath, affiliateCatalogPath],
  };
}
