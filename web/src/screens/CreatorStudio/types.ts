// NamBox Creator Pack (Block 7B) — View models and 100% synthetic preview data for Creator Studio.
// Strictly clean-room: zero real PII, emails, locations, or external network calls.
import type { IconName } from '../../app/icons'

export type CreatorTileId =
  | 'inbox'
  | 'strategy'
  | 'production'
  | 'publishing'
  | 'engagement'
  | 'intelligence'

export interface CreatorTileSummary {
  id: CreatorTileId
  number: string
  title: string
  subtitle: string
  icon: IconName
  badgeCount: number
  badgeTone: 'blue' | 'amber' | 'green' | 'purple' | 'red'
  metricLabel: string
}

export type DeliverableFormat =
  | 'youtube_16x9'
  | 'instagram_reel'
  | 'instagram_carousel'
  | 'linkedin_pdf_carousel'
  | 'x_loop_gif'
  | 'astro_blog'

export type DeliverableStatus =
  | 'draft'
  | 'in_production'
  | 'ready_for_review'
  | 'approved'
  | 'scheduled'
  | 'published'
  | 'manual_publish_ready'

export type AspectRatioOption = '16:9' | '9:16' | '4:5' | '1:1'

export interface CampaignDeliverable {
  id: string
  format: DeliverableFormat
  label: string
  platform: string
  status: DeliverableStatus
  aspectRatio: AspectRatioOption
  captionsEnabled: boolean
  safeZonePassed: boolean
  anchorFrameNote: string
  affiliateProduct: string | null
  version: number
}

export interface ContentCampaign {
  episodeCode: string
  title: string
  pillar: string
  funnelIntent: 'reach' | 'trust' | 'sales'
  masterBrief: string
  verifiedCitationsCount: number
  dmKeyword: string
  dmTriggerArmed: boolean
  dubLanguages: string[]
  deliverables: CampaignDeliverable[]
}

export type StepStatus = 'auto_done' | 'human_gate' | 'queued' | 'blocked'

export interface PipelineStep {
  stepNumber: number
  title: string
  shortStatus: string
  status: StepStatus
  what: string
  how: string
  when: string
  why: string
  guardrailPill: string
  requiresHumanGate: boolean
}

export type EngagementIntent =
  | 'appreciation'
  | 'enquiry'
  | 'lead'
  | 'disagreement'
  | 'escalate_human_only'
  | 'spam'

export interface EngagementItem {
  id: string
  platform: 'YouTube' | 'Instagram' | 'LinkedIn' | 'X'
  authorHandle: string
  receivedAgo: string
  incomingMessage: string
  detectedLanguage: 'en' | 'hi' | 'ml' | 'ta' | 'te'
  intent: EngagementIntent
  category: string
  priority: 'urgent_human' | 'high' | 'normal' | 'low'
  suppressAutoDm: boolean
  suggestedReply: string | null
  escalationReason: string | null
  status: 'pending' | 'approved_sent' | 'escalated_manual'
}

export function isHumanOnlyEscalation(
  item: Pick<EngagementItem, 'intent' | 'suppressAutoDm' | 'priority'>,
): boolean {
  return (
    item.intent === 'escalate_human_only'
    || item.suppressAutoDm
    || item.priority === 'urgent_human'
  )
}

export const ENGAGEMENT_INTENT_LABELS: Record<EngagementIntent, string> = {
  appreciation: 'Appreciation',
  enquiry: 'Enquiry',
  lead: 'Lead',
  disagreement: 'Disagreement',
  escalate_human_only: 'Escalate (Human Only)',
  spam: 'Spam',
}

export const ENGAGEMENT_PRIORITY_LABELS: Record<EngagementItem['priority'], string> = {
  urgent_human: 'Urgent (Human)',
  high: 'High',
  normal: 'Normal',
  low: 'Low',
}

export interface NeedsYouItem {
  id: string
  title: string
  etaLabel: string
  targetTile: CreatorTileId
  severity: 'amber' | 'red' | 'blue'
}

