// Staging QA (#3, #10): Tenant-scoped Settings configuration for per-workspace Send-As
// addresses and OpenAI-compatible AI provider endpoints.
// Persists under existing SecretStore (AES-256-GCM + tenant RLS + audit_events) — zero DB migrations.
import { lookup as dnsLookupAll } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ApiError } from '../../../web/src/api/errors.js';
import { checkLeak } from '../ai/leak/leak.js';
import {
  DEFAULT_AI_PROMPTS,
  MAX_AI_PROMPT_LENGTH,
  type AiPromptsConfig,
} from '../ai/live/prompts.js';
import type { Actor } from '../db/records.js';
import type { VerifiedSendAsIdentity } from '../extractors/composeEmail.js';

export const SEND_AS_SECRET_KEY = 'send_as_identities';
export const AI_PROVIDER_CONFIG_SECRET_KEY = 'ai_provider_config';
export const AI_PROVIDER_API_KEY_SECRET_KEY = 'ai_provider_api_key';
export const AI_PROVIDERS_LIST_SECRET_KEY = 'ai_providers_list';
export const OPENROUTER_API_KEY_SECRET_KEY = 'openrouter_api_key';
export const TAXONOMY_CONFIG_SECRET_KEY = 'taxonomy_config';
export const PDF_UNLOCK_SETTINGS_SECRET_KEY = 'pdf_unlock_settings';
export const PDF_UNLOCK_PASSWORD_KEY_PREFIX = 'pdf_unlock_pw_';
export const GDRIVE_READONLY_SETTINGS_SECRET_KEY = 'gdrive_readonly_optin_settings';
export const AI_PROMPTS_SETTINGS_SECRET_KEY = 'ai_prompts_settings';

export interface PdfUnlockSettingsPublic {
  /** W2-D4 opt-in flag (default `false` — Mac-only qpdf remains default). */
  allow_server_pdf_unlock: boolean;
}

export interface GDriveReadonlySettings {
  /** Explicit opt-in flag for Google Drive `drive.readonly` scope (default `false` — `drive.file` only). */
  allow_gdrive_readonly: boolean;
}

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
export const MAX_AI_PROVIDERS = 5;

export type AiProviderPreset = 'openrouter' | 'openai_compatible';

export interface SavedAiProviderPublic {
  id: string;
  nickname: string;
  preset: AiProviderPreset;
  base_url: string;
  model: string;
  has_api_key: boolean;
  is_active: boolean;
  is_paraphraser: boolean;
  is_decision: boolean;
}

export interface AiProvidersListPublic {
  active_id: string | null;
  paraphraser_provider_id: string | null;
  decision_provider_id: string | null;
  patient_local_only: boolean;
  providers: SavedAiProviderPublic[];
  max_providers: number;
}

export interface ResolvedAiProviderCredentials {
  id: string;
  nickname: string;
  preset: AiProviderPreset;
  base_url: string;
  model: string;
  api_key: string | null;
}

export interface TaxonomyItem {
  id: string;
  name: string;
  color: string;
  archived: boolean;
  aliases?: string[];
}

export interface RecipientProfile {
  id: string;
  email_addresses: string[];
  display_label: string;
  ai_alias: string;
  ai_role: string;
  default_workspace?: string;
  filing_subfolder?: string;
  archived?: boolean;
}

export interface MatchedRecipientProfile {
  profile: RecipientProfile;
  nb_label: string;
  default_workspace?: string;
  filing_subfolder?: string;
  ai_context_line: string;
}

export interface TaxonomyConfig {
  workspaces: TaxonomyItem[];
  tags: TaxonomyItem[];
  nb_labels: TaxonomyItem[];
  recipient_profiles?: RecipientProfile[];
}

export interface AiProviderConfigPublic {
  preset: AiProviderPreset;
  base_url: string;
  model: string;
  has_api_key: boolean;
}

export interface AiProviderTestResult {
  ok: boolean;
  status: number | null;
  latency_ms: number;
  message: string;
}

export interface SecretStoreLike {
  get(tenantId: string, name: string): Promise<string | null>;
  put(tenantId: string, name: string, value: string, actor: Actor): Promise<void>;
  remove(tenantId: string, name: string, actor: Actor): Promise<boolean>;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface SettingsConfigServiceOptions {
  secrets: SecretStoreLike;
  tenantId: string;
  /** Optional default OpenRouter model from environment when no config is saved yet. */
  defaultModel?: string;
  /** Optional callback fired whenever Send-As identities are saved so live in-memory checks stay in sync. */
  onSendAsUpdated?: (identities: readonly VerifiedSendAsIdentity[]) => void;
  /** Injectable fetch implementation for deterministic connection tests. */
  fetchImpl?: typeof fetch;
  /** Injectable DNS resolver for deterministic SSRF tests. */
  dnsLookup?: DnsLookupFn;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_SEND_AS_IDENTITIES = 50;
const TEST_TIMEOUT_MS = 8_000;

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'fd00:ec2::254',
  '0.0.0.0',
  '::',
]);

function normalizeHost(rawHostname: string): string {
  const lower = rawHostname.toLowerCase().replace(/\.+$/, '');
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

/** Extracts dotted IPv4 from IPv4-mapped IPv6 (`::ffff:a.b.c.d` or `::ffff:xxxx:yyyy`), or returns normalized IP. */
function normalizeResolvedIp(rawIp: string): string {
  const clean = normalizeHost(rawIp).split('%', 1)[0] ?? '';
  if (clean.startsWith('::ffff:')) {
    const rest = clean.slice('::ffff:'.length);
    if (isIP(rest) === 4) return rest;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1]!, 16);
      const lo = parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return clean;
}

function isBlockedSsrfHost(host: string): boolean {
  const normalized = normalizeResolvedIp(host);
  if (!normalized || BLOCKED_METADATA_HOSTS.has(normalized)) return true;
  // IPv4 link-local (169.254.0.0/16) — includes cloud instance metadata services
  if (normalized.startsWith('169.254.')) return true;
  // IPv4 unspecified 0.0.0.0/8
  if (normalized.startsWith('0.')) return true;
  // IPv6 link-local (fe80::/10)
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;
  // AWS IPv6 IMDS
  if (normalized === 'fd00:ec2::254') return true;
  return false;
}

function isLocalOrPrivateHost(host: string): boolean {
  const normalized = normalizeResolvedIp(host);
  if (normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized.endsWith('.local')) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return false;
}

function isLocalOrPrivateIp(ip: string): boolean {
  const normalized = normalizeResolvedIp(ip);
  if (normalized === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(normalized)) return true;
  return false;
}

