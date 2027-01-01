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
export interface RecordView { id: string; kind: string; current: Version; sensitivity?: string; has_encrypted_fields?: boolean }
export type ProposalState = 'pending' | 'approved' | 'refused' | 'superseded' | 'expired';
export type ProposalOrigin = 'rule' | 'agent' | 'owner_edit' | 'revert';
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
// PROVISIONAL: the four earlier action types stay until the stand-in's old fixtures move to mail.* (A7).
export type LegacyActionType = 'browser.open' | 'email.send' | 'archive.copy' | 'trash.move';
/** The nine Gmail actions of the first release (design §6), plus the batch, PDF and hand-off actions. */
export type MailActionType = 'mail.reply' | 'mail.new' | 'mail.forward' | 'mail.archive'
  | 'mail.label_add' | 'mail.label_remove' | 'mail.mark_read' | 'mail.mark_unread'
  | 'mail.save_draft' | 'mail.trash' | 'mail.delete_forever' | 'mail.unspam' | 'mail.unsubscribe';
export type FirstReleaseActionType = MailActionType | 'mail.trash_batch' | 'mail.untrash_batch'
  | 'pdf.file' | 'file.cleanup' | 'agent.handoff' | 'zoho.file_deal' | 'doc.export_gdrive' | 'context.update_diff'
  | 'creator.approve_production' | 'creator.publish_episode';
export type McpActionType = 'mcp.capture' | 'mcp.task' | 'mcp.reply_draft';
export type ActionType = LegacyActionType | FirstReleaseActionType | McpActionType;