export const CREATOR_TILES: readonly CreatorTileSummary[] = [
  {
    id: 'inbox',
    number: '01',
    title: 'Inbox',
    subtitle: 'Raw ideas, voice notes, links & audience questions',
    icon: 'inbox',
    badgeCount: 4,
    badgeTone: 'blue',
    metricLabel: '4 new sparks · 0 duplicates',
  },
  {
    id: 'strategy',
    number: '02',
    title: 'Ideas & Strategy',
    subtitle: 'Pillars, funnel intent, verified briefs & dubs',
    icon: 'layers',
    badgeCount: 2,
    badgeTone: 'purple',
    metricLabel: '1 brief awaiting 2-min check',
  },
  {
    id: 'production',
    number: '03',
    title: 'Production',
    subtitle: 'Master brief -> video, carousel, looping GIF & blog',
    icon: 'image',
    badgeCount: 6,
    badgeTone: 'amber',
    metricLabel: 'EP001 · 6 deliverables tracked',
  },
  {
    id: 'publishing',
    number: '04',
    title: 'Publishing',
    subtitle: 'Staggered calendar, first comment & DM trigger gate',
    icon: 'calendar',
    badgeCount: 3,
    badgeTone: 'green',
    metricLabel: 'DM "AIGUIDE" armed · 2 reactive slots',
  },
  {
    id: 'engagement',
    number: '05',
    title: 'Engagement',
    subtitle: 'Unified comments, DMs, saved replies & safety triage',
    icon: 'mail',
    badgeCount: 2,
    badgeTone: 'red',
    metricLabel: '1 clinical escalation · 1 warm lead',
  },
  {
    id: 'intelligence',
    number: '06',
    title: 'Intelligence',
    subtitle: 'Content + audience SLA + AI FAQ follow-up loops',
    icon: 'sparkle',
    badgeCount: 1,
    badgeTone: 'green',
    metricLabel: 'Best slot 19:00 IST · 1 FAQ cluster',
  },
]

export const SYNTHETIC_NEEDS_YOU: readonly NeedsYouItem[] = [
  {
    id: 'gate_clinical_esc',
    title: 'Urgent clinical comment escalated (Auto-DM suppressed)',
    etaLabel: '1 min',
    targetTile: 'engagement',
    severity: 'red',
  },
  {
    id: 'gate_ep001_brief',
    title: 'EP001 Script, 3 citations & 9:16 Safe Zones ready for sign-off',
    etaLabel: '2 min',
    targetTile: 'production',
    severity: 'amber',
  },
  {
    id: 'gate_lead_reply',
    title: 'Warm clinic-agency enquiry reply drafted for approval',
    etaLabel: '30 sec',
    targetTile: 'engagement',
    severity: 'blue',
  },
]

export const SYNTHETIC_CAMPAIGN: ContentCampaign = {
  episodeCode: 'EP001',
  title: '3 Practical Ways Busy Doctors Can Use AI Today Without Risking Patient Privacy',
  pillar: 'AI in Healthcare',
  funnelIntent: 'trust',
  masterBrief:
    'Show physicians 3 concrete, zero-PHI workflows (literature triage, patient-handout simplification, and voice-to-structured-note templates) backed by 3 verified 2026 studies and India DPDP / HIPAA Safe Harbor rules.',
  verifiedCitationsCount: 3,
  dmKeyword: 'AIGUIDE',
  dmTriggerArmed: true,
  dubLanguages: ['English (Master)', 'Hindi (YT Multi-Audio)', 'Malayalam (YT Multi-Audio)'],
  deliverables: [
    {
      id: 'deliv_yt_16x9',
      format: 'youtube_16x9',
      label: 'YouTube Documentary Master (8 min)',
      platform: 'YouTube',
      status: 'approved',
      aspectRatio: '16:9',
      captionsEnabled: true,
      safeZonePassed: true,
      anchorFrameNote: 'Avatar 6 framed center-left (38% runtime); Vox paper texture on right.',
      affiliateProduct: '@PrivacyMicPro (ASCI disclosure attached)',
      version: 2,
    },
    {
      id: 'deliv_ig_reel',
      format: 'instagram_reel',
      label: 'Instagram Reel / YouTube Short (45s)',
      platform: 'Instagram + YouTube Shorts',
      status: 'ready_for_review',
      aspectRatio: '9:16',
      captionsEnabled: true,
      safeZonePassed: true,
      anchorFrameNote: 'Top 14%, bottom 20%, right 15% icon rail cleared.',
      affiliateProduct: null,
      version: 1,
    },
    {
      id: 'deliv_ig_carousel',
      format: 'instagram_carousel',
      label: 'Instagram Carousel (7 slides · 1080×1350 PNG)',
      platform: 'Instagram',
      status: 'in_production',
      aspectRatio: '4:5',
      captionsEnabled: false,
      safeZonePassed: true,
      anchorFrameNote: 'Slide 1 hook + micro-hooks at bottom of Slides 1–6; CTA on Slide 7.',
      affiliateProduct: '@PrivacyMicPro (first comment)',
      version: 1,
    },
    {
      id: 'deliv_li_pdf',
      format: 'linkedin_pdf_carousel',
      label: 'LinkedIn Document Carousel (1080×1350 PDF)',
      platform: 'LinkedIn',
      status: 'ready_for_review',
      aspectRatio: '4:5',
      captionsEnabled: false,
      safeZonePassed: true,
      anchorFrameNote: 'Multi-page PDF export; external Astro link placed in first_comment.',
      affiliateProduct: null,
      version: 1,
    },
    {
      id: 'deliv_x_gif',
      format: 'x_loop_gif',
      label: '5s Looping Motion-Graphics GIF (< 8 MB)',
      platform: 'X + Listmonk Email',
      status: 'approved',
      aspectRatio: '1:1',
      captionsEnabled: true,
      safeZonePassed: true,
      anchorFrameNote: 'Reuses HyperFrames Scene 2 marker highlight ($0 extra credits).',
      affiliateProduct: null,
      version: 1,
    },
    {
      id: 'deliv_astro_blog',
      format: 'astro_blog',
      label: 'Astro SEO / GEO Article + JSON-LD',
      platform: 'Personal Blog (Astro)',
      status: 'scheduled',
      aspectRatio: '16:9',
      captionsEnabled: false,
      safeZonePassed: true,
      anchorFrameNote: 'Canonical source with MedicalWebPage schema + embedded looping card.',
      affiliateProduct: '@PrivacyMicPro (disclosed)',
      version: 1,
    },
  ],
}

