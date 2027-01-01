// NamBox Creator Pack (Block 2) — Fail-closed Production Execution Gate & Atomic Credit Reservation Guard.
// Enforces EVERY §11 invariant BEFORE spending a single HeyGen credit or calling an external media API:
//   1. Kill Switch must be OFF (423)
//   2. Proposal must be `creator.approve_production`, `state === 'approved'`, `outcome === null`
//   3. Cryptographic `actionHash('creator.approve_production', proposal.params)` must match `proposal.action_hash`
//   4. Exact `storyboard_sha256` must match the storyboard bytes
//   5. Strict relative `folder_path` & `archive_path` (no path traversal)
//   6. Citations, ASCI/FTC brand-deal disclosure, and India ASCI SGI flags must all be verified
//   7. Atomic per-episode & monthly HeyGen credit reservation (prevents TOCTOU & duplicate active runs)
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
  /**
   * Atomically checks monthly budget and reserves credits for `yearMonth:episodeCode`.
   * Must throw ProductionGateError(409, 'duplicate_reservation', ...) if already reserved,
   * or ProductionGateError(403, 'monthly_credit_budget_exceeded', ...) if used + credits > monthlyLimit.
   */
  tryReserveCredits(
    yearMonth: string,
    episodeCode: string,
    credits: number,
    monthlyLimit: number,
  ): Promise<{ remaining_monthly_credits: number }>;
  releaseReservation(yearMonth: string, episodeCode: string, creditsToRelease: number): Promise<void>;
}

export function createInMemoryCreditLedger(initialUsed = 0): CreditLedger {
  const byMonth = new Map<string, number>();
  const reserved = new Map<string, number>();

  return {
    async getMonthlyCreditsUsed(yearMonth) {
      return byMonth.get(yearMonth) ?? initialUsed;
    },
    async tryReserveCredits(yearMonth, episodeCode, credits, monthlyLimit) {
      const key = `${yearMonth}:${episodeCode}`;
      if (reserved.has(key)) {
        throw new ProductionGateError(
          409,
          'duplicate_reservation',
          `Production credits are already reserved for ${episodeCode} in ${yearMonth}`,
        );
      }
      const current = byMonth.get(yearMonth) ?? initialUsed;
      if (current + credits > monthlyLimit) {
        throw new ProductionGateError(
          403,
          'monthly_credit_budget_exceeded',
          `Monthly HeyGen credit budget exceeded (${current} used + ${credits} requested > ${monthlyLimit} cap)`,
        );
      }
      const nextUsed = Number((current + credits).toFixed(2));
      byMonth.set(yearMonth, nextUsed);
      reserved.set(key, credits);
      return {
        remaining_monthly_credits: Number((monthlyLimit - nextUsed).toFixed(2)),
      };
    },
    async releaseReservation(yearMonth, episodeCode, creditsToRelease) {
      const key = `${yearMonth}:${episodeCode}`;
      const existing = reserved.get(key);
      if (existing === undefined) return;
      const safeRelease = Math.max(0, Math.min(existing, creditsToRelease));
      const current = byMonth.get(yearMonth) ?? initialUsed;
      byMonth.set(yearMonth, Math.max(0, Number((current - safeRelease).toFixed(2))));
      reserved.delete(key);
    },
  };
}

const SAFE_ACTIVE_FOLDER_RE = /^02_active_episodes\/[A-Za-z0-9_/-]+$/;
const SAFE_ARCHIVE_FOLDER_RE = /^99_archive\/[A-Za-z0-9_/-]+$/;

export function assertSafeEpisodeFolderPaths(folderPath: string, archivePath: string): void {
  if (!SAFE_ACTIVE_FOLDER_RE.test(folderPath) || folderPath.includes('..')) {
    throw new ProductionGateError(422, 'invalid_folder_path', `Unsafe episode folder_path: "${folderPath}"`);
  }
  if (!SAFE_ARCHIVE_FOLDER_RE.test(archivePath) || archivePath.includes('..')) {
    throw new ProductionGateError(422, 'invalid_folder_path', `Unsafe episode archive_path: "${archivePath}"`);
  }
}

/**
 * Shared SSRF & credential-exfiltration guard for remote media downloads (HeyGen & Google AI Ultra).
 */
export function assertSafeMediaDownloadUrl(rawUrl: string, allowedHostSuffixes: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProductionGateError(422, 'unsafe_download_url', 'Media download URL is malformed');
  }
  if (parsed.protocol !== 'https:') {
    throw new ProductionGateError(422, 'unsafe_download_url', `Media download URL must use https: (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!allowed) {
    throw new ProductionGateError(422, 'unsafe_download_url', `Media download host "${host}" is not allowlisted`);
  }
  return parsed;
}

export async function downloadBoundedMediaBytes(
  fetchFn: typeof fetch,
  url: URL,
  options: { headers?: Record<string, string>; maxBytes?: number; timeoutMs?: number } = {},
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? 256 * 1024 * 1024;
  const res = await fetchFn(url.toString(), {
    method: 'GET',
    ...(options.headers ? { headers: options.headers } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });
  if (!res.ok) {
    throw new Error(`Media download failed with HTTP ${res.status}`);
  }
  const contentLen = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new ProductionGateError(422, 'media_too_large', `Media file exceeds ${maxBytes} byte cap`);
  }
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ProductionGateError(422, 'media_too_large', `Media file exceeds ${maxBytes} byte cap`);
        }
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock();
    }
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new ProductionGateError(422, 'media_too_large', `Media file exceeds ${maxBytes} byte cap`);
  }
  return buf;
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

  assertSafeEpisodeFolderPaths(storyboard.folder_path, storyboard.archive_path);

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

  // Recompute actual execution cost from avatarConfig so a higher runtime rate cannot bypass approved estimate
  const avatarSec = storyboard.scenes
    .filter((s) => s.uses_avatar)
    .reduce((sum, s) => sum + Math.max(0, s.end_seconds - s.start_seconds), 0);
  const computedCost = Number(((avatarSec / 60) * avatarConfig.credits_per_avatar_minute).toFixed(2));
  const approvedEstimate = storyboard.metrics.estimated_heygen_credits;
  if (computedCost > approvedEstimate + 0.05) {
    throw new ProductionGateError(
      403,
      'execution_cost_exceeds_approved_estimate',
      `Runtime HeyGen cost (${computedCost}) exceeds approved estimate (${approvedEstimate})`,
    );
  }
  const creditsToReserve = Math.max(approvedEstimate, computedCost);
  if (creditsToReserve > avatarConfig.max_credits_per_episode) {
    throw new ProductionGateError(
      403,
      'episode_credit_cap_exceeded',
      `Estimated HeyGen credits (${creditsToReserve}) exceed per-episode cap (${avatarConfig.max_credits_per_episode})`,
    );
  }

  const now = input.now ?? new Date();
  const yearMonth = now.toISOString().slice(0, 7);
  const reservation = await creditLedger.tryReserveCredits(
    yearMonth,
    storyboard.episode_code,
    creditsToReserve,
    avatarConfig.monthly_credit_budget,
  );

  return {
    proposal_id: proposal.id,
    action_hash: proposal.action_hash,
    storyboard_sha256: actualStoryboardSha,
    year_month: yearMonth,
    reserved_credits: creditsToReserve,
    remaining_monthly_credits: reservation.remaining_monthly_credits,
  };
}
