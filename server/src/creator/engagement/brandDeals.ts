// NamBox Creator Pack (Block 5) — Brand-Deal Proposal Analyzer & Outbound Agency Pitch Drafts.
// - Rate-card floor check in exact integer paise (zero floating-point currency math).
// - Unicode-normalized multi-match AI-likeness & perpetual-rights red-flag detector.
// - Clinical/financial ethics red-flag detector + mandatory ASCI/FTC disclosure enforcement (Decision 34).
// - CRLF-sanitized subjects & human-reviewable drafts (never auto-sent — AGENTS.md Rule 3).
import {
  assertSafeHttpsUrl,
  BrandDealAnalysisSchema,
  BrandDealProposalInputSchema,
  CreatorEngagementError,
  sanitizeSingleLine,
  type BrandDealAnalysis,
  type BrandDealDeliverable,
  type BrandDealRedFlag,
} from './types.js';

export type RateCardPaise = Record<BrandDealDeliverable, number>;

/** Default synthetic rate-card floor in integer INR paise (1 INR = 100 paise). */
export const DEFAULT_RATE_CARD_PAISE: RateCardPaise = {
  dedicated_youtube_video: 7_500_000, // ₹75,000
  youtube_60s_integration: 3_500_000, // ₹35,000
  short_or_reel: 1_500_000, // ₹15,000
  newsletter_spotlight: 1_000_000, // ₹10,000
};

const MAX_SAFE_FLOOR_PAISE = Math.floor(Number.MAX_SAFE_INTEGER / 135);

const AI_LIKENESS_RED_FLAG_RE =
  /\b(in\s+perpetuity|perpetual(?:\s+\w+){0,3}\s+(?:rights?|license|usage)|irrevocable\s+(?:worldwide\s+)?(?:rights?|license|likeness)|train\s+ai|ai\s+training|clone\s+voice|voice\s+cloning|digital\s+(?:likeness|twin)|synthetic\s+avatar(?:\s+rights?)?|unrestricted\s+paid\s+ads?)\b/gi;

const UNETHICAL_CLAIM_RED_FLAG_RE =
  /\b(guaranteed\s+(?:returns?|profit)|risk\s+free\s+returns?|100%\s+(?:effective\s+)?cure|miracle\s+cure|(?:no|without|omit|skip)\s+disclosure|(?:hide|undisclosed)\s+sponsorship|secret\s+ad)\b/gi;

