// NamBox Creator Pack (Block 1) — Episode Draft & 2-Minute Phone Approval Gate Service.
// - Zero new Postgres tables (V2-25): stores episodes via canonical records/action_proposals or
//   an injected CreatorPackStore.
// - Enforces Decisions 34 (ASCI/FTC brand-deal gate), India ASCI SGI / MeitY AI-labelling
//   (eff. Dec 29, 2026), 45–47 (fail-closed citation check), and 138 (HeyGen credit spending cap
//   + Kill Switch + exact-byte action_hash binding).
import { createHash } from 'node:crypto';
import type { ActionParamsByType, ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import { actionHash } from '../../../web/src/api/hash.js';
import { uuidv7 } from '../db/canonical.js';
import { buildDefaultAffiliateCatalog } from './affiliates.js';
import { buildEpisodeDocxBuffer } from './docx.js';
import {
  buildDefaultAvatarConfig,
  buildDefaultBrandGuide,
  buildEpisodeFolderPlan,
  type EpisodeFolderPlan,
} from './scaffold.js';
import { generateEpisodeStoryboard, renderStoryboardMarkdown } from './storyboard.js';
import {
  EpisodeIdeaInputSchema,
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
  docx_buffer: Buffer;
  storyboard_sha256: string;
  docx_sha256: string;
  folder_plan: EpisodeFolderPlan;
  proposal_id: string | null;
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
  listDrafts(): Promise<StoredEpisodeDraft[]>;
  isKillSwitchOn(): Promise<boolean>;
  createProductionProposal(input: {
    episode_id: string;
    params: ActionParamsByType['creator.approve_production'];
    rationale: string;
    idempotency_key: string;
    now: Date;
  }): Promise<ActionProposal>;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function createInMemoryCreatorPackStore(
  options: { killSwitch?: () => boolean } = {},
): CreatorPackStore {
  const drafts = new Map<string, StoredEpisodeDraft>();
  const proposals = new Map<string, ActionProposal>();

  return {
    async saveDraft(draft) {
      drafts.set(draft.episode_id, draft);
    },
    async getDraft(episodeId) {
      return drafts.get(episodeId) ?? null;
    },
    async listDrafts() {
      return [...drafts.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
    },
    async isKillSwitchOn() {
      return options.killSwitch ? options.killSwitch() : false;
    },
    async createProductionProposal(input) {
      const existing = proposals.get(input.idempotency_key);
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
      proposals.set(input.idempotency_key, proposal);
      return proposal;
    },
  };
}

/**
 * Wraps NamBox's canonical `NamBoxApi` (e.g. `ServerApi`) so production proposals
 * land directly in the owner's live Proposal Command Center & Outbox (`action_proposals`).
 */
export function createApiBackedCreatorPackStore(api: NamBoxApi): CreatorPackStore {
  const drafts = new Map<string, StoredEpisodeDraft>();
  return {
    async saveDraft(draft) {
      drafts.set(draft.episode_id, draft);
    },
    async getDraft(episodeId) {
      return drafts.get(episodeId) ?? null;
    },
    async listDrafts() {
      return [...drafts.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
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
  avatarConfig?: AvatarConfig;
  affiliateCatalog?: AffiliateCatalog;
  onActionProposalCreated?: () => void;
  now?: () => Date;
}

export class CreatorPackService {
  private readonly store: CreatorPackStore;
  private readonly brandGuide: BrandGuide;
  private readonly avatarConfig: AvatarConfig;
  private readonly affiliateCatalog: AffiliateCatalog;
  private readonly onActionProposalCreated: (() => void) | undefined;
  private readonly now: () => Date;

  constructor(opts: CreatorPackServiceOptions) {
    this.store = opts.store;
    this.brandGuide = opts.brandGuide ?? buildDefaultBrandGuide();
    this.avatarConfig = opts.avatarConfig ?? buildDefaultAvatarConfig();
    this.affiliateCatalog = opts.affiliateCatalog ?? buildDefaultAffiliateCatalog();
    this.onActionProposalCreated = opts.onActionProposalCreated;
    this.now = opts.now ?? (() => new Date());
  }

  getBrandIdentity(): {
    brand_guide: BrandGuide;
    avatar_config: AvatarConfig;
    affiliate_catalog: AffiliateCatalog;
  } {
    return {
      brand_guide: this.brandGuide,
      avatar_config: this.avatarConfig,
      affiliate_catalog: this.affiliateCatalog,
    };
  }

  async getDraft(episodeId: string): Promise<StoredEpisodeDraft | null> {
    return this.store.getDraft(episodeId);
  }

  async listDrafts(): Promise<StoredEpisodeDraft[]> {
    return this.store.listDrafts();
  }

  /**
   * End-to-end Block 1 pipeline:
   *   1. Validates EpisodeIdeaInput via Zod
   *   2. Computes cloud folder & archive plan (`02_active_episodes/EP###_<slug>/`)
   *   3. Generates Vox-style storyboard (`storyboard.json`) + 3 A/B packaging variants + affiliate matches + Citation Check
   *   4. Builds pure-TS OOXML `01_script_and_storyboard.docx` with 8-column Master Production Table
   *   5. Evaluates fail-closed gates (Citations, HeyGen credit cap, ASCI/FTC brand deal, ASCI SGI synthetic media, Kill Switch)
   *   6. Creates a pending §11 `creator.approve_production` Proposal Card ONLY if all gates pass
   */
  async createEpisodeDraft(rawInput: unknown): Promise<CreateEpisodeDraftResult> {
    const parsed = EpisodeIdeaInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
      throw new CreatorPackError(422, 'invalid_episode_idea', msg);
    }

    const input: EpisodeIdeaInput = parsed.data;
    const now = this.now();
    const episodeId = uuidv7(now.getTime());
    const folderPlan = buildEpisodeFolderPlan(input.episode_number, input.title, input.year);
    const storyboard = generateEpisodeStoryboard(input, this.brandGuide, this.avatarConfig, {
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
      proposal = await this.store.createProductionProposal({
        episode_id: episodeId,
        params,
        rationale:
          `2-min approval gate for ${storyboard.episode_code} ("${storyboard.title}"): `
          + `${storyboard.metrics.scene_count} scenes (${storyboard.visual_theme}), ${Math.round(storyboard.metrics.avatar_screen_ratio * 100)}% Avatar 6, `
          + `est. ${storyboard.metrics.estimated_heygen_credits}/${storyboard.metrics.max_credits_per_episode} HeyGen credits, `
          + `${storyboard.citation_report.verified_claims} verified citations, ${storyboard.affiliate_placements.length} affiliate matches.`,
        idempotency_key: `creator-prod-${storyboard.episode_code}-${storyboardSha.slice(0, 16)}`,
        now,
      });
      this.onActionProposalCreated?.();
    }

    await this.store.saveDraft({
      episode_id: episodeId,
      storyboard,
      markdown,
      docx_buffer: docxBuffer,
      storyboard_sha256: storyboardSha,
      docx_sha256: docxSha,
      folder_plan: folderPlan,
      proposal_id: proposal?.id ?? null,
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
