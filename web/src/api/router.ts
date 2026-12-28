// GB6 typed client helpers for Smart Router status, 3-way blind Study, and Workspace Context Cards.
import type { MailChoice } from './contract'
import { namboxFetch } from './http/transport'

export type ThreeWayEngineKey = 'generative_llm' | 'decision_model' | 'local_ml_rules'
export type OptionLabel = 'Option A' | 'Option B' | 'Option C'
export type ThreeWayEngineStatus =
  | 'completed'
  | 'paused'
  | 'declined'
  | 'unsent'
  | 'error'
  | 'leak_blocked'

export interface RouterStatusSnapshot {
  shadow_mode: boolean
  ml_threshold: number
  dm_threshold: number
  zdr_enforced: true
  pinned_decision_model: string
  pinned_generative_model: string
  ml_override_count: number
  dm_override_count: number
  ml_consecutive_overrides: number
  dm_consecutive_overrides: number
  drift_alert: boolean
  last_drift_tighten_at: string | null
}

export interface ThreeWayOptionCard {
  label: OptionLabel
  engine: ThreeWayEngineKey | null
  status: ThreeWayEngineStatus | 'unavailable'
  choice: MailChoice | null
  matched: boolean | null
  latency_ms: number | null
  cost_micros: number | null
}

export interface ThreeWayOutcomes {
  generative_llm_matched: boolean | null
  decision_model_matched: boolean | null
  local_ml_rules_matched: boolean | null
}

export interface ThreeWayDeviationRecord {
  engine: ThreeWayEngineKey
  status: Exclude<ThreeWayEngineStatus, 'completed'>
  reason: string
  recorded_at: string
}

export interface ThreeWayStudyCard {
  mail_id: string
  in_study: boolean
  study_mode: 'three_way'
  blind_all: boolean
  decided: boolean
  options: [ThreeWayOptionCard, ThreeWayOptionCard, ThreeWayOptionCard] | null
  outcomes: ThreeWayOutcomes | null
  option_map: Record<OptionLabel, ThreeWayEngineKey> | null
  chosen_option: OptionLabel | 'edited' | 'custom' | null
  protocol_deviations: ThreeWayDeviationRecord[]
}

export interface EngineScorecardSummary {
  matched: number
  missed: number
  skipped: number
  match_rate: number | null
  median_latency_ms: number | null
  total_cost_micros: number
}

export interface EightSubsetMatrix {
  all_three: number
  gen_and_decision: number
  gen_and_ml: number
  decision_and_ml: number
  only_gen: number
  only_decision: number
  only_ml: number
  none: number
}

export interface ThreeWayScorecard {
  total_enrolled: number
  total_decided: number
  complete_three_engine_rows: number
  incomplete_rows: number
  per_engine: Record<ThreeWayEngineKey, EngineScorecardSummary>
  eight_subset_matrix: EightSubsetMatrix
  complete_denominator: number
  total_cost_micros: number
  protocol_deviation_count: number
  denominator_note: string
}

export interface WorkspaceContextCard {
  id: string
  version_id: string
  workspace_key: string
  title: string
  summary: string
  pinned_facts: string[]
  word_count: number
  updated_by_owner: boolean
  updated_at: string
}

export interface SaveContextCardRequest {
  workspace_key: string
  title: string
  summary: string
  pinned_facts: string[]
}

export class ContextCardPiiBlockedError extends Error {
  readonly status = 422
  readonly code = 'context_card_pii_blocked'
  readonly hits: string[]

  constructor(message: string, hits: string[]) {
    super(message)
    this.name = 'ContextCardPiiBlockedError'
    this.hits = hits
  }
}

export interface RouterApiClientOptions {
  baseUrl?: string
  fetch?: typeof globalThis.fetch
}

async function requestJson<T>(
  opts: RouterApiClientOptions,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '')
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args))
  const res = await namboxFetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  }, { fetchImpl: fetchFn, readOnly: method === 'GET' })
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = {}
    }
  }
  if (!res.ok) {
    const code = typeof parsed.code === 'string' ? parsed.code : `http_${res.status}`
    const message = typeof parsed.message === 'string' ? parsed.message : `Request failed (${res.status})`
    if (res.status === 422 && code === 'context_card_pii_blocked') {
      const hits = Array.isArray(parsed.hits)
        ? parsed.hits.filter((x): x is string => typeof x === 'string')
        : []
      throw new ContextCardPiiBlockedError(message, hits)
    }
    throw new Error(message)
  }
  return parsed as T
}

export function fetchRouterStatus(opts: RouterApiClientOptions = {}): Promise<RouterStatusSnapshot> {
  return requestJson<RouterStatusSnapshot>(opts, 'GET', '/router/status')
}

export function fetchStudyScorecard(opts: RouterApiClientOptions = {}): Promise<ThreeWayScorecard> {
  return requestJson<ThreeWayScorecard>(opts, 'GET', '/study/scorecard')
}

export function fetchThreeWayCard(mailId: string, opts: RouterApiClientOptions = {}): Promise<ThreeWayStudyCard> {
  return requestJson<ThreeWayStudyCard>(opts, 'GET', `/study/${encodeURIComponent(mailId)}/three-way`)
}

export function decideThreeWayStudy(
  mailId: string,
  choice: MailChoice,
  idempotencyKey: string,
  chosenOption?: OptionLabel | 'edited' | 'custom',
  opts: RouterApiClientOptions = {},
): Promise<ThreeWayStudyCard> {
  return requestJson<ThreeWayStudyCard>(
    opts,
    'POST',
    `/study/${encodeURIComponent(mailId)}/three-way/decide`,
    { choice, ...(chosenOption ? { chosen_option: chosenOption } : {}) },
    { 'Idempotency-Key': idempotencyKey },
  )
}

export function fetchContextCards(opts: RouterApiClientOptions = {}): Promise<WorkspaceContextCard[]> {
  return requestJson<WorkspaceContextCard[]>(opts, 'GET', '/context-cards')
}

export function saveContextCard(
  input: SaveContextCardRequest,
  opts: RouterApiClientOptions = {},
): Promise<WorkspaceContextCard> {
  return requestJson<WorkspaceContextCard>(opts, 'POST', '/context-cards', input)
}
