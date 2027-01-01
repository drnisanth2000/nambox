// Typed web client helpers for Settings endpoints (/api/v1/settings/send-as and /api/v1/settings/ai-provider).
import { namboxFetch } from './http/transport'
import type { VerifiedSendAsIdentity } from './workflows'

export type AiProviderPreset = 'openrouter' | 'openai_compatible'

export interface SendAsIdentityInput {
  workspace: string
  address: string
  display_name?: string
}

export interface AiProviderConfigPublic {
  preset: AiProviderPreset
  base_url: string
  model: string
  has_api_key: boolean
}

export interface AiProviderConfigInput {
  preset: AiProviderPreset
  base_url: string
  model: string
  api_key?: string
  clear_api_key?: boolean
}

export interface AiProviderTestInput {
  preset?: AiProviderPreset
  base_url?: string
  model?: string
  api_key?: string
}

export interface AiProviderTestResult {
  ok: boolean
  status: number | null
  latency_ms: number
  message: string
}

function notifyUnauthorizedIf401(status: number): void {
  if (status === 401 && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:unauthorized'))
  }
}

async function requestSettingsJson<T>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  opts?: { silent401?: boolean },
): Promise<T> {
  const res = await namboxFetch(
    path,
    {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      ...(method === 'POST' || method === 'PUT' ? { body: JSON.stringify(body ?? {}) } : {}),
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
        : `Settings request failed (${res.status})`
    throw new Error(message)
  }
  return data as T
}

export async function fetchSendAsSettings(): Promise<VerifiedSendAsIdentity[]> {
  const data = await requestSettingsJson<{ identities?: VerifiedSendAsIdentity[] }>(
    'GET',
    '/api/v1/settings/send-as',
  )
  return data.identities ?? []
}

export async function saveSendAsSettings(
  identities: SendAsIdentityInput[],
): Promise<VerifiedSendAsIdentity[]> {
  const data = await requestSettingsJson<{ identities?: VerifiedSendAsIdentity[] }>(
    'POST',
    '/api/v1/settings/send-as',
    { identities },
  )
  return data.identities ?? []
}

export async function fetchAiProviderSettings(): Promise<AiProviderConfigPublic> {
  return requestSettingsJson<AiProviderConfigPublic>('GET', '/api/v1/settings/ai-provider')
}

export async function saveAiProviderSettings(
  input: AiProviderConfigInput,
): Promise<AiProviderConfigPublic> {
  return requestSettingsJson<AiProviderConfigPublic>('POST', '/api/v1/settings/ai-provider', input)
}

export async function testAiProviderSettings(
  input: AiProviderTestInput = {},
): Promise<AiProviderTestResult> {
  return requestSettingsJson<AiProviderTestResult>('POST', '/api/v1/settings/ai-provider/test', input)
}

export interface SavedAiProviderPublic {
  id: string
  nickname: string
  preset: AiProviderPreset
  base_url: string
  model: string
  has_api_key: boolean
  is_active: boolean
  is_paraphraser: boolean
  is_decision?: boolean
}

export interface AiProvidersListResponse {
  providers: SavedAiProviderPublic[]
  active_id: string | null
  paraphraser_provider_id: string | null
  decision_provider_id?: string | null
  patient_local_only?: boolean
  max_providers: number
}

export type AiProvidersListPublic = AiProvidersListResponse

export interface SaveSavedAiProviderInput {
  id?: string
  nickname: string
  preset: AiProviderPreset
  base_url: string
  model: string
  api_key?: string
  clear_api_key?: boolean
  set_active?: boolean
  set_paraphraser?: boolean
  set_decision?: boolean
}

export async function fetchAiProvidersList(opts?: { silent401?: boolean }): Promise<AiProvidersListResponse> {
  return requestSettingsJson<AiProvidersListResponse>('GET', '/api/v1/settings/ai-providers', undefined, opts)
}

export async function saveSavedAiProvider(
  input: SaveSavedAiProviderInput,
): Promise<AiProvidersListResponse> {
  return requestSettingsJson<AiProvidersListResponse>('POST', '/api/v1/settings/ai-providers', input)
}

export async function activateSavedAiProvider(
  id: string,
  role: 'primary' | 'paraphraser' = 'primary',
): Promise<AiProvidersListResponse> {
  return requestSettingsJson<AiProvidersListResponse>(
    'POST',
    `/api/v1/settings/ai-providers/${encodeURIComponent(id)}/activate`,
    { role },
  )
}

export async function setDecisionAiProvider(id: string): Promise<AiProvidersListResponse> {
  return requestSettingsJson<AiProvidersListResponse>(
    'POST',
    `/api/v1/settings/ai-providers/${encodeURIComponent(id)}/decision`,
    {},
  )
}

export async function setPatientLocalOnly(enabled: boolean): Promise<{ patient_local_only: boolean }> {
  return requestSettingsJson<{ patient_local_only: boolean }>(
    'POST',
    '/api/v1/settings/ai-providers/patient-policy',
    { patient_local_only: enabled },
  )
}

export async function testSavedAiProviderById(id: string): Promise<AiProviderTestResult> {
  return requestSettingsJson<AiProviderTestResult>(
    'POST',
    `/api/v1/settings/ai-providers/${encodeURIComponent(id)}/test`,
    {},
  )
}

export async function deleteSavedAiProvider(id: string): Promise<AiProvidersListResponse> {
  return requestSettingsJson<AiProvidersListResponse>(
    'DELETE',
    `/api/v1/settings/ai-providers/${encodeURIComponent(id)}`,
  )
}

export interface TaxonomyItem {
  id: string
  name: string
  color: string
  archived: boolean
}

export interface RecipientProfile {
  id: string
  email_addresses: string[]
  display_label: string
  ai_alias: string
  ai_role: string
  default_workspace?: string
  filing_subfolder?: string
}

export interface TaxonomyConfig {
  workspaces: TaxonomyItem[]
  tags: TaxonomyItem[]
  nb_labels: TaxonomyItem[]
  recipient_profiles?: RecipientProfile[]
}

export async function fetchTaxonomySettings(): Promise<TaxonomyConfig> {
  return requestSettingsJson<TaxonomyConfig>('GET', '/api/v1/settings/taxonomy')
}

export async function saveTaxonomySettings(config: TaxonomyConfig): Promise<TaxonomyConfig> {
  const saved = await requestSettingsJson<TaxonomyConfig>('POST', '/api/v1/settings/taxonomy', config)
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:taxonomy-updated'))
  }
  return saved
}

