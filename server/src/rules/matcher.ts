import type { SetupState } from '../../../web/src/api/contract.js';
import { isDestructiveRuleAction, matchesCompositeRule } from '../guards/compositeFingerprint.js';
import type {
  EvaluatedSuggestion, EvaluationResult, ExternalSuggestion, MailAction, MailInput,
  RuleAuthority, StoredRule, SuggestionOverride, SuppressedSuggestion,
} from './types.js';

/** Extracts a lowercased email address from forms like "Name <addr@example.test>" or "addr@example.test". */
export function normalizeAddress(raw: string): string {
  const trimmed = raw.trim();
  const angled = /<([^<>]+)>\s*$/.exec(trimmed);
  return (angled ? angled[1]! : trimmed).trim().toLowerCase();
}

/** Splits a header address list into normalized email addresses, ignoring commas inside quoted display names. */
export function extractAddresses(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return [];
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts
    .map((part) => normalizeAddress(part))
    .filter((addr) => addr !== '');
}

/** Returns true when an enabled rule has at least one condition and all set conditions match the mail. */
export function ruleMatchesMail(rule: Pick<StoredRule, 'enabled' | 'when'> & Partial<Pick<StoredRule, 'then'>>, mail: MailInput): boolean {
  if (!rule.enabled) return false;
  const action = rule.then?.action ?? null;
  // R3-12 (D16): Destructive rules and composite-fingerprinted rules ALWAYS go through matchesCompositeRule
  // so sender-only destructive rules and protected-document/transactional breakouts are enforced.
  if (
    isDestructiveRuleAction(action)
    || rule.when.list_id !== undefined
    || rule.when.mail_category !== undefined
    || rule.when.has_attachment !== undefined
    || rule.when.subject_pattern !== undefined
  ) {
    return matchesCompositeRule(rule, mail);
  }
  const { sender, recipient, subject_has } = rule.when;
  let checked = 0;

  if (typeof sender === 'string' && sender.trim() !== '') {
    checked += 1;
    const expected = normalizeAddress(sender);
    const actual = extractAddresses(mail.sender);
    if (!actual.includes(expected)) return false;
  }

  if (typeof recipient === 'string' && recipient.trim() !== '') {
    checked += 1;
    const expected = normalizeAddress(recipient);
    const actual = extractAddresses(mail.recipient);
    if (!actual.includes(expected)) return false;
  }

  if (typeof subject_has === 'string' && subject_has.trim() !== '') {
    checked += 1;
    if (!mail.subject.toLowerCase().includes(subject_has.trim().toLowerCase())) return false;
  }

  return checked > 0;
}

/** Derives pattern-code workspace tag suggestions from first-run setup addresses. */
export function workspacePatternSuggestions(
  workspaces: SetupState['workspaces'],
  mail: MailInput,
): ExternalSuggestion[] {
  const mailAddresses = new Set([
    ...extractAddresses(mail.recipient),
    ...extractAddresses(mail.sender),
  ]);
  if (mailAddresses.size === 0) return [];

  const matchedTags: string[] = [];
  for (const ws of workspaces) {
    const hasMatch = ws.addresses.some((addr) => mailAddresses.has(normalizeAddress(addr)));
    if (hasMatch && !matchedTags.includes(ws.name)) {
      matchedTags.push(ws.name);
    }
  }
  if (matchedTags.length === 0) return [];
  return [{
    source: 'pattern',
    tags: matchedTags,
    rationale: 'Matched workspace address',
  }];
}

