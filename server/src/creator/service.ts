// NamBox Creator Pack (Block 1) — Episode Draft & 2-Minute Phone Approval Gate Service.
// - Zero new Postgres tables (V2-25): persists drafts in canonical `records` / `record_versions`
//   (`createDbCreatorPackStore`) and regenerates `.docx` deterministically on demand (zero RAM buffers).
// - Fail-closed production defaults: empty affiliate catalog (`products: []`) and optional avatar config
//   (no synthetic `example-domain.test` or placeholder IDs in live code).
// - Two-case idempotency: honors `Idempotency-Key` header to deduplicate retries while allowing fresh
//   intents after refusal/expiry.
import { createHash } from 'node:crypto';
import type { Sql } from 'postgres';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import { actionHash } from '../../../web/src/api/hash.js';
import { type Json, uuidv7 } from '../db/canonical.js';
import { createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';
import { buildEpisodeDocxBuffer } from './docx.js';
import {
  buildDefaultBrandGuide,
  buildEpisodeFolderPlan,
  type EpisodeFolderPlan,
} from './scaffold.js';
import { generateEpisodeStoryboard, renderStoryboardMarkdown } from './storyboard.js';
import {
  EpisodeIdeaInputSchema,
  StoryboardDocumentSchema,
  type AffiliateCatalog,
  type AvatarConfig,
  type BrandGuide,
  type EpisodeIdeaInput,
  type StoryboardDocument,
} from './types.js';

export class CreatorPackError extends Error {
  constructor(
    readonly status: 404 | 409 | 422 | 423,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CreatorPackError';
  }
}

export interface StoredEpisodeDraft {
  episode_id: string;
  storyboard: StoryboardDocument;
  markdown: string;
  storyboard_sha256: string;
  docx_sha256: string;
  docx_size_bytes: number;
  folder_plan: EpisodeFolderPlan;
  proposal_id: string | null;
  blocking_reasons: string[];
  idempotency_key: string | null;
  created_at: string;
}

export interface CreateEpisodeDraftResult {
  episode_id: string;
  folder_plan: EpisodeFolderPlan;
  storyboard: StoryboardDocument;
  markdown: string;
  storyboard_sha256: string;
  docx_sha256: string;
  docx_size_bytes: number;
  approval_eligible: boolean;
  blocking_reasons: string[];
  proposal: ActionProposal | null;
}

export interface CreatorPackStore {
  saveDraft(draft: StoredEpisodeDraft): Promise<void>;
  getDraft(episodeId: string): Promise<StoredEpisodeDraft | null>;
  findDraftByIdempotencyKey(idempotencyKey: string): Promise<StoredEpisodeDraft | null>;
  listDrafts(): Promise<StoredEpisodeDraft[]>;
  getProposalById?(proposalId: string): Promise<ActionProposal | null>;
  isKillSwitchOn(): Promise<boolean>;
  createProductionProposal(input: {
    episode_id: string;
    params: ActionParamsByType['creator.approve_production'];
    rationale: string;
    idempotency_key: string;
    now: Date;
  }): Promise<ActionProposal>;
}

const EMPTY_AFFILIATE_CATALOG: AffiliateCatalog = {
  schema_version: '1.0',
  max_placements_per_episode: 3,
  products: [],
};

const PLANNING_AVATAR_LIMITS: AvatarConfig = {
  schema_version: '1.0',
  provider: 'heygen_pro',
  avatar_model: 'avatar_6',
  avatar_id: 'unconfigured',
  voice_engine: 'heygen_professional_voice_clone',
  voice_id: 'unconfigured',
  target_avatar_ratio_min: 0.3,
  target_avatar_ratio_max: 0.4,
  credits_per_avatar_minute: 20,
  monthly_credit_budget: 1000,
  max_credits_per_episode: 85,
};

const MAX_IN_MEMORY_DRAFTS = 100;

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function createInMemoryCreatorPackStore(
  options: { killSwitch?: () => boolean } = {},
): CreatorPackStore {
  const drafts = new Map<string, StoredEpisodeDraft>();
  const draftsByKey = new Map<string, string>();
  const proposalsById = new Map<string, ActionProposal>();
  const proposalsByKey = new Map<string, ActionProposal>();

  return {
    async saveDraft(draft) {
      setBounded(drafts, draft.episode_id, draft, MAX_IN_MEMORY_DRAFTS);
      if (draft.idempotency_key) {
        setBounded(draftsByKey, draft.idempotency_key, draft.episode_id, MAX_IN_MEMORY_DRAFTS);
      }
    },
    async getDraft(episodeId) {
      return drafts.get(episodeId) ?? null;
    },
    async findDraftByIdempotencyKey(key) {
      const id = draftsByKey.get(key);
      return id ? (drafts.get(id) ?? null) : null;
    },
    async listDrafts() {
      return [...drafts.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
    },
    async getProposalById(proposalId) {
      return proposalsById.get(proposalId) ?? null;
    },
    async isKillSwitchOn() {
      return options.killSwitch ? options.killSwitch() : false;
    },
    async createProductionProposal(input) {
      const existing = proposalsByKey.get(input.idempotency_key);
      if (existing) return existing;
      const id = uuidv7(input.now.getTime());
      const paramsObj = input.params as unknown as Record<string, unknown>;
      const hash = await actionHash('creator.approve_production', paramsObj);
      const proposal: ActionProposal = {
        id,
        action_type: 'creator.approve_production',
        params: paramsObj,
        action_hash: hash,
        state: 'pending',
        origin: 'agent',
        on_behalf_of: null,
        rationale: input.rationale,
        expires_at: new Date(input.now.getTime() + 7 * 24 * 3600 * 1000).toISOString(),
        about_record_id: null,
        created_at: input.now.toISOString(),
        decided_at: null,
        outcome: null,
        receipt: null,
        owner_note: null,
      };
      proposalsByKey.set(input.idempotency_key, proposal);
      proposalsById.set(proposal.id, proposal);
      return proposal;
    },
  };
}

/**
 * Wraps `NamBoxApi` (e.g. `StandInApi` in tests) with a bounded draft cache (zero `.docx` buffers in RAM).
 */
export function createApiBackedCreatorPackStore(api: NamBoxApi): CreatorPackStore {
  const drafts = new Map<string, StoredEpisodeDraft>();
  const draftsByKey = new Map<string, string>();

  return {
    async saveDraft(draft) {
      setBounded(drafts, draft.episode_id, draft, MAX_IN_MEMORY_DRAFTS);
      if (draft.idempotency_key) {
        setBounded(draftsByKey, draft.idempotency_key, draft.episode_id, MAX_IN_MEMORY_DRAFTS);
      }
    },
    async getDraft(episodeId) {
      return drafts.get(episodeId) ?? null;
    },
    async findDraftByIdempotencyKey(key) {
      const id = draftsByKey.get(key);
      return id ? (drafts.get(id) ?? null) : null;
    },
    async listDrafts() {
      return [...drafts.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
    },
    async getProposalById(proposalId) {
      const all = await api.listActionProposals({ include: 'all' });
      return all.find((p) => p.id === proposalId) ?? null;
    },
    async isKillSwitchOn() {
      const state = await api.getKillSwitch();
      return state.on;
    },
    async createProductionProposal(input) {
      return api.createActionProposal(
        'creator.approve_production',
        input.params,
        input.rationale,
        null,
        input.idempotency_key,
      );
    },
  };
}

/**
 * Production Postgres store persisting episode drafts into canonical `records` / `record_versions`
 * (zero new tables per V2-25, survives server restarts, zero `.docx` buffers held in RAM).
 */
export function createDbCreatorPackStore(
  sql: Sql,
  tenantId: string,
  api: NamBoxApi,
): CreatorPackStore {
  const hydrateDraft = (row: {
    id: string;
    fields: Record<string, unknown>;
    body: string;
    created_at: Date | string;
  }): StoredEpisodeDraft | null => {
    const sbParsed = StoryboardDocumentSchema.safeParse(row.fields.storyboard);
    if (!sbParsed.success) return null;
    const storyboard = sbParsed.data;
    const folderPlan = buildEpisodeFolderPlan(
      Number(storyboard.episode_code.replace(/^EP/i, '')) || 1,
      storyboard.title,
      Number(storyboard.archive_path.split('/')[1]) || 2027,
    );
    return {
      episode_id: storyboard.episode_id,
      storyboard,
      markdown: row.body,
      storyboard_sha256: String(row.fields.storyboard_sha256 ?? ''),
      docx_sha256: String(row.fields.docx_sha256 ?? ''),
      docx_size_bytes: Number(row.fields.docx_size_bytes ?? 0),
      folder_plan: folderPlan,
      proposal_id: typeof row.fields.proposal_id === 'string' ? row.fields.proposal_id : null,
      blocking_reasons: Array.isArray(row.fields.blocking_reasons)
        ? row.fields.blocking_reasons.filter((r): r is string => typeof r === 'string')
        : [],
      idempotency_key: typeof row.fields.idempotency_key === 'string' ? row.fields.idempotency_key : null,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  };

  return {
    async saveDraft(draft) {
      await withTenant(sql, tenantId, async (tx) => {
        await createRecord(tx, tenantId, {
          kind: 'note',
          content: {
            fields: {
              title: `${draft.storyboard.episode_code}: ${draft.storyboard.title}`,
              record_kind: 'creator_episode',
              episode_id: draft.episode_id,
              episode_code: draft.storyboard.episode_code,
              proposal_id: draft.proposal_id,
              blocking_reasons: draft.blocking_reasons,
              idempotency_key: draft.idempotency_key,
              storyboard_sha256: draft.storyboard_sha256,
              docx_sha256: draft.docx_sha256,
              docx_size_bytes: draft.docx_size_bytes,
              storyboard: draft.storyboard as unknown as Json,
            },
            body: draft.markdown,
            trashed: false,
            attachments: [],
          },
          actor: { kind: 'system', id: null },
          source: 'import',
          action: 'record.create',
        });
      });
    },
    async getDraft(episodeId) {
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<{ id: string; fields: Record<string, unknown>; body: string; created_at: Date }[]>`
          SELECT r.id, rv.fields, rv.body, rv.created_at
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id AND rv.tenant_id = r.tenant_id
          WHERE r.kind = 'note'
            AND rv.trashed = false
            AND rv.fields->>'record_kind' = 'creator_episode'
            AND rv.fields->>'episode_id' = ${episodeId}
          ORDER BY rv.created_at DESC
          LIMIT 1
        `;
        return rows[0] ? hydrateDraft(rows[0]) : null;
      });
    },
    async findDraftByIdempotencyKey(key) {
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<{ id: string; fields: Record<string, unknown>; body: string; created_at: Date }[]>`
          SELECT r.id, rv.fields, rv.body, rv.created_at
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id AND rv.tenant_id = r.tenant_id
          WHERE r.kind = 'note'
            AND rv.trashed = false
            AND rv.fields->>'record_kind' = 'creator_episode'
            AND rv.fields->>'idempotency_key' = ${key}
          ORDER BY rv.created_at DESC
          LIMIT 1
        `;
        return rows[0] ? hydrateDraft(rows[0]) : null;
      });
    },
    async listDrafts() {
      return withTenant(sql, tenantId, async (tx) => {
        const rows = await tx<{ id: string; fields: Record<string, unknown>; body: string; created_at: Date }[]>`
          SELECT r.id, rv.fields, rv.body, rv.created_at
          FROM records r
          JOIN record_versions rv ON rv.id = r.current_version_id AND rv.tenant_id = r.tenant_id
          WHERE r.kind = 'note'
            AND rv.trashed = false
            AND rv.fields->>'record_kind' = 'creator_episode'
          ORDER BY rv.created_at DESC
          LIMIT 100
        `;
        return rows.map(hydrateDraft).filter((d): d is StoredEpisodeDraft => d !== null);
      });
    },
    async getProposalById(proposalId) {
      const all = await api.listActionProposals({ include: 'all' });
      return all.find((p) => p.id === proposalId) ?? null;
    },
    async isKillSwitchOn() {
      const state = await api.getKillSwitch();
      return state.on;
    },
    async createProductionProposal(input) {
      return api.createActionProposal(
        'creator.approve_production',
        input.params,
        input.rationale,
        null,
        input.idempotency_key,
      );
    },
  };
}