function normalizeContractForScan(text: string): string {
  return text
    .replace(/\p{Cf}/gu, '')
    .replace(/[-/,]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function formatInrFromPaise(paise: number): string {
  const rupees = Math.trunc(paise / 100);
  const remPaise = Math.abs(paise % 100);
  const base = `₹${rupees.toLocaleString('en-IN')}`;
  return remPaise === 0 ? base : `${base}.${String(remPaise).padStart(2, '0')}`;
}

export function analyzeBrandDealProposal(
  rawInput: unknown,
  rateCard: RateCardPaise = DEFAULT_RATE_CARD_PAISE,
): BrandDealAnalysis {
  const parsed = BrandDealProposalInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.') || 'proposal'}: ${i.message}`).join('; ');
    throw new CreatorEngagementError(422, 'invalid_brand_deal_proposal', msg);
  }
  const input = parsed.data;
  const cleanSponsor = sanitizeSingleLine(input.sponsor_name);
  const floorPaise = rateCard[input.deliverable];
  if (
    typeof floorPaise !== 'number'
    || !Number.isSafeInteger(floorPaise)
    || floorPaise < 0
    || floorPaise > MAX_SAFE_FLOOR_PAISE
  ) {
    throw new CreatorEngagementError(422, 'invalid_rate_card', `Invalid rate card floor for ${input.deliverable}`);
  }

  const normalizedContract = normalizeContractForScan(input.contract_excerpt);
  const redFlags: BrandDealRedFlag[] = [];

  // 1. Mandatory ASCI (India) / FTC (US) disclosure check (Decision 34)
  if (!input.allows_asci_ftc_disclosure) {
    redFlags.push({
      severity: 'critical',
      code: 'missing_asci_ftc_disclosure',
      message:
        'Sponsor prohibits or omits ASCI (India) / FTC (US) paid-partnership disclosure — hard compliance blocker (Decision 34).',
    });
  }

  // 2. AI-likeness / perpetual usage rights check (skip negated protective clauses like "without AI training rights")
  const NEGATED_PREFIX_RE = /\b(?:no|not|without|prohibits?|forbids?|excludes?|never)\s+(?:any\s+)?$/i;
  const aiMatches = [
    ...new Set(
      [...normalizedContract.matchAll(AI_LIKENESS_RED_FLAG_RE)]
        .filter((m) => {
          const idx = m.index ?? 0;
          const prefix = normalizedContract.slice(Math.max(0, idx - 40), idx);
          return !NEGATED_PREFIX_RE.test(prefix);
        })
        .map((m) => m[0].toLowerCase()),
    ),
  ];
  for (const clause of aiMatches) {
    redFlags.push({
      severity: 'critical',
      code: 'ai_likeness_or_perpetual_rights',
      message: `Contract contains dangerous likeness/perpetual rights clause ("${clause}") — must cap usage at 90 days and forbid AI/voice training.`,
    });
  }

  // 3. Clinical / financial ethics conflict check (all unique clauses reported)
  const ethicsMatches = [
    ...new Set([...normalizedContract.matchAll(UNETHICAL_CLAIM_RED_FLAG_RE)].map((m) => m[0].toLowerCase())),
  ];
  for (const clause of ethicsMatches) {
    redFlags.push({
      severity: 'critical',
      code: 'clinical_or_financial_ethics_red_flag',
      message: `Proposal requests unethical/non-compliant claim ("${clause}") — reject immediately to protect clinical credibility.`,
    });
  }

  // 4. Exclusivity window check (> 90 days requires fee uplift)
  if (input.exclusivity_days > 90) {
    redFlags.push({
      severity: 'major',
      code: 'excessive_exclusivity',
      message: `Requested exclusivity (${input.exclusivity_days} days) exceeds 90-day standard cap — require +35% exclusivity uplift or reduce to 30–60 days.`,
    });
  }

  // 5. Rate-card floor check (exact integer paise ceiling math)
  const exclusivityMultiplierNum = input.exclusivity_days > 90 ? 135 : 100;
  const upliftedFloorPaise = Math.floor((floorPaise * exclusivityMultiplierNum + 99) / 100);
  const recommendedCounterPaise = Math.max(input.offered_fee_paise, upliftedFloorPaise);
  if (input.offered_fee_paise < floorPaise) {
    redFlags.push({
      severity: 'major',
      code: 'below_rate_card_floor',
      message: `Offered fee (${formatInrFromPaise(input.offered_fee_paise)}) is below rate-card floor (${formatInrFromPaise(floorPaise)}) for ${input.deliverable}.`,
    });
  }

  const hasCritical = redFlags.some((f) => f.severity === 'critical');
  const hasMajor = redFlags.some((f) => f.severity === 'major');
  const verdict: BrandDealAnalysis['verdict'] = hasCritical
    ? 'reject_unsafe'
    : hasMajor
      ? 'review_red_flags'
      : 'approve_or_counter';

  const draftSubject =
    verdict === 'reject_unsafe'
      ? `Re: Partnership Inquiry — ${cleanSponsor} (Compliance & Rights Requirements)`
      : `Re: Partnership Proposal — ${cleanSponsor} (${input.deliverable.replace(/_/g, ' ')})`;

  const draftBody =
    verdict === 'reject_unsafe'
      ? [
          `Hi ${cleanSponsor} team,`,
          '',
          'Thank you for reaching out. We maintain strict clinical/editorial standards and ASCI/FTC compliance across all channels.',
          'We cannot accept the current terms due to the following blockers:',
          ...redFlags.map((f) => `- ${f.message}`),
          '',
          'If your team is open to removing those clauses and aligning with our standard 90-day non-AI-training license and full ASCI/FTC disclosure, please send a revised brief.',
          '',
          '[Draft prepared by NamBox — awaiting owner approval before sending]',
        ].join('\n')
      : [
          `Hi ${cleanSponsor} team,`,
          '',
          `Thank you for the ${input.deliverable.replace(/_/g, ' ')} proposal.`,
          `Our standard rate for this deliverable (including full ASCI/FTC paid-partnership disclosure and a 60-day organic usage window without AI training rights) is ${formatInrFromPaise(recommendedCounterPaise)}.`,
          ...(redFlags.length > 0
            ? ['', 'Notes to align before contract sign-off:', ...redFlags.map((f) => `- ${f.message}`)]
            : []),
          '',
          'Let us know if this works and we will share our production calendar.',
          '',
          '[Draft prepared by NamBox — awaiting owner approval before sending]',
        ].join('\n');

  return BrandDealAnalysisSchema.parse({
    sponsor_name: cleanSponsor,
    deliverable: input.deliverable,
    offered_fee_paise: input.offered_fee_paise,
    rate_card_floor_paise: floorPaise,
    recommended_counter_paise: recommendedCounterPaise,
    verdict,
    red_flags: redFlags,
    requires_owner_approval: true,
    draft_reply_subject: draftSubject,
    draft_reply_body: draftBody,
  });
}

export interface AgencyPitchProspect {
  clinic_or_brand_name: string;
  contact_name: string;
  province_or_city: string;
  niche: 'clinic_doctor' | 'healthcare_brand' | 'healthtech_saas';
}

export interface OutboundAgencyPitchDraft {
  subject: string;
  body: string;
  cal_booking_url: string;
  requires_owner_approval: true;
}

export function generateOutboundAgencyPitchDraft(
  prospect: AgencyPitchProspect,
  calBookingUrl: string,
): OutboundAgencyPitchDraft {
  const safeCal = assertSafeHttpsUrl(calBookingUrl).toString();
  const cleanName = sanitizeSingleLine(prospect.clinic_or_brand_name);
  const cleanContact = sanitizeSingleLine(prospect.contact_name);
  const cleanCity = sanitizeSingleLine(prospect.province_or_city);
  if (
    cleanName.length < 2
    || cleanName.length > 140
    || cleanContact.length < 2
    || cleanContact.length > 140
    || cleanCity.length < 2
    || cleanCity.length > 100
  ) {
    throw new CreatorEngagementError(422, 'invalid_prospect', 'Prospect name, contact, and city must be 2–140 chars');
  }

  return {
    subject: `Editorial Video & Patient-Education Engine for ${cleanName} (${cleanCity})`,
    body: [
      `Hi ${cleanContact},`,
      '',
      `I run a physician-led editorial content studio in ${cleanCity} helping healthcare leaders publish evidence-backed Vox-style YouTube episodes, Reels/Shorts, and SEO medical articles — with zero filming burnout and full clinical/ASCI compliance.`,
      '',
      `We noticed ${cleanName} has strong clinical expertise that could easily turn into a high-trust patient & referral engine across YouTube, Instagram, LinkedIn, and Google Search.`,
      '',
      `If you would like to see a 2-minute sample breakdown tailored to ${cleanName}, grab a 15-minute slot here: ${safeCal}`,
      '',
      'Reply "stop" anytime if this is not relevant — no follow-up spam.',
      '',
      '[Draft prepared by NamBox — awaiting owner approval in Outbox before sending]',
    ].join('\n'),
    cal_booking_url: safeCal,
    requires_owner_approval: true,
  };
}