/** Validates an AI provider base URL, blocking cloud metadata SSRF while permitting local Ollama/LM Studio/vLLM. */
export function validateAiProviderBaseUrl(rawUrl: unknown, preset: AiProviderPreset): string {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const effective = raw || (preset === 'openrouter' ? OPENROUTER_DEFAULT_BASE_URL : '');
  if (!effective) {
    throw new ApiError(422, 'invalid_params', 'Base URL is required for OpenAI-compatible endpoints');
  }
  if (effective.length > 500 || CONTROL_RE.test(effective)) {
    throw new ApiError(422, 'invalid_params', 'Base URL contains invalid characters or is too long');
  }
  let parsed: URL;
  try {
    parsed = new URL(effective);
  } catch {
    throw new ApiError(422, 'invalid_params', 'Base URL must be a valid http:// or https:// URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError(422, 'invalid_params', 'Base URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new ApiError(422, 'invalid_params', 'Base URL must not contain embedded credentials');
  }
  const host = normalizeHost(parsed.hostname);
  if (isBlockedSsrfHost(host)) {
    throw new ApiError(422, 'invalid_params', 'This endpoint host is blocked for security reasons');
  }
  if (preset === 'openrouter' && parsed.protocol !== 'https:') {
    throw new ApiError(422, 'invalid_params', 'OpenRouter endpoints must use https://');
  }
  if (parsed.protocol === 'http:' && !isLocalOrPrivateHost(host)) {
    throw new ApiError(
      422,
      'invalid_params',
      'Plain http:// is only allowed for localhost or private network endpoints; use https:// for remote hosts',
    );
  }
  if (parsed.search || parsed.hash) {
    throw new ApiError(422, 'invalid_params', 'Base URL must not include query parameters or fragments');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/** Validates a list of per-workspace verified Send-As identities. */
export function validateSendAsIdentities(raw: unknown): VerifiedSendAsIdentity[] {
  if (!Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'identities must be an array');
  }
  if (raw.length > MAX_SEND_AS_IDENTITIES) {
    throw new ApiError(422, 'invalid_params', `At most ${MAX_SEND_AS_IDENTITIES} Send-As addresses can be saved`);
  }
  const out: VerifiedSendAsIdentity[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiError(422, 'invalid_params', 'Each Send-As entry must be an object');
    }
    const obj = entry as Record<string, unknown>;
    const workspace = typeof obj.workspace === 'string' ? obj.workspace.trim() : '';
    const address = typeof obj.address === 'string' ? obj.address.trim().toLowerCase() : '';
    const rawDisplay = typeof obj.display_name === 'string' ? obj.display_name.trim() : '';

    if (!workspace || workspace.length > 60 || CONTROL_RE.test(workspace)) {
      throw new ApiError(422, 'invalid_params', 'Each Send-As entry requires a valid workspace name');
    }
    if (!address || address.length > 254 || CONTROL_RE.test(address) || !EMAIL_RE.test(address)) {
      throw new ApiError(422, 'invalid_params', `Invalid Send-As email address: "${address || '(empty)'}"`);
    }
    if (rawDisplay.length > 80 || CONTROL_RE.test(rawDisplay)) {
      throw new ApiError(422, 'invalid_params', 'Display name must be 80 characters or fewer without control characters');
    }
    const pairKey = `${workspace.toLowerCase()}::${address}`;
    if (seen.has(pairKey)) {
      throw new ApiError(422, 'invalid_params', `Duplicate Send-As address "${address}" for workspace "${workspace}"`);
    }
    seen.add(pairKey);
    out.push({
      workspace,
      address,
      display_name: rawDisplay || `${workspace} Mailbox`,
      verified: true,
    });
  }
  return out;
}

function validatePreset(raw: unknown): AiProviderPreset {
  if (raw === 'openrouter' || raw === 'openai_compatible') return raw;
  throw new ApiError(422, 'invalid_params', 'Provider preset must be "openrouter" or "openai_compatible"');
}

function validateModel(raw: unknown): string {
  const model = typeof raw === 'string' ? raw.trim() : '';
  if (!model || model.length > 200 || CONTROL_RE.test(model)) {
    throw new ApiError(422, 'invalid_params', 'Model name is required and must be 200 characters or fewer');
  }
  return model;
}

/**
 * Shared SSRF + DNS rebinding + plaintext-HTTP guard (Critical #3).
 * Validates URL syntax, resolves DNS, rejects empty results, blocks all metadata/loopback/hex-IPv4-mapped
 * SSRF targets, and blocks plain http:// endpoints resolving to public IPs.
 * Throws ApiError(422) for blocked/invalid URLs, or DnsLookupError for transient DNS failures.
 */
export class DnsLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DnsLookupError';
  }
}

