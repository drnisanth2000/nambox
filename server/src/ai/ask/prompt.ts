// C5, fixed-order request builder (decision 241).
// Every request is built in one fixed order so a provider that supports prompt caching can reuse
// the opening:
//   1. Shared opening (system message): instructions, fixed answer lists, owner's general rules.
//      NEVER holds any real name or address.
//   2. Mail's own part (user message): the C2-encoded mail under this request's fresh codes.
import type { EncodedRequest } from '../encode/encoder.js';

export interface PromptConfig {
  /** Owner's workspace tags (the closed list of known tags). */
  workspaceTags: readonly string[];
  /** Owner's general rules (must never contain personal names or mail addresses). */
  generalRules: readonly string[];
}

export interface ChatMessage {
  role: 'system' | 'user';
  content: string;
}

export const ALLOWED_ACTIONS = ['keep', 'archive', 'reply', 'trash'] as const;

const RULE_EMAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/;
const RULE_CAP_WORD_RE = /^[A-Z][a-z]{1,20}$/;
const RULE_SAFE_CAPS = new Set([
  'company', 'clinic', 'college', 'finance', 'family', 'personal', 'india', 'indian',
  'general', 'default', 'inbox', 'trash', 'archive', 'reply', 'keep', 'monthly', 'weekly',
  'annual', 'bank', 'tax', 'gst', 'invoice', 'statement', 'receipt', 'newsletter', 'newsletters',
]);

/** Detects emails or multi-word personal names in generalRules/workspaceTags so ask() fails closed. */
export function findUnsafeOpeningHits(config: PromptConfig): ('email' | 'name')[] {
  const hits = new Set<'email' | 'name'>();
  for (const text of [...config.generalRules, ...config.workspaceTags]) {
    if (RULE_EMAIL_RE.test(text)) hits.add('email');
    const tokens = text.split(/[^A-Za-z]+/).filter(Boolean);
    for (let i = 0; i + 1 < tokens.length; i += 1) {
      const first = tokens[i]!;
      const second = tokens[i + 1]!;
      if (RULE_CAP_WORD_RE.test(first) && RULE_CAP_WORD_RE.test(second)) {
        if (!RULE_SAFE_CAPS.has(first.toLowerCase()) && !RULE_SAFE_CAPS.has(second.toLowerCase())) {
          hits.add('name');
          break;
        }
      }
    }
  }
  return [...hits];
}

/**
 * Builds the shared opening (system message). Byte-for-byte identical across different mails
 * for the same owner config (decision 241).
 */
export function buildSharedOpening(config: PromptConfig): string {
  const tags = [...config.workspaceTags].sort();
  const rules = [...config.generalRules];
  return [
    'You are NamBox, an assistant that classifies coded mail.',
    'Answer with a single JSON object matching this exact schema:',
    '{"tags": string[], "action": "keep" | "archive" | "reply" | "trash" | null, "summary": string}',
    'Use ONLY the codes given in the mail payload (such as PERSON_... or ORG_...). Never invent new codes.',
    `Known workspace tags: ${JSON.stringify(tags)}`,
    `Allowed actions: ${JSON.stringify(ALLOWED_ACTIONS)}`,
    'If a mail needs a tag not in the known list, include it in "tags"; NamBox will show it as a new suggestion.',
    ...(rules.length > 0 ? ['General rules:', ...rules.map((r, i) => `${i + 1}. ${r}`)] : []),
  ].join('\n');
}

/** Builds the two-message prompt in fixed order: shared opening first, encoded mail last. */
export function buildPromptMessages(config: PromptConfig, encoded: EncodedRequest): readonly [ChatMessage, ChatMessage] {
  const opening = buildSharedOpening(config);
  const mailPart = JSON.stringify({
    parties: encoded.parties,
    fields: encoded.fields,
  });
  return [
    { role: 'system', content: opening },
    { role: 'user', content: mailPart },
  ];
}
