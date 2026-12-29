// R3-08 (D3, D17): Structured JSON AI Brain Zod schemas, think/fence stripper,
// and strict taxonomy clamping for NamBox live AI endpoints.
import { z } from 'zod';
import type { TaxonomyConfig } from '../../setup/SettingsConfigService.js';

/**
 * Strips `<think>...</think>` reasoning blocks (DeepSeek/Qwen/etc.) and outer markdown
 * code fences (```json ... ```) before `JSON.parse`.
 */
export function stripThinkAndFences(raw: string): string {
  if (!raw) return '';
  let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Strip outer ```json ... ``` or ``` ... ``` fence if present
  const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

export const SnoozeSuggestionSchema = z.object({
  suggested: z.boolean().default(false),
  iso_date: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
});

export const CalendarSuggestionSchema = z.object({
  suggested: z.boolean().default(false),
  summary: z.string().nullable().default(null),
  iso_date: z.string().nullable().default(null),
  time: z.string().nullable().default(null),
});

export const StoryLinkSuggestionSchema = z.object({
  suggested: z.boolean().default(false),
  story_id: z.string().nullable().default(null),
  story_title: z.string().nullable().default(null),
  reason: z.string().nullable().default(null),
});

export const ProposedNewTaxonomySchema = z.object({
  tags: z.array(z.string()).default([]),
  nb_labels: z.array(z.string()).default([]),
});

export const StructuredProposalOutputSchema = z.object({
  plan_sentence: z.string().min(1),
  summary: z.string().default(''),
  retention: z.enum(['ignore', 'expand', 'summary', 'full']).default('summary'),
  disposition: z.enum(['keep', 'archive', 'bin', 'unsubscribe']).default('keep'),
  unsubscribe_recommended: z.boolean().default(false),
  priority: z.enum(['high', 'medium', 'low']).default('medium'),
  workspaces: z.array(z.string()).default([]),
  email_labels: z.array(z.string()).default([]),
  nb_labels: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  proposed_new_taxonomy: ProposedNewTaxonomySchema.default({ tags: [], nb_labels: [] }),
  needs_reply: z.boolean().default(false),
  reply_send_mode: z.enum(['save_draft', 'send', 'leave_it']).default('leave_it'),
  reply_draft: z.string().nullable().default(null),
  snooze_suggestion: SnoozeSuggestionSchema.optional(),
  calendar_suggestion: CalendarSuggestionSchema.optional(),
  story_link_suggestion: StoryLinkSuggestionSchema.optional(),
  confidence: z.number().min(0).max(1).default(0.75),
});

export type StructuredProposalOutput = z.infer<typeof StructuredProposalOutputSchema>;

export const RevisePatchFieldsSchema = z.object({
  plan_sentence: z.string().optional(),
  summary: z.string().optional(),
  retention: z.enum(['ignore', 'expand', 'summary', 'full']).optional(),
  disposition: z.enum(['keep', 'archive', 'bin', 'unsubscribe']).optional(),
  unsubscribe_recommended: z.boolean().optional(),
  priority: z.enum(['high', 'medium', 'low', 'urgent']).optional(),
  workspaces: z.array(z.string()).optional(),
  email_labels: z.array(z.string()).optional(),
  nb_labels: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  needs_reply: z.boolean().optional(),
  reply_send_mode: z.enum(['save_draft', 'send', 'leave_it']).optional(),
  reply_draft: z.string().nullable().optional(),
  snooze_suggestion: SnoozeSuggestionSchema.optional(),
  calendar_suggestion: CalendarSuggestionSchema.optional(),
}).partial();

export const RevisePatchSchema = z.object({
  assistant_note: z.string().min(1),
  patch: RevisePatchFieldsSchema.default({}),
  proposed_new_taxonomy: z.object({
    tags: z.array(z.string()).optional(),
    nb_labels: z.array(z.string()).optional(),
  }).optional(),
});

export type RevisePatchOutput = z.infer<typeof RevisePatchSchema>;

export const RedraftOutputSchema = z.object({
  reply_text: z.string().min(1),
  subject_hint: z.string().optional(),
});

export type RedraftOutput = z.infer<typeof RedraftOutputSchema>;

function buildCanonicalMap(names: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const name of names) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!map.has(lower)) map.set(lower, trimmed);
  }
  return map;
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Strictly clamps an LLM proposal output to the tenant's active taxonomy:
 * - `workspaces`: clamped strictly to active `taxonomy.workspaces`.
 * - `email_labels`: clamped strictly to `allowedEmailLabels`.
 * - `tags`: active tags remain in `tags`; unknown tags (max 2) move into `proposed_new_taxonomy.tags`.
 * - `nb_labels`: active nb_labels remain in `nb_labels`; unknown nb_labels (max 1) move into `proposed_new_taxonomy.nb_labels`.
 */
