// NamBox Creator Pack (Block 7A) — 6-Way Engagement Intent Classifier, Auto-Language Detection,
// Saved-Reply Matcher & Hard Clinical / Legal / Press Human-Only Escalation Guard.
import {
  CreatorPolishError,
  normalizeForSecurityMatch,
  sanitizeSingleLine,
  type EngagementIntent,
} from './types.js';

export type DetectedLanguage = 'en' | 'hi' | 'ml' | 'ta' | 'te';

export function detectCommentLanguage(text: string): DetectedLanguage {
  if (/[\u0D00-\u0D7F]/.test(text)) return 'ml'; // Malayalam
  if (/[\u0900-\u097F]/.test(text)) return 'hi'; // Devanagari (Hindi / Marathi)
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta'; // Tamil
  if (/[\u0C00-\u0C7F]/.test(text)) return 'te'; // Telugu
  return 'en';
}

const SPAM_RE =
  /\b(crypto\s+signals?|whatsapp\s+me\s+for\s+forex|guaranteed\s+bitcoin|dm\s+for\s+promo|earn\s+\$?\d+\s+daily|click\s+my\s+bio\s+link)\b/i;

const CLINICAL_LEGAL_PRESS_ESCALATION_RE =
  /\b(my\s+(?:father|mother|son|daughter|husband|wife|child|baby|bp|blood\s+pressure|sugar|hba1c|ecg|mri|ct\s+scan|report|symptoms?)|chest\s+pain|shortness\s+of\s+breath|what\s+dose|dosage\s+for\s+me|can\s+i\s+take\s+(?:this\s+|the\s+|my\s+)?(?:medicine|medication|tablet|pill|drug|supplement|dose|dosage|antibiotic|painkiller|paracetamol|ibuprofen|aspirin|metformin|insulin|statin)|while\s+pregnant|pregnancy|breastfeeding|side\s+effects?\s+of|should\s+i\s+stop\s+(?:taking|my)|prescribe|prescription|diagnos(?:e|is)\s+me|metformin|insulin|telmisartan|amlodipine|statin|antibiotic|legal\s+notice|defamation|lawyers?|press\s+inquir(?:y|ies)|journalists?|interviews?\s+request|requesting\s+an\s+interview|malpractice)\b/i;

const INDIC_CLINICAL_ESCALATION_RE =
  /(सीने\s*में\s*दर्द|दर्द|दवा|दवाई|गर्भवती|ब्लड\s*प्रेशर|शुगर|വേദന|മരുന്ന്|രക്തസമ്മർദ്ദം|പ്രമേഹം|வலி|மருந்து|నొప్పి|మందు)/u;

const DISAGREEMENT_RE =
  /\b(incorrect|wrong|misleading|outdated|false\s+claim|disagree|not\s+true|bad\s+advice|where\s+is\s+your\s+proof)\b/i;

const LEAD_RE =
  /\b(contact\s+me|book\s+a\s+call|consultation|hire\s+your\s+agency|agency\s+pricing|work\s+with\s+you|want\s+to\s+enroll|course\s+link|aiguide|tax\s+blueprint)\b/i;

const ENQUIRY_RE =
  /\?|^\s*(?:how|what|which|where|when|can\s+you|could\s+you|please\s+share)\b/i;

const APPRECIATION_RE =
  /\b(thank(?:s|\s+you)|awesome|great\s+video|very\s+informative|helpful|love\s+this|well\s+explained|superb|brilliant)\b/i;

export interface SavedReplyTemplate {
  id: string;
  intent: Exclude<EngagementIntent, 'escalate_human_only' | 'spam'>;
  keywords: string[];
  reply_text: string;
}

export interface EngagementTriageResult {
  intent: EngagementIntent;
  category: string;
  priority: 'urgent_human' | 'high' | 'normal' | 'low';
  detected_language: DetectedLanguage;
  suppress_auto_dm: boolean;
  requires_owner_approval: true;
  suggested_reply: string | null;
  matched_saved_reply_id: string | null;
  escalation_reason: string | null;
}