export type FilingTarget = 'gdrive' | 'mac' | 'both';
// PROVISIONAL: parameter shapes of the first-release actions (A7); the server tickets may refine them.
export interface StagedAttachmentRef {
  id: string;
  filename: string;
  sha256: string;
  size_bytes: number;
  mime: string;
}
interface MailRef { mail_id: string }
interface Outgoing {
  from_address: string;
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  attachments?: StagedAttachmentRef[];
}
interface OutgoingMeta {
  retention?: 'keep_short_summary' | 'keep_full_body' | 'dont_retain' | 'save_gmail_draft';
  workspace?: string;
  waiting_for_reply_days?: number;
  due_at?: string;
}
/** Runs only after the named action's receipt confirms it (design §7: delete waits for the filing). */
interface AfterAction { after_action_id?: string }
export interface ActionParamsByType {
  'mail.reply': MailRef & Outgoing & OutgoingMeta;
  'mail.new': Outgoing & OutgoingMeta;
  'mail.forward': MailRef & Omit<Outgoing, 'subject'>;
  'mail.archive': MailRef;
  'mail.label_add': MailRef & { label: string };
  'mail.label_remove': MailRef & { label: string };
  'mail.mark_read': MailRef;
  'mail.mark_unread': MailRef;
  'mail.save_draft': { mail_id: string | null } & Outgoing;
  'mail.trash': MailRef & AfterAction & { erase_content?: boolean };
  /** One mail, always: delete forever is never batched (design §6). */
  'mail.delete_forever': MailRef & AfterAction;
  /** V2-31 Spam Rescue: moves a verified mail out of [Gmail]/Spam into INBOX after owner approval. */
  'mail.unspam': {
    gmail_id: string;
    mail_id?: string;
    sender?: string;
    sender_domain?: string;
    subject_preview?: string;
    target_folder?: 'INBOX' | '[Gmail]/All Mail';
    uid?: number;
    auth_spf?: string;
    auth_dkim?: string;
    auth_dmarc?: string;
  };
  /** R3-13 DKIM-verified 3-tier unsubscribe (RFC 8058 One-Click POST, sanitized mailto:, or local composite mute + 30d bin). */
  'mail.unsubscribe': MailRef & {
    target_domain: string;
    from_address?: string;
    create_mute_rule?: boolean;
  };
  /** The hash covers exactly these mails, sorted; mail that arrives later is never swept in (226). */
  'mail.trash_batch': { mail_ids: string[] };
  /** Undo is its own outside action with its own approval (round 97). */
  'mail.untrash_batch': { mail_ids: string[]; undoes_action_id: string };
  /** A password PDF binds folder, naming rule and attachment hash; its file name is set after unlock (§7). */
  'pdf.file': MailRef & { attachment_name: string; attachment_hash: string; folder: string;
    naming: 'iso_date_content'; file_name: string | null; password_protected: boolean;
    target?: FilingTarget; fy_folder?: string; workspace?: string; category?: string; permanent?: boolean };
  /** Names every file; only files NamBox filed, each by its filing action (218). */
  'file.cleanup': { folder: string; files: { path: string; filed_by_action_id: string; sha256?: string }[]; device_id?: string };
  'agent.handoff': { filed_action_id: string; document: 'bank_statement' | 'invoice'; device_id?: string };
  /** V2-27 Zoho 4-stage reseller deal filing (approval-gated §11 write). */
  'zoho.file_deal': {
    deal_record_id: string;
    deal_title?: string;
    customer_name: string;
    sale_amount_paise: number;
    vendor_cost_paise: number;
    gst_fees_paise: number;
    net_margin_paise: number;
    currency: 'INR';
    invoice_number?: string;
    po_number?: string;
    phone_context_note?: string;
  };
  /** W2-D7 Google Drive Inbox-Drop OCR -> Doc export (approval-gated §11 write). */
  'doc.export_gdrive': {
    source_record_id: string;
    title: string;
    format: 'markdown' | 'docx' | 'google_doc';
    folder: string;
    file_name: string;
    markdown_body: string;
    gdrive_source_file_id?: string;
    suggested_category?: string;
  };
  /** V2-35 Restricted MCP proposal-only capture (creates a canonical note on owner approval). */
  'mcp.capture': {
    title: string;
    text: string;
    workspace: string;
    tags?: string[];
    mcp_client_id: string;
    mcp_client_name?: string;
  };
  /** V2-35 Restricted MCP proposal-only task (creates a canonical task note on owner approval). */
  'mcp.task': {
    title: string;
    notes?: string;
    workspace: string;
    due_at?: string | null;
    waiting_on?: string | null;
    mcp_client_id: string;
    mcp_client_name?: string;
  };
  /** V2-35 Restricted MCP proposal-only reply draft (saves draft on owner approval, never sends). */
  'mcp.reply_draft': {
    mail_id: string;
    subject: string;
    body: string;
    workspace: string;
    mcp_client_id: string;
    mcp_client_name?: string;
  };
  /** V2-38 Proposal-gated "Update Context?" diff for Workspace or Department overlays (approval-gated §11 write). */
  'context.update_diff': {
    target_kind: 'workspace' | 'department';
    workspace_key: string;
    department_key?: string;
    base_record_id?: string | null;
    base_version_id?: string | null;
    title: string;
    before_text: string;
    after_text: string;
    added_lines: string[];
    removed_lines: string[];
    rationale: string;
    source_record_ids?: string[];
  };
  /** Creator Pack Block 1: 2-minute phone approval gate before spending HeyGen credits (Decisions 34, 45–47, 138, India ASCI SGI). */
  'creator.approve_production': {
    episode_id: string;
    episode_code: string;
    title: string;
    pillar: 'wellness_healthcare' | 'ai_in_healthcare' | 'finance_for_doctors' | 'health_and_spirituality';
    visual_theme: 'vox_paper' | 'magnates_dark';
    folder_path: string;
    scene_count: number;
    total_duration_seconds: number;
    avatar_screen_ratio: number;
    estimated_heygen_credits: number;
    max_credits_per_episode: number;
    citation_check_passed: boolean;
    verified_citations: number;
    is_brand_deal: boolean;
    disclosure_attached: boolean;
    contains_synthetic_media: boolean;
    sgi_disclosure_attached: boolean;
    affiliate_count: number;
    course_or_book_module?: string;
    storyboard_sha256: string;
    docx_sha256: string;
    target_platforms: string[];
  };
  /** Creator Pack Block 2 -> Block 3: Approval Gate #2 before multi-platform publish & Astro syndication. */
  'creator.publish_episode': {
    episode_id: string;
    episode_code: string;
    title: string;
    folder_path: string;
    archive_path: string;
    youtube_mp4_sha256: string;
    social_posts_sha256: string;
    astro_mdx_sha256: string;
    shorts_count: number;
    carousel_slides_count: number;
    thumbnail_variants_count: number;
    contains_synthetic_media: boolean;
    sgi_disclosure_attached: boolean;
    is_brand_deal: boolean;
    disclosure_attached: boolean;
    target_platforms: string[];
  };
}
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