export interface CreatorPackServiceOptions {
  store: CreatorPackStore;
  brandGuide?: BrandGuide;
  avatarConfig?: AvatarConfig | null;
  affiliateCatalog?: AffiliateCatalog;
  requireConfiguredAvatar?: boolean;
  onActionProposalCreated?: () => void;
  now?: () => Date;
}

export class CreatorPackService {
  private readonly store: CreatorPackStore;
  private readonly brandGuide: BrandGuide;
  private readonly avatarConfig: AvatarConfig | null;
  private readonly affiliateCatalog: AffiliateCatalog;
  private readonly requireConfiguredAvatar: boolean;
  private readonly onActionProposalCreated: (() => void) | undefined;
  private readonly now: () => Date;

  constructor(opts: CreatorPackServiceOptions) {
    this.store = opts.store;
    this.brandGuide = opts.brandGuide ?? buildDefaultBrandGuide();
    this.avatarConfig = opts.avatarConfig ?? null;
    this.affiliateCatalog = opts.affiliateCatalog ?? EMPTY_AFFILIATE_CATALOG;
    this.requireConfiguredAvatar = opts.requireConfiguredAvatar ?? false;
    this.onActionProposalCreated = opts.onActionProposalCreated;
    this.now = opts.now ?? (() => new Date());
  }

