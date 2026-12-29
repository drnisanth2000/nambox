// Round-3 Wave 4 (R3-16–R3-18): Typed web client helpers for Rolling Context Memory
// (Person & Project/Topic Context Cards), Calendar Events + .ics / non-PHI Google Calendar
// deep links, and Reply Attachments staging (upload, attach-from-mail, delete).
import { CfReauthError, namboxFetch } from './http/transport'

export interface Wave4RequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  silent401?: boolean
  idempotencyKey?: string
}

export class Wave4ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'Wave4ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// R3-16: Rolling Context Memory (Person & Project/Topic Context Cards)
// ---------------------------------------------------------------------------

export interface PersonContextCard {
  id: string
  name: string
  email_ids: string[]
  role: string
  projects: string[]
  tone: string
  updated_at?: string
  created_at?: string
}

export interface PersonContextCardInput {
  id?: string
  name: string
  email_ids: string[]
  role?: string
  projects?: string[]
  tone?: string
}

export interface TopicContextCard {
  id: string
  title: string
  summary: string
  keywords?: string[]
  workspace?: string
  archived?: boolean
  last_active_at?: string
  auto_archive_days?: number
  updated_at?: string
  created_at?: string
}

export interface TopicContextCardInput {
  id?: string
  title: string
  summary: string
  keywords?: string[]
  workspace?: string
}

// ---------------------------------------------------------------------------
// R3-17: Calendar Events
// ---------------------------------------------------------------------------

export interface CalendarEventItem {
  id: string
  title: string
  start_at: string
  end_at?: string | null
  location?: string | null
  notes?: string | null
  source_mail_id?: string | null
  is_phi?: boolean
  workspace?: string | null
  created_at?: string
}

export interface CreateCalendarEventInput {
  title: string
  start_at: string
  end_at?: string
  location?: string
  notes?: string
  source_mail_id?: string | null
  is_phi?: boolean
  workspace?: string
}

export interface CalendarEventsResponse {
  items: CalendarEventItem[]
  total_count: number
}

// ---------------------------------------------------------------------------
// R3-18: Reply Attachments Staging
// ---------------------------------------------------------------------------

export const REPLY_ATTACHMENT_MAX_FILE_BYTES = 10 * 1024 * 1024 // 10 MiB
export const REPLY_ATTACHMENT_MAX_TOTAL_BYTES = 18 * 1024 * 1024 // 18 MiB
export const REPLY_ATTACHMENT_MAX_COUNT = 10
export const REPLY_ATTACHMENT_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.txt,.csv,.docx,.xlsx,.pptx,.ics,.zip'

export interface StagedReplyAttachment {
  id: string
  filename: string
  mime: string
  size_bytes: number
  sha256?: string
  source?: 'upload' | 'original_mail'
  source_mail_id?: string
}

// ---------------------------------------------------------------------------
// Internal HTTP Helpers
// ---------------------------------------------------------------------------

async function parseErrorAndThrow(res: Response, opts: Wave4RequestOptions): Promise<never> {
  if (res.status === 401 && !opts.silent401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
  const text = await res.text()
  let parsed: unknown = undefined
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
  }
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
  const code = typeof obj.code === 'string'
    ? obj.code
    : typeof obj.error === 'string'
      ? obj.error
      : `http_${res.status}`
  const message = typeof obj.message === 'string' && obj.message.trim()
    ? obj.message
    : `Request failed (${res.status})`
  throw new Wave4ApiError(res.status, code, message, obj)
}

async function requestWave4Json<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts: Wave4RequestOptions = {},
): Promise<T> {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const headers: Record<string, string> = {}
  if (method !== 'GET') {
    headers['Sec-Fetch-Site'] = 'same-origin'
    headers['Content-Type'] = 'application/json'
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }

  let res: Response
  try {
    res = await namboxFetch(
      `${baseUrl}${path}`,
      {
        method,
        headers,
        ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify(body ?? {}) } : {}),
      },
      {
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(method === 'GET' ? { readOnly: true } : {}),
      },
    )
  } catch (err) {
    if (err instanceof CfReauthError) throw err
    throw new Wave4ApiError(0, 'network_error', 'Could not reach the NamBox server.')
  }

  if (!res.ok) {
    await parseErrorAndThrow(res, opts)
  }

  const text = await res.text()
  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    return {} as T
  }
}