export interface AddTaxonomyItemResponse {
  item: TaxonomyItem
  taxonomy: TaxonomyConfig
  created: boolean
}

export async function addTaxonomyItem(
  group: 'workspaces' | 'nb_labels' | 'tags',
  label: string,
  color?: string,
): Promise<TaxonomyConfig> {
  const res = await requestSettingsJson<AddTaxonomyItemResponse>('POST', '/api/v1/settings/taxonomy/item', {
    group,
    name: label,
    label,
    ...(color ? { color } : {}),
  })
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('nambox:taxonomy-updated'))
  }
  return res.taxonomy
}

export interface AiPromptsConfig {
  system_prompt: string
  email_prompt: string
  quick_capture_prompt: string
}

export interface AiPromptsResponse {
  prompts: AiPromptsConfig
  defaults: AiPromptsConfig
  locked_guardrails: string
  max_length: number
}

export async function fetchAiPrompts(): Promise<AiPromptsResponse> {
  return requestSettingsJson<AiPromptsResponse>('GET', '/api/v1/settings/ai-prompts')
}

export async function saveAiPrompts(input: Partial<AiPromptsConfig>): Promise<AiPromptsResponse> {
  return requestSettingsJson<AiPromptsResponse>('PUT', '/api/v1/settings/ai-prompts', input)
}

export async function resetAiPrompts(): Promise<AiPromptsResponse> {
  return requestSettingsJson<AiPromptsResponse>('POST', '/api/v1/settings/ai-prompts/reset', {})
}