  getBrandIdentity(): {
    brand_guide: BrandGuide;
    avatar_configured: boolean;
    avatar_config: AvatarConfig | null;
    affiliate_catalog: AffiliateCatalog;
  } {
    return {
      brand_guide: this.brandGuide,
      avatar_configured: this.avatarConfig !== null,
      avatar_config: this.avatarConfig,
      affiliate_catalog: this.affiliateCatalog,
    };
  }

  async getDraft(episodeId: string): Promise<StoredEpisodeDraft | null> {
    return this.store.getDraft(episodeId);
  }

  async renderDraftDocx(episodeId: string): Promise<{ draft: StoredEpisodeDraft; buffer: Buffer } | null> {
    const draft = await this.store.getDraft(episodeId);
    if (!draft) return null;
    const buffer = buildEpisodeDocxBuffer(draft.storyboard);
    return { draft, buffer };
  }

  async listDrafts(): Promise<StoredEpisodeDraft[]> {
    return this.store.listDrafts();
  }

  async createEpisodeDraft(
    rawInput: unknown,
    options: { idempotencyKey?: string } = {},
  ): Promise<CreateEpisodeDraftResult> {
    const parsed = EpisodeIdeaInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
      throw new CreatorPackError(422, 'invalid_episode_idea', msg);
    }

