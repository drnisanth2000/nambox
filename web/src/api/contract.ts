// The client contract: the decisions, as types only.
// PROVISIONAL: getAccount is a provisional read; the login design settles where the name comes from.
// PROVISIONAL: the action and kill-switch methods, and the refusal reason codes (#14).

export type Sensitivity = 'normal' | 'sensitive' | 'phi';
export type FacetType = 'text' | 'long_text' | 'number' | 'money' | 'date' | 'datetime' | 'bool'
  | 'select' | 'multi_select' | 'person' | 'relation' | 'url' | 'email' | 'phone' | 'file' | 'duration';
export interface FacetOption { key: string; label: string; position: number }
export interface FacetDef { key: string; label: string; type: FacetType; cardinality: 'one' | 'many';
  required: boolean; options?: FacetOption[]; ref_kinds?: string[]; sensitivity: Sensitivity;
  applies_to: string[]; origin: 'core' | 'pack' | 'custom'; retired_at: string | null }
export interface KindDef { key: string; label: string }
export interface Registry { kinds: KindDef[]; facets: FacetDef[]; packs: string[] }
export type Fields = Record<string, unknown>;
export interface Version { id: string; record_id: string; seq: number; parent_version_id: string | null;
  fields: Fields; body: string; trashed: boolean; content_hash: string; created_at: string;
  created_by: string; source: 'create' | 'approval' | 'owner_edit' }
export interface RecordView { id: string; kind: string; current: Version }
export type ProposalState = 'pending' | 'approved' | 'refused' | 'superseded' | 'expired';
export type ProposalOrigin = 'rule' | 'agent' | 'import' | 'owner_edit' | 'revert';
// `body` and `trashed` appear in `changes` as pseudo-facets when they change.
export interface FacetChange { facet: string; old: unknown; new: unknown }
export interface ProposalItem { record_id: string; kind: string; base_version_id: string | null;
  base_content_hash: string | null; fields: Fields; body: string; trashed: boolean;
  content_hash: string; changes: FacetChange[] }
export interface Proposal { id: string; state: ProposalState; origin: ProposalOrigin;
  on_behalf_of: string | null; rationale: string; expires_at: string; created_at: string;
  decided_at: string | null; items: ProposalItem[];
  owner_note: string | null } // PROVISIONAL: round 57, note kept on the proposal row
export interface IntentItem { record_id: string | null; kind?: string; base_version_id: string | null;
  set?: Fields; unset?: string[]; body?: { op: 'replace'; text: string }; trashed?: boolean }
export interface ProposalIntent { origin: ProposalOrigin; on_behalf_of?: string; rationale: string;
  items: IntentItem[] }
export type ActionType = 'browser.open' | 'email.send' | 'archive.copy' | 'trash.move';
export interface ActionProposal { id: string; action_type: ActionType; params: Record<string, unknown>;
  action_hash: string; state: ProposalState; origin: 'rule' | 'agent' | 'owner';
  on_behalf_of: string | null; rationale: string; expires_at: string; about_record_id: string | null;
  created_at: string; decided_at: string | null; outcome: 'committed' | 'failed' | null;
  receipt: Record<string, unknown> | null;
  owner_note: string | null } // PROVISIONAL: round 57, note kept on the proposal row
export type RefusalReason = 'not_wanted' | 'wrong' | 'not_now'; // PROVISIONAL: #14
export interface AuditEvent { id: string; at: string; actor: string; action: string;
  proposal_id: string | null; action_proposal_id: string | null; record_ids: string[];
  outcome: 'committed' | 'failed' | 'refused' | 'conflicted' | 'expired'; content_hash: string | null; reason: string | null;
  receipt: Record<string, unknown> | null }
export interface Condition { facet: string; op: 'is' | 'on' | 'before' | 'is_empty'; value?: unknown }
export interface RecordQuery { kinds: [string]; where?: { all: Condition[] };
  sort?: { facet: string; dir: 'asc' | 'desc' }[]; select?: string[]; limit?: number;
  /** Opaque. The `next_cursor` of the previous page; rows after it are returned (keyset, never an offset). */
  cursor?: string | null }
export interface QueryPage { rows: RecordView[]; next_cursor: string | null }
export interface KillSwitchState { on: boolean; changed_at: string | null }
export interface Account { display_name: string; initials: string }

export const API_METHODS = [
  'getAccount', 'getRegistry', 'queryRecords', 'getRecord', 'getVersions', 'getVersion',
  'listProposals', 'createProposal', 'approveProposal', 'refuseProposal', 'editRecord',
  'listActionProposals', 'createActionProposal', 'approveAction', 'refuseAction',
  'getAudit', 'getKillSwitch', 'setKillSwitch',
] as const;

/** The methods that change something. A client refreshes what it shows after any of them succeeds. */
export const WRITE_METHODS = [
  'createProposal', 'approveProposal', 'refuseProposal', 'editRecord',
  'createActionProposal', 'approveAction', 'refuseAction', 'setKillSwitch',
] as const satisfies readonly (typeof API_METHODS)[number][];

/** Which proposals a list returns: those still waiting for the owner, or every state. */
export interface ListOptions { include?: 'waiting' | 'all' }

export interface NamBoxApi {
  getAccount(): Promise<Account>; // PROVISIONAL: login design settles the source of the name
  getRegistry(): Promise<Registry>;
  queryRecords(q: RecordQuery): Promise<QueryPage>;
  getRecord(id: string): Promise<RecordView>;
  /** Oldest first. */
  getVersions(id: string): Promise<Version[]>;
  getVersion(id: string, vid: string): Promise<Version>;
  /** Default `waiting`: pending and expires_at > now. `all`: every state, newest first. */
  listProposals(opts?: ListOptions): Promise<Proposal[]>;
  createProposal(intent: ProposalIntent, idempotencyKey: string): Promise<Proposal>;
  approveProposal(id: string, shownContentHashes: string[], idempotencyKey: string): Promise<Version[]>;
  refuseProposal(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<Proposal>;
  editRecord(id: string, baseVersionId: string, baseContentHash: string,
    intent: Omit<IntentItem, 'record_id' | 'base_version_id'>, idempotencyKey: string): Promise<Version>;
  /** Default `waiting`: pending and expires_at > now. `all`: every state, newest first. */
  listActionProposals(opts?: ListOptions): Promise<ActionProposal[]>; // PROVISIONAL: action methods
  createActionProposal(actionType: ActionType, params: Record<string, unknown>, rationale: string,
    aboutRecordId: string | null, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  approveAction(id: string, shownActionHash: string, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  refuseAction(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  /** Newest first. */
  getAudit(): Promise<AuditEvent[]>;
  getKillSwitch(): Promise<KillSwitchState>; // PROVISIONAL: kill-switch methods
  setKillSwitch(on: boolean, idempotencyKey: string): Promise<KillSwitchState>; // PROVISIONAL: kill-switch methods
}

// Compile-time check, both ways: API_METHODS and the interface must name the same methods.
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ApiMethodsMatchInterface = Assert<Equal<(typeof API_METHODS)[number], keyof NamBoxApi>>;
