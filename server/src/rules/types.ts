import type { MailChoice, Rule } from '../../../web/src/api/contract.js';

export type RuleAuthority = 'owner' | 'learned' | 'suggestion';
export type SuggestionSource = 'owner_rule' | 'learned_rule' | 'pattern' | 'ai';
export type MailAction = MailChoice['action'];
export type PatternKind = 'sender' | 'recipient' | 'subject_has';
export type TargetKind = 'tag' | 'action';

export interface RuleThen {
  add_tags: string[];
  action?: Exclude<MailAction, null>;
}

export interface StoredRule extends Omit<Rule, 'then'> {
  then: RuleThen;
}

import type { CompositeAttachmentLike, CompositeMailCategory } from '../guards/compositeFingerprint.js';

export interface MailInput {
  mail_id?: string;
  sender: string;
  recipient?: string;
  subject: string;
  body_text?: string;
  list_id?: string | null;
  list_unsubscribe?: boolean;
  attachments?: ReadonlyArray<CompositeAttachmentLike | string>;
  has_attachment?: boolean;
  attachment_exts?: readonly string[];
  mail_category?: CompositeMailCategory;
  recipient_profile?: string;
}

export interface ExternalSuggestion {
  source: 'pattern' | 'ai';
  tags?: string[];
  action?: Exclude<MailAction, null> | null;
  confidence?: number;
  rationale?: string;
}

export interface EvaluatedSuggestion {
  authority: RuleAuthority;
  source: SuggestionSource;
  rule_id: string | null;
  rule_name: string | null;
  tags: string[];
  action: MailAction;
  confidence?: number;
  rationale?: string;
}

export interface SuppressedSuggestion {
  kind: TargetKind;
  value: string;
}

export interface EvaluationResult {
  choice: MailChoice;
  tags_authority: RuleAuthority | null;
  action_authority: RuleAuthority | null;
  suggestions: EvaluatedSuggestion[];
  suppressed: SuppressedSuggestion[];
}

export interface CorrectionInput {
  pattern_kind: PatternKind;
  pattern_value: string;
  target_kind: TargetKind;
  target_value: string;
}

export interface RuleOffer {
  id: string;
  prompt: string;
  pattern_kind: PatternKind;
  pattern_value: string;
  target_kind: TargetKind;
  target_value: string;
  correction_count: number;
  when: Rule['when'];
  then: RuleThen;
}

export interface CorrectionResult {
  correction_count: number;
  offer: RuleOffer | null;
}

export interface OverrideInput {
  case_key: string;
  kind: TargetKind;
  value: string;
  source?: RuleAuthority | 'pattern' | 'ai';
}

export interface SuggestionOverride {
  id: string;
  case_key: string;
  kind: TargetKind;
  value: string;
  source: RuleAuthority | 'pattern' | 'ai';
  created_at: string;
}
