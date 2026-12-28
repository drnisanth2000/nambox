// R23–R26 & Round-3 (R3-06–R3-11) typed web client for Custom Codebook Terms, Live Draft-Only Contextual AI,
// Structured Proposals, Async Batch Runner, Unscored Count, and ML Approval Feedback.
import { namboxFetch } from './http/transport'

export interface CustomCodebookTerm {
  id?: string
  term: string
  token: string
}

export interface ProposedNewTaxonomy {
  tags?: string[]
  nb_labels?: string[]
}

export type QuickReplyIntent = 'thanks' | 'confirm' | 'decline_politely' | 'ask_details'

export type WinningEngine = 'ai' | 'decision' | 'ml' | 'rules'

export interface StructuredAiProposal {
  plan_sentence?: string
  summary?: string
  retention?: 'ignore' | 'one_liner' | 'summary_points' | 'full_mail'
  disposition?: 'keep' | 'archive' | 'bin' | 'spam'
  priority?: 'low' | 'normal' | 'high' | 'urgent'
  workspaces?: string[]
  email_labels?: string[]
  nb_labels?: string[]
  tags?: string[]
  proposed_new_taxonomy?: ProposedNewTaxonomy
  needs_reply?: boolean
  reply_send_mode?: 'save_draft' | 'send' | 'leave_it'
  reply_draft?: string
  winning_engine?: WinningEngine
  decode_mismatch?: boolean
  assistant_note?: string
}

export interface LiveAiReviseResponse extends Partial<StructuredAiProposal> {
  patch: Partial<StructuredAiProposal> & Record<string, unknown>
  note: string
  assistant_note?: string
  decode_mismatch?: boolean
  redacted_prompt: string
  raw_response: string
  provider: string
  model: string
  used_external: boolean
  context_layers_used?: string[]
  rolling_context_layers?: string[]
  record_version_id?: string
  record_content_hash?: string
}

export interface LiveAiResummarizeResponse {
  summary: string
  redacted_prompt: string
  raw_response: string
  provider: string
  model: string
  used_external: boolean
  record_version_id?: string
  record_content_hash?: string
}

export interface LiveAiRedraftResponse {
  reply_text: string
  decode_mismatch?: boolean
  assistant_note?: string
  redacted_prompt: string
  raw_response: string
  provider: string
  model: string
  used_external: boolean
  record_version_id?: string
  record_content_hash?: string
}

export interface RunProposalsNowResponse {
  processed: number
  skipped_phi: number
  failed_ids?: string[]
  accepted?: boolean
  job_id?: string
  queued?: number
  total?: number
  status?: string
  budget_paused?: boolean
  results: Array<{
    record_id: string
    workspace: string
    disposition: 'keep' | 'archive' | 'bin'
    confidence: number
    used_external: boolean
    winning_engine?: WinningEngine
  }>
}

export interface UnscoredCountResponse {
  unscored_inbox: number
  total_inbox?: number
  running?: boolean
  processed?: number
  total?: number
  budget_paused?: boolean
  skipped_phi?: number
  status?: string
}

export function normalizeWinningEngine(raw: unknown): WinningEngine | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.trim().toLowerCase()) {
    case 'ai':
    case 'generative_llm':
      return 'ai'
    case 'decision':
    case 'decision_model':
      return 'decision'
    case 'ml':
    case 'local_ml':
      return 'ml'
    case 'rules':
    case 'plain_code':
      return 'rules'
    default:
      return undefined
  }
}

export function normalizeRetention(raw: unknown): 'ignore' | 'one_liner' | 'summary_points' | 'full_mail' | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.trim().toLowerCase()) {
    case 'ignore':
      return 'ignore'
    case 'expand':
    case 'one_liner':
      return 'one_liner'
    case 'summary':
    case 'summary_points':
      return 'summary_points'
    case 'full':
    case 'full_mail':
      return 'full_mail'
    default:
      return undefined
  }
}

export function normalizePriority(raw: unknown): 'low' | 'normal' | 'high' | 'urgent' | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.trim().toLowerCase()) {
    case 'low':
      return 'low'
    case 'medium':
    case 'normal':
      return 'normal'
    case 'high':
      return 'high'
    case 'urgent':
      return 'urgent'
    default:
      return undefined
  }
}