// ---------------------------------------------------------------------------
// Normalizers
// ---------------------------------------------------------------------------

function normalizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return []
  return val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
}

function normalizePersonCard(raw: unknown): PersonContextCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  const rawName = typeof r.display_label === 'string' && r.display_label.trim()
    ? r.display_label.trim()
    : typeof r.name === 'string'
      ? r.name.trim()
      : ''
  if (!id && !rawName) return null
  return {
    id: id || rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name: rawName || 'Unnamed contact',
    email_ids: normalizeStringArray(r.email_addresses ?? r.email_ids ?? r.emails),
    role: typeof r.role === 'string' ? r.role : '',
    projects: normalizeStringArray(r.projects),
    tone: typeof r.reply_tone === 'string' ? r.reply_tone : typeof r.tone === 'string' ? r.tone : '',
    ...(typeof r.updated_at === 'string' ? { updated_at: r.updated_at } : {}),
    ...(typeof r.created_at === 'string' ? { created_at: r.created_at } : {}),
  }
}

function normalizeTopicCard(raw: unknown): TopicContextCard | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id : ''
  const title = typeof r.title === 'string' ? r.title.trim() : ''
  if (!id && !title) return null
  const keywords = normalizeStringArray(r.keywords)
  return {
    id: id || title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    title: title || 'Untitled topic',
    summary: typeof r.summary === 'string' ? r.summary : '',
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(typeof r.workspace === 'string' ? { workspace: r.workspace } : {}),
    ...(typeof r.archived === 'boolean' ? { archived: r.archived } : {}),
    ...(typeof r.last_active_at === 'string' ? { last_active_at: r.last_active_at } : {}),
    ...(typeof r.auto_archive_days === 'number' ? { auto_archive_days: r.auto_archive_days } : {}),
    ...(typeof r.updated_at === 'string' ? { updated_at: r.updated_at } : {}),
    ...(typeof r.created_at === 'string' ? { created_at: r.created_at } : {}),
  }
}

function normalizeCalendarEvent(raw: unknown): CalendarEventItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const fields = r.fields && typeof r.fields === 'object' && !Array.isArray(r.fields)
    ? (r.fields as Record<string, unknown>)
    : {}
  const id = typeof r.id === 'string' ? r.id : typeof r.record_id === 'string' ? r.record_id : ''
  if (!id) return null
  const title = typeof r.title === 'string' && r.title.trim()
    ? r.title.trim()
    : typeof fields.title === 'string' && fields.title.trim()
      ? fields.title.trim()
      : '(untitled event)'
  const startAt = typeof r.event_start_at === 'string'
    ? r.event_start_at
    : typeof r.start_at === 'string'
      ? r.start_at
      : typeof fields.event_start_at === 'string'
        ? fields.event_start_at
        : typeof fields.start_at === 'string'
          ? fields.start_at
          : ''
  const endAt = typeof r.event_end_at === 'string'
    ? r.event_end_at
    : typeof r.end_at === 'string'
      ? r.end_at
      : typeof fields.event_end_at === 'string'
        ? fields.event_end_at
        : typeof fields.end_at === 'string'
          ? fields.end_at
          : null
  const location = typeof r.event_location === 'string'
    ? r.event_location
    : typeof r.location === 'string'
      ? r.location
      : typeof fields.event_location === 'string'
        ? fields.event_location
        : typeof fields.location === 'string'
          ? fields.location
          : null
  const notes = typeof r.event_notes === 'string'
    ? r.event_notes
    : typeof r.notes === 'string'
      ? r.notes
      : typeof fields.event_notes === 'string'
        ? fields.event_notes
        : typeof fields.notes === 'string'
          ? fields.notes
          : null
  const sourceMailId = typeof r.source_mail_id === 'string'
    ? r.source_mail_id
    : typeof fields.source_mail_id === 'string'
      ? fields.source_mail_id
      : null
  const isPhi = r.is_phi === true || r.gcal_disabled === true || fields.is_phi === true || r.sensitivity === 'phi' || fields.sensitivity === 'phi'
  const workspace = typeof r.workspace === 'string'
    ? r.workspace
    : typeof fields.workspace === 'string'
      ? fields.workspace
      : null
  return {
    id,
    title,
    start_at: startAt,
    end_at: endAt,
    location,
    notes,
    source_mail_id: sourceMailId,
    is_phi: isPhi,
    workspace,
    ...(typeof r.created_at === 'string' ? { created_at: r.created_at } : {}),
  }
}

