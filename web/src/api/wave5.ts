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
  match_reasons?: string[]
  reason?: string
}

export interface CreateStoryInput {
  title: string
  vendor?: string
  reference_no?: string
  story_summary?: string
  /** Legacy alias mapped to server `story_summary`. */
  summary?: string
  workspace?: string
  filing_folder?: string
  amount_inr?: number
  initial_mail_id?: string
  /** Legacy alias mapped to server `initial_mail_id`. */
  mail_id?: string
}

export interface LinkMailToStoryInput {
  mail_id: string
  filing_folder?: string
  summary_update?: string
  /** Legacy alias mapped to server `summary_update`. */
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

export type ParserTemplateDisposition = 'keep' | 'archive' | 'bin' | 'unsubscribe'

export interface ParserTemplateItem {
  id: string
  fingerprint: string
  sender_domain?: string | null
  subject_pattern?: string | null
  status: 'pending' | 'active' | 'demoted' | string
  workspace?: string | null
  workspaces: string[]
  disposition?: string | null
  tags: string[]
  filing_folder?: string | null
  approved_count: number
  example_count: number
  override_count: number
  consecutive_overrides: number
  backtest_passed?: boolean
  updated_at?: string
  created_at?: string
}

export interface ListParserTemplatesResponse {
  items: ParserTemplateItem[]
  total_count: number
}

export interface LearnParserTemplateInput {
  record_id: string
  workspace?: string
  workspaces?: string[]
  tags?: string[]
  disposition: ParserTemplateDisposition
  filing_folder?: string
  known_names?: string[]
}

export interface LearnParserTemplateResponse {
  learned: boolean
  synthesized: boolean
  backtest_passed: boolean
  activated?: boolean
  template_id?: string
  status?: string
  template?: ParserTemplateItem | null
}

export interface RecordParserTemplateOverrideResponse {
  recorded: boolean
  demoted: boolean
  drifted?: boolean
  consecutive_overrides?: number
  template?: ParserTemplateItem | null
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
// Normalizers & Pure Helpers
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

function parseJsonObject(val: unknown): Record<string, unknown> | null {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>
  }
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed: unknown = JSON.parse(val)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return null
    }
  }
  return null
}

function normalizeLinkedMail(raw: unknown): StoryLinkedMail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const mailId = nonEmptyString(r.mail_id) ?? nonEmptyString(r.record_id) ?? nonEmptyString(r.id)
  if (!mailId) return null
  const subject = nonEmptyString(r.subject) ?? nonEmptyString(r.title) ?? 'Untitled email'
  const sender = nonEmptyString(r.sender) ?? nonEmptyString(r.from) ?? 'Unknown sender'
  // Exact server field is `occurred_at` (StoryTimelineItem) — read it first!
  const timestamp = nonEmptyString(r.occurred_at)
    ?? nonEmptyString(r.timestamp)
    ?? nonEmptyString(r.received_at)
    ?? nonEmptyString(r.sent_at)
    ?? nonEmptyString(r.created_at)
    ?? ''
  const summary = nonEmptyString(r.kept_summary) ?? nonEmptyString(r.summary)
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

  // Exact server field is `items` (StorySummary) — read it first!
  const rawTimeline = Array.isArray(r.items)
    ? r.items
    : Array.isArray(r.linked_mails)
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
  // Exact server fields are `story_summary` and `story_status` — read them first!
  const summary = nonEmptyString(r.story_summary)
    ?? nonEmptyString(r.living_summary)
    ?? nonEmptyString(r.summary)
    ?? nonEmptyString(r.kept_summary)
  const status = nonEmptyString(r.story_status) ?? nonEmptyString(r.status) ?? 'open'
  const rawWorkspaces = normalizeStringArray(r.workspaces)
  const workspace = nonEmptyString(r.workspace) ?? rawWorkspaces[0] ?? null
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
  if (outer.matched === false || outer.suggested === false) return null

  const candidate = (outer.suggestion && typeof outer.suggestion === 'object' && !Array.isArray(outer.suggestion))
    ? (outer.suggestion as Record<string, unknown>)
    : (outer.match && typeof outer.match === 'object' && !Array.isArray(outer.match))
      ? (outer.match as Record<string, unknown>)
      : (outer.story && typeof outer.story === 'object' && !Array.isArray(outer.story))
        ? (outer.story as Record<string, unknown>)
        : outer

  if (candidate.matched === false || candidate.suggested === false) return null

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
  const matchReasons = normalizeStringArray(outer.match_reasons ?? candidate.match_reasons)
  const reason = nonEmptyString(candidate.reason)
    ?? nonEmptyString(outer.reason)
    ?? (matchReasons.length > 0 ? matchReasons.join(', ') : null)

  return {
    story_id: storyId,
    title,
    vendor,
    reference_no: referenceNo,
    filing_folder: filingFolder,
    ...(confidence !== undefined ? { confidence } : {}),
    ...(matchReasons.length > 0 ? { match_reasons: matchReasons } : {}),
    ...(reason ? { reason } : {}),
  }
}

