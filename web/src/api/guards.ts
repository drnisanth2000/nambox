// GB7 typed client helpers for History Dedup Guard (V2-17), Mixed-Sender Guard (V2-30),
// and Read-Only [Gmail]/Spam Rescue Watchdog (V2-31).
import { namboxFetch } from './http/transport'

export type DedupChoiceId = 'delete_only' | 'update_and_delete' | 'not_duplicate'
export type DedupLayer = 'l1_exact' | 'l2_tfidf' | 'l3_decision_model' | 'none'
export type DedupMatchKind =
  | 'exact_pdf_sha256'
  | 'thread_anchor_period'
  | 'repeat_reminder'
  | 'tfidf_similarity'
  | 'decision_model_tiebreak'
  | 'none'

export interface DedupChoiceOption {
  id: DedupChoiceId
  label: string
  description: string
}

export interface DedupResult {
  is_duplicate: boolean
  layer: DedupLayer
  match_kind: DedupMatchKind
  confidence: number
  matched_record_id: string | null
  matched_subject: string | null
  matched_occurred_at: string | null
  period_conflict: boolean
  incoming_period: string | null
  matched_period: string | null
  tfidf_score: number | null
  l3_invoked: boolean
  reason: string
  choices: DedupChoiceOption[]
}

export interface DedupDecisionResult {
  choice: DedupChoiceId
  action_proposal_id: string | null
  action_hash: string | null
  update_proposal_id?: string | null
  state: 'pending_approval' | 'kept_separate'
  audit_event_id: string
}

export type MixedSenderSubIntent = 'transactional' | 'promotional' | 'informational'
export type MailDisposition = 'keep' | 'archive' | 'bin' | 'spam'
export type TransactionalAnchorKind =
  | 'account_last4'
  | 'folio_number'
  | 'statement_pdf'
  | 'inr_amount'
  | 'invoice_or_order_id'

export interface TransactionalAnchorHit {
  kind: TransactionalAnchorKind
  label: string
}

export interface MixedSenderGuardResult {
  sender: string
  sender_domain: string
  is_trusted_sender: boolean
  sub_intent: MixedSenderSubIntent
  compound_key: string
  transactional_anchors: TransactionalAnchorHit[]
  confidence: number
  threshold_required: number
  proposed_disposition: MailDisposition
  effective_disposition: MailDisposition
  allowed: boolean
  spam_blocked: boolean
  warning_level: 'none' | 'info' | 'warn' | 'danger'
  warning_title: string | null
  warning_detail: string | null
}

export type AuthVerdict = 'pass' | 'fail' | 'softfail' | 'neutral' | 'none' | 'temperror' | 'permerror'
export type SpoofStatus = 'verified' | 'unverified' | 'spoofed'

export interface EmailAuthSummary {
  spf: AuthVerdict
  dkim: AuthVerdict
  dmarc: AuthVerdict
  authserv_id?: string | null
  authserv_trusted?: boolean
  header_from_domain: string
  dkim_domain: string | null
  spf_domain: string | null
  alignment_mismatch: boolean
}

export interface SpamRescueCandidate {
  id: string
  uid: number
  gmail_id: string | null
  sender: string
  sender_domain: string
  subject: string
  received_at: string
  safe_snippet: string
  remote_images_blocked: number
  auth: EmailAuthSummary
  spoof_status: SpoofStatus
  spoof_reason: string | null
  rescue_recommended: boolean
  rescue_blocked: boolean
  rescue_reason: string
  proposal_id: string | null
  action_hash: string | null
  dismissed: boolean
}

export interface SpamRescueScanResult {
  scanned_at: string
  folder: string
  read_only_examine: true
  remote_images_blocked: number
  total_inspected: number
  rescue_count: number
  spoofed_count: number
  candidates: SpamRescueCandidate[]
}

export interface UnspamProposalResult {
  id: string
  action_type: 'mail.unspam'
  action_hash: string
  state: 'pending' | 'approved'
  rationale: string
  expires_at: string
  created_at: string
  decided_at: string | null
  params: Record<string, unknown>
}

