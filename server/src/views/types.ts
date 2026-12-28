// GB9 (V2-22, V2-25, V2-29, V2-09, V2-33): Shared read-only projection types over the
// canonical WITH (security_invoker = true) SQL VIEWs (zero duplicate tables).
import type { ActionType, ProposalState } from '../../../web/src/api/contract.js';

export type OutboxTab = 'scheduled' | 'queue' | 'done';

export interface LifeMapItem {
  id: string;
  kind: string;
  record_kind: string | null;
  current_version_id: string;
  content_hash: string;
  seq: number;
  title: string;
  summary: string | null;
  workspaces: string[];
  tags: string[];
  waiting_on: string | null;
  due_at: string | null;
  completed_at: string | null;
  occurred_at: string | null;
  version_created_at: string;
  fields: Record<string, unknown>;
}

export interface MoneyKpi {
  total_count: number;
  total_amount_inr: number;
  needs_note_count: number;
}

export interface SubscriptionsKpi {
  active_count: number;
  upcoming_renewals_count: number;
  monthly_total_inr: number;
}

export interface OpenLoopsKpi {
  open_count: number;
  overdue_count: number;
}

export interface DealsKpi {
  active_count: number;
  total_value_inr: number;
}

export interface LifeMapSection<Kpi> {
  kpi: Kpi;
  items: LifeMapItem[];
  next_cursor: string | null;
}

export interface LifeMapResponse {
  generated_at: string;
  workspace: string | null;
  money: LifeMapSection<MoneyKpi> & {
    needs_note_items: LifeMapItem[];
    needs_note_next_cursor: string | null;
  };
  subscriptions: LifeMapSection<SubscriptionsKpi>;
  open_loops: LifeMapSection<OpenLoopsKpi>;
  deals: LifeMapSection<DealsKpi>;
}

export interface LifeMapHistoryResponse {
  workspace: string | null;
  q: string | null;
  total_count: number;
  items: LifeMapItem[];
  next_cursor: string | null;
}

export interface OutboxLinkedRecord {
  id: string;
  version_id: string;
  content_hash: string;
  seq: number;
  title: string;
  kept_summary: string | null;
  can_edit: boolean;
  sensitivity: string;
}

export interface OutboxLedgerItem {
  id: string;
  action_type: ActionType;
  params: Record<string, unknown>;
  action_hash: string;
  state: ProposalState;
  origin: 'rule' | 'agent' | 'owner';
  on_behalf_of: string | null;
  rationale: string;
  expires_at: string;
  about_record_id: string | null;
  created_at: string;
  decided_at: string | null;
  outcome: 'committed' | 'failed' | null;
  receipt: Record<string, unknown> | null;
  owner_note: string | null;
  tab: OutboxTab;
  failure_reason: string | null;
  linked_record: OutboxLinkedRecord | null;
}

export interface OutboxCounts {
  scheduled: number;
  queue: number;
  done: number;
  total: number;
}

export interface OutboxViewResponse {
  tab: OutboxTab | 'all';
  counts: OutboxCounts;
  items: OutboxLedgerItem[];
  next_cursor: string | null;
}

export interface BulkCleanupMailItem {
  id: string;
  title: string;
  sender: string;
  sender_domain: string;
  sent_at: string | null;
  proposed_action: 'bin' | 'spam' | 'unsubscribe';
  confidence: number;
  has_attachments: boolean;
  trusted_sender: boolean;
  proposal_reason: string;
  can_unsubscribe: boolean;
  auth_dkim: string | null;
}

export interface BulkCleanupSenderGroup {
  sender: string;
  sender_domain: string;
  count: number;
  max_confidence: number;
  min_confidence: number;
  has_attachments: boolean;
  trusted_sender: boolean;
  warning: string | null;
  proposal_reason: string;
  mail_ids: string[];
  items: BulkCleanupMailItem[];
}

export interface BulkCleanupViewResponse {
  generated_at: string;
  total_mails: number;
  max_batch_size: 50;
  groups: BulkCleanupSenderGroup[];
}

export interface SnoozedMailItem {
  id: string;
  current_version_id: string;
  content_hash: string;
  title: string;
  sender: string | null;
  snoozed_until: string;
  snooze_note: string | null;
  workspaces: string[];
  tags: string[];
  sensitivity: string;
  fields: Record<string, unknown>;
}

export interface SnoozedViewResponse {
  generated_at: string;
  total_count: number;
  items: SnoozedMailItem[];
}
