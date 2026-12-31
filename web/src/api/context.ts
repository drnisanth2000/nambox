// V2-38: Frontend HTTP client for Department Context Overlays & Proposal-Gated "Update Context?" Diffs.
import type { ActionProposal, RefusalReason } from './contract.js'
import { namboxFetch } from './http/transport.js'

export interface DepartmentContextOverlay {
  id: string
  version_id: string
  workspace_key: string
  department_key: string
  title: string
  summary: string
  pinned_facts: string[]
  word_count: number
  updated_by_owner: boolean
  updated_at: string
}

export interface ContextDiffPreview {
  target_kind: 'workspace' | 'department'
  workspace_key: string
  department_key: string | null
  title: string
  before_text: string
  after_text: string
  added_lines: string[]
  removed_lines: string[]
  rationale: string
  source_record_ids?: string[]
}

export interface ContextDiffProposal {
  proposal: ActionProposal
  diff: ContextDiffPreview
}

export interface ApplyContextDiffResult {
  proposal_id: string
  record_id: string
  version_id: string
  target_kind: 'workspace' | 'department'
  workspace_key: string
  department_key: string | null
  applied_at: string
}

export interface ContextClientOptions {
  fetchImpl?: typeof globalThis.fetch
  silent401?: boolean
}

export const UNAUTHORIZED_EVENT = 'nambox:unauthorized'

export class ContextApiError extends Error {
  readonly status: number
  readonly code: string
  readonly hits?: string[]

  constructor(status: number, code: string, message: string, hits?: string[]) {
    super(message)
    this.name = 'ContextApiError'
    this.status = status
    this.code = code
    if (hits) this.hits = hits
  }
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  opts: ContextClientOptions = {},
): Promise<T> {
  const res = await namboxFetch(url, init, {
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  })
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      const raw = JSON.parse(text)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>
      }
    } catch {
      // Non-JSON response body
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !opts.silent401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
    }
    const code = typeof parsed.code === 'string' ? parsed.code : `http_${res.status}`
    const message = typeof parsed.message === 'string' ? parsed.message : `Request failed (${res.status})`
    const hits = Array.isArray(parsed.hits)
      ? parsed.hits.filter((x): x is string => typeof x === 'string')
      : undefined
    throw new ContextApiError(res.status, code, message, hits)
  }
  return parsed as T
}

export async function listDepartmentOverlays(
  workspace?: string,
  opts?: ContextClientOptions,
): Promise<DepartmentContextOverlay[]> {
  const qs = workspace && workspace.trim() ? `?workspace=${encodeURIComponent(workspace.trim())}` : ''
  const data = await requestJson<{ overlays?: DepartmentContextOverlay[] }>(
    `/api/v1/context/departments${qs}`,
    { method: 'GET' },
    opts,
  )
  return Array.isArray(data.overlays) ? data.overlays : []
}

export async function saveDepartmentOverlay(
  input: {
    workspace_key: string
    department_key: string
    title: string
    summary: string
    pinned_facts: string[]
  },
  opts?: ContextClientOptions,
): Promise<DepartmentContextOverlay> {
  return requestJson<DepartmentContextOverlay>(
    '/api/v1/context/departments',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    opts,
  )
}

export async function deleteDepartmentOverlay(
  workspaceKey: string,
  departmentKey: string,
  opts?: ContextClientOptions,
): Promise<{ ok: boolean; workspace_key: string; department_key: string }> {
  return requestJson<{ ok: boolean; workspace_key: string; department_key: string }>(
    `/api/v1/context/departments/${encodeURIComponent(workspaceKey)}/${encodeURIComponent(departmentKey)}`,
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
    },
    opts,
  )
}

export async function listContextDiffs(
  include: 'waiting' | 'all' = 'waiting',
  opts?: ContextClientOptions,
): Promise<ContextDiffProposal[]> {
  const qs = include === 'all' ? '?include=all' : ''
  const data = await requestJson<{ diffs?: ContextDiffProposal[] }>(
    `/api/v1/context/diffs${qs}`,
    { method: 'GET' },
    opts,
  )
  return Array.isArray(data.diffs) ? data.diffs : []
}

export async function proposeContextDiff(
  input: {
    target_kind: 'workspace' | 'department'
    workspace_key: string
    department_key?: string
    title?: string
    after_text: string
    rationale: string
  },
  opts?: ContextClientOptions,
): Promise<ContextDiffProposal> {
  return requestJson<ContextDiffProposal>(
    '/api/v1/context/diffs/propose',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
    opts,
  )
}

export async function approveContextDiffAction(
  proposalId: string,
  shownActionHash: string,
  idempotencyKey: string,
  opts?: ContextClientOptions,
): Promise<ActionProposal> {
  return requestJson<ActionProposal>(
    `/api/v1/actions/${encodeURIComponent(proposalId)}/approve`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ shown_action_hash: shownActionHash }),
    },
    opts,
  )
}

export async function refuseContextDiffAction(
  proposalId: string,
  reason: RefusalReason,
  note: string,
  idempotencyKey: string,
  opts?: ContextClientOptions,
): Promise<ActionProposal> {
  return requestJson<ActionProposal>(
    `/api/v1/actions/${encodeURIComponent(proposalId)}/refuse`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ reason, note }),
    },
    opts,
  )
}

export async function applyApprovedContextDiff(
  proposalId: string,
  shownActionHash: string,
  opts?: ContextClientOptions,
): Promise<ApplyContextDiffResult> {
  return requestJson<ApplyContextDiffResult>(
    `/api/v1/context/diffs/${encodeURIComponent(proposalId)}/apply`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shown_action_hash: shownActionHash }),
    },
    opts,
  )
}