export async function assertSafeOutboundUrl(
  rawBaseUrl: unknown,
  preset: AiProviderPreset,
  dnsLookup: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<string> {
  const baseUrl = validateAiProviderBaseUrl(rawBaseUrl, preset);
  const parsedTarget = new URL(baseUrl);
  const targetHost = normalizeHost(parsedTarget.hostname);

  let resolvedIps: string[];
  if (isIP(targetHost) !== 0) {
    resolvedIps = [targetHost];
  } else {
    try {
      const records = await dnsLookup(targetHost);
      resolvedIps = records.map((r) => r.address);
    } catch {
      throw new DnsLookupError('Could not reach the endpoint (DNS lookup failed).');
    }
    if (resolvedIps.length === 0) {
      throw new DnsLookupError('Could not reach the endpoint (DNS lookup returned no addresses).');
    }
  }

  for (const rawIp of resolvedIps) {
    const ip = normalizeResolvedIp(rawIp);
    if (isBlockedSsrfHost(ip)) {
      throw new ApiError(422, 'invalid_params', 'This endpoint resolves to a blocked address');
    }
    if (parsedTarget.protocol === 'http:' && !isLocalOrPrivateIp(ip)) {
      throw new ApiError(
        422,
        'invalid_params',
        'Plain http:// endpoints must resolve to localhost or a private network address',
      );
    }
  }
  return baseUrl;
}

/**
 * Tenant-scoped settings persistence for Send-As addresses and AI Provider config.
 * Stores all values encrypted via SecretStore under tenant RLS with non-null owner actor_id.
 */
export class SettingsConfigService {
  private readonly secrets: SecretStoreLike;
  private readonly tenantId: string;
  private readonly defaultModel: string;
  private readonly onSendAsUpdated: ((identities: readonly VerifiedSendAsIdentity[]) => void) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly dnsLookup: DnsLookupFn;
  private providerStateQueue: Promise<unknown> = Promise.resolve();
  private promptsStateQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: SettingsConfigServiceOptions) {
    this.secrets = opts.secrets;
    this.tenantId = opts.tenantId;
    this.defaultModel = opts.defaultModel?.trim() ?? '';
    this.onSendAsUpdated = opts.onSendAsUpdated;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.dnsLookup = opts.dnsLookup ?? ((hostname) => dnsLookupAll(hostname, { all: true }));
  }

  /** Serializes concurrent mutations to AI_PROVIDERS_LIST_SECRET_KEY so fields never clobber each other. */
  private serializeProviderState<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.providerStateQueue.then(fn, fn);
    this.providerStateQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Serializes concurrent mutations to AI_PROMPTS_SETTINGS_SECRET_KEY so partial updates never clobber each other. */
  private serializePromptsState<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.promptsStateQueue.then(fn, fn);
    this.promptsStateQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private get ownerActor(): Actor {
    return { id: this.tenantId, kind: 'owner' };
  }

  /** Returns configured per-workspace Send-As identities, or `[]` when unconfigured. */
  async getSendAsIdentities(): Promise<VerifiedSendAsIdentity[]> {
    const raw = await this.secrets.get(this.tenantId, SEND_AS_SECRET_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return validateSendAsIdentities(parsed);
    } catch {
      return [];
    }
  }

  /** Replaces the tenant's verified Send-As list and notifies live listeners. */
  async saveSendAsIdentities(raw: unknown): Promise<VerifiedSendAsIdentity[]> {
    const validated = validateSendAsIdentities(raw);
    if (validated.length === 0) {
      await this.secrets.remove(this.tenantId, SEND_AS_SECRET_KEY, this.ownerActor);
    } else {
      await this.secrets.put(this.tenantId, SEND_AS_SECRET_KEY, JSON.stringify(validated), this.ownerActor);
    }
    this.onSendAsUpdated?.(validated);
    return validated;
  }

  /** Returns public AI provider configuration (never returns the sealed API key). */
  async getAiProviderConfig(): Promise<AiProviderConfigPublic> {
    const raw = await this.secrets.get(this.tenantId, AI_PROVIDER_CONFIG_SECRET_KEY);
    let preset: AiProviderPreset = 'openrouter';
    let baseUrl = OPENROUTER_DEFAULT_BASE_URL;
    let model = this.defaultModel;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed.preset === 'openrouter' || parsed.preset === 'openai_compatible') {
          preset = parsed.preset;
        }
        if (typeof parsed.base_url === 'string' && parsed.base_url.trim()) {
          baseUrl = parsed.base_url.trim();
        }
        if (typeof parsed.model === 'string') {
          model = parsed.model.trim();
        }
      } catch {
        // Fall back to safe defaults if stored JSON is malformed.
      }
    }
    const primaryKey = await this.secrets.get(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY);
    const fallbackKey = !primaryKey && preset === 'openrouter'
      ? await this.secrets.get(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY)
      : null;
    const hasApiKey = Boolean((primaryKey ?? fallbackKey)?.trim());
    return {
      preset,
      base_url: baseUrl,
      model,
      has_api_key: hasApiKey,
    };
  }

  /** Validates and persists AI provider settings; seals any provided API key via SecretStore. */
  async saveAiProviderConfig(raw: unknown): Promise<AiProviderConfigPublic> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'AI provider settings must be a JSON object');
    }
    const body = raw as Record<string, unknown>;
    const preset = validatePreset(body.preset);
    const base_url = validateAiProviderBaseUrl(body.base_url, preset);
    const model = validateModel(body.model);

    if (body.api_key !== undefined && typeof body.api_key !== 'string') {
      throw new ApiError(422, 'invalid_params', 'api_key must be a string');
    }
    if (body.clear_api_key !== undefined && typeof body.clear_api_key !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'clear_api_key must be a boolean');
    }

    // Validate API key BEFORE writing config so an invalid key never leaves config partially saved.
    const trimmedKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    if (body.clear_api_key !== true && trimmedKey.length > 0) {
      if (trimmedKey.length > 512 || CONTROL_RE.test(trimmedKey)) {
        throw new ApiError(422, 'invalid_params', 'API key contains invalid characters or is too long');
      }
    }

    const prev = await this.getAiProviderConfig();
    let originChanged = false;
    if (prev.base_url) {
      try {
        originChanged = new URL(base_url).origin !== new URL(prev.base_url).origin;
      } catch {
        originChanged = true;
      }
    }

    await this.secrets.put(
      this.tenantId,
      AI_PROVIDER_CONFIG_SECRET_KEY,
      JSON.stringify({ preset, base_url, model }),
      this.ownerActor,
    );

    if (body.clear_api_key === true) {
      // Always delete both secrets regardless of preset so a stale openrouter_api_key can never resurrect.
      await this.secrets.remove(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, this.ownerActor);
      await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
    } else if (trimmedKey.length > 0) {
      await this.secrets.put(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, trimmedKey, this.ownerActor);
      if (preset === 'openrouter') {
        await this.secrets.put(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, trimmedKey, this.ownerActor);
      } else {
        await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
      }
    } else if (originChanged) {
      // Closing 2-step origin-change exfiltration: changing base_url origin without supplying a new key
      // automatically clears the previous provider's sealed API key(s).
      await this.secrets.remove(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, this.ownerActor);
      await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
    } else if (preset !== 'openrouter') {
      await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
    }

    // Major #7 & CR: Keep saved providers list synchronized with single-provider form edits.
    const rawList = await this.secrets.get(this.tenantId, AI_PROVIDERS_LIST_SECRET_KEY);
    if (rawList) {
      const listState = await this.readStoredProvidersState();
      if (listState.active_id) {
        const activeId = listState.active_id;
        const updatedProviders = listState.providers.map((p) =>
          p.id === activeId ? { ...p, preset, base_url, model } : p,
        );
        await this.secrets.put(
          this.tenantId,
          AI_PROVIDERS_LIST_SECRET_KEY,
          JSON.stringify({
            active_id: listState.active_id,
            paraphraser_provider_id: listState.paraphraser_provider_id,
            decision_provider_id: listState.decision_provider_id,
            patient_local_only: listState.patient_local_only,
            providers: updatedProviders,
          }),
          this.ownerActor,
        );
        if (body.clear_api_key === true) {
          await this.secrets.remove(this.tenantId, this.providerKeyName(activeId), this.ownerActor);
        } else if (trimmedKey.length > 0) {
          await this.secrets.put(this.tenantId, this.providerKeyName(activeId), trimmedKey, this.ownerActor);
        } else if (originChanged) {
          await this.secrets.remove(this.tenantId, this.providerKeyName(activeId), this.ownerActor);
        }
      } else {
        const restoredId = 'default';
        const restoredEntry = {
          id: restoredId,
          nickname: preset === 'openrouter' ? 'OpenRouter' : 'Custom OpenAI',
          preset,
          base_url,
          model,
        };
        await this.secrets.put(
          this.tenantId,
          AI_PROVIDERS_LIST_SECRET_KEY,
          JSON.stringify({
            active_id: restoredId,
            paraphraser_provider_id: null,
            decision_provider_id: null,
            patient_local_only: listState.patient_local_only,
            providers: [restoredEntry],
          }),
          this.ownerActor,
        );
        if (body.clear_api_key !== true && trimmedKey.length > 0) {
          await this.secrets.put(this.tenantId, this.providerKeyName(restoredId), trimmedKey, this.ownerActor);
        } else {
          await this.secrets.remove(this.tenantId, this.providerKeyName(restoredId), this.ownerActor);
        }
      }
    }

    return this.getAiProviderConfig();
  }

  /** Probes /models on a validated, SSRF-checked baseUrl with an explicit (possibly null) API key. */
  private async probeModelsEndpoint(
    baseUrl: string,
    preset: AiProviderPreset,
    apiKey: string | null,
  ): Promise<AiProviderTestResult> {
    let safeBaseUrl: string;
    try {
      safeBaseUrl = await assertSafeOutboundUrl(baseUrl, preset, this.dnsLookup);
    } catch (err) {
      if (err instanceof DnsLookupError) {
        return {
          ok: false,
          status: null,
          latency_ms: 0,
          message: err.message,
        };
      }
      throw err;
    }

    const targetUrl = `${safeBaseUrl}/models`;
    const startMs = Date.now();
    try {
      const res = await this.fetchImpl(targetUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      try {
        const latency_ms = Math.max(0, Date.now() - startMs);
        if (res.status >= 200 && res.status < 300) {
          return {
            ok: true,
            status: res.status,
            latency_ms,
            message: 'Connection succeeded — endpoint is reachable.',
          };
        }
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            status: res.status,
            latency_ms,
            message: 'Authentication failed — check your API key.',
          };
        }
        if (res.status >= 300 && res.status < 400) {
          return {
            ok: false,
            status: res.status,
            latency_ms,
            message: 'Endpoint returned a redirect — enter the final API base URL directly.',
          };
        }
        return {
          ok: false,
          status: res.status,
          latency_ms,
          message: `Endpoint responded with HTTP ${res.status}.`,
        };
      } finally {
        await res.body?.cancel().catch(() => {});
      }
    } catch {
      const latency_ms = Math.max(0, Date.now() - startMs);
      return {
        ok: false,
        status: null,
        latency_ms,
        message: 'Could not reach the endpoint (network error or timeout).',
      };
    }
  }

  /** Tests endpoint reachability cleanly without leaking API keys or upstream bodies. */
  async testAiProviderConnection(raw: unknown = {}): Promise<AiProviderTestResult> {
    if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
      throw new ApiError(422, 'invalid_params', 'Test payload must be a JSON object');
    }
    const body = (raw ?? {}) as Record<string, unknown>;
    const current = await this.getAiProviderConfig();
    const preset = body.preset !== undefined ? validatePreset(body.preset) : current.preset;
    const baseUrl = validateAiProviderBaseUrl(
      body.base_url !== undefined ? body.base_url : current.base_url,
      preset,
    );
    const parsedTarget = new URL(baseUrl);

    // Only attach the saved SecretStore API key when testing the SAME origin as the saved base_url.
    // Never forward a saved key to a different caller-supplied origin (prevents key exfiltration oracle).
    let apiKey: string | null = null;
    if (typeof body.api_key === 'string' && body.api_key.trim().length > 0) {
      apiKey = body.api_key.trim();
    } else if (current.base_url) {
      let savedOrigin: string | null = null;
      try {
        savedOrigin = new URL(current.base_url).origin;
      } catch {
        savedOrigin = null;
      }
      if (savedOrigin && parsedTarget.origin === savedOrigin) {
        const saved = await this.secrets.get(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY);
        const fallback = !saved && preset === 'openrouter'
          ? await this.secrets.get(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY)
          : null;
        apiKey = (saved ?? fallback)?.trim() || null;
      }
    }

    return this.probeModelsEndpoint(baseUrl, preset, apiKey);
  }

  async getTaxonomyConfig(): Promise<TaxonomyConfig> {
    const raw = await this.secrets.get(this.tenantId, TAXONOMY_CONFIG_SECRET_KEY);
    if (!raw) return cloneDefaultTaxonomy();
    try {
      const parsed = JSON.parse(raw) as unknown;
      return validateTaxonomyConfig(parsed);
    } catch {
      return cloneDefaultTaxonomy();
    }
  }

  async saveTaxonomyConfig(raw: unknown): Promise<TaxonomyConfig> {
    const config = validateTaxonomyConfig(raw);
    await this.secrets.put(
      this.tenantId,
      TAXONOMY_CONFIG_SECRET_KEY,
      JSON.stringify(config),
      this.ownerActor,
    );
    return config;
  }

  private providerKeyName(id: string): string {
    // CR #5066709940: Production SecretStore strictly validates key names against /^[a-z0-9_]+$/.
    const safe = id.toLowerCase().replace(/[^a-z0-9_]/g, '_');
    return `ai_provider_key_${safe}`;
  }

  private async readStoredProvidersState(): Promise<{
    active_id: string | null;
    paraphraser_provider_id: string | null;
    decision_provider_id: string | null;
    patient_local_only: boolean;
    providers: Array<{ id: string; nickname: string; preset: AiProviderPreset; base_url: string; model: string }>;
    fromLegacy: boolean;
  }> {
    const raw = await this.secrets.get(this.tenantId, AI_PROVIDERS_LIST_SECRET_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as {
          active_id?: unknown;
          paraphraser_provider_id?: unknown;
          decision_provider_id?: unknown;
          patient_local_only?: unknown;
          providers?: unknown;
        };
        const list = Array.isArray(parsed.providers)
          ? parsed.providers.filter((p): p is { id: string; nickname: string; preset: AiProviderPreset; base_url: string; model: string } => {
              if (!p || typeof p !== 'object') return false;
              const o = p as Record<string, unknown>;
              return typeof o.id === 'string'
                && typeof o.nickname === 'string'
                && (o.preset === 'openrouter' || o.preset === 'openai_compatible')
                && typeof o.base_url === 'string'
                && typeof o.model === 'string';
            })
          : [];
        const activeId = typeof parsed.active_id === 'string' && list.some((p) => p.id === parsed.active_id)
          ? parsed.active_id
          : (list[0]?.id ?? null);
        const paraphraserId = typeof parsed.paraphraser_provider_id === 'string' && list.some((p) => p.id === parsed.paraphraser_provider_id)
          ? parsed.paraphraser_provider_id
          : null;
        const decisionId = typeof parsed.decision_provider_id === 'string' && list.some((p) => p.id === parsed.decision_provider_id)
          ? parsed.decision_provider_id
          : null;
        const patientLocalOnly = parsed.patient_local_only === true;
        return {
          active_id: activeId,
          paraphraser_provider_id: paraphraserId,
          decision_provider_id: decisionId,
          patient_local_only: patientLocalOnly,
          providers: list.slice(0, MAX_AI_PROVIDERS),
          fromLegacy: false,
        };
      } catch {
        // Fall through to legacy migration
      }
    }
    const legacy = await this.getAiProviderConfig();
    if (legacy.model) {
      return {
        active_id: 'default',
        paraphraser_provider_id: null,
        decision_provider_id: null,
        patient_local_only: false,
        providers: [{
          id: 'default',
          nickname: legacy.preset === 'openrouter' ? 'OpenRouter' : 'Custom OpenAI',
          preset: legacy.preset,
          base_url: legacy.base_url,
          model: legacy.model,
        }],
        fromLegacy: true,
      };
    }
    return {
      active_id: null,
      paraphraser_provider_id: null,
      decision_provider_id: null,
      patient_local_only: false,
      providers: [],
      fromLegacy: false,
    };
  }

  private async resolveProviderKey(
    p: { id: string; preset: AiProviderPreset },
    allowLegacyFallback: boolean,
  ): Promise<string | null> {
    const perKey = await this.secrets.get(this.tenantId, this.providerKeyName(p.id));
    if (perKey?.trim()) return perKey.trim();
    // Qodo #1: Only fall back to legacy global keys before AI_PROVIDERS_LIST_SECRET_KEY exists.
    // Once the multi-provider list is persisted, each provider reads strictly from its own key slot.
    if (allowLegacyFallback && p.id === 'default') {
      const legacy = await this.secrets.get(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY);
      if (legacy?.trim()) return legacy.trim();
      if (p.preset === 'openrouter') {
        const orKey = await this.secrets.get(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY);
        if (orKey?.trim()) return orKey.trim();
      }
    }
    return null;
  }

  private async syncLegacyActiveProvider(
    active: { id: string; preset: AiProviderPreset; base_url: string; model: string } | null,
    resolvedKey: string | null,
  ): Promise<void> {
    if (!active) {
      await this.secrets.remove(this.tenantId, AI_PROVIDER_CONFIG_SECRET_KEY, this.ownerActor);
      await this.secrets.remove(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, this.ownerActor);
      await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
      return;
    }
    await this.secrets.put(
      this.tenantId,
      AI_PROVIDER_CONFIG_SECRET_KEY,
      JSON.stringify({ preset: active.preset, base_url: active.base_url, model: active.model }),
      this.ownerActor,
    );
    if (resolvedKey) {
      await this.secrets.put(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, resolvedKey, this.ownerActor);
      if (active.preset === 'openrouter') {
        await this.secrets.put(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, resolvedKey, this.ownerActor);
      } else {
        await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
      }
    } else {
      await this.secrets.remove(this.tenantId, AI_PROVIDER_API_KEY_SECRET_KEY, this.ownerActor);
      await this.secrets.remove(this.tenantId, OPENROUTER_API_KEY_SECRET_KEY, this.ownerActor);
    }
  }

  /** Lists up to 5 saved AI providers (R22 + R26 paraphraser + R3-10 decision slot + R3-09 patient_local_only) without echoing API keys. */
  async listAiProviders(): Promise<AiProvidersListPublic> {
    const state = await this.readStoredProvidersState();
    const providers: SavedAiProviderPublic[] = [];
    for (const p of state.providers) {
      const key = await this.resolveProviderKey(p, state.fromLegacy);
      providers.push({
        id: p.id,
        nickname: p.nickname,
        preset: p.preset,
        base_url: p.base_url,
        model: p.model,
        has_api_key: Boolean(key),
        is_active: state.active_id === p.id,
        is_paraphraser: state.paraphraser_provider_id === p.id,
        is_decision: state.decision_provider_id === p.id,
      });
    }
    return {
      active_id: state.active_id,
      paraphraser_provider_id: state.paraphraser_provider_id,
      decision_provider_id: state.decision_provider_id,
      patient_local_only: state.patient_local_only,
      providers,
      max_providers: MAX_AI_PROVIDERS,
    };
  }

  /** Returns whether Patient / Classified mail is restricted to local-only templates (R3-09, D12). */
  async getPatientLocalOnly(): Promise<boolean> {
    const state = await this.readStoredProvidersState();
    return state.patient_local_only;
  }

  /** Updates the Patient / Classified local-only toggle (R3-09, D12). */
  async setPatientLocalOnly(localOnly: boolean): Promise<AiProvidersListPublic> {
    return this.serializeProviderState(async () => {
      if (typeof localOnly !== 'boolean') {
        throw new ApiError(422, 'invalid_params', 'patient_local_only must be a boolean');
      }
      const state = await this.readStoredProvidersState();
      if (state.fromLegacy) {
        const legacyDefault = state.providers.find((p) => p.id === 'default');
        if (legacyDefault) {
          const defaultKey = await this.resolveProviderKey(legacyDefault, true);
          if (defaultKey) {
            await this.secrets.put(this.tenantId, this.providerKeyName('default'), defaultKey, this.ownerActor);
          }
        }
      }
      await this.secrets.put(
        this.tenantId,
        AI_PROVIDERS_LIST_SECRET_KEY,
        JSON.stringify({
          active_id: state.active_id,
          paraphraser_provider_id: state.paraphraser_provider_id,
          decision_provider_id: state.decision_provider_id,
          patient_local_only: localOnly,
          providers: state.providers,
        }),
        this.ownerActor,
      );
      return this.listAiProviders();
    });
  }

  /** Creates or updates a saved AI provider (max 5), sealing its API key via SecretStore (R22, R26). */
  async saveAiProvider(raw: unknown): Promise<AiProvidersListPublic> {
    return this.serializeProviderState(async () => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ApiError(422, 'invalid_params', 'Provider payload must be a JSON object');
      }
      const body = raw as Record<string, unknown>;
      const preset = validatePreset(body.preset ?? 'openai_compatible');
      const base_url = validateAiProviderBaseUrl(body.base_url, preset);
      const model = validateModel(body.model);
      const nickname = typeof body.nickname === 'string' ? body.nickname.trim() : '';
      if (!nickname || nickname.length > 50 || CONTROL_RE.test(nickname)) {
        throw new ApiError(422, 'invalid_params', 'Provider nickname is required (1-50 characters)');
      }
      if (body.api_key !== undefined && typeof body.api_key !== 'string') {
        throw new ApiError(422, 'invalid_params', 'api_key must be a string');
      }
      const trimmedKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
      if (trimmedKey.length > 512 || CONTROL_RE.test(trimmedKey)) {
        throw new ApiError(422, 'invalid_params', 'API key contains invalid characters or is too long');
      }

      const state = await this.readStoredProvidersState();
      const rawId = typeof body.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(body.id.trim())
        ? body.id.trim()
        : null;
      const existingIdx = rawId ? state.providers.findIndex((p) => p.id === rawId) : -1;
      if (existingIdx === -1 && state.providers.length >= MAX_AI_PROVIDERS) {
        throw new ApiError(422, 'invalid_params', `At most ${MAX_AI_PROVIDERS} AI providers can be saved`);
      }

      const id = rawId ?? `prov_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const prevProvider = existingIdx >= 0 ? state.providers[existingIdx]! : null;
      let originChanged = false;
      if (prevProvider) {
        try {
          originChanged = new URL(base_url).origin !== new URL(prevProvider.base_url).origin;
        } catch {
          originChanged = true;
        }
      }

      // If migrating from legacy single-provider config, copy default's key into its dedicated slot before writing list
      if (state.fromLegacy) {
        const legacyDefault = state.providers.find((p) => p.id === 'default');
        if (legacyDefault && id !== 'default') {
          const defaultKey = await this.resolveProviderKey(legacyDefault, true);
          if (defaultKey) {
            await this.secrets.put(this.tenantId, this.providerKeyName('default'), defaultKey, this.ownerActor);
          }
        }
      }

      const existingEffectiveKey = prevProvider && body.clear_api_key !== true && !originChanged
        ? await this.resolveProviderKey(prevProvider, state.fromLegacy)
        : null;

      const nextEntry = { id, nickname, preset, base_url, model };
      const nextProviders = existingIdx >= 0
        ? state.providers.map((p, i) => (i === existingIdx ? nextEntry : p))
        : [...state.providers, nextEntry];

      const setActive = body.set_active === true || state.active_id === null || state.active_id === id;
      const nextActiveId = setActive ? id : state.active_id;
      let nextParaphraserId = state.paraphraser_provider_id;
      if (body.set_paraphraser === true) nextParaphraserId = id;
      else if (body.set_paraphraser === false && nextParaphraserId === id) nextParaphraserId = null;
      let nextDecisionId = state.decision_provider_id;
      if (body.set_decision === true) nextDecisionId = id;
      else if (body.set_decision === false && nextDecisionId === id) nextDecisionId = null;
      const nextPatientLocalOnly = typeof body.patient_local_only === 'boolean'
        ? body.patient_local_only
        : state.patient_local_only;

      await this.secrets.put(
        this.tenantId,
        AI_PROVIDERS_LIST_SECRET_KEY,
        JSON.stringify({
          active_id: nextActiveId,
          paraphraser_provider_id: nextParaphraserId,
          decision_provider_id: nextDecisionId,
          patient_local_only: nextPatientLocalOnly,
          providers: nextProviders,
        }),
        this.ownerActor,
      );

      let effectiveKeyForThisProvider: string | null;
      if (body.clear_api_key === true) {
        await this.secrets.remove(this.tenantId, this.providerKeyName(id), this.ownerActor);
        effectiveKeyForThisProvider = null;
      } else if (trimmedKey.length > 0) {
        await this.secrets.put(this.tenantId, this.providerKeyName(id), trimmedKey, this.ownerActor);
        effectiveKeyForThisProvider = trimmedKey;
      } else if (originChanged) {
        await this.secrets.remove(this.tenantId, this.providerKeyName(id), this.ownerActor);
        effectiveKeyForThisProvider = null;
      } else {
        effectiveKeyForThisProvider = existingEffectiveKey;
        if (effectiveKeyForThisProvider) {
          await this.secrets.put(this.tenantId, this.providerKeyName(id), effectiveKeyForThisProvider, this.ownerActor);
        }
      }

      // Critical #2: Always sync legacy active keys to THIS provider's exact effective key (null clears old keys!)
      if (nextActiveId === id) {
        await this.syncLegacyActiveProvider(nextEntry, effectiveKeyForThisProvider);
      }

      return this.listAiProviders();
    });
  }

  /** Sets the active primary, optional paraphraser, or optional decision provider (R22, R26, R3-10). */
  async activateAiProvider(
    id: string,
    role: 'primary' | 'paraphraser' | 'decision' = 'primary',
  ): Promise<AiProvidersListPublic> {
    return this.serializeProviderState(async () => {
      const state = await this.readStoredProvidersState();
      const target = state.providers.find((p) => p.id === id);
      if (!target) {
        throw new ApiError(404, 'not_found', 'AI provider not found');
      }
      const nextActiveId = role === 'primary' ? id : state.active_id;
      const nextParaphraserId = role === 'paraphraser'
        ? (state.paraphraser_provider_id === id ? null : id)
        : state.paraphraser_provider_id;
      const nextDecisionId = role === 'decision'
        ? (state.decision_provider_id === id ? null : id)
        : state.decision_provider_id;

      const targetKey = role === 'primary' ? await this.resolveProviderKey(target, state.fromLegacy) : null;

      // CR #5066709945: If activating from legacy state (either primary or paraphraser), migrate default's key
      // into its per-provider slot BEFORE persisting AI_PROVIDERS_LIST_SECRET_KEY (which flips fromLegacy=false).
      if (state.fromLegacy) {
        const legacyDefault = state.providers.find((p) => p.id === 'default');
        if (legacyDefault) {
          const defaultKey = await this.resolveProviderKey(legacyDefault, true);
          if (defaultKey) {
            await this.secrets.put(this.tenantId, this.providerKeyName('default'), defaultKey, this.ownerActor);
          }
        }
      }

      await this.secrets.put(
        this.tenantId,
        AI_PROVIDERS_LIST_SECRET_KEY,
        JSON.stringify({
          active_id: nextActiveId,
          paraphraser_provider_id: nextParaphraserId,
          decision_provider_id: nextDecisionId,
          patient_local_only: state.patient_local_only,
          providers: state.providers,
        }),
        this.ownerActor,
      );

      if (role === 'primary') {
        if (targetKey) {
          await this.secrets.put(this.tenantId, this.providerKeyName(target.id), targetKey, this.ownerActor);
        }
        await this.syncLegacyActiveProvider(target, targetKey);
      }

      return this.listAiProviders();
    });
  }

  /** Deletes a saved AI provider and wipes its sealed API key from SecretStore (R22). */
  async deleteAiProvider(id: string): Promise<AiProvidersListPublic> {
    return this.serializeProviderState(async () => {
      const state = await this.readStoredProvidersState();
      const exists = state.providers.some((p) => p.id === id);
      if (!exists) {
        throw new ApiError(404, 'not_found', 'AI provider not found');
      }
      const nextProviders = state.providers.filter((p) => p.id !== id);
      const nextActiveId = state.active_id === id ? (nextProviders[0]?.id ?? null) : state.active_id;
      const nextParaphraserId = state.paraphraser_provider_id === id ? null : state.paraphraser_provider_id;
      const nextDecisionId = state.decision_provider_id === id ? null : state.decision_provider_id;

      const nextActive = nextActiveId ? (nextProviders.find((p) => p.id === nextActiveId) ?? null) : null;
      const nextActiveKey = state.active_id === id && nextActive
        ? await this.resolveProviderKey(nextActive, state.fromLegacy)
        : null;

      await this.secrets.remove(this.tenantId, this.providerKeyName(id), this.ownerActor);
      await this.secrets.put(
        this.tenantId,
        AI_PROVIDERS_LIST_SECRET_KEY,
        JSON.stringify({
          active_id: nextActiveId,
          paraphraser_provider_id: nextParaphraserId,
          decision_provider_id: nextDecisionId,
          patient_local_only: state.patient_local_only,
          providers: nextProviders,
        }),
        this.ownerActor,
      );
      if (state.active_id === id) {
        if (nextActive && nextActiveKey) {
          await this.secrets.put(this.tenantId, this.providerKeyName(nextActive.id), nextActiveKey, this.ownerActor);
        }
        await this.syncLegacyActiveProvider(nextActive, nextActiveKey);
      }
      return this.listAiProviders();
    });
  }

  /** Tests a saved provider by ID using ONLY its own sealed key (never falls back to another provider's key). */
  async testSavedAiProvider(id: string): Promise<AiProviderTestResult> {
    const state = await this.readStoredProvidersState();
    const target = state.providers.find((p) => p.id === id);
    if (!target) {
      throw new ApiError(404, 'not_found', 'AI provider not found');
    }
    const savedKey = await this.resolveProviderKey(target, state.fromLegacy);
    return this.probeModelsEndpoint(target.base_url, target.preset, savedKey);
  }

  /** Internal server-only helper to resolve credentials for primary, paraphraser, or decision provider. */
  async resolveActiveProviderCredentials(
    role: 'primary' | 'paraphraser' | 'decision' = 'primary',
  ): Promise<ResolvedAiProviderCredentials | null> {
    const state = await this.readStoredProvidersState();
    const targetId = role === 'decision'
      ? state.decision_provider_id
      : role === 'paraphraser'
        ? (state.paraphraser_provider_id ?? state.active_id)
        : state.active_id;
    if (!targetId) return null;
    const target = state.providers.find((p) => p.id === targetId);
    if (!target) return null;
    const apiKey = await this.resolveProviderKey(target, state.fromLegacy);
    return {
      ...target,
      api_key: apiKey,
    };
  }

  private sealedPdfPasswordKeyName(keyId: string): string {
    const clean = typeof keyId === 'string' ? keyId.trim().toLowerCase() : '';
    if (!/^[a-z0-9_]{1,48}$/.test(clean)) {
      throw new ApiError(
        422,
        'invalid_params',
        'PDF password key id must match ^[a-z0-9_]{1,48}$',
      );
    }
    return `${PDF_UNLOCK_PASSWORD_KEY_PREFIX}${clean}`;
  }

  /** W2-D4: Returns tenant opt-in flag for server-side in-memory PDF unlock (default `false`). */
  async getPdfUnlockSettings(): Promise<PdfUnlockSettingsPublic> {
    const raw = await this.secrets.get(this.tenantId, PDF_UNLOCK_SETTINGS_SECRET_KEY);
    if (!raw) return { allow_server_pdf_unlock: false };
    try {
      const parsed = JSON.parse(raw) as { allow_server_pdf_unlock?: unknown };
      return { allow_server_pdf_unlock: parsed.allow_server_pdf_unlock === true };
    } catch {
      return { allow_server_pdf_unlock: false };
    }
  }

  /** W2-D4: Persists tenant opt-in flag for server-side in-memory PDF unlock. */
  async savePdfUnlockSettings(raw: unknown): Promise<PdfUnlockSettingsPublic> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'PDF unlock settings must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.allow_server_pdf_unlock !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'allow_server_pdf_unlock must be a boolean');
    }
    const next: PdfUnlockSettingsPublic = {
      allow_server_pdf_unlock: obj.allow_server_pdf_unlock,
    };
    await this.secrets.put(
      this.tenantId,
      PDF_UNLOCK_SETTINGS_SECRET_KEY,
      JSON.stringify(next),
      this.ownerActor,
    );
    return next;
  }

  /** Returns tenant opt-in flag for Google Drive `drive.readonly` scope (default `false`). */
  async getGDriveReadonlySettings(): Promise<GDriveReadonlySettings> {
    const raw = await this.secrets.get(this.tenantId, GDRIVE_READONLY_SETTINGS_SECRET_KEY);
    if (!raw) return { allow_gdrive_readonly: false };
    try {
      const parsed = JSON.parse(raw) as { allow_gdrive_readonly?: unknown };
      return { allow_gdrive_readonly: parsed.allow_gdrive_readonly === true };
    } catch {
      return { allow_gdrive_readonly: false };
    }
  }

  /** Persists tenant opt-in flag for Google Drive `drive.readonly` scope via SecretStore. */
  async saveGDriveReadonlySettings(raw: unknown): Promise<GDriveReadonlySettings> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError(422, 'invalid_params', 'Google Drive Inbox-Drop settings must be a JSON object');
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.allow_gdrive_readonly !== 'boolean') {
      throw new ApiError(422, 'invalid_params', 'allow_gdrive_readonly must be a boolean');
    }
    const next: GDriveReadonlySettings = {
      allow_gdrive_readonly: obj.allow_gdrive_readonly,
    };
    await this.secrets.put(
      this.tenantId,
      GDRIVE_READONLY_SETTINGS_SECRET_KEY,
      JSON.stringify(next),
      this.ownerActor,
    );
    return next;
  }

  /** W2-D4: Seals a PDF unlock password in tenant SecretStore (Oracle Vault key). */
  async saveSealedPdfPassword(keyId: string, password: string): Promise<void> {
    const secretName = this.sealedPdfPasswordKeyName(keyId);
    if (typeof password !== 'string' || password.length === 0 || password.length > 256) {
      throw new ApiError(422, 'invalid_params', 'PDF password must be 1-256 characters');
    }
    await this.secrets.put(this.tenantId, secretName, password, this.ownerActor);
  }

  /** W2-D4: Removes a sealed PDF unlock password from tenant SecretStore. */
  async removeSealedPdfPassword(keyId: string): Promise<boolean> {
    const secretName = this.sealedPdfPasswordKeyName(keyId);
    return this.secrets.remove(this.tenantId, secretName, this.ownerActor);
  }

  /**
   * W2-D4: Retrieves a sealed PDF password ONLY when tenant opt-in `allow_server_pdf_unlock` is true.
   * Fails closed with 403 when disabled so Mac-only `qpdf` remains the strict default.
   */
  async getSealedPdfPassword(keyId: string): Promise<string | null> {
    const settings = await this.getPdfUnlockSettings();
    if (!settings.allow_server_pdf_unlock) {
      throw new PdfUnlockDisabledError();
    }
    const secretName = this.sealedPdfPasswordKeyName(keyId);
    return this.secrets.get(this.tenantId, secretName);
  }

  /** Returns tenant-scoped editable AI prompts, falling back cleanly to DEFAULT_AI_PROMPTS. */
  async getAiPromptsConfig(tenantId: string = this.tenantId): Promise<AiPromptsConfig> {
    const raw = await this.secrets.get(tenantId, AI_PROMPTS_SETTINGS_SECRET_KEY);
    if (!raw) return { ...DEFAULT_AI_PROMPTS };
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const pick = (key: keyof AiPromptsConfig): string => {
        const val = typeof parsed[key] === 'string' ? parsed[key].replace(/\r\n/g, '\n').trim() : '';
        return val || DEFAULT_AI_PROMPTS[key];
      };
      return {
        system_prompt: pick('system_prompt'),
        email_prompt: pick('email_prompt'),
        quick_capture_prompt: pick('quick_capture_prompt'),
      };
    } catch {
      return { ...DEFAULT_AI_PROMPTS };
    }
  }

  /** Validates and persists tenant-scoped editable AI prompts via SecretStore (zero DB migrations). */
  async setAiPromptsConfig(
    tenantId: string,
    input: Partial<AiPromptsConfig> | unknown,
    actor: Actor = { id: tenantId, kind: 'owner' },
  ): Promise<AiPromptsConfig> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ApiError(422, 'invalid_params', 'AI prompts settings must be a JSON object');
    }
    const obj = input as Record<string, unknown>;
    return this.serializePromptsState(async () => {
      const current = await this.getAiPromptsConfig(tenantId);

      const next: AiPromptsConfig = {
        system_prompt: validateSingleAiPromptField('system_prompt', obj.system_prompt, current.system_prompt),
        email_prompt: validateSingleAiPromptField('email_prompt', obj.email_prompt, current.email_prompt),
        quick_capture_prompt: validateSingleAiPromptField(
          'quick_capture_prompt',
          obj.quick_capture_prompt,
          current.quick_capture_prompt,
        ),
      };

      const leak = checkLeak(next, { names: [], addresses: [], strict: true });
      if (!leak.ok) {
        throw new ApiError(
          422,
          'ai_prompt_pii_blocked',
          'AI prompts cannot contain email addresses, phone numbers, account/ID numbers, or clinical identifiers.',
        );
      }

      const combined = `${next.system_prompt}\n${next.email_prompt}\n${next.quick_capture_prompt}`;
      if (AI_PROMPT_CLINICAL_MARKER_RE.test(combined)) {
        throw new ApiError(
          422,
          'ai_prompt_pii_blocked',
          'AI prompts cannot contain clinical or patient identifiers.',
        );
      }

      await this.secrets.put(tenantId, AI_PROMPTS_SETTINGS_SECRET_KEY, JSON.stringify(next), actor);
      return next;
    });
  }

  /** Resets tenant-scoped AI prompts back to DEFAULT_AI_PROMPTS by removing the stored override. */
  async resetAiPromptsConfig(
    tenantId: string = this.tenantId,
    actor: Actor = { id: tenantId, kind: 'owner' },
  ): Promise<AiPromptsConfig> {
    return this.serializePromptsState(async () => {
      await this.secrets.remove(tenantId, AI_PROMPTS_SETTINGS_SECRET_KEY, actor);
      return { ...DEFAULT_AI_PROMPTS };
    });
  }
}

const AI_PROMPT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\p{Cf}/u;
const AI_PROMPT_DELIMITER_SPOOF_RE =
  /<\s*\/?\s*(?:EMAIL_DATA|HISTORICAL_CONTEXT_DATA|OWNER_GUIDANCE|OPEN_STORIES_HINT)(?:[\s/>]|$)/i;
const AI_PROMPT_CLINICAL_MARKER_RE = /\b(?:abha|uhid|mrn|patient[\s._-]*id|dr\.?\s+\p{L}|mbbs)\b/iu;

function validateSingleAiPromptField(
  field: keyof AiPromptsConfig,
  rawVal: unknown,
  existingVal: string,
): string {
  if (rawVal === undefined) {
    return existingVal;
  }
  if (typeof rawVal !== 'string') {
    throw new ApiError(422, 'invalid_params', `${field} must be a string`);
  }
  const normalized = rawVal.replace(/\r\n/g, '\n').trim();
  const spoofCheck = normalized.normalize('NFKC').replace(/\p{Cf}/gu, '');
  if (AI_PROMPT_DELIMITER_SPOOF_RE.test(spoofCheck)) {
    throw new ApiError(
      422,
      'invalid_prompt_delimiters',
      `${field} cannot contain internal prompt delimiter tags`,
    );
  }
  if (AI_PROMPT_CONTROL_RE.test(rawVal)) {
    throw new ApiError(422, 'invalid_params', `${field} contains unsupported control characters`);
  }
  if (normalized.length > MAX_AI_PROMPT_LENGTH) {
    throw new ApiError(
      422,
      'invalid_params',
      `${field} must be ${MAX_AI_PROMPT_LENGTH} characters or fewer`,
    );
  }
  return normalized || DEFAULT_AI_PROMPTS[field];
}

export class PdfUnlockDisabledError extends Error {
  readonly status = 403 as const;
  readonly code = 'server_pdf_unlock_disabled' as const;

  constructor(
    message = 'Server-side in-memory PDF unlock is disabled (opt-in allow_server_pdf_unlock is false)',
  ) {
    super(message);
    this.name = 'PdfUnlockDisabledError';
  }
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_TAXONOMY_ITEMS = 60;

const DEFAULT_TAXONOMY: TaxonomyConfig = {
  workspaces: [
    { id: 'ws-clinic', name: 'Clinic', color: '#E8F0FE', archived: false },
    { id: 'ws-personal', name: 'Personal', color: '#DFF3E9', archived: false },
    { id: 'ws-home-bills', name: 'Home & Bills', color: '#FDEFD0', archived: false },
    { id: 'ws-education', name: 'Education', color: '#EDE6FB', archived: false },
  ],
  tags: [
    { id: 'tag-invoices', name: 'Invoices', color: '#FDEFD0', archived: false },
    { id: 'tag-tax', name: 'Tax', color: '#FAE7E7', archived: false },
    { id: 'tag-finance', name: 'Finance', color: '#DFF3E9', archived: false },
    { id: 'tag-credentials', name: 'Credentials', color: '#EDE6FB', archived: false },
  ],
  nb_labels: [
    { id: 'lbl-needs-reply', name: 'Needs reply', color: '#E8F0FE', archived: false },
    { id: 'lbl-waiting', name: 'Waiting on', color: '#FDEFD0', archived: false },
    { id: 'lbl-filed', name: 'Filed', color: '#DFF3E9', archived: false },
  ],
};

function cloneDefaultTaxonomy(): TaxonomyConfig {
  return {
    workspaces: DEFAULT_TAXONOMY.workspaces.map((w) => ({ ...w })),
    tags: DEFAULT_TAXONOMY.tags.map((t) => ({ ...t })),
    nb_labels: DEFAULT_TAXONOMY.nb_labels.map((l) => ({ ...l })),
  };
}

function validateTaxonomyList(raw: unknown, fieldName: string): TaxonomyItem[] {
  if (!Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', `${fieldName} must be an array`);
  }
  if (raw.length > MAX_TAXONOMY_ITEMS) {
    throw new ApiError(422, 'invalid_params', `At most ${MAX_TAXONOMY_ITEMS} items are allowed in ${fieldName}`);
  }
  const out: TaxonomyItem[] = [];
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiError(422, 'invalid_params', `Each item in ${fieldName} must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || name.length > 50 || CONTROL_RE.test(name)) {
      throw new ApiError(422, 'invalid_params', `Each item in ${fieldName} needs a name (1-50 chars)`);
    }
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    const rawCandidate = typeof obj.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `${fieldName}-${key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || String(i + 1)}`;
    let finalId = rawCandidate.slice(0, 64);
    let suffix = 2;
    while (seenIds.has(finalId.toLowerCase())) {
      const tail = `-${suffix++}`;
      finalId = `${rawCandidate.slice(0, 64 - tail.length)}${tail}`;
    }
    seenIds.add(finalId.toLowerCase());
    const color = typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color.trim())
      ? obj.color.trim().toUpperCase()
      : '#E8F0FE';
    out.push({
      id: finalId,
      name,
      color,
      archived: obj.archived === true,
    });
  }
  return out;
}