/**
 * Extracts an embedded `story_link_suggestion` from a mail record's `fields`,
 * supporting both direct `fields.story_link_suggestion` and JSON-stringified `fields.ai_suggestion`.
 */
export function extractEmbeddedStorySuggestion(fields: Record<string, unknown>): StorySuggestion | null {
  const direct = normalizeStorySuggestion(fields.story_link_suggestion)
  if (direct) return direct
  const aiObj = parseJsonObject(fields.ai_suggestion)
  if (aiObj && aiObj.story_link_suggestion !== undefined) {
    return normalizeStorySuggestion(aiObj.story_link_suggestion)
  }
  return null
}

export function extractSuggestedFilingFolder(fields: Record<string, unknown>): string | null {
  for (const raw of [fields.rule_suggestion, fields.ai_suggestion, fields.parser_template_suggestion, fields.ai_proposal]) {
    const obj = parseJsonObject(raw)
    if (!obj) continue
    const folder = nonEmptyString(obj.filing_folder)
    if (folder) return folder
  }
  return null
}

function sortedNormalizedSetEquals(a: readonly string[], b: readonly string[]): boolean {
  const norm = (arr: readonly string[]) =>
    Array.from(new Set(arr.map((s) => s.trim().toLowerCase()).filter(Boolean))).sort()
  const na = norm(a)
  const nb = norm(b)
  if (na.length !== nb.length) return false
  for (let i = 0; i < na.length; i += 1) {
    if (na[i] !== nb[i]) return false
  }
  return true
}

/**
 * R3-22 (D19): Detects whether the owner's approved workspaces, tags, filing folder, or disposition
 * overrides a `parser_template` suggestion stored in `fields.rule_suggestion` (or fallback
 * `fields.ai_suggestion`). Returns the overridden `template_id`, or `null` when unchanged.
 */