// PROVISIONAL: the shapes below are A7's first cut for the first-release screens; their
// owning tickets (C5, C6, C7, C8, D2, B6, A4) settle them on the server.

/** A rule the owner set, or a learned rule the owner approved (design §4). */
export interface Rule { id: string; name: string; source: 'owner' | 'learned'; enabled: boolean;
  when: {
    sender?: string;
    recipient?: string;
    subject_has?: string;
    subject_pattern?: string;
    list_id?: string;
    mail_category?: string;
    has_attachment?: boolean;
  };
  then: { add_tags: string[]; action?: Exclude<MailChoice['action'], null> };
  created_at: string }
export type RuleInput = Pick<Rule, 'name' | 'when' | 'then'>;
export type RulePatch = Partial<Pick<Rule, 'name' | 'when' | 'then' | 'enabled'>>;

/** What a suggestion proposes for one mail. */
export interface MailChoice { tags: string[]; action: 'keep' | 'archive' | 'reply' | 'trash' | null }
/** One of the two side-by-side proposals. `source` stays hidden until the owner has decided. */
export interface StudyProposal { position: 'left' | 'right'; label: 'Suggestion 1' | 'Suggestion 2';
  choice: MailChoice; source: 'rules' | 'ai' | null }
export type StudyOutcome = 'both_agreed' | 'only_rules' | 'only_ai' | 'neither';
/** The side-by-side card (228, 229). On a blind mail `proposals` is null until decided. */
export interface StudyCard { mail_id: string; in_study: boolean; blind: boolean; decided: boolean;
  proposals: [StudyProposal, StudyProposal] | null; outcome: StudyOutcome | null }

/** A code in the AI's answer that matches nothing in that request's codebook (design §5, step 7). */
export interface DecodeMismatch { id: string; mail_id: string; sent: string; answer: string;
  unmatched_code: string; candidates: string[]; state: 'open' | 'mapped' | 'made_up' | 'retried' }
export type DecodeResolution = { map_to: string } | { made_up: true } | { retry_model: string };

export type BudgetName = 'ordinary' | 'study';
export interface Budget { limit_usd: number; spent_usd: number; warn_at: number; paused: boolean }
/** Asked when a budget reaches its limit; only that budget pauses (222, 223). */
export interface BudgetQuestion { budget: BudgetName; asked_at: string }
export interface Budgets { ordinary: Budget; study: Budget; questions: BudgetQuestion[] }
export type BudgetAnswer = { spend_more_usd: number } | { pause_until_next_month: true };

/** First-run setup (design §4, owner's choice C). */
export interface SetupState { done: boolean; workspaces: { name: string; addresses: string[] }[];
  pdf_folders: { path: string; keep_years: 1 | 2 }[] }
export type SetupInput = Omit<SetupState, 'done'>;

export interface Device { id: string; name: string; paired_at: string; last_seen_at: string | null;
  revoked_at: string | null; device_kind?: 'passkey' | 'helper' }

/** One-time pairing code generated by the owner to pair a Mac helper (D2). */
export interface PairingCodeResult {
  id: string;
  code: string;
  device_name: string;
  expires_at: string;
}

/** The owner's tag click: the tag commits at once, the Gmail label waits for approval (design §2). */
export interface TagClickResult { version: Version; label_actions: ActionProposal[] }

