// NamBox Creator Pack (Block 1) — Idea-to-Script & Storyboard generator.
// Targets Vox / Johnny Harris / Nitish Rajput editorial documentary pacing with
// ~35–40% HeyGen Avatar 6 screen-time so 1,000 credits/mo covers 8–15 full 8-minute episodes.
// Generates 3 Title/Thumbnail A/B variants (YouTube Test & Compare), matches affiliate products,
// computes India ASCI SGI synthetic-media flags, and produces canonical Markdown (Decision 100).
import { buildDefaultAffiliateCatalog, matchAffiliateProducts } from './affiliates.js';
import { verifyStoryboardCitations } from './citations.js';
import { buildEpisodeFolderPlan } from './scaffold.js';
import {
  CREATOR_PILLAR_LABELS,
  StoryboardDocumentSchema,
  type AffiliateCatalog,
  type AvatarConfig,
  type BrandGuide,
  type ClaimCitation,
  type EpisodeIdeaInput,
  type PackagingVariant,
  type StoryboardDocument,
  type StoryboardScene,
} from './types.js';

export function formatTimecode(startSeconds: number, endSeconds: number): string {
  const fmt = (sec: number): string => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  return `${fmt(startSeconds)}-${fmt(endSeconds)}`;
}

function selectDisclaimer(pillar: EpisodeIdeaInput['pillar'], brand: BrandGuide): string {
  if (pillar === 'finance_for_doctors') return brand.disclaimers.financial;
  return brand.disclaimers.clinical;
}

function buildPackagingVariants(title: string): [PackagingVariant, PackagingVariant, PackagingVariant] {
  const trimmed = title.trim();
  const shortCore = trimmed.length > 72 ? `${trimmed.slice(0, 69).trimEnd()}...` : trimmed;
  return [
    {
      variant: 'A',
      angle: 'practical_guide',
      title: trimmed.slice(0, 100),
      thumbnail_hook: '3 SAFE WORKFLOWS',
    },
    {
      variant: 'B',
      angle: 'curiosity_hook',
      title: `What Nobody Tells You About ${shortCore}`.slice(0, 100),
      thumbnail_hook: 'THE HIDDEN TRAP',
    },
    {
      variant: 'C',
      angle: 'contrarian_stat',
      title: `Why Most People Get This Wrong: ${shortCore}`.slice(0, 100),
      thumbnail_hook: 'ZERO-RISK BLUEPRINT',
    },
  ];
}

/**
 * Generates an editorial Vox-style 8-scene documentary storyboard from an EpisodeIdeaInput.
 * Keeps Avatar 6 on screen ~35–40% of total runtime (Scenes 1, 5, and 8), shifting
 * the remaining 60–65% to HyperFrames motion graphics + Google Flow/Veo B-roll.
 */