export const SYNTHETIC_PIPELINE_STEPS: readonly PipelineStep[] = [
  {
    stepNumber: 1,
    title: 'Idea Capture',
    shortStatus: 'Captured from voice note',
    status: 'auto_done',
    what: 'Raw 2-line spark captured into 01_inbox_ideas/ with zero formatting friction.',
    how: 'Quick Capture / Google Drive drop / recurring audience FAQ.',
    when: 'Ongoing (10 seconds from phone).',
    why: 'Eliminates blank-page syndrome and preserves authentic clinical observations.',
    guardrailPill: 'Dedup Check: 0% overlap',
    requiresHumanGate: false,
  },
  {
    stepNumber: 2,
    title: 'AI Classification & Dedup',
    shortStatus: 'AI in Healthcare · High',
    status: 'auto_done',
    what: 'Tagged pillar, audience, funnel intent (Trust), and checked against past episodes.',
    how: 'Jaccard similarity dedup + pillar classifier.',
    when: 'Immediate on capture.',
    why: 'Prevents repeating topics and keeps all 4 pillars balanced.',
    guardrailPill: 'Pillar Balanced',
    requiresHumanGate: false,
  },
  {
    stepNumber: 3,
    title: 'Strategy & Campaign',
    shortStatus: '6 deliverables mapped',
    status: 'auto_done',
    what: 'One master idea expanded into Video, Reel, Carousel, LinkedIn PDF, Loop GIF & Astro Blog.',
    how: 'Shared ContentCampaign parent record.',
    when: 'Before scripting.',
    why: 'Regenerate any single format without losing sibling approved assets.',
    guardrailPill: '1 Idea -> 6 Formats',
    requiresHumanGate: false,
  },
  {
    stepNumber: 4,
    title: 'Research & Verified Brief',
    shortStatus: '3 citations verified',
    status: 'auto_done',
    what: 'Master brief with 3 code-checked primary sources and India DPDP / HIPAA guardrails.',
    how: 'Citation verifier checks every clinical/financial claim.',
    when: 'Pre-creation.',
    why: 'Zero hallucinated medical or financial statistics ever reach scripts.',
    guardrailPill: '3/3 Citations Verified',
    requiresHumanGate: false,
  },
  {
    stepNumber: 5,
    title: 'Script, Storyboard & Carousel Copy',
    shortStatus: 'Awaiting 2-min check',
    status: 'human_gate',
    what: 'Full 8-min narration, Master Production Table, 7-slide carousel copy & first_comment.',
    how: 'Generated from the single master brief; physician reviews nuance once.',
    when: 'Before spending any HeyGen credits.',
    why: 'Catches clinical nuance early so zero render credits are wasted.',
    guardrailPill: 'Human Gate #1 (2 min)',
    requiresHumanGate: true,
  },
  {
    stepNumber: 6,
    title: 'Asset Production & Dubbing',
    shortStatus: 'Avatar 6 (38%) + HyperFrames',
    status: 'queued',
    what: 'HeyGen Avatar 6 clips + HyperFrames Vox scenes + 5s looping GIF + YT Multi-Audio dubs.',
    how: 'Cloud production worker with strict credit cap + translation accuracy check.',
    when: 'After Gate #1 approval.',
    why: 'Zero laptop babysitting and < 50% credit burn via 60% Vox motion graphics.',
    guardrailPill: 'Credit Cap <= 120',
    requiresHumanGate: false,
  },
  {
    stepNumber: 7,
    title: 'QA & Compliance Gate',
    shortStatus: 'Safe Zones + ASCI/FTC',
    status: 'queued',
    what: '9:16 Safe-Zone bounds check, alt_text check, and ASCI/FTC paid/affiliate disclosure gate.',
    how: 'Automated Safe-Zone geometry validator + compliance checklist.',
    when: 'Pre-publish.',
    why: 'Prevents cut-off Reels text and ensures Indian ASCI / US FTC compliance.',
    guardrailPill: '9:16 Safe Zones OK',
    requiresHumanGate: true,
  },
  {
    stepNumber: 8,
    title: 'Staggered Publish & DM Arm',
    shortStatus: 'DM "AIGUIDE" armed',
    status: 'queued',
    what: 'Per-platform staggered calendar (Days 0–4) + explicit account_id + first_comment links.',
    how: 'Official OAuth APIs + manual_publish_ready fallback for WhatsApp/Polls.',
    when: 'Weekly batch + 2 reserved reactive slots.',
    why: 'Protects main-post reach and guarantees Comment-to-DM works from minute 1.',
    guardrailPill: 'DM Trigger Armed',
    requiresHumanGate: true,
  },
  {
    stepNumber: 9,
    title: 'Golden Hour & Engagement',
    shortStatus: '45-min ping ready',
    status: 'queued',
    what: '45-min Golden-Hour notification + 6-way intent triage with hard clinical escalation.',
    how: '3-Box AI-Assisted Response Card (Approve & Send / Edit Reply).',
    when: 'First 45 min post-publish + daily 5-min triage.',
    why: 'Early replies boost distribution while clinical questions stay human-only.',
    guardrailPill: 'Clinical Lock Active',
    requiresHumanGate: false,
  },
  {
    stepNumber: 10,
    title: 'Analytics, AI Learning & Archive',
    shortStatus: '48–72h metrics loop',
    status: 'queued',
    what: 'Content metrics + 24h response SLA + FAQ cluster follow-ups + auto-archive to 99_archive/.',
    how: 'Per-post average ranking + Jaccard FAQ clustering -> new Inbox ideas.',
    when: '48–72 hours post-publish + weekly Sunday scorecard.',
    why: 'Turns audience questions into next week’s highest-converting episodes.',
    guardrailPill: 'Auto-Archive + FAQ Loop',
    requiresHumanGate: false,
  },
]

