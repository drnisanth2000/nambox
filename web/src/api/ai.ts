// R23–R26 typed web client for Custom Codebook Terms, Live Draft-Only Contextual AI,
// and the On-Demand 3-Engine Proposal Runner.
import { namboxFetch } from './http/transport'

export interface CustomCodebookTerm {
  term: string
  token: string
}

export interface LiveAiReviseResponse {
  patch: Record<string, unknown>
  note: string
  redacted_prompt: string
  raw_response: string
  provider: string
  model: string
  used_external: boolean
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
  results: Array<{
    record_id: string
    workspace: string
    disposition: 'keep' | 'archive' | 'bin'
    confidence: number
    used_external: boolean
  }>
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
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const message =
      typeof (data as { message?: unknown }).message === 'string'
        ? (data as { message: string }).message
        : `AI request failed (${res.status})`
    throw new Error(message)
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

export async function deleteCustomCodebookTerm(token: string): Promise<CustomCodebookTerm[]> {
  const data = await requestAiJson<{ terms?: CustomCodebookTerm[] }>(
    'DELETE',
    `/api/v1/codebook/custom-terms/${encodeURIComponent(token)}`,
  )
  return data.terms ?? []
}

export async function reviseDraftWithLiveAi(input: {
  record_id: string
  instruction: string
  current_draft?: Record<string, unknown>
}): Promise<LiveAiReviseResponse> {
  return requestAiJson<LiveAiReviseResponse>('POST', '/api/v1/ai/revise', input)
}

export async function resummarizeWithLiveAi(input: {
  record_id: string
  retention?: string
}): Promise<LiveAiResummarizeResponse> {
  return requestAiJson<LiveAiResummarizeResponse>('POST', '/api/v1/ai/resummarize', input)
}

export async function redraftWithLiveAi(input: {
  record_id: string
  current_reply?: string
  tone?: string
}): Promise<LiveAiRedraftResponse> {
  return requestAiJson<LiveAiRedraftResponse>('POST', '/api/v1/ai/redraft', input)
}

export async function runProposalsNow(input: {
  record_ids?: string[]
  limit?: number
} = {}): Promise<RunProposalsNowResponse> {
  return requestAiJson<RunProposalsNowResponse>('POST', '/api/v1/proposals/run-now', input)
}
