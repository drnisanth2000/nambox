// NamBox Creator Pack (Block 2) — Fail-closed Production Execution Gate & Credit Reservation Guard.
// Enforces EVERY §11 invariant BEFORE spending a single HeyGen credit or calling an external media API:
//   1. Kill Switch must be OFF (423)
//   2. Proposal must be `creator.approve_production`, `state === 'approved'`, `outcome === null`
//   3. Cryptographic `actionHash('creator.approve_production', proposal.params)` must match `proposal.action_hash`
//   4. Exact `storyboard_sha256` must match the storyboard bytes on disk/memory
//   5. Citations, ASCI/FTC brand-deal disclosure, and India ASCI SGI flags must all be verified
//   6. Per-episode AND monthly HeyGen credit budgets must not be exceeded (Decision 138)
import { createHash } from 'node:crypto';
import type { ActionProposal } from '../../../../web/src/api/contract.js';
import { actionHash } from '../../../../web/src/api/hash.js';
import type { AvatarConfig, StoryboardDocument } from '../types.js';

export class ProductionGateError extends Error {
  constructor(
    readonly status: 403 | 409 | 412 | 422 | 423,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ProductionGateError';
  }
}

export interface CreditLedger {
  getMonthlyCreditsUsed(yearMonth: string): Promise<number>;
  reserveCredits(yearMonth: string, episodeCode: string, credits: number): Promise<void>;
  releaseReservation(yearMonth: string, episodeCode: string, credits: number): Promise<void>;
}

export function createInMemoryCreditLedger(initialUsed = 0): CreditLedger {
  const byMonth = new Map<string, number>();
  const reserved = new Set<string>();

  return {
    async getMonthlyCreditsUsed(yearMonth) {
      return byMonth.get(yearMonth) ?? initialUsed;
    },
    async reserveCredits(yearMonth, episodeCode, credits) {
      const key = `${yearMonth}:${episodeCode}`;
      if (reserved.has(key)) return;
      const current = byMonth.get(yearMonth) ?? initialUsed;
      byMonth.set(yearMonth, Number((current + credits).toFixed(2)));
      reserved.add(key);
    },
    async releaseReservation(yearMonth, episodeCode, credits) {
      const key = `${yearMonth}:${episodeCode}`;
      if (!reserved.has(key)) return;
      const current = byMonth.get(yearMonth) ?? initialUsed;
      byMonth.set(yearMonth, Math.max(0, Number((current - credits).toFixed(2))));
      reserved.delete(key);
    },
  };
}

export interface VerifyProductionGateInput {
  proposal: ActionProposal;
  storyboard: StoryboardDocument;
  avatarConfig: AvatarConfig;
  creditLedger: CreditLedger;
  isKillSwitchOn: () => Promise<boolean>;
  now?: Date;
}

export interface ProductionGateTicket {
  proposal_id: string;
  action_hash: string;
  storyboard_sha256: string;
  year_month: string;
  reserved_credits: number;
  remaining_monthly_credits: number;
}

export function computeStoryboardSha256(storyboard: StoryboardDocument): string {
  return createHash('sha256').update(JSON.stringify(storyboard, null, 2)).digest('hex');
}

export async function verifyAndReserveProductionGate(
  input: VerifyProductionGateInput,
): Promise<ProductionGateTicket> {
  if (await input.isKillSwitchOn()) {
    throw new ProductionGateError(423, 'kill_switch_on', 'Kill Switch is ON — cloud production is paused');
  }

  const { proposal, storyboard, avatarConfig, creditLedger } = input;
  if (proposal.action_type !== 'creator.approve_production') {
    throw new ProductionGateError(422, 'wrong_action_type', `Expected creator.approve_production, got ${proposal.action_type}`);
  }
  if (proposal.state !== 'approved') {
    throw new ProductionGateError(412, 'not_approved', `Production proposal is ${proposal.state}, not approved`);
  }
  if (proposal.outcome !== null) {
    throw new ProductionGateError(409, 'already_settled', `Production proposal already settled (${proposal.outcome})`);
  }

  const expectedActionHash = await actionHash('creator.approve_production', proposal.params);
  if (expectedActionHash !== proposal.action_hash) {
    throw new ProductionGateError(409, 'action_hash_mismatch', 'Proposal params do not match approved action_hash');
  }

  const actualStoryboardSha = computeStoryboardSha256(storyboard);
  const approvedStoryboardSha = typeof proposal.params.storyboard_sha256 === 'string'
    ? proposal.params.storyboard_sha256.toLowerCase()
    : '';
  if (actualStoryboardSha !== approvedStoryboardSha) {
    throw new ProductionGateError(409, 'storyboard_hash_mismatch', 'Storyboard changed after owner approval');
  }

  if (!storyboard.citation_report.passed) {
    throw new ProductionGateError(422, 'citations_failed', 'Citation verification did not pass');
  }
  if (storyboard.brand_deal.is_brand_deal && !storyboard.brand_deal.disclosure_attached) {
    throw new ProductionGateError(422, 'missing_brand_disclosure', 'ASCI/FTC paid-partnership disclosure is required');
  }
  if (storyboard.synthetic_media.contains_synthetic_media && !storyboard.synthetic_media.sgi_disclosure_attached) {
    throw new ProductionGateError(422, 'missing_sgi_disclosure', 'India ASCI SGI synthetic-media disclosure is required');
  }

  const estimated = storyboard.metrics.estimated_heygen_credits;
  if (estimated > avatarConfig.max_credits_per_episode) {
    throw new ProductionGateError(
      403,
      'episode_credit_cap_exceeded',
      `Estimated HeyGen credits (${estimated}) exceed per-episode cap (${avatarConfig.max_credits_per_episode})`,
    );
  }

  const now = input.now ?? new Date();
  const yearMonth = now.toISOString().slice(0, 7);
  const used = await creditLedger.getMonthlyCreditsUsed(yearMonth);
  if (used + estimated > avatarConfig.monthly_credit_budget) {
    throw new ProductionGateError(
      403,
      'monthly_credit_budget_exceeded',
      `Monthly HeyGen credit budget exceeded (${used} used + ${estimated} requested > ${avatarConfig.monthly_credit_budget} cap)`,
    );
  }

  await creditLedger.reserveCredits(yearMonth, storyboard.episode_code, estimated);

  return {
    proposal_id: proposal.id,
    action_hash: proposal.action_hash,
    storyboard_sha256: actualStoryboardSha,
    year_month: yearMonth,
    reserved_credits: estimated,
    remaining_monthly_credits: Number((avatarConfig.monthly_credit_budget - used - estimated).toFixed(2)),
  };
}
