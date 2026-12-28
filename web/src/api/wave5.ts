// Round-3 Wave 5 (R3-19, R3-20, R3-22): Typed web client helpers for Living Stories
// (multi-day, multi-sender canonical `story` timeline cards + 1-click proposal linking + merge)
// and Self-Improving TypeScript Template Parser (`parser_template` learn/override/list/delete).
import { CfReauthError, namboxFetch } from './http/transport'

export interface Wave5RequestOptions {
  baseUrl?: string
  fetchImpl?: typeof globalThis.fetch
  silent401?: boolean
  idempotencyKey?: string
}

export class Wave5ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'Wave5ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// R3-19 / R3-20: Living Stories
// ---------------------------------------------------------------------------

export interface StoryLinkedMail {
  mail_id: string
  subject: string
  sender: string
  timestamp: string
  summary?: string | null
  filing_folder?: string | null
}

export interface LivingStoryItem {
  id: string
  title: string
  vendor?: string | null
  reference_no?: string | null
  summary?: string | null
  status: 'open' | 'closed' | string
  workspace?: string | null
  filing_folder?: string | null
  amount_inr?: number | null
  linked_mails: StoryLinkedMail[]
  updated_at?: string
  created_at?: string
}

export interface ListStoriesResponse {
  items: LivingStoryItem[]
  total_count: number
}

export interface StorySuggestion {
  story_id: string
  title: string
  vendor?: string | null
  reference_no?: string | null
  filing_folder?: string | null
  confidence?: number
  reason?: string
}

export interface CreateStoryInput {
  title: string
  vendor?: string
  reference_no?: string
  summary?: string
  workspace?: string
  filing_folder?: string
  mail_id?: string
}

export interface LinkMailToStoryInput {
  mail_id: string
  filing_folder?: string
  summary?: string
}

export interface LinkMailToStoryResponse {
  linked: boolean
  story?: LivingStoryItem | null
}

export interface MergeStoriesResponse {
  merged: boolean
  story?: LivingStoryItem | null
}

// ---------------------------------------------------------------------------
// R3-22: Self-Improving TypeScript Template Parser
// ---------------------------------------------------------------------------

export interface ParserTemplateItem {
  id: string
  fingerprint: string
  sender_domain?: string | null
  subject_pattern?: string | null
  status: 'learning' | 'active' | 'drifted' | string
  workspace?: string | null
  disposition?: string | null
  tags: string[]
  approved_count: number
  override_count: number
  consecutive_overrides: number
  updated_at?: string
  created_at?: string
}

export interface ListParserTemplatesResponse {
  items: ParserTemplateItem[]
  total_count: number
}

export interface LearnParserTemplateInput {
  mail_id: string
  sender?: string
  subject?: string
  body_preview?: string
  workspace?: string
  workspaces?: string[]
  disposition?: 'keep' | 'archive' | 'bin' | 'spam'
  retention?: string
  tags?: string[]
  nb_labels?: string[]
  filing_folder?: string
  is_phi?: boolean
}

export interface LearnParserTemplateResponse {
  learned: boolean
  activated?: boolean
  template_id?: string
  status?: string
}

export interface RecordParserTemplateOverrideResponse {
  recorded: boolean
  drifted?: boolean
  consecutive_overrides?: number
}

export interface DeleteParserTemplateResponse {
  deleted: boolean
}

// ---------------------------------------------------------------------------
// Internal HTTP Helpers
// ---------------------------------------------------------------------------

async function parseErrorAndThrow(res: Response, opts: Wave5RequestOptions): Promise<never> {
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
  throw new Wave5ApiError(res.status, code, message, obj)
}

async function requestWave5Json<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts: Wave5RequestOptions = {},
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
    throw new Wave5ApiError(0, 'network_error', 'Could not reach the NamBox server.')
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

function nonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null
}

function normalizeStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return []
  return val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean)
}

function normalizeLinkedMail(raw: unknown): StoryLinkedMail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const mailId = nonEmptyString(r.mail_id) ?? nonEmptyString(r.record_id) ?? nonEmptyString(r.id)
  if (!mailId) return null
  const subject = nonEmptyString(r.subject) ?? nonEmptyString(r.title) ?? 'Untitled email'
  const sender = nonEmptyString(r.sender) ?? nonEmptyString(r.from) ?? 'Unknown sender'
  const timestamp = nonEmptyString(r.timestamp)
    ?? nonEmptyString(r.received_at)
    ?? nonEmptyString(r.sent_at)
    ?? nonEmptyString(r.created_at)
    ?? ''
  const summary = nonEmptyString(r.summary) ?? nonEmptyString(r.kept_summary)
  const filingFolder = nonEmptyString(r.filing_folder) ?? nonEmptyString(r.folder_path)
  return {
    mail_id: mailId,
    subject,
    sender,
    timestamp,
    ...(summary ? { summary } : {}),
    ...(filingFolder ? { filing_folder: filingFolder } : {}),
  }
}

