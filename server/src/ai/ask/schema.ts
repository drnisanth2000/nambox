// C5, closed-question response schema validation.
// Answers outside the owner's tag list are kept and tagged as "new suggestion"; malformed answers
// produce no suggestion at all.
import { z } from 'zod';
import { ALLOWED_ACTIONS } from './prompt.js';

const ResponseSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(64)).max(12),
  action: z.enum(ALLOWED_ACTIONS).nullable(),
  summary: z.string().trim().min(1).max(1000),
}).strict();

export type AllowedAction = (typeof ALLOWED_ACTIONS)[number];

export interface ValidatedAnswer {
  /** Tags that match the owner's configured workspace tags. */
  knownTags: string[];
  /** Tags outside the owner's list, kept and shown as "new suggestion". */
  newSuggestions: string[];
  action: AllowedAction | null;
  summary: string;
}

export type ValidationResult =
  | { ok: true; answer: ValidatedAnswer }
  | { ok: false; reason: 'malformed_answer' };

/** Parses and schema-checks the raw text returned by OpenRouter. */
export function validateModelAnswer(rawText: string, knownWorkspaceTags: readonly string[]): ValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'malformed_answer' };
  }
  const checked = ResponseSchema.safeParse(parsed);
  if (!checked.success) {
    return { ok: false, reason: 'malformed_answer' };
  }
  const knownByLower = new Map(knownWorkspaceTags.map((t) => [t.toLowerCase(), t]));
  const knownTags: string[] = [];
  const newSuggestions: string[] = [];
  const seen = new Set<string>();
  for (const rawTag of checked.data.tags) {
    const key = rawTag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const canonical = knownByLower.get(key);
    if (canonical) knownTags.push(canonical);
    else newSuggestions.push(rawTag);
  }
  return {
    ok: true,
    answer: {
      knownTags,
      newSuggestions,
      action: checked.data.action,
      summary: checked.data.summary,
    },
  };
}