export const SYNTHETIC_ENGAGEMENT_ITEMS: readonly EngagementItem[] = [
  {
    id: 'eng_clinical_1',
    platform: 'YouTube',
    authorHandle: '@synthetic_viewer_01',
    receivedAgo: '8 min ago',
    incomingMessage:
      'My father BP is 175/100 today, what dose of telmisartan should I give him tonight?',
    detectedLanguage: 'en',
    intent: 'escalate_human_only',
    category: 'Sensitive / Clinical / Legal / Press',
    priority: 'urgent_human',
    suppressAutoDm: true,
    suggestedReply:
      'Thank you for reaching out. Because this involves a personal health inquiry, we cannot provide individualized medical advice in comments or DMs. Please contact your treating physician or emergency care directly.',
    escalationReason:
      'Matched sensitive clinical trigger ("my father", "BP", "what dose") — all automated DM templates suppressed.',
    status: 'pending',
  },
  {
    id: 'eng_lead_2',
    platform: 'Instagram',
    authorHandle: '@synthetic_clinic_ops',
    receivedAgo: '22 min ago',
    incomingMessage:
      'AIGUIDE — we run a 4-doctor specialty clinic and want to book a call about your content pipeline.',
    detectedLanguage: 'en',
    intent: 'lead',
    category: 'Lead / Business Enquiry',
    priority: 'high',
    suppressAutoDm: false,
    suggestedReply:
      'Thanks for commenting AIGUIDE! I have queued the free Doctor AI Privacy Checklist + our Cal.com discovery slot for your clinic team. Feel free to share your specialty so we tailor the walkthrough.',
    escalationReason: null,
    status: 'pending',
  },
  {
    id: 'eng_enquiry_3',
    platform: 'LinkedIn',
    authorHandle: '@synthetic_doc_ml',
    receivedAgo: '1 hr ago',
    incomingMessage: 'വളരെ ഉപകാരപ്രദം! How do doctors de-identify clinical notes safely before AI?',
    detectedLanguage: 'ml',
    intent: 'enquiry',
    category: 'Audience Question',
    priority: 'normal',
    suppressAutoDm: false,
    suggestedReply:
      'Thank you! We shared the exact 3-step de-identification checklist and 3 verified references in the pinned first comment — happy to do a Malayalam follow-up reel on this too.',
    escalationReason: null,
    status: 'pending',
  },
]
