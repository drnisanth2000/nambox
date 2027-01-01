// W2-D7 + V2-37: Typed web client helpers for Google Drive Inbox-Drop (24/7)
// (`/api/v1/inbox-drop/*`) and Privacy-First Hybrid Semantic Search (`/api/v1/search/semantic`).
import type { ActionProposal } from './contract'
import { namboxFetch } from './http/transport'

export interface InboxDropSyncSummary {
  folder_id: string
  folder_path: string
  scanned: number
  imported: number
  skipped_existing: number
  skipped_oversized: number
  failed: number
  synced_at: string
}

export interface InboxDropStatus {
  connected: boolean
  folder_path: string
  folder_id: string | null
  last_sync_at: string | null
  last_sync_result: InboxDropSyncSummary | null
  synced_count: number
  pdf_text_extraction_enabled: boolean
  allow_gdrive_readonly?: boolean
  has_readonly_scope?: boolean
  scope?: string
}

export interface InboxDropSettingsResponse {
  allow_gdrive_readonly: boolean
  has_readonly_scope: boolean
  scope: string
  reconnect_required: boolean
}

export interface DriveAuthUrlResponse {
  auth_url: string
  state: string
  scope: string
  code_challenge_method: string
}

export interface InboxDropSyncResponse extends InboxDropSyncSummary {
  records: Array<{
    record_id: string
    title: string
    drop_filename: string
    gdrive_file_id: string
    created_at: string
  }>
}

export type DropDocExportFormat = 'markdown' | 'docx' | 'google_doc'

export interface ProposeDropDocResponse {
  proposal: ActionProposal
  preview_markdown: string
}

export interface SemanticSearchHit {
  record_id: string
  kind: string
  title: string
  workspaces: string[]
  tags: string[]
  occurred_at: string | null
  score: number
  lexical_score: number
  semantic_score: number
  match_reasons: string[]
  snippet: string
}

export interface SemanticSearchResponse {
  query: string
  workspace: string | null
  backend: string
  total_candidates: number
  results: SemanticSearchHit[]
}

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const data = await res.json().catch(() => ({}))
  if (data && typeof (data as { message?: unknown }).message === 'string') {
    return (data as { message: string }).message
  }
  return `${fallback} (${res.status})`
}

export async function getInboxDropStatus(): Promise<InboxDropStatus> {
  const res = await namboxFetch('/api/v1/inbox-drop/status', { method: 'GET' }, { readOnly: true })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not load Inbox-Drop status'))
  }
  return (await res.json()) as InboxDropStatus
}

export async function updateInboxDropSettings(input: {
  allow_gdrive_readonly: boolean
}): Promise<InboxDropSettingsResponse> {
  const res = await namboxFetch('/api/v1/inbox-drop/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allow_gdrive_readonly: input.allow_gdrive_readonly }),
  })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not save Inbox-Drop settings'))
  }
  return (await res.json()) as InboxDropSettingsResponse
}

export async function requestDriveAuthUrl(opts: {
  include_readonly?: boolean
} = {}): Promise<DriveAuthUrlResponse> {
  const res = await namboxFetch('/api/v1/filing/drive/auth-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      opts.include_readonly !== undefined ? { include_readonly: opts.include_readonly } : {},
    ),
  })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not start Google Drive reconnect'))
  }
  return (await res.json()) as DriveAuthUrlResponse
}

export async function syncInboxDropNow(pageSize?: number): Promise<InboxDropSyncResponse> {
  const res = await namboxFetch('/api/v1/inbox-drop/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(pageSize !== undefined ? { page_size: pageSize } : {}),
  })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Inbox-Drop sync failed'))
  }
  return (await res.json()) as InboxDropSyncResponse
}

export async function proposeInboxDropDoc(
  recordId: string,
  opts: { format?: DropDocExportFormat; folder?: string; title?: string } = {},
): Promise<ProposeDropDocResponse> {
  const res = await namboxFetch(`/api/v1/inbox-drop/${encodeURIComponent(recordId)}/propose-doc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not create document export proposal'))
  }
  return (await res.json()) as ProposeDropDocResponse
}

export async function executeApprovedInboxDropDoc(proposalId: string): Promise<{
  proposal_id: string
  outcome: 'committed'
  receipt: {
    provider: 'gdrive'
    gdrive_file_id: string
    folder_path: string
    file_name: string
    format: DropDocExportFormat
    sha256: string
    size_bytes: number
    web_view_link?: string
    at: string
  }
}> {
  const res = await namboxFetch(`/api/v1/inbox-drop/exports/${encodeURIComponent(proposalId)}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  notifyUnauthorizedIf401(res.status)
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Could not execute approved document export'))
  }
  return (await res.json()) as {
    proposal_id: string
    outcome: 'committed'
    receipt: {
      provider: 'gdrive'
      gdrive_file_id: string
      folder_path: string
      file_name: string
      format: DropDocExportFormat
      sha256: string
      size_bytes: number
      web_view_link?: string
      at: string
    }
  }
}

export async function runSemanticSearch(input: {
  query: string
  workspace?: string
  limit?: number
  silent401?: boolean
}): Promise<SemanticSearchResponse> {
  const res = await namboxFetch('/api/v1/search/semantic', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: input.query,
      ...(input.workspace ? { workspace: input.workspace } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }),
  })
  if (!input.silent401) {
    notifyUnauthorizedIf401(res.status)
  }
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, 'Semantic search failed'))
  }
  return (await res.json()) as SemanticSearchResponse
}