export function clampProposalToTaxonomy(
  parsed: StructuredProposalOutput,
  taxonomy: Pick<TaxonomyConfig, 'workspaces' | 'tags' | 'nb_labels'>,
  allowedEmailLabels: readonly string[],
): StructuredProposalOutput {
  const activeWorkspaces = buildCanonicalMap(
    taxonomy.workspaces.filter((w) => !w.archived).map((w) => w.name),
  );
  const activeTags = buildCanonicalMap(
    taxonomy.tags.filter((t) => !t.archived).map((t) => t.name),
  );
  const activeNbLabels = buildCanonicalMap(
    taxonomy.nb_labels.filter((l) => !l.archived).map((l) => l.name),
  );
  const allowedEmailMap = buildCanonicalMap(allowedEmailLabels);

  const clampedWorkspaces: string[] = [];
  for (const ws of dedupeStrings(parsed.workspaces)) {
    const match = activeWorkspaces.get(ws.toLowerCase());
    if (match && !clampedWorkspaces.includes(match)) {
      clampedWorkspaces.push(match);
    }
  }

  const clampedEmailLabels: string[] = [];
  for (const lbl of dedupeStrings(parsed.email_labels)) {
    const match = allowedEmailMap.get(lbl.toLowerCase());
    if (match && !clampedEmailLabels.includes(match)) {
      clampedEmailLabels.push(match);
    }
  }

  const clampedTags: string[] = [];
  const proposedTags: string[] = [...(parsed.proposed_new_taxonomy?.tags ?? [])];
  for (const tag of dedupeStrings(parsed.tags)) {
    const match = activeTags.get(tag.toLowerCase());
    if (match) {
      if (!clampedTags.includes(match)) clampedTags.push(match);
    } else {
      proposedTags.push(tag);
    }
  }

  const clampedNbLabels: string[] = [];
  const proposedNbLabels: string[] = [...(parsed.proposed_new_taxonomy?.nb_labels ?? [])];
  for (const lbl of dedupeStrings(parsed.nb_labels)) {
    const match = activeNbLabels.get(lbl.toLowerCase());
    if (match) {
      if (!clampedNbLabels.includes(match)) clampedNbLabels.push(match);
    } else {
      proposedNbLabels.push(lbl);
    }
  }

  const finalProposedTags = dedupeStrings(proposedTags)
    .filter((t) => !activeTags.has(t.toLowerCase()))
    .slice(0, 2);
  const finalProposedNbLabels = dedupeStrings(proposedNbLabels)
    .filter((l) => !activeNbLabels.has(l.toLowerCase()))
    .slice(0, 1);

  return {
    ...parsed,
    workspaces: clampedWorkspaces,
    email_labels: clampedEmailLabels,
    tags: clampedTags,
    nb_labels: clampedNbLabels,
    proposed_new_taxonomy: {
      tags: finalProposedTags,
      nb_labels: finalProposedNbLabels,
    },
  };
}