/** Summary returned by an on-demand inbound Gmail sync (Inbox Refresh button). */
export interface MailSyncResult {
  ok?: boolean;
  configured?: boolean;
  message?: string;
  imported: number;
  already_had: number;
  held: number;
  failed: number;
  changed: number;
  conflicts?: number;
  triage_failed?: number;
}

export const API_METHODS = [
  'getAccount', 'getRegistry', 'queryRecords', 'getRecord', 'getVersions', 'getVersion',
  'listProposals', 'createProposal', 'approveProposal', 'refuseProposal', 'editRecord',
  'listActionProposals', 'createActionProposal', 'approveAction', 'refuseAction',
  'getAudit', 'getKillSwitch', 'setKillSwitch',
  'listRules', 'createRule', 'editRule', 'removeRule',
  'getStudyCard', 'decideStudyMail',
  'listDecodeMismatches', 'resolveDecodeMismatch',
  'getBudgets', 'changeBudgetLimit', 'answerBudgetQuestion',
  'getSetup', 'submitSetup', 'finishSetup',
  'listDevices', 'createPairingCode', 'revokeDevice',
  'tagMail', 'syncMail',
] as const;

/** The methods that change something. A client refreshes what it shows after any of them succeeds. */
export const WRITE_METHODS = [
  'createProposal', 'approveProposal', 'refuseProposal', 'editRecord',
  'createActionProposal', 'approveAction', 'refuseAction', 'setKillSwitch',
  'createRule', 'editRule', 'removeRule', 'decideStudyMail', 'resolveDecodeMismatch',
  'changeBudgetLimit', 'answerBudgetQuestion', 'submitSetup', 'finishSetup',
  'createPairingCode', 'revokeDevice', 'tagMail', 'syncMail',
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
  /** First-release actions take their typed parameters; earlier action types keep the open shape. */
  createActionProposal<T extends FirstReleaseActionType>(actionType: T, params: ActionParamsByType[T], rationale: string,
    aboutRecordId: string | null, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  createActionProposal(actionType: LegacyActionType, params: Record<string, unknown>, rationale: string,
    aboutRecordId: string | null, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  approveAction(id: string, shownActionHash: string, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  refuseAction(id: string, reason: RefusalReason, note: string, idempotencyKey: string): Promise<ActionProposal>; // PROVISIONAL: action methods
  /** Newest first. */
  getAudit(): Promise<AuditEvent[]>;
  getKillSwitch(): Promise<KillSwitchState>; // PROVISIONAL: kill-switch methods
  setKillSwitch(on: boolean, idempotencyKey: string): Promise<KillSwitchState>; // PROVISIONAL: kill-switch methods

  // PROVISIONAL: first-release methods (A7). Owning tickets: rules C6, study C7, decode C5,
  // budgets C8, setup A4, devices D2, tag click B6.
  listRules(): Promise<Rule[]>;
  createRule(input: RuleInput, idempotencyKey: string): Promise<Rule>;
  editRule(id: string, patch: RulePatch, idempotencyKey: string): Promise<Rule>;
  removeRule(id: string, idempotencyKey: string): Promise<void>;
  getStudyCard(mailId: string): Promise<StudyCard>;
  decideStudyMail(mailId: string, choice: MailChoice, idempotencyKey: string): Promise<StudyCard>;
  listDecodeMismatches(): Promise<DecodeMismatch[]>;
  resolveDecodeMismatch(id: string, resolution: DecodeResolution, idempotencyKey: string): Promise<DecodeMismatch>;
  getBudgets(): Promise<Budgets>;
  changeBudgetLimit(budget: BudgetName, limitUsd: number, idempotencyKey: string): Promise<Budgets>;
  answerBudgetQuestion(budget: BudgetName, answer: BudgetAnswer, idempotencyKey: string): Promise<Budgets>;
  getSetup(): Promise<SetupState>;
  submitSetup(input: SetupInput, idempotencyKey: string): Promise<SetupState>;
  /** Refused until at least one workspace exists. */
  finishSetup(idempotencyKey: string): Promise<SetupState>;
  listDevices(): Promise<Device[]>;
  createPairingCode(deviceName?: string): Promise<PairingCodeResult>;
  revokeDevice(id: string, idempotencyKey: string): Promise<Device>;
  /** Commits the tag change as an owner edit; each label change becomes an action proposal, approved by the
   *  same click when the kill switch is off, left pending ("waiting: kill switch") when it is on. */
  tagMail(recordId: string, baseVersionId: string, baseContentHash: string, tags: string[],
    idempotencyKey: string): Promise<TagClickResult>;
  /** Pulls the latest unread/new mail and Gmail-side changes on demand (Inbox Refresh button). */
  syncMail(): Promise<MailSyncResult>;
}

// Compile-time check, both ways: API_METHODS and the interface must name the same methods.
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type ApiMethodsMatchInterface = Assert<Equal<(typeof API_METHODS)[number], keyof NamBoxApi>>;

// GB2 (V2-24, V2-25, V2-34): slim read DTOs, lazy body, knowledge graph edges, and bootstrap contract.
export type RecordRelationType =
  | 'references' | 'replies_to' | 'depends_on' | 'blocks'
  | 'supersedes' | 'related_to' | 'part_of' | 'derived_from';

export interface SlimRecordItem {
  id: string;
  kind: string;
  current_version_id: string;
  seq: number;
  trashed: boolean;
  fields: Fields;
  content_hash: string;
  created_at: string;
  version_created_at: string;
  source: string;
  erased_at: string | null;
  occurred_at: string | null;
  source_date: string | null;
  record_kind: string | null;
  source_channel: string | null;
  retention_mode: string;
  media_types: string[];
  workspaces: string[];
  department: string | null;
  people: string[];
  tags: string[];
  waiting_on: string | null;
  due_at: string | null;
  completed_at: string | null;
  sensitivity: string;
  snippet?: string;
}

export interface SlimQuery {
  kinds?: string[];
  workspace?: string;
  tag?: string;
  department?: string;
  email_label?: string;
  nb_label?: string;
  include_trashed?: boolean;
  inbox_only?: boolean;
  q?: string;
  limit?: number;
  cursor?: string | null;
}

export interface SlimQueryPage {
  items: SlimRecordItem[];
  next_cursor: string | null;
  total_count?: number;
}

export interface RecordBodyResponse {
  record_id: string;
  version_id: string;
  body: string;
  content_hash: string;
  erased_at: string | null;
}

export interface RecordRelation {
  id: string;
  from_record_id: string;
  to_record_id: string;
  relation_type: RecordRelationType;
  created_at: string;
  audit_event_id: string;
}

export interface BootstrapResponse {
  auth_status: unknown | null;
  setup: SetupState | null;
  counts: {
    inbox: number;
    pending_proposals: number;
    pending_actions: number;
  };
  initial_records: SlimQueryPage;
}

export interface V2ExtendedApi {
  queryRecordsSlim(q?: SlimQuery): Promise<SlimQueryPage>;
  getRecordBody(id: string): Promise<RecordBodyResponse>;
  getRecordAsOf(id: string, asOfIso: string): Promise<Version & { erased_at: string | null }>;
  listRecordRelations(id: string): Promise<RecordRelation[]>;
  createRecordRelation(fromRecordId: string, toRecordId: string, relationType: RecordRelationType): Promise<RecordRelation>;
  getBootstrap(): Promise<BootstrapResponse>;
  cancelAction?(id: string, note: string, idempotencyKey: string): Promise<ActionProposal>;
}

export type LiveEventType =
  | 'records.changed'
  | 'proposals.changed'
  | 'proposals.progress'
  | 'actions.changed'
  | 'record.erased'
  | 'taxonomy.updated';

export interface LiveEvent {
  type: LiveEventType;
  record_id?: string;
  job_id?: string;
  done?: number;
  processed?: number;
  total?: number;
  status?: string;
  budget_paused?: boolean;
  skipped_phi?: number;
  at: string;
}