export function normalizeLivingStory(raw: unknown): LivingStoryItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = nonEmptyString(r.id) ?? nonEmptyString(r.story_id)
  const title = nonEmptyString(r.title)
  if (!id || !title) return null

  const rawTimeline = Array.isArray(r.linked_mails)
    ? r.linked_mails
    : Array.isArray(r.timeline)
      ? r.timeline
      : Array.isArray(r.emails)
        ? r.emails
        : Array.isArray(r.events)
          ? r.events
          : []
  const linkedMails = rawTimeline
    .map(normalizeLinkedMail)
    .filter((item): item is StoryLinkedMail => item !== null)
    .sort((a, b) => {
      const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0
      const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0
      if (Number.isNaN(ta) || Number.isNaN(tb)) return 0
      return ta - tb
    })

  const vendor = nonEmptyString(r.vendor)
  const referenceNo = nonEmptyString(r.reference_no) ?? nonEmptyString(r.ref_no) ?? nonEmptyString(r.reference)
  const summary = nonEmptyString(r.living_summary) ?? nonEmptyString(r.summary) ?? nonEmptyString(r.kept_summary)
  const status = nonEmptyString(r.status) ?? 'open'
  const workspace = nonEmptyString(r.workspace)
  const filingFolder = nonEmptyString(r.filing_folder) ?? nonEmptyString(r.folder_path) ?? nonEmptyString(r.drive_folder)
  const amountInr = typeof r.amount_inr === 'number' && Number.isFinite(r.amount_inr) ? r.amount_inr : null

  return {
    id,
    title,
    vendor,
    reference_no: referenceNo,
    summary,
    status,
    workspace,
    filing_folder: filingFolder,
    amount_inr: amountInr,
    linked_mails: linkedMails,
    ...(nonEmptyString(r.updated_at) ? { updated_at: nonEmptyString(r.updated_at)! } : {}),
    ...(nonEmptyString(r.created_at) ? { created_at: nonEmptyString(r.created_at)! } : {}),
  }
}

export function normalizeStorySuggestion(raw: unknown): StorySuggestion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const outer = raw as Record<string, unknown>
  const candidate = (outer.suggestion && typeof outer.suggestion === 'object' && !Array.isArray(outer.suggestion))
    ? (outer.suggestion as Record<string, unknown>)
    : (outer.match && typeof outer.match === 'object' && !Array.isArray(outer.match))
      ? (outer.match as Record<string, unknown>)
      : (outer.story && typeof outer.story === 'object' && !Array.isArray(outer.story))
        ? (outer.story as Record<string, unknown>)
        : outer

  const storyId = nonEmptyString(candidate.story_id) ?? nonEmptyString(candidate.id)
  const title = nonEmptyString(candidate.title) ?? nonEmptyString(candidate.story_title)
  if (!storyId || !title) return null

  const vendor = nonEmptyString(candidate.vendor)
  const referenceNo = nonEmptyString(candidate.reference_no) ?? nonEmptyString(candidate.ref_no) ?? nonEmptyString(candidate.reference)
  const filingFolder = nonEmptyString(candidate.filing_folder) ?? nonEmptyString(candidate.folder_path)
  const confidence = typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence)
    ? candidate.confidence
    : typeof outer.confidence === 'number' && Number.isFinite(outer.confidence)
      ? outer.confidence
      : undefined
  const reason = nonEmptyString(candidate.reason) ?? nonEmptyString(outer.reason)

  return {
    story_id: storyId,
    title,
    vendor,
    reference_no: referenceNo,
    filing_folder: filingFolder,
    ...(confidence !== undefined ? { confidence } : {}),
    ...(reason ? { reason } : {}),
  }
}

function normalizeParserTemplate(raw: unknown): ParserTemplateItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = nonEmptyString(r.id) ?? nonEmptyString(r.template_id)
  const fingerprint = nonEmptyString(r.fingerprint) ?? ''
  if (!id) return null
  return {
    id,
    fingerprint,
    sender_domain: nonEmptyString(r.sender_domain),
    subject_pattern: nonEmptyString(r.subject_pattern),
    status: nonEmptyString(r.status) ?? 'learning',
    workspace: nonEmptyString(r.workspace),
    disposition: nonEmptyString(r.disposition),
    tags: normalizeStringArray(r.tags),
    approved_count: typeof r.approved_count === 'number' && Number.isFinite(r.approved_count) ? r.approved_count : 0,
    override_count: typeof r.override_count === 'number' && Number.isFinite(r.override_count) ? r.override_count : 0,
    consecutive_overrides: typeof r.consecutive_overrides === 'number' && Number.isFinite(r.consecutive_overrides)
      ? r.consecutive_overrides
      : 0,
    ...(nonEmptyString(r.updated_at) ? { updated_at: nonEmptyString(r.updated_at)! } : {}),
    ...(nonEmptyString(r.created_at) ? { created_at: nonEmptyString(r.created_at)! } : {}),
  }
}

// ---------------------------------------------------------------------------
// Stories API (R3-19 / R3-20)
// ---------------------------------------------------------------------------