export function generateEpisodeStoryboard(
  input: EpisodeIdeaInput,
  brand: BrandGuide,
  avatar: AvatarConfig,
  options: { episodeId: string; affiliateCatalog?: AffiliateCatalog; now?: Date } = { episodeId: 'ep-draft' },
): StoryboardDocument {
  const now = options.now ?? new Date();
  const folderPlan = buildEpisodeFolderPlan(input.episode_number, input.title, input.year);
  const totalSec = Math.round(input.target_duration_minutes * 60);
  const visualTheme = input.visual_theme ?? brand.visual_theme;

  // Scene duration proportions summing to 1.00:
  // Avatar scenes: S1 (0.12) + S5 (0.14) + S8 (0.10) = 0.36 (36% — right inside 35–40%!)
  // Graphics / B-roll scenes: S2 (0.14) + S3 (0.13) + S4 (0.12) + S6 (0.13) + S7 (0.12) = 0.64 (64%)
  const ratios = [0.12, 0.14, 0.13, 0.12, 0.14, 0.13, 0.12, 0.10] as const;
  const durations = ratios.map((r) => Math.max(15, Math.round(totalSec * r)));

  const src0 = input.sources[0];
  const src1 = input.sources[1] ?? src0;
  const src2 = input.sources[2] ?? src1 ?? src0;

  const citeTag = (src: typeof src0): string => (src ? ` [CITE:${src.id}]` : '');
  const citeList = (src: typeof src0): string[] => (src ? [src.id] : []);

  const briefLead = input.idea_notes.trim().replace(/\s+/g, ' ').slice(0, 220);
  const leadKeyword = input.course_or_book_module?.lead_magnet_keyword;
  const ctaLine = leadKeyword
    ? `Try just one of these three workflows this week, comment "${leadKeyword}" for the free checklist, and subscribe for the next evidence-backed breakdown.`
    : `Try just one of these three workflows this week, keep the human approval gate firmly in your hands, and subscribe for the next evidence-backed breakdown.`;

  const pillarCopy: Record<
    EpisodeIdeaInput['pillar'],
    {
      hookLead: string;
      chartLine: string;
      chartWhat: string;
      timelineLine: string;
      guardrailLine: string;
      boardLine: string;
      brollLine: string;
      brollHow: string;
    }
  > = {
    ai_in_healthcare: {
      hookLead: `Most busy clinicians assume adopting AI means risking patient privacy — today we break down ${input.title}.`,
      chartLine: `When you map where clinical admin time actually leaks during a workday, three repeatable bottlenecks dominate — and none require uploading private records to public tools.`,
      chartWhat: 'Editorial Bar Chart — Clinical Admin Time Saved vs. Privacy Risk',
      timelineLine: `Here is how the privacy-first medical workflow evolved from manual paperwork to local de-identification and human-approved drafts.`,
      guardrailLine: `Pause here — this is the single guardrail that protects you and your patients. Never paste identifiable records into an external prompt; strip identifiers first, then review every draft yourself.`,
      boardLine: `Put all three practical workflows on one board: first, de-identified literature synthesis; second, structured template drafting; third, verified citation checks before anything leaves your desk.`,
      brollLine: `Picture finishing your evening rounds with clean, cited notes already organized — without staying up past midnight fighting formatting.`,
      brollHow: `Google Flow/Veo 16:9 B-roll: warm evening desk lamp over open notebook and clean laptop screen (no readable patient text), overlaid with subtle 35mm editorial grain and lower-third takeaway.`,
    },
    wellness_healthcare: {
      hookLead: `Most wellness advice online trades on hype rather than clinical evidence — today we break down ${input.title}.`,
      chartLine: `When you separate measurable health outcomes from social-media noise, three high-leverage daily habits account for most of the real gain.`,
      chartWhat: 'Editorial Bar Chart — Evidence Strength vs. Daily Effort',
      timelineLine: `Here is how modern preventive guidance evolved from rigid one-size-fits-all rules to sustainable, evidence-backed routines.`,
      guardrailLine: `Pause here — this is the clinical safety guardrail to keep in mind. Educational frameworks support better conversations with your doctor, never self-diagnosis or stopping prescribed care.`,
      boardLine: `Put the three evidence-backed pillars on one board: baseline measurement, consistent daily habit loops, and periodic clinical review.`,
      brollLine: `Picture a calmer morning routine grounded in clear clinical evidence rather than conflicting headlines.`,
      brollHow: `Google Flow/Veo 16:9 B-roll: soft morning light across a clean desk, water glass, and open journal, overlaid with subtle 35mm editorial grain and lower-third takeaway.`,
    },
    finance_for_doctors: {
      hookLead: `Busy doctors work long hours yet rarely have a clean system for personal wealth — today we break down ${input.title}.`,
      chartLine: `When you audit where physician cashflow quietly leaks over a decade, three avoidable friction points dominate: unallocated idle cash, fee drag, and tax inefficiency.`,
      chartWhat: 'Editorial Bar Chart — Long-Term Compounding vs. Fee & Tax Drag',
      timelineLine: `Here is how a resilient doctor-finance plan progresses from early practice stability to automated long-term wealth building.`,
      guardrailLine: `Pause here — this is the financial guardrail that protects your family. Keep emergency reserves liquid, verify every fee and tax rule, and confirm major moves with a qualified advisor.`,
      boardLine: `Put the three practical steps on one board: automate savings on salary day, simplify asset allocation, and review compliance once a quarter.`,
      brollLine: `Picture ending the financial year with clean records, predictable cashflow, and zero last-minute spreadsheet panic.`,
      brollHow: `Google Flow/Veo 16:9 B-roll: warm lamp over a tidy ledger, pen, and minimalist desk setup (no sensitive account numbers), overlaid with subtle 35mm editorial grain and lower-third takeaway.`,
    },
    health_and_spirituality: {
      hookLead: `Modern medicine excels at acute care, yet many people still feel chronically depleted — today we explore ${input.title}.`,
      chartLine: `When you look at both physiological stress markers and contemplative traditions side by side, three simple daily practices consistently restore clarity.`,
      chartWhat: 'Editorial Bar Chart — Stress Recovery & Consistency Over Time',
      timelineLine: `Here is how timeless contemplative practices and modern behavioral neuroscience converged on breath, attention, and purposeful rest.`,
      guardrailLine: `Pause here — this is the balanced guardrail to remember. Contemplative practice deepens resilience alongside evidence-based medical care, never as a replacement for it.`,
      boardLine: `Put the three practices on one board: a brief stillness anchor, mindful transitions between work blocks, and intentional evening reflection.`,
      brollLine: `Picture closing a demanding day with a quiet mind, steady breath, and renewed presence for the people who matter most.`,
      brollHow: `Google Flow/Veo 16:9 B-roll: warm sunset light through a quiet window over a calm reading corner, overlaid with subtle 35mm editorial grain and lower-third takeaway.`,
    },
  };
  const copy = pillarCopy[input.pillar];

  const rawScenes: Array<Omit<StoryboardScene, 'scene_number' | 'start_seconds' | 'end_seconds' | 'timecode'>> = [
    {
      spoken_line: copy.hookLead,
      visual_type: 'avatar_hook',
      visual_what: 'Presenter Hook + Editorial Title Lower-Third',
      exact_on_screen_how: `HeyGen Avatar 6 centered over ${visualTheme} (${brand.palette.paper_bg}) backdrop; bold ${brand.typography.headline_font} kinetic title card slides in with coral underline (${brand.palette.accent_coral}).`,
      asset_source: 'heygen_avatar6',
      sfx: 'soft_paper_whoosh + subtle_piano_pulse',
      status: 'draft',
      uses_avatar: true,
      citation_ids: [],
    },
    {
      spoken_line: `Let us start with the evidence on the table. ${briefLead}${citeTag(src0)}`,
      visual_type: 'paper_highlight',
      visual_what: 'Research Paper & Guideline Marker Highlight',
      exact_on_screen_how: `HyperFrames paper_highlight (${visualTheme}): textured research page zooms in 115%; yellow highlighter (${brand.palette.highlight_marker}) sweeps across "${src0 ? src0.title.slice(0, 70) : 'primary guideline excerpt'}" with bottom-left locator badge (${src0?.locator ?? 'Source locator'}).`,
      asset_source: 'hyperframes_template',
      sfx: 'marker_highlight_stroke + page_turn',
      status: 'draft',
      uses_avatar: false,
      citation_ids: citeList(src0),
    },
    {
      spoken_line: `${copy.chartLine}${citeTag(src0)}`,
      visual_type: 'animated_chart',
      visual_what: copy.chartWhat,
      exact_on_screen_how: `HyperFrames animated_chart on subtle ${brand.palette.grid_line} graph grid: 3 vertical bars animate up in teal (${brand.palette.accent_teal}) comparing key metrics before/after structured practice, with source footer.`,
      asset_source: 'hyperframes_template',
      sfx: 'soft_wooden_ticks + gentle_riser',
      status: 'draft',
      uses_avatar: false,
      citation_ids: citeList(src0),
    },
    {
      spoken_line: `${copy.timelineLine}${citeTag(src1)}`,
      visual_type: 'timeline',
      visual_what: 'Horizontal Editorial Timeline Ribbon',
      exact_on_screen_how: `HyperFrames timeline template: horizontal ink ribbon (${brand.palette.ink_primary}) scrolls across 3 dated milestones with polaroid-style callout pins and coral date pills (${brand.palette.accent_coral}).`,
      asset_source: 'hyperframes_template',
      sfx: 'film_click_advance + warm_ambient_pad',
      status: 'draft',
      uses_avatar: false,
      citation_ids: citeList(src1),
    },
    {
      spoken_line: `${copy.guardrailLine}${citeTag(src1)}`,
      visual_type: 'avatar_hook',
      visual_what: 'Presenter Core Insight + Split Callout Card',
      exact_on_screen_how: `HeyGen Avatar 6 framed left-third; right-side paper card lists the 3-step guardrail checklist with crisp checkmarks appearing in sync with narration.`,
      asset_source: 'heygen_avatar6',
      sfx: 'crisp_stamp_thud',
      status: 'draft',
      uses_avatar: true,
      citation_ids: citeList(src1),
    },
    {
      spoken_line: `${copy.boardLine}${citeTag(src2)}`,
      visual_type: 'cutout_board',
      visual_what: 'Vox Cutout Pinboard + Red/Amber Directional Arrows',
      exact_on_screen_how: `HyperFrames cutout_board template (optional 10fps stop-motion collage jitter): 3 paper cutout cards pinned onto warm grain board, connected by hand-drawn animated SVG arrows showing the exact step-by-step flow.`,
      asset_source: 'hyperframes_template',
      sfx: 'pin_tack_click + pencil_arrow_draw',
      status: 'draft',
      uses_avatar: false,
      citation_ids: citeList(src2),
    },
    {
      spoken_line: `${copy.brollLine}${citeTag(src2)}`,
      visual_type: 'broll_veo',
      visual_what: 'Cinematic AI B-Roll — Editorial Atmosphere',
      exact_on_screen_how: copy.brollHow,
      asset_source: 'google_veo_flow',
      sfx: 'warm_lyria_acoustic_swell',
      status: 'draft',
      uses_avatar: false,
      citation_ids: citeList(src2),
    },
    {
      spoken_line: ctaLine,
      visual_type: 'avatar_cta',
      visual_what: 'Presenter Outro + Subscribe & Disclaimer Strip',
      exact_on_screen_how: `HeyGen Avatar 6 centered; subtle bottom ticker displays the episode disclaimer, ASCI SGI badge, and next-episode card from 00_brand_identity/intro_outro/.`,
      asset_source: 'heygen_avatar6',
      sfx: 'gentle_outro_chord_fade',
      status: 'draft',
      uses_avatar: true,
      citation_ids: [],
    },
  ];

  let cursor = 0;
  const scenes: StoryboardScene[] = rawScenes.map((scene, idx) => {
    const dur = durations[idx] ?? 45;
    const start = cursor;
    const end = cursor + dur;
    cursor = end;
    return {
      ...scene,
      scene_number: idx + 1,
      start_seconds: start,
      end_seconds: end,
      timecode: formatTimecode(start, end),
    };
  });

  const totalDurationSeconds = cursor;
  const avatarDurationSeconds = scenes
    .filter((s) => s.uses_avatar)
    .reduce((sum, s) => sum + (s.end_seconds - s.start_seconds), 0);
  const avatarScreenRatio = Number((avatarDurationSeconds / totalDurationSeconds).toFixed(4));
  const estimatedHeygenCredits = Number(
    ((avatarDurationSeconds / 60) * avatar.credits_per_avatar_minute).toFixed(2),
  );
  const withinCreditCap = estimatedHeygenCredits <= avatar.max_credits_per_episode;

  const containsSyntheticMedia = scenes.some(
    (s) =>
      s.asset_source === 'heygen_avatar6'
      || s.asset_source === 'google_veo_flow'
      || s.asset_source === 'google_nano_banana'
      || s.asset_source === 'google_whisk',
  );
  const syntheticMedia = {
    contains_synthetic_media: containsSyntheticMedia,
    youtube_altered_content_flag: containsSyntheticMedia,
    sgi_disclosure_attached: containsSyntheticMedia ? input.sgi_disclosure_attached : true,
    sgi_disclosure_text: containsSyntheticMedia && input.sgi_disclosure_attached
      ? brand.disclaimers.sgi_synthetic_media
      : null,
  };

  const claims: ClaimCitation[] = input.claims
    ? input.claims
    : input.sources.map((src, idx) => {
        const citingScene = scenes.find((s) => s.citation_ids.includes(src.id));
        const sceneNum = citingScene?.scene_number ?? Math.min(scenes.length, idx === 0 ? 2 : idx === 1 ? 4 : 6);
        const excerpt = src.passage_text.trim().slice(0, Math.min(src.passage_text.trim().length, 160));
        return {
          claim_text: `Evidence backing ${src.title}`,
          citation_id: src.id,
          quoted_excerpt: excerpt,
          scene_number: sceneNum,
        };
      });

  const citationReport = verifyStoryboardCitations({
    pillar: input.pillar,
    scenes,
    sources: input.sources,
    claims,
    now,
  });

  const affiliateCatalog = options.affiliateCatalog ?? buildDefaultAffiliateCatalog();
  const affiliatePlacements = matchAffiliateProducts(scenes, input.pillar, affiliateCatalog, brand);

  const baseDisclaimer = selectDisclaimer(input.pillar, brand);
  const disclaimerParts = [baseDisclaimer];
  if (input.brand_deal.is_brand_deal && input.brand_deal.disclosure_attached) {
    disclaimerParts.push(input.brand_deal.disclosure_text?.trim() || brand.disclaimers.brand_deal_asci_ftc);
  }
  if (syntheticMedia.sgi_disclosure_text) {
    disclaimerParts.push(syntheticMedia.sgi_disclosure_text);
  }
  if (affiliatePlacements.length > 0) {
    disclaimerParts.push(brand.disclaimers.affiliate_asci_ftc);
  }

  return StoryboardDocumentSchema.parse({
    schema_version: '1.0',
    episode_id: options.episodeId,
    episode_code: folderPlan.episode_code,
    slug: folderPlan.slug,
    title: input.title,
    pillar: input.pillar,
    pillar_label: CREATOR_PILLAR_LABELS[input.pillar],
    visual_theme: visualTheme,
    created_at: now.toISOString(),
    folder_path: folderPlan.episode_dir,
    archive_path: folderPlan.archive_dir,
    disclaimer: disclaimerParts.join(' '),
    brand_deal: input.brand_deal,
    synthetic_media: syntheticMedia,
    course_or_book_module: input.course_or_book_module ?? null,
    packaging_variants: buildPackagingVariants(input.title),
    affiliate_placements: affiliatePlacements,
    target_platforms: input.target_platforms,
    metrics: {
      scene_count: scenes.length,
      total_duration_seconds: totalDurationSeconds,
      avatar_duration_seconds: avatarDurationSeconds,
      avatar_screen_ratio: avatarScreenRatio,
      estimated_heygen_credits: estimatedHeygenCredits,
      max_credits_per_episode: avatar.max_credits_per_episode,
      within_credit_cap: withinCreditCap,
    },
    citation_report: citationReport,
    sources: input.sources,
    scenes,
  });
}

