// NamBox Creator Pack (Block 6) — 10-Question Multi-Client Agency Onboarding.
// Generates an isolated client workspace under `clients/<client_slug>/` with:
//   - Validated integer `year` (2020–2100, prevents CWE-22 via options.year)
//   - Atomic non-recursive `mkdir(clientAbsDir, { mode: 0o700 })` (`EEXIST` -> `409`, race-free!)
//   - Symlink-free realpath containment + `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (`0o600`) file writes
//   - Automatic rollback (`rm(clientAbsDir)`) if any post-mkdir step fails (no orphaned half-initialized dirs)
//   - Validated `BrandGuideSchema` + fail-closed `avatar_config.json` (`avatar_id: 'unconfigured'`)
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { buildDefaultBrandGuide } from '../scaffold.js';
import { BrandGuideSchema } from '../types.js';
import {
  AgencyClientInterviewSchema,
  CreatorProductsError,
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

async function assertNotSymlinkAndContained(realRoot: string, absPath: string, label: string): Promise<void> {
  const st = await lstat(absPath);
  if (st.isSymbolicLink()) {
    throw new CreatorProductsError(422, 'path_escape', `Symlink forbidden in client workspace: "${label}"`);
  }
  const realTarget = await realpath(absPath);
  const rel = relative(realRoot, realTarget);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new CreatorProductsError(422, 'path_escape', `Path escapes workspace root: "${label}"`);
  }
}

async function writeExclusiveNoFollow(filePath: string, content: string): Promise<void> {
  const flags =
    fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_EXCL
    | fsConstants.O_NOFOLLOW;
  const handle = await open(filePath, flags, 0o600);
  try {
    await handle.writeFile(content, 'utf8');
  } finally {
    await handle.close();
  }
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

  if (typeof year !== 'number' || !Number.isInteger(year) || year < 2020 || year > 2100) {
    throw new CreatorProductsError(422, 'invalid_year', 'Archive year must be an integer between 2020 and 2100');
  }

  const realRoot = await realpath(resolve(rootDir));
  const clientsDir = resolve(realRoot, 'clients');
  try {
    await assertNotSymlinkAndContained(realRoot, clientsDir, 'clients');
  } catch (err) {
    if (err instanceof CreatorProductsError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      await mkdir(clientsDir, { recursive: true, mode: 0o700 });
      await assertNotSymlinkAndContained(realRoot, clientsDir, 'clients');
    } else {
      throw err;
    }
  }

  const clientAbsDir = resolve(clientsDir, interview.client_slug);
  const relCheck = relative(clientsDir, clientAbsDir);
  if (relCheck === '' || relCheck.startsWith('..') || relCheck.includes(sep) || isAbsolute(relCheck)) {
    throw new CreatorProductsError(422, 'path_escape', `Unsafe client slug path: "${interview.client_slug}"`);
  }

  // Reject pre-existing symlink at clients/<slug> before atomic mkdir
  try {
    const existingSt = await lstat(clientAbsDir);
    if (existingSt.isSymbolicLink()) {
      throw new CreatorProductsError(
        422,
        'path_escape',
        `Symlink forbidden at client workspace target: "clients/${interview.client_slug}"`,
      );
    }
    throw new CreatorProductsError(
      409,
      'client_workspace_exists',
      `Agency client workspace already exists for "${interview.client_slug}"`,
    );
  } catch (err) {
    if (err instanceof CreatorProductsError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  // Atomic non-recursive mkdir guarantees race-free 409 on concurrent onboarding calls
  try {
    await mkdir(clientAbsDir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CreatorProductsError(
        409,
        'client_workspace_exists',
        `Agency client workspace already exists for "${interview.client_slug}"`,
      );
    }
    throw err;
  }

  // From here onward, roll back `clientAbsDir` if any step fails so retries are never deadlocked by orphaned dirs
  try {
    await assertNotSymlinkAndContained(realRoot, clientAbsDir, `clients/${interview.client_slug}`);

    const dirs = [
      '00_brand_identity',
      '00_brand_identity/logos',
      '00_brand_identity/intro_outro',
      '00_brand_identity/sfx_and_music',
      '01_inbox_ideas',
      '02_active_episodes',
      '99_archive',
      `99_archive/${year}`,
    ];
    for (const d of dirs) {
      await mkdir(join(clientAbsDir, d), { mode: 0o700 });
    }

    const baseBrand = buildDefaultBrandGuide();
    const clientBrand = BrandGuideSchema.parse({
      ...baseBrand,
      channel_name: interview.client_name,
      visual_theme: interview.visual_theme,
      palette: {
        ...baseBrand.palette,
        accent_coral: interview.brand_primary_hex,
      },
      pillars: interview.primary_pillars,
    });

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
      client_name: interview.client_name,
      contact_name: interview.contact_name,
      contact_email: interview.contact_email.trim().toLowerCase(),
      province_or_city: interview.province_or_city,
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
      await writeExclusiveNoFollow(join(clientAbsDir, f.rel), `${JSON.stringify(f.data, null, 2)}\n`);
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
  } catch (err) {
    await rm(clientAbsDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