export function detectOverriddenParserTemplateId(
  fields: Record<string, unknown>,
  approvedWorkspaces: readonly string[],
  effectiveDisposition: ParserTemplateDisposition,
  approvedTags?: readonly string[],
  approvedFilingFolder?: string | null,
): string | null {
  const ruleObj = parseJsonObject(fields.rule_suggestion)
  const aiObj = parseJsonObject(fields.ai_suggestion)
  const legacyTplObj = parseJsonObject(fields.parser_template_suggestion)
  const legacyAiObj = parseJsonObject(fields.ai_proposal)

  const candidates = [ruleObj, aiObj, legacyTplObj, legacyAiObj].filter(
    (c): c is Record<string, unknown> => c !== null,
  )

  let matchedSuggestion: Record<string, unknown> | null = null
  let templateId = nonEmptyString(fields.parser_template_id) ?? ''

  for (const cand of candidates) {
    const cid = nonEmptyString(cand.template_id) ?? nonEmptyString(cand.parser_template_id)
    if (cid) {
      templateId = cid
      matchedSuggestion = cand
      break
    }
  }
  if (!templateId) return null
  if (!matchedSuggestion && candidates.length > 0) {
    matchedSuggestion = candidates[0]!
  }

  const rawSuggestedWorkspaces = matchedSuggestion ? normalizeStringArray(matchedSuggestion.workspaces) : []
  const singleSuggestedWs = matchedSuggestion ? nonEmptyString(matchedSuggestion.workspace) : null
  const suggestedWorkspaces = rawSuggestedWorkspaces.length > 0
    ? rawSuggestedWorkspaces
    : (singleSuggestedWs ? [singleSuggestedWs] : [])
  const suggestedDisp = matchedSuggestion ? (nonEmptyString(matchedSuggestion.disposition)?.toLowerCase() ?? '') : ''
  const hasSuggestedTags = Boolean(matchedSuggestion && Array.isArray(matchedSuggestion.tags))
  const suggestedTags = matchedSuggestion ? normalizeStringArray(matchedSuggestion.tags) : []
  const suggestedFolder = matchedSuggestion ? (nonEmptyString(matchedSuggestion.filing_folder) ?? '') : ''

  const wsOverridden = suggestedWorkspaces.length > 0
    && !sortedNormalizedSetEquals(suggestedWorkspaces, approvedWorkspaces)
  const dispOverridden = Boolean(suggestedDisp && suggestedDisp !== effectiveDisposition)
  const tagsOverridden = approvedTags !== undefined
    && (hasSuggestedTags || suggestedTags.length > 0)
    && !sortedNormalizedSetEquals(suggestedTags, approvedTags)
  const folderOverridden = approvedFilingFolder !== undefined
    && Boolean(suggestedFolder)
    && (approvedFilingFolder ?? '').trim().toLowerCase() !== suggestedFolder.toLowerCase()

  return wsOverridden || dispOverridden || tagsOverridden || folderOverridden ? templateId : null
}

function normalizeParserTemplate(raw: unknown): ParserTemplateItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = nonEmptyString(r.id) ?? nonEmptyString(r.template_id)
  if (!id) return null
  // Exact server fields: `fingerprint_key`, `workspaces`, `example_count` (with legacy fallbacks)
  const fingerprint = nonEmptyString(r.fingerprint_key) ?? nonEmptyString(r.fingerprint) ?? ''
  const workspaces = normalizeStringArray(r.workspaces)
  const workspace = workspaces[0] ?? nonEmptyString(r.workspace)
  const exampleCount = typeof r.example_count === 'number' && Number.isFinite(r.example_count)
    ? r.example_count
    : typeof r.approved_count === 'number' && Number.isFinite(r.approved_count)
      ? r.approved_count
      : 0
  const consecutiveOverrides = typeof r.consecutive_overrides === 'number' && Number.isFinite(r.consecutive_overrides)
    ? r.consecutive_overrides
    : 0
  const overrideCount = typeof r.override_count === 'number' && Number.isFinite(r.override_count)
    ? r.override_count
    : consecutiveOverrides

  return {
    id,
    fingerprint,
    sender_domain: nonEmptyString(r.sender_domain),
    subject_pattern: nonEmptyString(r.subject_pattern),
    status: nonEmptyString(r.status) ?? 'pending',
    workspace,
    workspaces: workspaces.length > 0 ? workspaces : (workspace ? [workspace] : []),
    disposition: nonEmptyString(r.disposition),
    tags: normalizeStringArray(r.tags),
    filing_folder: nonEmptyString(r.filing_folder),
    approved_count: exampleCount,
    example_count: exampleCount,
    override_count: overrideCount,
    consecutive_overrides: consecutiveOverrides,
    ...(typeof r.backtest_passed === 'boolean' ? { backtest_passed: r.backtest_passed } : {}),
    ...(nonEmptyString(r.updated_at) ? { updated_at: nonEmptyString(r.updated_at)! } : {}),
    ...(nonEmptyString(r.created_at) ? { created_at: nonEmptyString(r.created_at)! } : {}),
  }
}

// ---------------------------------------------------------------------------
// Stories API (R3-19 / R3-20)
// ---------------------------------------------------------------------------