/**
 * Renders the canonical Markdown source for an episode (Decision 100 — feeds Blog/Course/Book compilers).
 */
export function renderStoryboardMarkdown(doc: StoryboardDocument): string {
  const lines: string[] = [
    `# ${doc.episode_code}: ${doc.title}`,
    '',
    `- **Pillar:** ${doc.pillar_label}`,
    `- **Visual Theme:** \`${doc.visual_theme}\``,
    `- **Folder:** \`${doc.folder_path}\``,
    `- **Target Duration:** ${Math.round(doc.metrics.total_duration_seconds / 60)} min (${doc.metrics.total_duration_seconds}s)`,
    `- **Avatar Screen Time:** ${Math.round(doc.metrics.avatar_screen_ratio * 100)}% (${doc.metrics.avatar_duration_seconds}s)`,
    `- **Estimated HeyGen Credits:** ${doc.metrics.estimated_heygen_credits} / ${doc.metrics.max_credits_per_episode} cap`,
    `- **Citation Check:** ${doc.citation_report.passed ? 'PASSED' : 'BLOCKED'} (${doc.citation_report.verified_claims}/${doc.citation_report.total_claims} verified)`,
    `- **ASCI SGI / Synthetic Media:** ${doc.synthetic_media.contains_synthetic_media ? (doc.synthetic_media.sgi_disclosure_attached ? 'Synthetic — ASCI SGI & YouTube flag attached' : 'Synthetic — MISSING SGI DISCLOSURE (BLOCKED)') : 'None'}`,
    `- **Brand Deal:** ${doc.brand_deal.is_brand_deal ? (doc.brand_deal.disclosure_attached ? 'Yes (ASCI/FTC disclosure attached)' : 'Yes (MISSING ASCI/FTC DISCLOSURE — BLOCKED)') : 'No'}`,
    ...(doc.course_or_book_module
      ? [
          `- **Course / Book Module:** ${doc.course_or_book_module.course_or_book_title} — Module ${doc.course_or_book_module.module_number} (Lead Keyword: \`${doc.course_or_book_module.lead_magnet_keyword}\`)`,
        ]
      : []),
    `- **Affiliate Links Matched:** ${doc.affiliate_placements.length}`,
    `- **Disclaimer:** ${doc.disclaimer}`,
    '',
    '## A/B Packaging Variants (YouTube Test & Compare)',
    '',
  ];

  for (const v of doc.packaging_variants) {
    lines.push(`- **Variant ${v.variant} (${v.angle}):** ${v.title} — Thumbnail Hook: \`${v.thumbnail_hook}\``);
  }
  lines.push('');

  if (doc.affiliate_placements.length > 0) {
    lines.push('## Affiliate Placements (ASCI/FTC Disclosed)', '');
    for (const aff of doc.affiliate_placements) {
      lines.push(`- **${aff.product_name}** (${aff.affiliate_url}) — matched in scenes ${aff.scene_numbers.join(', ')}`);
    }
    lines.push('');
  }

  lines.push('## Narration Script', '');
  for (const scene of doc.scenes) {
    lines.push(`### Scene ${scene.scene_number} (${scene.timecode}) — ${scene.visual_what}`);
    lines.push(scene.spoken_line);
    lines.push('');
  }

  lines.push('## Master Production Table', '');
  lines.push('| Scene # | Time | Spoken Line | Visual Type (What) | Exact On-Screen Content (How) | Asset Source | SFX | Status |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of doc.scenes) {
    const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(
      `| ${s.scene_number} | ${s.timecode} | ${esc(s.spoken_line)} | ${esc(`${s.visual_type} — ${s.visual_what}`)} | ${esc(s.exact_on_screen_how)} | ${esc(s.asset_source)} | ${esc(s.sfx)} | ${s.status} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