/** Case keys checked when filtering overridden suggestions for a mail. */
export function caseKeysForMail(mail: MailInput): string[] {
  const keys: string[] = [];
  if (typeof mail.mail_id === 'string' && mail.mail_id.trim() !== '') {
    const id = mail.mail_id.trim();
    keys.push(id, `mail:${id}`);
  }
  const sender = normalizeAddress(mail.sender);
  if (sender !== '') {
    keys.push(`sender:${sender}`);
  }
  return keys;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export interface EvaluateInput {
  rules: StoredRule[];
  mail: MailInput;
  workspaceSuggestions?: ExternalSuggestion[];
  externalSuggestions?: ExternalSuggestion[];
  overrides?: Pick<SuggestionOverride, 'case_key' | 'kind' | 'value'>[];
}

/**
 * Evaluates rules, pattern suggestions, and AI suggestions in strict authority order:
 * owner rule > learned rule > suggestion. Switched-off rules are ignored and
 * previously overridden suggestions for the same case are suppressed.
 */
export function evaluateSuggestions(input: EvaluateInput): EvaluationResult {
  const activeCases = new Set(caseKeysForMail(input.mail));
  const overriddenTags = new Set<string>();
  const overriddenActions = new Set<string>();
  for (const ov of input.overrides ?? []) {
    if (!activeCases.has(ov.case_key)) continue;
    if (ov.kind === 'tag') overriddenTags.add(ov.value);
    else if (ov.kind === 'action') overriddenActions.add(ov.value);
  }

  const ownerEvaluated: EvaluatedSuggestion[] = [];
  const learnedEvaluated: EvaluatedSuggestion[] = [];

  for (const rule of input.rules) {
    if (!ruleMatchesMail(rule, input.mail)) continue;
    const entry: EvaluatedSuggestion = {
      authority: rule.source,
      source: rule.source === 'owner' ? 'owner_rule' : 'learned_rule',
      rule_id: rule.id,
      rule_name: rule.name,
      tags: [...rule.then.add_tags],
      action: rule.then.action ?? null,
    };
    if (rule.source === 'owner') ownerEvaluated.push(entry);
    else learnedEvaluated.push(entry);
  }

  const suppressed: SuppressedSuggestion[] = [];
  const seenSuppressed = new Set<string>();
  const recordSuppressed = (kind: 'tag' | 'action', value: string) => {
    const key = `${kind}:${value}`;
    if (!seenSuppressed.has(key)) {
      seenSuppressed.add(key);
      suppressed.push({ kind, value });
    }
  };

  const rawCandidates = [
    ...(input.workspaceSuggestions ?? []),
    ...(input.externalSuggestions ?? []),
  ];
  const candidateEvaluated: EvaluatedSuggestion[] = [];
  for (const ext of rawCandidates) {
    const keptTags: string[] = [];
    for (const tag of ext.tags ?? []) {
      if (overriddenTags.has(tag)) {
        recordSuppressed('tag', tag);
      } else if (!keptTags.includes(tag)) {
        keptTags.push(tag);
      }
    }

    let keptAction: MailAction = ext.action ?? null;
    if (keptAction !== null && overriddenActions.has(keptAction)) {
      recordSuppressed('action', keptAction);
      keptAction = null;
    }

    if (keptTags.length === 0 && keptAction === null) continue;
    candidateEvaluated.push({
      authority: 'suggestion',
      source: ext.source,
      rule_id: null,
      rule_name: null,
      tags: keptTags,
      action: keptAction,
      ...(ext.confidence !== undefined ? { confidence: ext.confidence } : {}),
      ...(ext.rationale !== undefined ? { rationale: ext.rationale } : {}),
    });
  }

  // Within the lowest tier ('suggestion'), pattern code precedes AI, then higher confidence first.
  candidateEvaluated.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'pattern' ? -1 : 1;
    return (b.confidence ?? 0) - (a.confidence ?? 0);
  });

  const suggestions = [...ownerEvaluated, ...learnedEvaluated, ...candidateEvaluated];

  // Resolve winning tags and action strictly by authority: owner > learned > suggestion.
  let winningTags: string[] = [];
  let tagsAuthority: RuleAuthority | null = null;
  for (const [tier, items] of [
    ['owner', ownerEvaluated],
    ['learned', learnedEvaluated],
    ['suggestion', candidateEvaluated],
  ] as const) {
    const collected = items.flatMap((i) => i.tags);
    if (collected.length > 0) {
      winningTags = uniqueSorted(collected);
      tagsAuthority = tier;
      break;
    }
  }

  let winningAction: MailAction = null;
  let actionAuthority: RuleAuthority | null = null;
  for (const [tier, items] of [
    ['owner', ownerEvaluated],
    ['learned', learnedEvaluated],
    ['suggestion', candidateEvaluated],
  ] as const) {
    const found = items.find((i) => i.action !== null);
    if (found) {
      winningAction = found.action;
      actionAuthority = tier;
      break;
    }
  }

  return {
    choice: { tags: winningTags, action: winningAction },
    tags_authority: tagsAuthority,
    action_authority: actionAuthority,
    suggestions,
    suppressed,
  };
}
