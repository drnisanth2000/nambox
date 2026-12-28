// GB8 (V2-18..V2-22, V2-25): Typed web client helpers for Daily Workflows API (/api/v1/workflows/*).
import type { ActionProposal, Proposal } from './contract'
import { namboxFetch } from './http/transport'

export type EmailRetentionChoice =
  | 'keep_short_summary'
  | 'keep_full_body'
  | 'dont_retain'
  | 'save_gmail_draft'

export interface RetentionOptionMeta {
  value: EmailRetentionChoice
  label: string
  hint: string
}

export const RETENTION_OPTIONS: readonly RetentionOptionMeta[] = [
  {
    value: 'keep_short_summary',
    label: 'Keep Short Summary',
    hint: 'Stores a concise one-line summary on the canonical record.',
  },
  {
    value: 'keep_full_body',
    label: 'Keep Full Body',
    hint: 'Retains the full sent message body in NamBox.',
  },
  {
    value: 'dont_retain',
    label: "Don't Retain",
    hint: 'Zero-body sent record in NamBox (no body or summary retained on the record).',
  },
  {
    value: 'save_gmail_draft',
    label: 'Save to Gmail Drafts',
    hint: 'Proposes a Gmail draft instead of sending now.',
  },
] as const

export const UPI_CATEGORIES = [
  'Food & Dining',
  'Groceries',
  'Transport',
  'Utilities',
  'Health',
  'Shopping',
  'Family',
  'Other',
] as const

export type UpiCategory = (typeof UPI_CATEGORIES)[number]

export interface VerifiedSendAsIdentity {
  workspace: string
  address: string
  display_name: string
  verified: true
}

export interface ComposeEmailPayload {
  mode: 'new' | 'reply'
  reply_to_mail_id?: string | null
  workspace: string
  from_address: string
  to: string[]
  cc?: string[]
  subject: string
  body: string
  retention: EmailRetentionChoice
  waiting_for_reply_days?: number | null
}

export interface ComposeEmailResponse {
  action_type: 'mail.new' | 'mail.reply' | 'mail.save_draft'
  retention: EmailRetentionChoice
  retained_body: boolean
  retained_summary: boolean
  waiting_for_reply_days: number | null
  due_at: string | null
  action_proposal?: ActionProposal
}

export interface UpiNotePayload {
  record_id: string
  base_version_id: string
  workspace: 'Personal'
  note: string
  category: UpiCategory
}

export interface UpiNoteResponse {
  record_id: string
  workspace: 'Personal'
  canonical_fields: Record<string, unknown>
  proposal?: Proposal
}

export interface EphemeralReadDigest {
  record_id: string
  bullets: string[]
  created_at: string
  expires_at: string
  ephemeral: true
  retained_in_outbox: false
}

export interface IgnoreAndBinResponse {
  record_id: string
  tombstone_body: ''
  retained_body: false
  retained_summary: false
  retained_digest: false
  ephemeral_digest_flushed: boolean
  action_proposal?: ActionProposal
}

export interface OpenLoopLinkInfo {
  record_id: string
  url: string
  domain: string
  label: string
  verified: true
  waiting_on: 'Waiting for Receipt'
  expected_merchant: string
  expected_amount_inr?: number | null
}

export const DEFAULT_SYNTHETIC_SEND_AS: readonly VerifiedSendAsIdentity[] = [
  {
    workspace: 'Personal',
    address: 'personal@example.test',
    display_name: 'Personal Mailbox',
    verified: true,
  },
  {
    workspace: 'Company',
    address: 'company@example.test',
    display_name: 'Company Operations',
    verified: true,
  },
  {
    workspace: 'Clinic',
    address: 'clinic@example.test',
    display_name: 'Clinic Desk',
    verified: true,
  },
]

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

async function postWorkflowJson<T>(path: string, body: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const res = await namboxFetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  })
  notifyUnauthorizedIf401(res.status)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message = typeof (data as { message?: unknown }).message === 'string'
      ? (data as { message: string }).message
      : `Workflow request failed (${res.status})`
    throw new Error(message)
  }
  return data as T
}

export async function fetchVerifiedSendAs(): Promise<VerifiedSendAsIdentity[]> {
  const res = await namboxFetch('/api/v1/workflows/send-as', { method: 'GET' }, { readOnly: true })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) throw new Error(`Could not load verified send-as addresses (${res.status})`)
  const data = (await res.json()) as { identities?: VerifiedSendAsIdentity[] }
  return data.identities ?? []
}

export async function proposeComposeEmail(
  payload: ComposeEmailPayload,
  idempotencyKey?: string,
): Promise<ComposeEmailResponse> {
  return postWorkflowJson<ComposeEmailResponse>(
    '/api/v1/workflows/compose/propose',
    payload as unknown as Record<string, unknown>,
    idempotencyKey,
  )
}

export async function savePersonalUpiNote(
  payload: UpiNotePayload,
  idempotencyKey?: string,
): Promise<UpiNoteResponse> {
  return postWorkflowJson<UpiNoteResponse>(
    '/api/v1/workflows/upi/note',
    payload as unknown as Record<string, unknown>,
    idempotencyKey,
  )
}

export async function ignoreAndBinDigest(
  recordId: string,
  idempotencyKey?: string,
): Promise<IgnoreAndBinResponse> {
  return postWorkflowJson<IgnoreAndBinResponse>(
    `/api/v1/workflows/digest/${encodeURIComponent(recordId)}/ignore-bin`,
    {},
    idempotencyKey,
  )
}