export function normalizeDisposition(raw: unknown): {
  disposition?: 'keep' | 'archive' | 'bin' | 'spam'
  unsubscribeRecommended?: boolean
} {
  if (typeof raw !== 'string') return {}
  switch (raw.trim().toLowerCase()) {
    case 'keep':
      return { disposition: 'keep' }
    case 'archive':
      return { disposition: 'archive' }
    case 'bin':
    case 'trash':
      return { disposition: 'bin' }
    case 'spam':
      return { disposition: 'spam' }
    case 'unsubscribe':
      return { disposition: 'bin', unsubscribeRecommended: true }
    default:
      return {}
  }
}

export class AiApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'AiApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

async function requestAiJson<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  opts?: { silent401?: boolean },
): Promise<T> {
  const res = await namboxFetch(
    path,
    {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    },
    { readOnly: method === 'GET' },
  )
  if (!opts?.silent401) {
    notifyUnauthorizedIf401(res.status)
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof data.code === 'string'
      ? data.code
      : typeof data.error === 'string'
        ? data.error
        : `http_${res.status}`
    const message = typeof data.message === 'string'
      ? data.message
      : `AI request failed (${res.status})`
    throw new AiApiError(res.status, code, message, data)
  }
  if (res.status === 202 && typeof data === 'object' && data !== null && !('accepted' in data)) {
    return { accepted: true, processed: 0, skipped_phi: 0, results: [], ...data } as T
  }
  return data as T
}

export async function fetchCustomCodebookTerms(opts?: { silent401?: boolean }): Promise<CustomCodebookTerm[]> {
  const data = await requestAiJson<{ terms?: CustomCodebookTerm[] }>(
    'GET',
    '/api/v1/codebook/custom-terms',
    undefined,
    opts,
  )
  return data.terms ?? []
}

export async function addCustomCodebookTerm(entry: CustomCodebookTerm): Promise<CustomCodebookTerm[]> {
  const data = await requestAiJson<{ terms?: CustomCodebookTerm[] }>(
    'POST',
    '/api/v1/codebook/custom-terms',
    entry,
  )
  return data.terms ?? []
}

export async function deleteCustomCodebookTerm(tokenOrId: string): Promise<CustomCodebookTerm[]> {
  const data = await requestAiJson<{ terms?: CustomCodebookTerm[] }>(
    'DELETE',
    `/api/v1/codebook/custom-terms/${encodeURIComponent(tokenOrId)}`,
  )
  return data.terms ?? []
}

export async function reviseDraftWithAi(input: {
  record_id: string
  instruction: string
  current_draft?: Record<string, unknown>
  edited_prompt?: string
  force?: boolean
  include_rolling_context?: boolean
}): Promise<LiveAiReviseResponse> {
  return requestAiJson<LiveAiReviseResponse>('POST', '/api/v1/ai/revise', input)
}

export const reviseDraftWithLiveAi = reviseDraftWithAi

export async function resummarizeWithLiveAi(input: {
  record_id: string
  retention?: string
}): Promise<LiveAiResummarizeResponse> {
  return requestAiJson<LiveAiResummarizeResponse>('POST', '/api/v1/ai/resummarize', input)
}

export async function redraftReplyWithAi(input: {
  record_id: string
  current_reply?: string
  tone?: string
  intent?: QuickReplyIntent
  instruction?: string
}): Promise<LiveAiRedraftResponse> {
  return requestAiJson<LiveAiRedraftResponse>('POST', '/api/v1/ai/redraft', input)
}

export const redraftWithLiveAi = redraftReplyWithAi

export async function runProposalsNow(input: {
  record_ids?: string[]
  limit?: number
  force?: boolean
  edited_prompt?: string
  async?: boolean
} = {}): Promise<RunProposalsNowResponse> {
  return requestAiJson<RunProposalsNowResponse>('POST', '/api/v1/proposals/run-now', input)
}

export async function getUnscoredCount(opts?: { silent401?: boolean }): Promise<UnscoredCountResponse> {
  return requestAiJson<UnscoredCountResponse>('GET', '/api/v1/proposals/unscored-count', undefined, opts)
}

export async function trainMlApproved(input: {
  record_id: string
  workspace?: string
  workspaces?: string[]
  disposition?: string
  tags?: string[]
}): Promise<void> {
  await requestAiJson<unknown>('POST', '/api/v1/ml/train-approved', input, { silent401: true })
}