const RECIPIENT_ALIAS_RE = /^[A-Z0-9_]{2,24}$/;
const MAX_RECIPIENT_PROFILES = 30;
const MAX_PROFILE_EMAILS = 10;

export function validateRecipientProfiles(raw: unknown): RecipientProfile[] {
  if (!Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'recipient_profiles must be an array');
  }
  if (raw.length > MAX_RECIPIENT_PROFILES) {
    throw new ApiError(422, 'invalid_params', `At most ${MAX_RECIPIENT_PROFILES} recipient profiles are allowed`);
  }
  const out: RecipientProfile[] = [];
  const seenIds = new Set<string>();
  const seenAliases = new Set<string>();

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiError(422, 'invalid_params', 'Each recipient profile must be an object');
    }
    const obj = entry as Record<string, unknown>;
    const display_label = typeof obj.display_label === 'string' ? obj.display_label.trim() : '';
    if (!display_label || display_label.length > 60 || CONTROL_RE.test(display_label)) {
      throw new ApiError(422, 'invalid_params', 'Each recipient profile requires a display_label (1-60 chars)');
    }
    const ai_alias = typeof obj.ai_alias === 'string' ? obj.ai_alias.trim() : '';
    if (!RECIPIENT_ALIAS_RE.test(ai_alias)) {
      throw new ApiError(
        422,
        'invalid_params',
        'Recipient profile ai_alias must match ^[A-Z0-9_]{2,24}$',
      );
    }
    const ai_role = typeof obj.ai_role === 'string' ? obj.ai_role.trim() : '';
    if (!ai_role || ai_role.length > 60 || CONTROL_RE.test(ai_role)) {
      throw new ApiError(422, 'invalid_params', 'Recipient profile ai_role must be 1-60 printable characters');
    }
    if (!Array.isArray(obj.email_addresses) || obj.email_addresses.length === 0) {
      throw new ApiError(422, 'invalid_params', 'Each recipient profile requires at least one email address');
    }
    if (obj.email_addresses.length > MAX_PROFILE_EMAILS) {
      throw new ApiError(422, 'invalid_params', `At most ${MAX_PROFILE_EMAILS} email addresses per recipient profile`);
    }
    const emailSet = new Set<string>();
    const email_addresses: string[] = [];
    for (const rawEmail of obj.email_addresses) {
      const e = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
      if (!e || e.length > 254 || CONTROL_RE.test(e) || !EMAIL_RE.test(e)) {
        throw new ApiError(422, 'invalid_params', `Invalid recipient profile email address: "${e || '(empty)'}"`);
      }
      if (!emailSet.has(e)) {
        emailSet.add(e);
        email_addresses.push(e);
      }
    }

    // Strict C3 leak check on ai_alias and ai_role so no real PII/email/phone/ID or display_label enters AI context.
    const leak = checkLeak(
      { ai_alias, ai_role },
      { names: [display_label], addresses: email_addresses, strict: true },
    );
    if (!leak.ok) {
      throw new ApiError(
        422,
        'invalid_params',
        'Recipient profile ai_alias and ai_role must not contain sensitive PII, emails, phones, or identifiers',
      );
    }

    if (seenAliases.has(ai_alias)) {
      throw new ApiError(422, 'invalid_params', `Duplicate recipient profile ai_alias: "${ai_alias}"`);
    }
    seenAliases.add(ai_alias);

    const rawId = typeof obj.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(obj.id.trim())
      ? obj.id.trim()
      : `rcpt-${ai_alias.toLowerCase()}`;
    let finalId = rawId.slice(0, 64);
    let suffix = 2;
    while (seenIds.has(finalId.toLowerCase())) {
      const tail = `-${suffix++}`;
      finalId = `${rawId.slice(0, 64 - tail.length)}${tail}`;
    }
    seenIds.add(finalId.toLowerCase());

    let default_workspace: string | undefined;
    if (obj.default_workspace !== undefined && obj.default_workspace !== null) {
      if (typeof obj.default_workspace !== 'string') {
        throw new ApiError(422, 'invalid_params', 'Recipient profile default_workspace must be a string');
      }
      const trimmedWs = obj.default_workspace.trim();
      if (trimmedWs) {
        if (trimmedWs.length > 60 || CONTROL_RE.test(trimmedWs)) {
          throw new ApiError(422, 'invalid_params', 'Recipient profile default_workspace must be 1-60 printable characters');
        }
        default_workspace = trimmedWs;
      }
    }

    let filing_subfolder: string | undefined;
    if (obj.filing_subfolder !== undefined && obj.filing_subfolder !== null) {
      if (typeof obj.filing_subfolder !== 'string') {
        throw new ApiError(422, 'invalid_params', 'Recipient profile filing_subfolder must be a string');
      }
      const trimmedSub = obj.filing_subfolder.trim();
      if (trimmedSub) {
        if (
          trimmedSub.length > 80
          || CONTROL_RE.test(trimmedSub)
          || trimmedSub.startsWith('/')
          || trimmedSub.includes('\\')
          || trimmedSub.includes('..')
        ) {
          throw new ApiError(
            422,
            'invalid_params',
            'Recipient profile filing_subfolder must be a safe relative path without control characters, "..", "\\", or leading "/"',
          );
        }
        filing_subfolder = trimmedSub;
      }
    }
    const archived = obj.archived === true;

    out.push({
      id: finalId,
      email_addresses,
      display_label,
      ai_alias,
      ai_role,
      ...(default_workspace !== undefined ? { default_workspace } : {}),
      ...(filing_subfolder !== undefined ? { filing_subfolder } : {}),
      ...(archived ? { archived: true } : {}),
    });
  }
  return out;
}