    const reqKey = options.idempotencyKey?.trim() || null;
    if (reqKey) {
      const existing = await this.store.findDraftByIdempotencyKey(reqKey);
      if (existing) {
        const proposal = existing.proposal_id && this.store.getProposalById
          ? await this.store.getProposalById(existing.proposal_id)
          : null;
        return {
          episode_id: existing.episode_id,
          folder_plan: existing.folder_plan,
          storyboard: existing.storyboard,
          markdown: existing.markdown,
          storyboard_sha256: existing.storyboard_sha256,
          docx_sha256: existing.docx_sha256,
          docx_size_bytes: existing.docx_size_bytes,
          approval_eligible: existing.blocking_reasons.length === 0 && proposal !== null,
          blocking_reasons: existing.blocking_reasons,
          proposal,
        };
      }
    }

    const input: EpisodeIdeaInput = parsed.data;
    const now = this.now();
    const episodeId = uuidv7(now.getTime());
    const folderPlan = buildEpisodeFolderPlan(input.episode_number, input.title, input.year);
    const effectiveAvatar = this.avatarConfig ?? PLANNING_AVATAR_LIMITS;
    const storyboard = generateEpisodeStoryboard(input, this.brandGuide, effectiveAvatar, {
      episodeId,
      affiliateCatalog: this.affiliateCatalog,
      now,
    });
    const markdown = renderStoryboardMarkdown(storyboard);
    const docxBuffer = buildEpisodeDocxBuffer(storyboard);

    const storyboardJsonStr = JSON.stringify(storyboard, null, 2);
    const storyboardSha = sha256Hex(storyboardJsonStr);
    const docxSha = sha256Hex(docxBuffer);

