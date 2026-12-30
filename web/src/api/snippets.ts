// V2-28a: Typed HTTP client for Multi-Line Snippets (`/api/v1/snippets`).
// Uses shared `namboxFetch` from `./http/transport` (same-origin, manual redirect, CF re-auth).
import { CfReauthError, namboxFetch } from './http/transport'

export type SnippetSensitivity = 'ordinary' | 'sensitive'

export interface SnippetItem {
  id: string
  version_id: string
  title: string
  body: string
  lines: string[]
  workspace: string | null
  order_index: number
  sensitivity: SnippetSensitivity
  media_ref: string | null
  tags: string[]
  created_at: string
  updated_at: string
}

export interface SnippetsListResponse {
  snippets: SnippetItem[]
  total_count: number
  has_more?: boolean
  next_offset?: number | null
}

export interface CreateSnippetInput {
  title: string
  body?: string
  lines?: string[]
  workspace?: string | null
  order_index?: number
  sensitivity?: SnippetSensitivity
  media_ref?: string | null
  tags?: string[]
}

export interface UpdateSnippetInput {
  title?: string
  body?: string
  lines?: string[]
  workspace?: string | null
  order_index?: number
  sensitivity?: SnippetSensitivity
  media_ref?: string | null
  tags?: string[]
}

export interface SnippetRequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  idempotencyKey?: string
}

export class SnippetApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'SnippetApiError'
    this.status = status
    this.code = code
  }
}

function resolveUrl(path: string, baseUrl?: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '')
  return `${base}${path}`
}

async function parseSnippetResponse<T>(res: Response): Promise<T> {
  if (res.ok) {
    return (await res.json()) as T
  }
  if (res.status === 401 && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
  let code = `http_${res.status}`
  let message = `Request failed (${res.status})`
  try {
    const body = (await res.json()) as { code?: unknown; message?: unknown }
    if (typeof body.code === 'string' && body.code.trim()) code = body.code
    if (typeof body.message === 'string' && body.message.trim()) message = body.message
  } catch {
    // non-JSON error body
  }
  throw new SnippetApiError(res.status, code, message)
}

export async function listSnippets(
  params: { workspace?: string; q?: string; limit?: number; offset?: number } = {},
  opts: SnippetRequestOptions = {},
): Promise<SnippetsListResponse> {
  const qs = new URLSearchParams()
  if (params.workspace && params.workspace.trim()) qs.set('workspace', params.workspace.trim())
  if (params.q && params.q.trim()) qs.set('q', params.q.trim())
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) qs.set('limit', String(params.limit))
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset > 0) {
    qs.set('offset', String(params.offset))
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await namboxFetch(
    resolveUrl(`/api/v1/snippets${suffix}`, opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' } },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseSnippetResponse<SnippetsListResponse>(res)
}

/** Fetches the complete snippet collection across pages (`limit=500`, bounded at 20 pages) so >200 snippets are never silently dropped. */
export async function listAllSnippets(
  params: { workspace?: string; q?: string } = {},
  opts: SnippetRequestOptions = {},
): Promise<SnippetsListResponse> {
  const PAGE_SIZE = 500
  const MAX_PAGES = 20
  const all: SnippetItem[] = []
  const seenIds = new Set<string>()
  let offset = 0
  let totalCount = 0
  let hasMore = false

  for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx += 1) {
    const page = await listSnippets({ ...params, limit: PAGE_SIZE, offset }, opts)
    totalCount = page.total_count
    for (const item of page.snippets) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id)
        all.push(item)
      }
    }
    if (!page.has_more || page.snippets.length === 0) {
      hasMore = false
      break
    }
    hasMore = true
    offset = typeof page.next_offset === 'number' && page.next_offset > offset
      ? page.next_offset
      : offset + page.snippets.length
  }

  return {
    snippets: all,
    total_count: Math.max(totalCount, all.length),
    has_more: hasMore,
    next_offset: hasMore ? offset : null,
  }
}

export async function createSnippet(
  input: CreateSnippetInput,
  opts: SnippetRequestOptions = {},
): Promise<SnippetItem> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }
  const res = await namboxFetch(
    resolveUrl('/api/v1/snippets', opts.baseUrl),
    {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  const data = await parseSnippetResponse<{ snippet: SnippetItem }>(res)
  return data.snippet
}

export async function updateSnippet(
  id: string,
  patch: UpdateSnippetInput,
  opts: SnippetRequestOptions = {},
): Promise<SnippetItem> {
  const res = await namboxFetch(
    resolveUrl(`/api/v1/snippets/${encodeURIComponent(id)}`, opts.baseUrl),
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(patch),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  const data = await parseSnippetResponse<{ snippet: SnippetItem }>(res)
  return data.snippet
}

export async function deleteSnippet(
  id: string,
  opts: SnippetRequestOptions = {},
): Promise<{ id: string; trashed: true }> {
  const res = await namboxFetch(
    resolveUrl(`/api/v1/snippets/${encodeURIComponent(id)}`, opts.baseUrl),
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: '{}',
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseSnippetResponse<{ id: string; trashed: true }>(res)
}

export async function reorderSnippets(
  ids: string[],
  opts: SnippetRequestOptions = {},
): Promise<SnippetsListResponse> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/snippets/reorder', opts.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ ids }),
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseSnippetResponse<SnippetsListResponse>(res)
}

export { CfReauthError }