function extractAddressesFromHeader(raw: string | readonly string[] | null | undefined): string[] {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const angle = /<([^<>]+)>/.exec(trimmed);
      const addr = (angle ? angle[1] ?? '' : trimmed).trim().toLowerCase();
      if (addr && EMAIL_RE.test(addr)) {
        out.push(addr);
      }
    }
  }
  return out;
}

function stripPlusTag(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const plus = local.indexOf('+');
  return plus >= 0 ? `${local.slice(0, plus)}@${domain}` : email;
}

/**
 * Matches mail headers (`Delivered-To`, `To`, `Cc`, including `+alias` addresses) against active
 * Recipient Profiles and returns anonymous AI context + NB label metadata (R3-21, D18).
 */
export function matchRecipientProfile(
  profiles: readonly RecipientProfile[] | undefined,
  headers: {
    deliveredTo?: string | null;
    to?: string | readonly string[] | null;
    cc?: string | readonly string[] | null;
  },
): MatchedRecipientProfile | null {
  if (!profiles || profiles.length === 0) return null;
  const activeProfiles = profiles.filter((p) => p.archived !== true);
  if (activeProfiles.length === 0) return null;

  const candidates = [
    ...extractAddressesFromHeader(headers.deliveredTo),
    ...extractAddressesFromHeader(headers.to),
    ...extractAddressesFromHeader(headers.cc),
  ];
  if (candidates.length === 0) return null;

  // Priority 1: exact email match
  for (const candidate of candidates) {
    for (const profile of activeProfiles) {
      if (profile.email_addresses.some((e) => e.toLowerCase() === candidate)) {
        return {
          profile,
          nb_label: profile.display_label,
          ...(profile.default_workspace ? { default_workspace: profile.default_workspace } : {}),
          ...(profile.filing_subfolder ? { filing_subfolder: profile.filing_subfolder } : {}),
          ai_context_line: `For: [${profile.ai_alias}] (Role: ${profile.ai_role})`,
        };
      }
    }
  }

  // Priority 2: +alias base address match (user+tag@domain matches user@domain)
  for (const candidate of candidates) {
    const baseCandidate = stripPlusTag(candidate);
    for (const profile of activeProfiles) {
      if (profile.email_addresses.some((e) => stripPlusTag(e.toLowerCase()) === baseCandidate)) {
        return {
          profile,
          nb_label: profile.display_label,
          ...(profile.default_workspace ? { default_workspace: profile.default_workspace } : {}),
          ...(profile.filing_subfolder ? { filing_subfolder: profile.filing_subfolder } : {}),
          ai_context_line: `For: [${profile.ai_alias}] (Role: ${profile.ai_role})`,
        };
      }
    }
  }

  return null;
}

