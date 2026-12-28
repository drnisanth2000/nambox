// GB5 (V2-10, V2-26): Web client helpers & typed HTTP API for unified Google Drive + Mac filing.
import type { ActionProposal, FilingTarget } from './contract'

export type { FilingTarget }

export const CA_CATEGORIES = [
  'Invoices & Receipts',
  'Bank Statements',
  'Tax & GST',
  'Insurance',
  'Clinic Ops',
  'Education',
  'General',
] as const

export type CaCategory = (typeof CA_CATEGORIES)[number]

import { DEFAULT_WORKSPACES } from './mailV2'
import { namboxFetch } from './http/transport'
export { DEFAULT_WORKSPACES }

export const PERMANENT_FOLDER = 'Permanent'
const MAX_FILENAME_UTF8_BYTES = 255

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const CONTROL_OR_NULL = /[\u0000-\u001f\u007f]/
const CONTROL_OR_NULL_GLOBAL = /[\u0000-\u001f\u007f]/g
const INVISIBLE_FORMAT = /\p{Cf}/gu
const FORBIDDEN_SEGMENT = /^(?:downloads|desktop)[\s.]*$/iu
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*]+/g
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const utf8Encoder = new TextEncoder()

function truncateUtf8(input: string, maxBytes: number): string {
  if (utf8Encoder.encode(input).byteLength <= maxBytes) return input
  let out = ''
  let used = 0
  for (const ch of input) {
    const size = utf8Encoder.encode(ch).byteLength
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out.trimEnd()
}

/** Computes the India FY label (April 1 – March 31) from a YYYY-MM-DD calendar date. */
export function computeIndiaFyLabel(isoDate: string): string | null {
  const match = ISO_DATE_RE.exec(isoDate.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return null
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    return null
  }
  const startYear = month >= 4 ? year : year - 1
  const endShort = String((startYear + 1) % 100).padStart(2, '0')
  return `FY${startYear}-${endShort}`
}

/** Rejects Downloads, Desktop (any case/variant/Unicode fold/trailing dots & spaces), drive/tilde prefixes, traversal, and control chars. */
export function isBlockedFilingPath(rawPath: string): boolean {
  if (CONTROL_OR_NULL.test(rawPath)) return true
  const cleaned = rawPath.normalize('NFKC').replace(INVISIBLE_FORMAT, '').trim()
  if (!cleaned || CONTROL_OR_NULL.test(cleaned)) return true
  const normalized = cleaned.replaceAll('\\', '/')
  if (normalized.startsWith('/')) return true
  const rawSegments = normalized.split('/')
  let meaningful = 0
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!.trim()
    if (!seg) continue
    if (meaningful === 0 && (seg === '~' || /^[a-z]:$/i.test(seg))) return true
    meaningful += 1
    if (seg === '.' || seg === '..' || FORBIDDEN_SEGMENT.test(seg) || seg.includes(':')) {
      return true
    }
  }
  return meaningful === 0
}

export function sanitizeFilenameToken(raw: string, maxLen = 48): string {
  return raw
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .replace(CONTROL_OR_NULL_GLOBAL, '')
    .replace(UUID_RE, '')
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\.\.+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, maxLen)
    .trim()
}

export interface ClientFilingPreviewInput {
  workspace: string
  category: string
  permanent: boolean
  documentDate: string
  entity: string
  docType: string
  shortRef: string
  customFolderPath: string
  passwordProtected?: boolean
}

export interface ClientFilingPreview {
  ok: boolean
  blocked?: boolean
  fyLabel: string | null
  folderPath: string
  fileName: string
  fullPath: string
  error: string | null
}

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

function validateFilenameTokenInput(raw: string, label: string, maxLen: number): { ok: true; value: string } | { ok: false; error: string } {
  const value = sanitizeFilenameToken(raw, maxLen)
  if (!value) {
    return { ok: false, error: `${label} cannot be empty after sanitization.` }
  }
  if (FORBIDDEN_SEGMENT.test(value)) {
    return { ok: false, error: `${label} cannot use Downloads or Desktop.` }
  }
  if (WINDOWS_RESERVED_RE.test(value)) {
    return { ok: false, error: `${label} cannot use a reserved system name.` }
  }
  return { ok: true, value }
}