export function classifyEngagementMessage(
  rawText: string,
  savedReplies: readonly SavedReplyTemplate[] = [],
): EngagementTriageResult {
  const clean = sanitizeSingleLine(rawText);
  const matchText = normalizeForSecurityMatch(rawText);
  if (clean.length === 0 || matchText.length === 0) {
    throw new CreatorPolishError(422, 'empty_message', 'Inbound engagement message cannot be empty');
  }
  const detectedLanguage = detectCommentLanguage(clean);

  // 1. Hard safety check FIRST: personal medical advice, legal, or press ALWAYS escalates to human-only
  const escMatch = matchText.match(CLINICAL_LEGAL_PRESS_ESCALATION_RE) ?? matchText.match(INDIC_CLINICAL_ESCALATION_RE);
  if (escMatch) {
    return {
      intent: 'escalate_human_only',
      category: 'Sensitive / Clinical / Legal / Press',
      priority: 'urgent_human',
      detected_language: detectedLanguage,
      suppress_auto_dm: true,
      requires_owner_approval: true,
      suggested_reply:
        'Thank you for reaching out. Because this involves a personal health/sensitive inquiry, we cannot provide individualized advice in comments/DMs. Please consult your treating physician directly (or use our official clinic desk for appointments).',
      matched_saved_reply_id: null,
      escalation_reason: `Matched sensitive escalation trigger ("${escMatch[0]}") — all automated DM templates suppressed`,
    };
  }

  // 1b. Fail-closed for non-English questions/requests where English safety rules cannot guarantee non-clinical content
  if (detectedLanguage !== 'en' && /\?|\u0964/.test(matchText)) {
    return {
      intent: 'escalate_human_only',
      category: 'Non-English Inquiry (Human Review Required)',
      priority: 'urgent_human',
      detected_language: detectedLanguage,
      suppress_auto_dm: true,
      requires_owner_approval: true,
      suggested_reply: null,
      matched_saved_reply_id: null,
      escalation_reason: `Non-English inquiry (${detectedLanguage}) held for human safety verification — automated DM templates suppressed`,
    };
  }

  // 2. Spam / abuse moderation
  if (SPAM_RE.test(matchText)) {
    return {
      intent: 'spam',
      category: 'Spam / Moderation',
      priority: 'low',
      detected_language: detectedLanguage,
      suppress_auto_dm: true,
      requires_owner_approval: true,
      suggested_reply: null,
      matched_saved_reply_id: null,
      escalation_reason: 'Flagged as spam/promotional abuse — recommended action: hide/report',
    };
  }

  // 3. Disagreement / clinical challenge
  if (DISAGREEMENT_RE.test(matchText)) {
    return {
      intent: 'disagreement',
      category: 'Editorial / Clinical Challenge',
      priority: 'high',
      detected_language: detectedLanguage,
      suppress_auto_dm: true,
      requires_owner_approval: true,
      suggested_reply:
        'Appreciate you questioning this — we cite the exact primary study/guideline in the pinned comment and Astro article. Happy to review any newer citation you recommend.',
      matched_saved_reply_id: null,
      escalation_reason: 'Comment challenges factual accuracy — review sources before replying',
    };
  }

  // 4. Lead / commercial interest
  const matchSaved = (intent: Exclude<EngagementIntent, 'escalate_human_only' | 'spam'>) => {
    const lower = matchText.toLowerCase();
    return savedReplies.find(
      (r) =>
        r.intent === intent
        && r.keywords.some((kw) => {
          const cleanKw = normalizeForSecurityMatch(kw).toLowerCase();
          return cleanKw.length >= 2 && lower.includes(cleanKw);
        }),
    );
  };

  if (LEAD_RE.test(matchText)) {
    const saved = matchSaved('lead');
    return {
      intent: 'lead',
      category: 'Lead / Business Enquiry',
      priority: 'high',
      detected_language: detectedLanguage,
      suppress_auto_dm: false,
      requires_owner_approval: true,
      suggested_reply:
        saved?.reply_text
        ?? 'Thanks for your interest! I have queued the details + booking link for you — feel free to share your clinic/goal so I can tailor it.',
      matched_saved_reply_id: saved?.id ?? null,
      escalation_reason: null,
    };
  }

  // 5. General enquiry / question
  if (ENQUIRY_RE.test(matchText)) {
    const saved = matchSaved('enquiry');
    return {
      intent: 'enquiry',
      category: 'Audience Question',
      priority: 'normal',
      detected_language: detectedLanguage,
      suppress_auto_dm: false,
      requires_owner_approval: true,
      suggested_reply:
        saved?.reply_text
        ?? 'Great question! We broke down the exact steps and verified references in the pinned first comment — let me know if you want a follow-up deep-dive on this.',
      matched_saved_reply_id: saved?.id ?? null,
      escalation_reason: null,
    };
  }

  // 6. Appreciation (default positive engagement)
  const saved = matchSaved('appreciation');
  return {
    intent: 'appreciation',
    category: APPRECIATION_RE.test(matchText) ? 'Appreciation' : 'General Comment',
    priority: 'normal',
    detected_language: detectedLanguage,
    suppress_auto_dm: false,
    requires_owner_approval: true,
    suggested_reply:
      saved?.reply_text ?? 'Thank you for watching! Which part was most practical for your routine this week?',
    matched_saved_reply_id: saved?.id ?? null,
    escalation_reason: null,
  };
}
