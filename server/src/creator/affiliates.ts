// NamBox Creator Pack (Block 1) — Script-time Affiliate Product Matcher.
// Scans drafted spoken lines against `00_brand_identity/affiliate_catalog.json` (owner-curated
// allowlist) and returns up to `max_placements_per_episode` natural placements with mandatory
// ASCI (India) / FTC (US) affiliate disclosure. Zero real affiliate keys in tracked code.
import {
  AffiliateCatalogSchema,
  type AffiliateCatalog,
  type AffiliatePlacement,
  type BrandGuide,
  type CreatorPillar,
  type StoryboardScene,
} from './types.js';

export function buildDefaultAffiliateCatalog(): AffiliateCatalog {
  return AffiliateCatalogSchema.parse({
    schema_version: '1.0',
    max_placements_per_episode: 3,
    products: [
      {
        id: 'syn-deid-workflow-kit',
        product_name: 'Synthetic Privacy-First AI Workflow Toolkit',
        category: 'ai_software',
        keywords: ['de-identified', 'literature synthesis', 'template', 'privacy-first'],
        pillar_fit: ['ai_in_healthcare', 'wellness_healthcare'],
        affiliate_url: 'https://example-domain.test/aff/workflow-toolkit',
        network: 'synthetic-partner',
        disclosure_required: true,
      },
      {
        id: 'syn-citation-manager',
        product_name: 'Synthetic Reference & Citation Manager Pro',
        category: 'research_tools',
        keywords: ['citation', 'research', 'evidence', 'paper'],
        pillar_fit: ['ai_in_healthcare', 'wellness_healthcare', 'health_and_spirituality'],
        affiliate_url: 'https://example-domain.test/aff/citation-manager',
        network: 'synthetic-partner',
        disclosure_required: true,
      },
      {
        id: 'syn-doctor-tax-ledger',
        product_name: 'Synthetic Physician Tax & Wealth Tracker',
        category: 'finance_tools',
        keywords: ['tax', 'wealth', 'compounding', 'portfolio', 'budget'],
        pillar_fit: ['finance_for_doctors'],
        affiliate_url: 'https://example-domain.test/aff/doctor-tax-ledger',
        network: 'synthetic-partner',
        disclosure_required: true,
      },
    ],
  });
}

export function matchAffiliateProducts(
  scenes: StoryboardScene[],
  pillar: CreatorPillar,
  catalog: AffiliateCatalog,
  brand: BrandGuide,
): AffiliatePlacement[] {
  const scored: Array<{
    score: number;
    placement: AffiliatePlacement;
  }> = [];

  for (const product of catalog.products) {
    if (!product.pillar_fit.includes(pillar)) continue;

    const matchedKeywords = new Set<string>();
    const sceneNumbers = new Set<number>();

    for (const scene of scenes) {
      const lower = scene.spoken_line.toLowerCase();
      for (const kw of product.keywords) {
        if (lower.includes(kw.toLowerCase())) {
          matchedKeywords.add(kw);
          sceneNumbers.add(scene.scene_number);
        }
      }
    }

    if (matchedKeywords.size > 0) {
      scored.push({
        score: matchedKeywords.size * 10 + sceneNumbers.size,
        placement: {
          product_id: product.id,
          product_name: product.product_name,
          affiliate_url: product.affiliate_url,
          matched_keywords: [...matchedKeywords],
          scene_numbers: [...sceneNumbers].sort((a, b) => a - b),
          disclosure_text: brand.disclaimers.affiliate_asci_ftc,
        },
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, catalog.max_placements_per_episode)
    .map((entry) => entry.placement);
}