export function validateTaxonomyConfig(raw: unknown): TaxonomyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const nb_labels = obj.nb_labels === undefined
    ? DEFAULT_TAXONOMY.nb_labels.map((l) => ({ ...l }))
    : validateTaxonomyList(obj.nb_labels, 'nb_labels');
  const recipient_profiles = obj.recipient_profiles === undefined
    ? undefined
    : validateRecipientProfiles(obj.recipient_profiles);
  if (recipient_profiles) {
    const existingLabelNames = new Set(nb_labels.map((l) => l.name.toLowerCase()));
    const existingLabelIds = new Set(nb_labels.map((l) => l.id.toLowerCase()));
    for (const profile of recipient_profiles) {
      if (profile.archived) continue;
      const labelName = profile.display_label.slice(0, 50).trim();
      if (!labelName || existingLabelNames.has(labelName.toLowerCase())) continue;
      if (nb_labels.length >= MAX_TAXONOMY_ITEMS) {
        throw new ApiError(422, 'invalid_params', `At most ${MAX_TAXONOMY_ITEMS} items are allowed in nb_labels`);
      }
      existingLabelNames.add(labelName.toLowerCase());
      const baseId = `lbl-rcpt-${profile.ai_alias.toLowerCase()}`.slice(0, 64);
      let finalId = baseId;
      let suffix = 2;
      while (existingLabelIds.has(finalId.toLowerCase())) {
        const tail = `-${suffix++}`;
        finalId = `${baseId.slice(0, 64 - tail.length)}${tail}`;
      }
      existingLabelIds.add(finalId.toLowerCase());
      nb_labels.push({
        id: finalId,
        name: labelName,
        color: '#E0F2FE',
        archived: false,
      });
    }
  }
  return {
    workspaces: obj.workspaces === undefined
      ? DEFAULT_TAXONOMY.workspaces.map((w) => ({ ...w }))
      : validateTaxonomyList(obj.workspaces, 'workspaces'),
    tags: obj.tags === undefined
      ? DEFAULT_TAXONOMY.tags.map((t) => ({ ...t }))
      : validateTaxonomyList(obj.tags, 'tags'),
    nb_labels,
    ...(recipient_profiles !== undefined ? { recipient_profiles } : {}),
  };
}