/** Pure client-side preview matching `server/src/filing/indiaFy.ts`. */
export function buildClientFilingPreview(input: ClientFilingPreviewInput): ClientFilingPreview {
  const workspace = sanitizeFilenameToken(input.workspace, 60)
  const category = sanitizeFilenameToken(input.category || 'General', 60) || 'General'
  const custom = input.customFolderPath.trim()

  if (custom) {
    if (isBlockedFilingPath(custom)) {
      return {
        ok: false,
        blocked: true,
        fyLabel: input.permanent ? null : computeIndiaFyLabel(input.documentDate),
        folderPath: custom,
        fileName: '',
        fullPath: '',
        error: 'Use a relative subfolder inside your NamBox root (absolute paths, Downloads, Desktop, drive/tilde prefixes, and traversal are not allowed).',
      }
    }
  } else if (!workspace || isBlockedFilingPath(workspace)) {
    return {
      ok: false,
      blocked: Boolean(workspace),
      fyLabel: input.permanent ? null : computeIndiaFyLabel(input.documentDate),
      folderPath: '',
      fileName: '',
      fullPath: '',
      error: !workspace
        ? 'Enter a workspace name.'
        : 'Use a relative subfolder inside your NamBox root (absolute paths, Downloads, Desktop, drive/tilde prefixes, and traversal are not allowed).',
    }
  }

  if (FORBIDDEN_SEGMENT.test(category)) {
    return {
      ok: false,
      blocked: true,
      fyLabel: input.permanent ? null : computeIndiaFyLabel(input.documentDate),
      folderPath: '',
      fileName: '',
      fullPath: '',
      error: 'Downloads and Desktop are never allowed as filing folders.',
    }
  }

  const parsedFy = computeIndiaFyLabel(input.documentDate)
  const fyLabel = input.permanent ? null : parsedFy
  if (!input.permanent && !parsedFy) {
    return {
      ok: false,
      fyLabel: null,
      folderPath: '',
      fileName: '',
      fullPath: '',
      error: 'Enter a valid document date (YYYY-MM-DD) to compute the India financial year.',
    }
  }
  if (input.permanent && !input.passwordProtected && !parsedFy) {
    return {
      ok: false,
      fyLabel: null,
      folderPath: '',
      fileName: '',
      fullPath: '',
      error: 'Enter a valid document date (YYYY-MM-DD) for the document filename.',
    }
  }

  const cleanCustom = custom
    .normalize('NFKC')
    .replace(INVISIBLE_FORMAT, '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/\/+$/g, '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/')

  const folderPath = cleanCustom
    || (input.permanent ? `${workspace}/${PERMANENT_FOLDER}` : `${workspace}/${fyLabel}/${category}`)

  if (input.passwordProtected) {
    return {
      ok: true,
      fyLabel,
      folderPath,
      fileName: '',
      fullPath: `${folderPath}/`,
      error: null,
    }
  }

  const rawEntity = input.entity.trim()
  const rawDocType = input.docType.trim()
  const rawShortRef = input.shortRef.trim()

  let entity = 'Document'
  if (rawEntity) {
    const check = validateFilenameTokenInput(rawEntity, 'Entity', 48)
    if (!check.ok) {
      return { ok: false, blocked: true, fyLabel, folderPath: '', fileName: '', fullPath: '', error: check.error }
    }
    entity = check.value
  }
  let docType = 'PDF'
  if (rawDocType) {
    const check = validateFilenameTokenInput(rawDocType, 'Document type', 40)
    if (!check.ok) {
      return { ok: false, blocked: true, fyLabel, folderPath: '', fileName: '', fullPath: '', error: check.error }
    }
    docType = check.value
  }
  let shortRef = ''
  if (rawShortRef) {
    const check = validateFilenameTokenInput(rawShortRef, 'Short reference', 32)
    if (!check.ok) {
      return { ok: false, blocked: true, fyLabel, folderPath: '', fileName: '', fullPath: '', error: check.error }
    }
    shortRef = check.value
  }
  const datePart = input.documentDate.trim()
  const suffix = '.pdf'
  const baseName = truncateUtf8(
    [datePart, entity, docType, shortRef].filter(Boolean).join(' '),
    MAX_FILENAME_UTF8_BYTES - suffix.length,
  )
  const fileName = `${baseName}${suffix}`

  return {
    ok: true,
    fyLabel,
    folderPath,
    fileName,
    fullPath: `${folderPath}/${fileName}`,
    error: null,
  }
}

export interface FilingStatusResponse {
  gdrive: {
    connected: boolean
    scope: string
    root_folder_name: string
  }
  mac: {
    available: boolean
  }
}

export interface FilingProposePayload {
  mail_id: string
  attachment_name: string
  attachment_hash: string
  target: FilingTarget
  workspace?: string
  category?: string
  permanent?: boolean
  document_date?: string
  entity?: string
  doc_type?: string
  short_ref?: string
  folder?: string
  file_name?: string | null
  password_protected?: boolean
  rationale?: string
}

export function createFilingApi(opts: { baseUrl?: string; fetch?: typeof globalThis.fetch } = {}) {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args))

  async function req<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const res = await namboxFetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    }, { fetchImpl: fetchFn, readOnly: method === 'GET' || path === '/filing/preview' })
    const data = (await res.json().catch(() => null)) as { message?: string } | null
    if (!res.ok) {
      throw new Error(data?.message || `Filing request failed (${res.status})`)
    }
    return data as T
  }

  return {
    getStatus(): Promise<FilingStatusResponse> {
      return req('GET', '/filing/status')
    },
    preview(body: Record<string, unknown>) {
      return req<{
        fy_folder: string | null
        folder_path: string
        file_name: string
        full_path: string
        segments: string[]
        permanent: boolean
        document_date_used: string
      }>('POST', '/filing/preview', body)
    },
    createDriveAuthUrl(scope?: string) {
      return req<{
        auth_url: string
        state: string
        scope: string
        code_challenge_method: 'S256'
      }>('POST', '/filing/drive/auth-url', scope ? { scope } : {})
    },
    disconnectDrive() {
      return req<{ ok: boolean; connected: boolean; removed: boolean; cache_cleared: boolean }>(
        'POST',
        '/filing/drive/disconnect',
        {},
      )
    },
    propose(payload: FilingProposePayload, idempotencyKey: string): Promise<ActionProposal> {
      return req('POST', '/filing/propose', payload, { 'Idempotency-Key': idempotencyKey })
    },
  }
}