    const blockingReasons: string[] = [];
    if (this.requireConfiguredAvatar && this.avatarConfig === null) {
      blockingReasons.push('HeyGen Avatar 6 / Professional Voice Clone is not configured on this server');
    }
    if (!storyboard.citation_report.passed) {
      blockingReasons.push(
        `Citation check failed (${storyboard.citation_report.failed_claims} failed, ${storyboard.citation_report.unverified_script_claims.length} uncited claims)`,
      );
    }
    if (!storyboard.metrics.within_credit_cap) {
      blockingReasons.push(
        `Estimated HeyGen credits (${storyboard.metrics.estimated_heygen_credits}) exceed episode spending cap (${storyboard.metrics.max_credits_per_episode})`,
      );
    }
    if (storyboard.metrics.estimated_heygen_credits > effectiveAvatar.monthly_credit_budget) {
      blockingReasons.push(
        `Estimated HeyGen credits (${storyboard.metrics.estimated_heygen_credits}) exceed monthly credit budget (${effectiveAvatar.monthly_credit_budget})`,
      );
    }
    if (storyboard.brand_deal.is_brand_deal && !storyboard.brand_deal.disclosure_attached) {
      blockingReasons.push(
        'Brand deal episode requires ASCI (India) / FTC (US) paid-partnership disclosure before approval (Decision 34)',
      );
    }
    if (
      storyboard.synthetic_media.contains_synthetic_media
      && !storyboard.synthetic_media.sgi_disclosure_attached
    ) {
      blockingReasons.push(
        'Synthetic media episode requires India ASCI SGI / MeitY AI-labelling disclosure before approval (eff. Dec 29, 2026)',
      );
    }
    if (await this.store.isKillSwitchOn()) {
      blockingReasons.push('Kill Switch is ON — production proposals are paused');
    }

    let proposal: ActionProposal | null = null;
    const approvalEligible = blockingReasons.length === 0;

    if (approvalEligible) {
      const params: ActionParamsByType['creator.approve_production'] = {
        episode_id: episodeId,
        episode_code: storyboard.episode_code,
        title: storyboard.title,
        pillar: storyboard.pillar,
        visual_theme: storyboard.visual_theme,
        folder_path: storyboard.folder_path,
        scene_count: storyboard.metrics.scene_count,
        total_duration_seconds: storyboard.metrics.total_duration_seconds,
        avatar_screen_ratio: storyboard.metrics.avatar_screen_ratio,
        estimated_heygen_credits: storyboard.metrics.estimated_heygen_credits,
        max_credits_per_episode: storyboard.metrics.max_credits_per_episode,
        citation_check_passed: true,
        verified_citations: storyboard.citation_report.verified_claims,
        is_brand_deal: storyboard.brand_deal.is_brand_deal,
        disclosure_attached: storyboard.brand_deal.disclosure_attached,
        contains_synthetic_media: storyboard.synthetic_media.contains_synthetic_media,
        sgi_disclosure_attached: storyboard.synthetic_media.sgi_disclosure_attached,
        affiliate_count: storyboard.affiliate_placements.length,
        ...(storyboard.course_or_book_module
          ? {
              course_or_book_module: `${storyboard.course_or_book_module.course_or_book_title} #${storyboard.course_or_book_module.module_number}`,
            }
          : {}),
        storyboard_sha256: storyboardSha,
        docx_sha256: docxSha,
        target_platforms: storyboard.target_platforms,
      };
      const proposalKey = reqKey
        ? `creator-prod-${reqKey}`
        : `creator-prod-${storyboard.episode_code}-${episodeId}`;
      // Note: proposal creation uses a deterministic idempotency_key (`creator-prod-${reqKey}`)
      // so a retry after a transient saveDraft failure reuses the same proposal instead of duplicating it.
      proposal = await this.store.createProductionProposal({
        episode_id: episodeId,
        params,
        rationale:
          `2-min approval gate for ${storyboard.episode_code} ("${storyboard.title}"): `
          + `${storyboard.metrics.scene_count} scenes (${storyboard.visual_theme}), ${Math.round(storyboard.metrics.avatar_screen_ratio * 100)}% Avatar 6, `
          + `est. ${storyboard.metrics.estimated_heygen_credits}/${storyboard.metrics.max_credits_per_episode} HeyGen credits, `
          + `${storyboard.citation_report.verified_claims} verified citations, ${storyboard.affiliate_placements.length} affiliate matches.`,
        idempotency_key: proposalKey,
        now,
      });
      this.onActionProposalCreated?.();
    }

    await this.store.saveDraft({
      episode_id: episodeId,
      storyboard,
      markdown,
      storyboard_sha256: storyboardSha,
      docx_sha256: docxSha,
      docx_size_bytes: docxBuffer.length,
      folder_plan: folderPlan,
      proposal_id: proposal?.id ?? null,
      blocking_reasons: blockingReasons,
      idempotency_key: reqKey,
      created_at: now.toISOString(),
    });

    return {
      episode_id: episodeId,
      folder_plan: folderPlan,
      storyboard,
      markdown,
      storyboard_sha256: storyboardSha,
      docx_sha256: docxSha,
      docx_size_bytes: docxBuffer.length,
      approval_eligible: approvalEligible,
      blocking_reasons: blockingReasons,
      proposal,
    };
  }
}
