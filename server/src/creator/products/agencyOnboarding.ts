// NamBox Creator Pack (Block 6) — 10-Question Multi-Client Agency Onboarding.
// Generates an isolated client workspace under `clients/<client_slug>/` with:
//   - Symlink-free realpath containment (CWE-22 / CWE-59 safe)
//   - Pre-existing workspace collision guard (`409 client_workspace_exists`)
//   - Fail-closed `avatar_config.json` (`avatar_id: 'unconfigured'`, `voice_id: 'unconfigured'`)
//     until the client explicitly authorizes their HeyGen digital presenter & voice clone.
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildDefaultBrandGuide } from '../scaffold.js';
import {
  AgencyClientInterviewSchema,
  CreatorProductsError,
  sanitizeSingleLineText,
  type AgencyClientInterview,
} from './types.js';

export interface OnboardedClientWorkspace {
  client_slug: string;
  client_name: string;
  workspace_rel_dir: string;
  workspace_abs_dir: string;
  written_files: string[];
  created_at: string;
}

async function resolveSafeClientDir(rootDir: string, clientSlug: string): Promise<string> {
  const realRoot = await realpath(resolve(rootDir));
  const relPath = join('clients', clientSlug);
  const target = resolve(realRoot, relPath);
  const rel = relative(realRoot, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CreatorProductsError(422, 'path_escape', `Client workspace path escapes root: "${relPath}"`);
  }

  let current = realRoot;
  for (const seg of rel.split(sep).filter(Boolean)) {
    current = resolve(current, seg);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new CreatorProductsError(422, 'path_escape', `Symlink forbidden in client workspace path: "${relPath}"`);
      }
    } catch (err) {
      if (err instanceof CreatorProductsError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw err;
    }
  }
  return target;
}

export async function onboardAgencyClientWorkspace(
  rawInterview: unknown,
  rootDir: string,
  options: { year?: number; now?: Date } = {},
): Promise<OnboardedClientWorkspace> {
  const parsed = AgencyClientInterviewSchema.safeParse(rawInterview);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'interview'}: ${i.message}`).join('; ');
    throw new CreatorProductsError(422, 'invalid_client_interview', msg);
  }
  const interview: AgencyClientInterview = parsed.data;
  const now = options.now ?? new Date();
  const year = options.year ?? 2027;

  const clientAbsDir = await resolveSafeClientDir(rootDir, interview.client_slug);
  try {
    await lstat(clientAbsDir);
    throw new CreatorProductsError(
      409,
      'client_workspace_exists',
      `Agency client workspace already exists for "${interview.client_slug}"`,
    );
  } catch (err) {
    if (err instanceof CreatorProductsError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const dirs = [
    '00_brand_identity/logos',
    '00_brand_identity/intro_outro',
    '00_brand_identity/sfx_and_music',
    '01_inbox_ideas',
    '02_active_episodes',
    `99_archive/${year}`,
  ];
  for (const d of dirs) {
    await mkdir(join(clientAbsDir, d), { recursive: true });
  }

  const baseBrand = buildDefaultBrandGuide();
  const clientBrand = {
    ...baseBrand,
    channel_name: sanitizeSingleLineText(interview.client_name),
    visual_theme: interview.visual_theme,
    palette: {
      ...baseBrand.palette,
      accent_coral: interview.brand_primary_hex,
    },
    pillars: interview.primary_pillars,
  };

  // Fail-closed until client provides explicit voice/likeness authorization & HeyGen IDs
  const clientAvatarConfig = {
    schema_version: '1.0',
    provider: 'heygen_pro',
    avatar_model: 'avatar_6',
    avatar_id: 'unconfigured',
    voice_engine: 'heygen_professional_voice_clone',
    voice_id: 'unconfigured',
    target_avatar_ratio_min: 0.3,
    target_avatar_ratio_max: 0.4,
    credits_per_avatar_minute: 20,
    monthly_credit_budget: interview.monthly_episode_cadence * interview.heygen_credit_cap_per_episode,
    max_credits_per_episode: interview.heygen_credit_cap_per_episode,
    client_likeness_consent_recorded: false,
  };

  const clientProfile = {
    schema_version: '1.0',
    client_slug: interview.client_slug,
    client_name: sanitizeSingleLineText(interview.client_name),
    contact_name: sanitizeSingleLineText(interview.contact_name),
    contact_email: interview.contact_email.trim().toLowerCase(),
    province_or_city: sanitizeSingleLineText(interview.province_or_city),
    monthly_episode_cadence: interview.monthly_episode_cadence,
    tenant_isolation_prefix: `agency_${interview.client_slug}`,
    requires_client_approval: true,
    onboarded_at: now.toISOString(),
  };

  const files: Array<{ rel: string; data: unknown }> = [
    { rel: '00_brand_identity/brand_guide.json', data: clientBrand },
    { rel: '00_brand_identity/avatar_config.json', data: clientAvatarConfig },
    { rel: '00_brand_identity/client_profile.json', data: clientProfile },
  ];

  const writtenFiles: string[] = [];
  for (const f of files) {
    await writeFile(join(clientAbsDir, f.rel), `${JSON.stringify(f.data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    writtenFiles.push(f.rel);
  }

  return {
    client_slug: interview.client_slug,
    client_name: clientProfile.client_name,
    workspace_rel_dir: `clients/${interview.client_slug}`,
    workspace_abs_dir: clientAbsDir,
    written_files: writtenFiles,
    created_at: now.toISOString(),
  };
}