export class SpoofedSenderBlockedError extends Error {
  readonly status = 422
  readonly code = 'spoofed_sender_blocked'

  constructor(message: string) {
    super(message)
    this.name = 'SpoofedSenderBlockedError'
  }
}

export interface GuardsApiClientOptions {
  baseUrl?: string
  fetch?: typeof globalThis.fetch
}

async function requestJson<T>(
  opts: GuardsApiClientOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<T> {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args))
  const res = await namboxFetch(`${baseUrl}/api/v1/guards${path}`, {
    method,
    headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  }, { fetchImpl: fetchFn, readOnly: method === 'GET' })
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = {}
    }
  }
  if (!res.ok) {
    const code = typeof parsed.code === 'string' ? parsed.code : `http_${res.status}`
    const message = typeof parsed.message === 'string' ? parsed.message : `Request failed (${res.status})`
    if (res.status === 422 && code === 'spoofed_sender_blocked') {
      throw new SpoofedSenderBlockedError(message)
    }
    throw new Error(message)
  }
  return parsed as T
}

export function checkDedup(
  incoming: {
    record_id?: string
    subject: string
    body_text?: string
    sender: string
    thread_id?: string | null
    occurred_at?: string
    period_key?: string | null
    anchor_keys?: string[]
    attachment_hashes?: string[]
    phi?: boolean
  },
  opts: GuardsApiClientOptions = {},
): Promise<DedupResult> {
  return requestJson<DedupResult>(opts, 'POST', '/dedup/check', { incoming })
}

export function submitDedupChoice(
  input: {
    incoming_record_id: string
    matched_record_id: string
    choice: DedupChoiceId
  },
  opts: GuardsApiClientOptions = {},
): Promise<DedupDecisionResult> {
  return requestJson<DedupDecisionResult>(opts, 'POST', '/dedup/decide', input)
}

export function checkMixedSender(
  input: {
    sender: string
    subject: string
    body_text?: string
    attachment_names?: string[]
    proposed_disposition: MailDisposition
    confidence: number
    sub_intent?: MixedSenderSubIntent
  },
  opts: GuardsApiClientOptions = {},
): Promise<MixedSenderGuardResult> {
  return requestJson<MixedSenderGuardResult>(opts, 'POST', '/mixed-sender/check', input)
}

export function fetchSpamRescue(opts: GuardsApiClientOptions = {}): Promise<SpamRescueScanResult> {
  return requestJson<SpamRescueScanResult>(opts, 'GET', '/spam-rescue')
}

export function triggerSpamRescueScan(opts: GuardsApiClientOptions = {}): Promise<SpamRescueScanResult> {
  return requestJson<SpamRescueScanResult>(opts, 'POST', '/spam-rescue/scan', {})
}

export function proposeSpamRescue(
  candidate: Pick<SpamRescueCandidate, 'id'>,
  opts: GuardsApiClientOptions = {},
): Promise<UnspamProposalResult> {
  return requestJson<UnspamProposalResult>(opts, 'POST', '/spam-rescue/propose-unspam', {
    candidate_id: candidate.id,
  })
}

export function approveSpamRescue(
  proposalId: string,
  shownActionHash: string,
  opts: GuardsApiClientOptions = {},
): Promise<UnspamProposalResult> {
  return requestJson<UnspamProposalResult>(
    opts,
    'POST',
    `/spam-rescue/${encodeURIComponent(proposalId)}/approve`,
    { shown_action_hash: shownActionHash },
  )
}

export function dismissSpamRescueCandidate(
  candidateId: string,
  opts: GuardsApiClientOptions = {},
): Promise<{ dismissed: boolean; candidate_id: string }> {
  return requestJson<{ dismissed: boolean; candidate_id: string }>(
    opts,
    'POST',
    '/spam-rescue/dismiss',
    { candidate_id: candidateId },
  )
}