export async function listStories(
  q?: string,
  opts: Wave5RequestOptions = {},
): Promise<ListStoriesResponse> {
  const trimmed = typeof q === 'string' ? q.trim() : ''
  const path = trimmed ? `/api/v1/stories?q=${encodeURIComponent(trimmed)}` : '/api/v1/stories'
  const raw = await requestWave5Json<Record<string, unknown>>('GET', path, undefined, opts)
  const listRaw = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.stories)
      ? raw.stories
      : Array.isArray(raw)
        ? (raw as unknown[])
        : []
  const items = listRaw
    .map(normalizeLivingStory)
    .filter((item): item is LivingStoryItem => item !== null)
  const totalCount = typeof raw.total_count === 'number' && Number.isFinite(raw.total_count)
    ? raw.total_count
    : items.length
  return { items, total_count: totalCount }
}

export async function suggestStoryForMail(
  mailId: string,
  opts: Wave5RequestOptions = {},
): Promise<StorySuggestion | null> {
  const id = mailId.trim()
  if (!id) return null
  const raw = await requestWave5Json<unknown>(
    'GET',
    `/api/v1/stories/suggest?mail_id=${encodeURIComponent(id)}`,
    undefined,
    opts,
  )
  return normalizeStorySuggestion(raw)
}

export async function createStory(
  input: CreateStoryInput,
  opts: Wave5RequestOptions = {},
): Promise<LivingStoryItem> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    '/api/v1/stories',
    input,
    opts,
  )
  const normalized = normalizeLivingStory(raw.story ?? raw.item ?? raw)
  if (!normalized) {
    throw new Wave5ApiError(500, 'invalid_response', 'Server returned an invalid story response.')
  }
  return normalized
}

export async function linkMailToStory(
  storyId: string,
  input: LinkMailToStoryInput,
  opts: Wave5RequestOptions = {},
): Promise<LinkMailToStoryResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    `/api/v1/stories/${encodeURIComponent(storyId)}/link`,
    input,
    opts,
  )
  const story = normalizeLivingStory(raw.story ?? raw.item)
  return {
    linked: raw.linked !== false,
    ...(story ? { story } : {}),
  }
}

export async function mergeStories(
  targetStoryId: string,
  sourceStoryId: string,
  opts: Wave5RequestOptions = {},
): Promise<MergeStoriesResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    `/api/v1/stories/${encodeURIComponent(targetStoryId)}/merge`,
    { source_story_id: sourceStoryId },
    opts,
  )
  const story = normalizeLivingStory(raw.story ?? raw.item)
  return {
    merged: raw.merged !== false,
    ...(story ? { story } : {}),
  }
}

// ---------------------------------------------------------------------------
// Self-Improving Template Parser API (R3-22)
// ---------------------------------------------------------------------------

export async function listParserTemplates(
  opts: Wave5RequestOptions = {},
): Promise<ListParserTemplatesResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'GET',
    '/api/v1/parser/templates',
    undefined,
    opts,
  )
  const listRaw = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.templates)
      ? raw.templates
      : []
  const items = listRaw
    .map(normalizeParserTemplate)
    .filter((item): item is ParserTemplateItem => item !== null)
  const totalCount = typeof raw.total_count === 'number' && Number.isFinite(raw.total_count)
    ? raw.total_count
    : items.length
  return { items, total_count: totalCount }
}

export async function learnParserTemplate(
  input: LearnParserTemplateInput,
  opts: Wave5RequestOptions = {},
): Promise<LearnParserTemplateResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    '/api/v1/parser/templates/learn',
    input,
    opts,
  )
  const templateId = nonEmptyString(raw.template_id) ?? nonEmptyString(raw.id)
  const status = nonEmptyString(raw.status)
  return {
    learned: raw.learned !== false,
    ...(typeof raw.activated === 'boolean' ? { activated: raw.activated } : {}),
    ...(templateId ? { template_id: templateId } : {}),
    ...(status ? { status } : {}),
  }
}

export async function recordParserTemplateOverride(
  templateId: string,
  opts: Wave5RequestOptions = {},
): Promise<RecordParserTemplateOverrideResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    `/api/v1/parser/templates/${encodeURIComponent(templateId)}/override`,
    {},
    opts,
  )
  return {
    recorded: raw.recorded !== false,
    ...(typeof raw.drifted === 'boolean' ? { drifted: raw.drifted } : {}),
    ...(typeof raw.consecutive_overrides === 'number' && Number.isFinite(raw.consecutive_overrides)
      ? { consecutive_overrides: raw.consecutive_overrides }
      : {}),
  }
}

export async function deleteParserTemplate(
  templateId: string,
  opts: Wave5RequestOptions = {},
): Promise<DeleteParserTemplateResponse> {
  const raw = await requestWave5Json<Record<string, unknown>>(
    'DELETE',
    `/api/v1/parser/templates/${encodeURIComponent(templateId)}`,
    undefined,
    opts,
  )
  return {
    deleted: raw.deleted !== false,
  }
}
