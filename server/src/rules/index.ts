export { RulesService, type RulesServiceOptions } from './RulesService.js';
export {
  caseKeysForMail, evaluateSuggestions, extractAddresses, normalizeAddress,
  ruleMatchesMail, workspacePatternSuggestions, type EvaluateInput,
} from './matcher.js';
export type {
  CorrectionInput, CorrectionResult, EvaluatedSuggestion, EvaluationResult,
  ExternalSuggestion, MailAction, MailInput, OverrideInput, PatternKind,
  RuleAuthority, RuleOffer, RuleThen, StoredRule, SuggestionOverride,
  SuggestionSource, SuppressedSuggestion, TargetKind,
} from './types.js';
