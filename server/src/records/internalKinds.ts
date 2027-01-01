// Centralized list of internal system/config record kinds stored in canonical `records`
// tables (V2-25, C5). Excluded from owner-facing record reads, slim queries, and LifeMap views.

export const INTERNAL_RECORD_KINDS_LIST = [
  'taxonomy_config',
  'topic_context_card',
  'person_context_card',
  'decode_mismatch',
  'ai_budget_state',
  'mail_sync',
  'study_entry',
  'workspace_context_card',
  'department_context_card',
  'ml_model_weights',
  'parser_template',
  'mcp_client',
  'vault_item',
] as const;

export type InternalRecordKind = (typeof INTERNAL_RECORD_KINDS_LIST)[number];

/** Mutable array copy for parameterized Postgres `ANY/ALL($1::text[])` predicates. */
export const INTERNAL_RECORD_KINDS_PG: string[] = [...INTERNAL_RECORD_KINDS_LIST];

export const INTERNAL_RECORD_KINDS: ReadonlySet<string> = new Set<string>(INTERNAL_RECORD_KINDS_LIST);

export function isInternalRecordKind(kind: string): boolean {
  return INTERNAL_RECORD_KINDS.has(kind);
}