function normalizeStagedAttachment(raw: unknown): StagedReplyAttachment {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const inner = obj.attachment && typeof obj.attachment === 'object' && !Array.isArray(obj.attachment)
    ? (obj.attachment as Record<string, unknown>)
    : obj
  const id = typeof inner.attachment_id === 'string'
    ? inner.attachment_id
    : typeof inner.id === 'string'
      ? inner.id
      : typeof inner.staged_id === 'string'
        ? inner.staged_id
        : ''
  const filename = typeof inner.filename === 'string' && inner.filename.trim()
    ? inner.filename.trim()
    : typeof inner.name === 'string' && inner.name.trim()
      ? inner.name.trim()
      : 'attachment'
  const mime = typeof inner.mime === 'string' && inner.mime.trim()
    ? inner.mime.trim()
    : typeof inner.content_type === 'string' && inner.content_type.trim()
      ? inner.content_type.trim()
      : 'application/octet-stream'
  const sizeBytes = typeof inner.size_bytes === 'number' && Number.isFinite(inner.size_bytes)
    ? inner.size_bytes
    : typeof inner.size === 'number' && Number.isFinite(inner.size)
      ? inner.size
      : 0
  return {
    id,
    filename,
    mime,
    size_bytes: sizeBytes,
    ...(typeof inner.sha256 === 'string' ? { sha256: inner.sha256 } : {}),
    ...(inner.source === 'upload' || inner.source === 'original_mail' ? { source: inner.source } : {}),
    ...(typeof inner.source_mail_id === 'string' ? { source_mail_id: inner.source_mail_id } : {}),
  }
}

// ---------------------------------------------------------------------------
// R3-16: Rolling Context API Helpers
// ---------------------------------------------------------------------------

