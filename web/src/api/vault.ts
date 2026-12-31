// V2-28b: Typed HTTP client for Zero-Knowledge Encrypted Vault (`/api/v1/vault/*`).
// Uses shared `namboxFetch` from `./http/transport` (same-origin, manual redirect, CF re-auth).
// Never caches vault items in SwrCache or browser storage.
import { namboxFetch } from './http/transport'

export type VaultCategory = 'note' | 'credential' | 'recovery' | 'document'

export interface VaultEnvelopeInput {
  v: 1
  alg: 'AES-256-GCM'
  kdf: 'PBKDF2-SHA256'
  iterations: number
  salt_b64: string
  iv_b64: string
  ciphertext_b64: string
  category?: VaultCategory
}

export interface VaultEnvelope extends VaultEnvelopeInput {
  category: VaultCategory
  ciphertext_sha256: string
}

export interface VaultItemRecord {
  id: string
  version_id: string
  envelope: VaultEnvelope
  created_at: string
  updated_at: string
}

export interface VaultListResponse {
  items: VaultItemRecord[]
  total_count: number
  has_more?: boolean
  next_offset?: number | null
}

export interface NbVaultBundle {
  format: 'nbvault'
  version: 1
  kdf: 'scrypt'
  kdf_params: {
    N: number
    r: number
    p: number
    dkLen: 32
  }
  cipher: 'aes-256-gcm'
  salt_b64: string
  iv_b64: string
  auth_tag_b64: string
  ciphertext_b64: string
}

export interface VaultExportResponse {
  bundle: NbVaultBundle
  item_count: number
}

export interface VaultImportResponse {
  imported_count: number
  skipped_count: number
  items: VaultItemRecord[]
}

export interface VaultRequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  idempotencyKey?: string
}

export class VaultApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'VaultApiError'
    this.status = status
    this.code = code
  }
}

function resolveUrl(path: string, baseUrl?: string): string {
  const base = (baseUrl ?? '').replace(/\/+$/, '')
  return `${base}${path}`
}

async function parseVaultResponse<T>(res: Response): Promise<T> {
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
  throw new VaultApiError(res.status, code, message)
}

export async function listVaultItems(
  params: { limit?: number; offset?: number } = {},
  opts: VaultRequestOptions = {},
): Promise<VaultListResponse> {
  const qs = new URLSearchParams()
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) qs.set('limit', String(params.limit))
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset > 0) {
    qs.set('offset', String(params.offset))
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await namboxFetch(
    resolveUrl(`/api/v1/vault/items${suffix}`, opts.baseUrl),
    { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store' },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<VaultListResponse>(res)
}

export const MAX_VAULT_CLIENT_ITEMS = 2000

/** Fetches all vault item envelopes across pages (limit=500, capped at 2000 items). */
export async function listAllVaultItems(
  opts: VaultRequestOptions = {},
): Promise<VaultListResponse> {
  const PAGE_SIZE = 500
  const all: VaultItemRecord[] = []
  let offset = 0
  let totalCount = 0

  while (all.length < MAX_VAULT_CLIENT_ITEMS) {
    const remaining = MAX_VAULT_CLIENT_ITEMS - all.length
    const page = await listVaultItems({ limit: Math.min(PAGE_SIZE, remaining), offset }, opts)
    totalCount = page.total_count
    all.push(...page.items)
    if (!page.has_more || page.next_offset === null || page.next_offset === undefined || page.items.length === 0) {
      break
    }
    if (page.next_offset <= offset) {
      break
    }
    offset = page.next_offset
  }

  return {
    items: all,
    total_count: totalCount,
    has_more: all.length < totalCount,
    next_offset: all.length < totalCount ? all.length : null,
  }
}

export async function createVaultItem(
  envelope: VaultEnvelopeInput,
  opts: VaultRequestOptions = {},
): Promise<{ item: VaultItemRecord }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  if (opts.idempotencyKey && opts.idempotencyKey.trim()) {
    headers['Idempotency-Key'] = opts.idempotencyKey.trim()
  }
  const res = await namboxFetch(
    resolveUrl('/api/v1/vault/items', opts.baseUrl),
    { method: 'POST', headers, body: JSON.stringify({ envelope }), cache: 'no-store' },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<{ item: VaultItemRecord }>(res)
}

export async function updateVaultItem(
  id: string,
  envelope: VaultEnvelopeInput,
  opts: VaultRequestOptions = {},
): Promise<{ item: VaultItemRecord }> {
  const res = await namboxFetch(
    resolveUrl(`/api/v1/vault/items/${encodeURIComponent(id)}`, opts.baseUrl),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ envelope }),
      cache: 'no-store',
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<{ item: VaultItemRecord }>(res)
}

export async function deleteVaultItem(
  id: string,
  opts: VaultRequestOptions = {},
): Promise<{ id: string; deleted: true }> {
  const res = await namboxFetch(
    resolveUrl(`/api/v1/vault/items/${encodeURIComponent(id)}`, opts.baseUrl),
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      cache: 'no-store',
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<{ id: string; deleted: true }>(res)
}

export async function exportVaultBundle(
  passphrase: string,
  opts: VaultRequestOptions = {},
): Promise<VaultExportResponse> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/vault/export', opts.baseUrl),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ passphrase }),
      cache: 'no-store',
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<VaultExportResponse>(res)
}

export async function importVaultBundle(
  bundle: unknown,
  passphrase: string,
  opts: VaultRequestOptions = {},
): Promise<VaultImportResponse> {
  const res = await namboxFetch(
    resolveUrl('/api/v1/vault/import', opts.baseUrl),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ bundle, passphrase }),
      cache: 'no-store',
    },
    { ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) },
  )
  return parseVaultResponse<VaultImportResponse>(res)
}
