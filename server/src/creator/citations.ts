// NamBox Creator Pack (Block 1) — Fail-closed code citation verifier (Decisions 45–47).
// Checks every cited clinical/financial claim against the episode's source store:
//   1. Source exists in store
//   2. Source is verified and not retracted/repealed
//   3. Page/section locator is non-empty
//   4. Exact quoted excerpt matches the stored passage text (whitespace-normalized)
//   5. Flags clinical/financial numeric or guideline claims in spoken lines that lack a [CITE:id] marker
import type {
  CitationCheckItem,
  CitationCheckReport,
  CitationSource,
  ClaimCitation,
  CreatorPillar,
  StoryboardScene,
} from './types.js';

const CITE_TAG_RE = /\[CITE:([A-Za-z0-9_-]{2,40})\]/g;

// Heuristic detector for clinical/financial factual claims in narration that require a citation.
const CLINICAL_OR_FINANCIAL_CLAIM_RE =
  /(?:\b\d+(?:\.\d+)?\s*%|\b(?:HIPAA|DPDP|FDA|ICMR|WHO|SEBI|RBI|clinical trial|meta-analysis|randomized|mortality|morbidity|de-identif\w+|Safe Harbor|tax exemption|compounding rate)\b)/i;

function normalizeQuote(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function extractCitationIdsFromText(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(CITE_TAG_RE)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export interface VerifyCitationsInput {
  pillar: CreatorPillar;
  scenes: StoryboardScene[];
  sources: CitationSource[];
  claims: ClaimCitation[];
  now?: Date;
}

/**
 * Deterministic, fail-closed citation check (Decisions 45–47).
 * Returns `passed: true` ONLY when every claim's source is verified, non-retracted,
 * quote-matched, and no clinical/financial factual sentence in the script is uncited.
 */
export function verifyStoryboardCitations(input: VerifyCitationsInput): CitationCheckReport {
  const checkedAt = (input.now ?? new Date()).toISOString();
  const sourceMap = new Map<string, CitationSource>();
  for (const src of input.sources) {
    sourceMap.set(src.id, src);
  }

  const items: CitationCheckItem[] = [];
  let verifiedCount = 0;
  let failedCount = 0;

  // 1. Verify every declared claim citation against the source store.
  for (const claim of input.claims) {
    const src = sourceMap.get(claim.citation_id);
    if (!src) {
      failedCount += 1;
      items.push({
        scene_number: claim.scene_number,
        citation_id: claim.citation_id,
        claim_text: claim.claim_text,
        source_title: null,
        locator: null,
        passed: false,
        failure_reason: `Citation source "${claim.citation_id}" does not exist in source store`,
      });
      continue;
    }

    if (src.status === 'retracted' || src.status === 'repealed') {
      failedCount += 1;
      items.push({
        scene_number: claim.scene_number,
        citation_id: claim.citation_id,
        claim_text: claim.claim_text,
        source_title: src.title,
        locator: src.locator,
        passed: false,
        failure_reason: `Source "${src.id}" is marked ${src.status}`,
      });
      continue;
    }

    if (src.status !== 'verified') {
      failedCount += 1;
      items.push({
        scene_number: claim.scene_number,
        citation_id: claim.citation_id,
        claim_text: claim.claim_text,
        source_title: src.title,
        locator: src.locator,
        passed: false,
        failure_reason: `Source "${src.id}" has unverified registry status`,
      });
      continue;
    }

    if (!src.locator.trim()) {
      failedCount += 1;
      items.push({
        scene_number: claim.scene_number,
        citation_id: claim.citation_id,
        claim_text: claim.claim_text,
        source_title: src.title,
        locator: null,
        passed: false,
        failure_reason: `Source "${src.id}" is missing a page/section locator`,
      });
      continue;
    }

    const normPassage = normalizeQuote(src.passage_text);
    const normQuote = normalizeQuote(claim.quoted_excerpt);
    if (normQuote.length < 8 || !normPassage.includes(normQuote)) {
      failedCount += 1;
      items.push({
        scene_number: claim.scene_number,
        citation_id: claim.citation_id,
        claim_text: claim.claim_text,
        source_title: src.title,
        locator: src.locator,
        passed: false,
        failure_reason: `Quoted excerpt does not match stored passage in "${src.id}"`,
      });
      continue;
    }

    verifiedCount += 1;
    items.push({
      scene_number: claim.scene_number,
      citation_id: claim.citation_id,
      claim_text: claim.claim_text,
      source_title: src.title,
      locator: src.locator,
      passed: true,
      failure_reason: null,
    });
  }

  // 2. Verify inline [CITE:id] tags AND declared scene.citation_ids resolve to verified sources.
  for (const scene of input.scenes) {
    const allIds = new Set<string>([
      ...extractCitationIdsFromText(scene.spoken_line),
      ...scene.citation_ids,
    ]);
    for (const id of allIds) {
      const src = sourceMap.get(id);
      if (!src || src.status !== 'verified' || !src.locator.trim()) {
        const alreadyRecorded = items.some(
          (i) => i.scene_number === scene.scene_number && i.citation_id === id && !i.passed,
        );
        if (!alreadyRecorded) {
          failedCount += 1;
          items.push({
            scene_number: scene.scene_number,
            citation_id: id,
            claim_text: scene.spoken_line.slice(0, 140),
            source_title: src?.title ?? null,
            locator: src?.locator?.trim() ? src.locator : null,
            passed: false,
            failure_reason: !src
              ? `Scene citation "${id}" not found in source store`
              : src.status !== 'verified'
                ? `Scene citation "${id}" points to ${src.status} source`
                : `Scene citation "${id}" is missing a page/section locator`,
          });
        }
      }
    }
  }

  // 3. Flag clinical/financial factual claims in spoken lines that lack any verified citation (across ALL pillars).
  const unverifiedScriptClaims: string[] = [];
  for (const scene of input.scenes) {
    const hasInlineCite = extractCitationIdsFromText(scene.spoken_line).length > 0;
    const hasSceneCite = scene.citation_ids.length > 0;
    if (!hasInlineCite && !hasSceneCite && CLINICAL_OR_FINANCIAL_CLAIM_RE.test(scene.spoken_line)) {
      unverifiedScriptClaims.push(
        `Scene ${scene.scene_number} (${scene.timecode}): "${scene.spoken_line.slice(0, 120)}"`,
      );
    }
  }

  // 4. For clinical/financial pillars, abstain/fail-closed if zero verified claims exist.
  const requiresStrictCitations =
    input.pillar === 'wellness_healthcare'
    || input.pillar === 'ai_in_healthcare'
    || input.pillar === 'finance_for_doctors';
  const hasAnyFailure = failedCount > 0 || unverifiedScriptClaims.length > 0;
  const passed = !hasAnyFailure && (requiresStrictCitations ? verifiedCount > 0 : true);

  return {
    checked_at: checkedAt,
    passed,
    total_claims: items.length,
    verified_claims: verifiedCount,
    failed_claims: failedCount,
    unverified_script_claims: unverifiedScriptClaims,
    items,
  };
}
