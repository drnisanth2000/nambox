export type ConflictCode =
  | 'proposal_not_pending'
  | 'base_moved'
  | 'record_moved'
  | 'already_created'
  | 'proposal_expired';

// PROVISIONAL: hash_mismatch (422), 11.8 names no code for its shown-hash guard.
// PROVISIONAL: kill_switch (423), refusal of approveAction while the kill switch is on.
export type ApiErrorCode =
  | ConflictCode
  | 'no_change'
  | 'not_found'
  | 'unknown_facet'
  | 'hash_mismatch'
  | 'unsupported_query'
  | 'kill_switch'
  | 'duplicate_item' // PROVISIONAL: 11.10 one item per record
  | 'empty_proposal' // PROVISIONAL: no items
  | 'origin_not_allowed' // PROVISIONAL: owner_edit origin refused in createProposal
  | 'missing_kind' // PROVISIONAL: create without a kind
  | 'missing_required' // PROVISIONAL: a required facet would be empty (11.6 required)
  | 'mixed_change_shapes' // PROVISIONAL: items differ in change shape (11.10, a proposal is one decision)
  | 'record_trashed' // PROVISIONAL: a trashed record accepts only a pure restore
  | 'invalid_value' // PROVISIONAL: a value its facet type cannot take
  | 'unknown_kind' // PROVISIONAL: a create whose kind is not in the registry
  | 'conflicting_change' // PROVISIONAL: one key both set and unset
  | 'invalid_params' // PROVISIONAL: action parameters that do not fit the action type (A7)
  | 'setup_incomplete' // PROVISIONAL: finishing first-run setup without a workspace (A7)
  | 'already_revoked'; // PROVISIONAL: revoking a device twice (A7)

export interface ApiErrorExtra {
  facet?: string;
  record_id?: string;
  kind?: string;
  current?: { current_version_id: string; current_content_hash: string };
}

export class ApiError extends Error {
  status: 404 | 409 | 422 | 423;
  code: ApiErrorCode;
  facet?: string;
  record_id?: string;
  kind?: string;
  current?: { current_version_id: string; current_content_hash: string };

  constructor(status: 404 | 409 | 422 | 423, code: ApiErrorCode, message: string, extra?: ApiErrorExtra) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (extra?.facet !== undefined) this.facet = extra.facet;
    if (extra?.record_id !== undefined) this.record_id = extra.record_id;
    if (extra?.kind !== undefined) this.kind = extra.kind;
    if (extra?.current !== undefined) this.current = extra.current;
  }
}

/** A lost response: the caller cannot know whether the write happened. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}
