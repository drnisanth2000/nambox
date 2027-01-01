// NamBox Creator Pack (Block 5) — Brand-Deal Proposal Analyzer & Outbound Agency Pitch Drafts.
// - Rate-card floor check in exact integer paise (zero floating-point currency math).
// - AI-likeness & perpetual-rights red-flag detector (protects owner's Digital Twin / Avatar 6 & voice clone).
// - Clinical/financial ethics red-flag detector + mandatory ASCI/FTC disclosure enforcement (Decision 34).
// - Generates human-reviewable counter-offer & agency pitch drafts (never auto-sent — AGENTS.md Rule 3).
import {
  assertSafeHttpsUrl,
  BrandDealAnalysisSchema,
  BrandDealProposalInputSchema,
  CreatorEngagementError,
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

const AI_LIKENESS_RED_FLAG_RE =
  /\b(in perpetuity|perpetual(?:\s+worldwide)?\s+rights?|irrevocable\s+likeness|train\s+ai|clone\s+voice|digital\s+likeness|synthetic\s+avatar\s+rights|unrestricted\s+paid\s+ads?)\b/i;

const UNETHICAL_CLAIM_RED_FLAG_RE =
  /\b(guaranteed\s+returns?|100%\s+cure|miracle\s+cure|no\s+disclosure|hide\s+sponsorship|secret\s+ad)\b/i;

function formatInrFromPaise(paise: number): string {
  const rupees = Math.round(paise / 100);
  return `₹${rupees.toLocaleString('en-IN')}`;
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
  const floorPaise = rateCard[input.deliverable];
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

  // 2. AI-likeness / perpetual usage rights check
  const aiMatch = input.contract_excerpt.match(AI_LIKENESS_RED_FLAG_RE);
  if (aiMatch) {
    redFlags.push({
      severity: 'critical',
      code: 'ai_likeness_or_perpetual_rights',
      message: `Contract contains dangerous likeness/perpetual rights clause ("${aiMatch[0]}") — must cap usage at 90 days and forbid AI/voice training.`,
    });
  }

  // 3. Clinical / financial ethics conflict check
  const ethicsMatch = input.contract_excerpt.match(UNETHICAL_CLAIM_RED_FLAG_RE);
  if (ethicsMatch) {
    redFlags.push({
      severity: 'critical',
      code: 'clinical_or_financial_ethics_red_flag',
      message: `Proposal requests unethical/non-compliant claim ("${ethicsMatch[0]}") — reject immediately to protect clinical credibility.`,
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

  // 5. Rate-card floor check (exact integer paise)
  const exclusivityMultiplierNum = input.exclusivity_days > 90 ? 135 : 100;
  const recommendedCounterPaise = Math.max(
    input.offered_fee_paise,
    Math.ceil((floorPaise * exclusivityMultiplierNum) / 100),
  );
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
      ? `Re: Partnership Inquiry — ${input.sponsor_name} (Compliance & Rights Requirements)`
      : `Re: Partnership Proposal — ${input.sponsor_name} (${input.deliverable.replace(/_/g, ' ')})`;

  const draftBody =
    verdict === 'reject_unsafe'
      ? [
          `Hi ${input.sponsor_name} team,`,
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
          `Hi ${input.sponsor_name} team,`,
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
    sponsor_name: input.sponsor_name,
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
  const cleanName = prospect.clinic_or_brand_name.trim();
  const cleanContact = prospect.contact_name.trim();
  const cleanCity = prospect.province_or_city.trim();
  if (cleanName.length < 2 || cleanContact.length < 2 || cleanCity.length < 2) {
    throw new CreatorEngagementError(422, 'invalid_prospect', 'Prospect name, contact, and city are required');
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