export async function listStories(
  q?: string,
  opts: Wave5RequestOptions & { limit?: number } = {},
): Promise<ListStoriesResponse> {
  const params = new URLSearchParams()
  const trimmed = typeof q === 'string' ? q.trim() : ''
  if (trimmed) params.set('q', trimmed)
  if (typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0) {
    params.set('limit', String(Math.floor(opts.limit)))
  }
  const qs = params.toString()
  const path = qs ? `/api/v1/stories?${qs}` : '/api/v1/stories'
  const raw = await requestWave5Json<Record<string, unknown>>('GET', path, undefined, opts)
  const listRaw = Array.isArray(raw.stories)
    ? raw.stories
    : Array.isArray(raw.items)
      ? raw.items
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
  const storySummary = input.story_summary ?? input.summary
  const initialMailId = input.initial_mail_id ?? input.mail_id
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  const payload: Record<string, unknown> = {
    title: input.title,
    ...(input.vendor ? { vendor: input.vendor } : {}),
    ...(input.reference_no ? { reference_no: input.reference_no } : {}),
    ...(storySummary ? { story_summary: storySummary } : {}),
    ...(workspace ? { workspace } : {}),
    ...(input.filing_folder ? { filing_folder: input.filing_folder } : {}),
    ...(typeof input.amount_inr === 'number' ? { amount_inr: input.amount_inr } : {}),
    ...(initialMailId ? { initial_mail_id: initialMailId } : {}),
  }
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    '/api/v1/stories',
    payload,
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
  const summaryUpdate = input.summary_update ?? input.summary
  const payload: Record<string, unknown> = {
    mail_id: input.mail_id,
    ...(input.filing_folder ? { filing_folder: input.filing_folder } : {}),
    ...(summaryUpdate ? { summary_update: summaryUpdate } : {}),
  }
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    `/api/v1/stories/${encodeURIComponent(storyId)}/link`,
    payload,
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
  const listRaw = Array.isArray(raw.templates)
    ? raw.templates
    : Array.isArray(raw.items)
      ? raw.items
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
  const payload: Record<string, unknown> = {
    record_id: input.record_id,
    disposition: input.disposition,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    ...(input.workspaces ? { workspaces: input.workspaces } : {}),
    ...(input.tags ? { tags: input.tags } : {}),
    ...(input.filing_folder ? { filing_folder: input.filing_folder } : {}),
    ...(input.known_names ? { known_names: input.known_names } : {}),
  }
  const raw = await requestWave5Json<Record<string, unknown>>(
    'POST',
    '/api/v1/parser/templates/learn',
    payload,
    opts,
  )
  const template = normalizeParserTemplate(raw.template)
  const templateId = template?.id ?? nonEmptyString(raw.template_id) ?? nonEmptyString(raw.id)
  const status = template?.status ?? nonEmptyString(raw.status)
  const synthesized = Boolean(raw.synthesized)
  const backtestPassed = Boolean(raw.backtest_passed ?? template?.backtest_passed)
  const activated = typeof raw.activated === 'boolean'
    ? raw.activated
    : Boolean((synthesized && backtestPassed) || status === 'active')
  return {
    learned: raw.learned !== false,
    synthesized,
    backtest_passed: backtestPassed,
    activated,
    ...(templateId ? { template_id: templateId } : {}),
    ...(status ? { status } : {}),
    ...(template ? { template } : {}),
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
  const template = normalizeParserTemplate(raw.template)
  const demoted = Boolean(raw.demoted ?? raw.drifted ?? (template?.status === 'demoted'))
  const consecutiveOverrides = template?.consecutive_overrides
    ?? (typeof raw.consecutive_overrides === 'number' && Number.isFinite(raw.consecutive_overrides)
      ? raw.consecutive_overrides
      : undefined)
  return {
    recorded: raw.recorded !== false,
    demoted,
    drifted: demoted,
    ...(consecutiveOverrides !== undefined ? { consecutive_overrides: consecutiveOverrides } : {}),
    ...(template ? { template } : {}),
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