export async function listPersonContextCards(opts: Wave4RequestOptions = {}): Promise<PersonContextCard[]> {
  const raw = await requestWave4Json<unknown>('GET', '/api/v1/context-cards/people', undefined, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const list = Array.isArray(raw)
    ? raw
    : obj
      ? (Array.isArray(obj.people)
        ? obj.people
        : Array.isArray(obj.items)
          ? obj.items
          : Array.isArray(obj.cards)
            ? obj.cards
            : [])
      : []
  return list.map(normalizePersonCard).filter((c): c is PersonContextCard => c !== null)
}

export async function savePersonContextCard(
  input: PersonContextCardInput,
  opts: Wave4RequestOptions = {},
): Promise<PersonContextCard> {
  const cleanName = input.name.trim()
  const cleanEmails = input.email_ids.map((e) => e.trim()).filter(Boolean)
  const cleanRole = (input.role ?? '').trim()
  const cleanProjects = (input.projects ?? []).map((p) => p.trim()).filter(Boolean)
  const cleanTone = (input.tone ?? '').trim()
  const payload = {
    ...(input.id ? { id: input.id } : {}),
    display_label: cleanName,
    email_addresses: cleanEmails,
    role: cleanRole,
    projects: cleanProjects,
    reply_tone: cleanTone,
  }
  const raw = await requestWave4Json<unknown>('POST', '/api/v1/context-cards/people', payload, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const candidate = obj.card ?? obj.item ?? obj
  return normalizePersonCard(candidate) ?? {
    id: input.id || `person-${Date.now()}`,
    name: cleanName,
    email_ids: cleanEmails,
    role: cleanRole,
    projects: cleanProjects,
    tone: cleanTone,
  }
}

export async function deletePersonContextCard(id: string, opts: Wave4RequestOptions = {}): Promise<void> {
  await requestWave4Json<unknown>('DELETE', `/api/v1/context-cards/people/${encodeURIComponent(id)}`, undefined, opts)
}

export async function listTopicContextCards(opts: Wave4RequestOptions = {}): Promise<TopicContextCard[]> {
  const raw = await requestWave4Json<unknown>('GET', '/api/v1/context-cards/topics', undefined, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const list = Array.isArray(raw)
    ? raw
    : obj
      ? (Array.isArray(obj.topics)
        ? obj.topics
        : Array.isArray(obj.items)
          ? obj.items
          : Array.isArray(obj.cards)
            ? obj.cards
            : [])
      : []
  return list.map(normalizeTopicCard).filter((c): c is TopicContextCard => c !== null)
}

export async function saveTopicContextCard(
  input: TopicContextCardInput,
  opts: Wave4RequestOptions = {},
): Promise<TopicContextCard> {
  const cleanKeywords = input.keywords ? input.keywords.map((k) => k.trim()).filter(Boolean) : undefined
  const payload = {
    ...(input.id ? { id: input.id } : {}),
    title: input.title.trim(),
    summary: input.summary.trim(),
    ...(cleanKeywords !== undefined ? { keywords: cleanKeywords } : {}),
    ...(input.workspace ? { workspace: input.workspace.trim() } : {}),
  }
  const raw = await requestWave4Json<unknown>('POST', '/api/v1/context-cards/topics', payload, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const candidate = obj.card ?? obj.item ?? obj
  return normalizeTopicCard(candidate) ?? {
    id: input.id || `topic-${Date.now()}`,
    title: payload.title,
    summary: payload.summary,
    ...(cleanKeywords && cleanKeywords.length > 0 ? { keywords: cleanKeywords } : {}),
  }
}

export async function deleteTopicContextCard(id: string, opts: Wave4RequestOptions = {}): Promise<void> {
  await requestWave4Json<unknown>('DELETE', `/api/v1/context-cards/topics/${encodeURIComponent(id)}`, undefined, opts)
}

// ---------------------------------------------------------------------------
// R3-17: Calendar API Helpers + .ics URL + Non-PHI Google Calendar Deep Link
// ---------------------------------------------------------------------------

export async function listCalendarEvents(opts: Wave4RequestOptions = {}): Promise<CalendarEventsResponse> {
  const raw = await requestWave4Json<unknown>('GET', '/api/v1/calendar/events', undefined, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  const listSource = Array.isArray(raw)
    ? raw
    : obj
      ? (Array.isArray(obj.events)
        ? obj.events
        : Array.isArray(obj.items)
          ? obj.items
          : [])
      : []
  const items = listSource.map(normalizeCalendarEvent).filter((ev): ev is CalendarEventItem => ev !== null)
  const totalCount = obj && typeof obj.upcoming_count === 'number'
    ? obj.upcoming_count
    : obj && typeof obj.total_count === 'number'
      ? obj.total_count
      : items.length
  return { items, total_count: totalCount }
}

export async function createCalendarEvent(
  input: CreateCalendarEventInput,
  opts: Wave4RequestOptions = {},
): Promise<CalendarEventItem> {
  const payload: Record<string, unknown> = {
    title: input.title.trim(),
    event_start_at: input.start_at,
    ...(input.end_at ? { event_end_at: input.end_at } : {}),
    ...(input.location?.trim() ? { event_location: input.location.trim() } : {}),
    ...(input.notes?.trim() ? { event_notes: input.notes.trim() } : {}),
    ...(input.source_mail_id ? { source_mail_id: input.source_mail_id } : {}),
    ...(input.is_phi === true ? { is_phi: true } : {}),
    ...(input.workspace?.trim() ? { workspace: input.workspace.trim() } : {}),
  }
  const raw = await requestWave4Json<unknown>('POST', '/api/v1/calendar/events', payload, opts)
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
  const candidate = obj.event ?? obj.item ?? obj
  return normalizeCalendarEvent(candidate) ?? {
    id: `cal-${Date.now()}`,
    title: input.title.trim(),
    start_at: input.start_at,
    end_at: input.end_at ?? null,
    location: input.location?.trim() ?? null,
    notes: input.notes?.trim() ?? null,
    source_mail_id: input.source_mail_id ?? null,
    is_phi: Boolean(input.is_phi),
  }
}

export async function deleteCalendarEvent(id: string, opts: Wave4RequestOptions = {}): Promise<void> {
  await requestWave4Json<unknown>('DELETE', `/api/v1/calendar/events/${encodeURIComponent(id)}`, undefined, opts)
}

export function calendarEventIcsUrl(id: string, baseUrl = ''): string {
  const base = baseUrl.replace(/\/+$/, '')
  return `${base}/api/v1/calendar/events/${encodeURIComponent(id)}/ics`
}

function formatGCalUtcTimestamp(date: Date): string {
  const y = date.getUTCFullYear()
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  const h = String(date.getUTCHours()).padStart(2, '0')
  const mi = String(date.getUTCMinutes()).padStart(2, '0')
  const s = String(date.getUTCSeconds()).padStart(2, '0')
  return `${y}${mo}${d}T${h}${mi}${s}Z`
}

/**
 * Builds an "Add to Google Calendar" template deep link strictly for non-PHI events.
 * Returns `null` unconditionally when `event.is_phi === true` so patient/clinical
 * details are never transmitted to an external third-party URL.
 */
export function buildNonPhiGCalDeepLink(event: Pick<CalendarEventItem, 'title' | 'start_at' | 'end_at' | 'location' | 'notes' | 'is_phi'>): string | null {
  if (event.is_phi === true) return null
  const start = new Date(event.start_at)
  if (!Number.isFinite(start.getTime())) return null
  const parsedEnd = event.end_at ? new Date(event.end_at) : null
  const end = parsedEnd && Number.isFinite(parsedEnd.getTime()) && parsedEnd.getTime() > start.getTime()
    ? parsedEnd
    : new Date(start.getTime() + 60 * 60 * 1000)

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: event.title.trim() || 'NamBox Event',
    dates: `${formatGCalUtcTimestamp(start)}/${formatGCalUtcTimestamp(end)}`,
  })
  if (event.location?.trim()) {
    params.set('location', event.location.trim())
  }
  if (event.notes?.trim()) {
    params.set('details', event.notes.trim())
  }
  return `https://calendar.google.com/calendar/render?${params.toString()}`
}

// ---------------------------------------------------------------------------
// R3-18: Reply Attachments Staging Helpers
// ---------------------------------------------------------------------------

export async function stageReplyAttachmentFile(
  file: File,
  opts: Wave4RequestOptions & { sourceRecordId?: string } = {},
): Promise<StagedReplyAttachment> {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const form = new FormData()
  form.append('file', file, file.name)
  if (opts.sourceRecordId?.trim()) {
    form.append('source_record_id', opts.sourceRecordId.trim())
  }

  const headers: Record<string, string> = {
    'Sec-Fetch-Site': 'same-origin',
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey
  }

  let res: Response
  try {
    res = await namboxFetch(
      `${baseUrl}/api/v1/mail/attachments/stage`,
      {
        method: 'POST',
        headers,
        body: form,
      },
      {
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      },
    )
  } catch (err) {
    if (err instanceof CfReauthError) throw err
    throw new Wave4ApiError(0, 'network_error', 'Could not upload attachment to NamBox server.')
  }

  if (!res.ok) {
    await parseErrorAndThrow(res, opts)
  }

  const data = (await res.json().catch(() => ({}))) as unknown
  return normalizeStagedAttachment(data)
}

export async function stageAttachmentFromMail(
  mailId: string,
  attachmentId: string,
  opts: Wave4RequestOptions = {},
): Promise<StagedReplyAttachment> {
  const data = await requestWave4Json<unknown>(
    'POST',
    '/api/v1/mail/attachments/stage-from-mail',
    {
      mail_id: mailId,
      attachment_id: attachmentId,
    },
    opts,
  )
  const normalized = normalizeStagedAttachment(data)
  return {
    ...normalized,
    source: 'original_mail',
    source_mail_id: normalized.source_mail_id || mailId,
  }
}

export async function deleteStagedAttachment(
  id: string,
  opts: Wave4RequestOptions = {},
): Promise<void> {
  await requestWave4Json<unknown>(
    'DELETE',
    `/api/v1/mail/attachments/${encodeURIComponent(id)}`,
    undefined,
    opts,
  )
}
