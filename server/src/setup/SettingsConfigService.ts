// Staging QA (#3, #10): Tenant-scoped Settings configuration for per-workspace Send-As
// addresses and OpenAI-compatible AI provider endpoints.
// Persists under existing SecretStore (AES-256-GCM + tenant RLS + audit_events) — zero DB migrations.
import { lookup as dnsLookupAll } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ApiError } from '../../../web/src/api/errors.js';
import type { Actor } from '../db/records.js';
import type { VerifiedSendAsIdentity } from '../extractors/composeEmail.js';

export const SEND_AS_SECRET_KEY = 'send_as_identities';
export const AI_PROVIDER_CONFIG_SECRET_KEY = 'ai_provider_config';
export const AI_PROVIDER_API_KEY_SECRET_KEY = 'ai_provider_api_key';
export const OPENROUTER_API_KEY_SECRET_KEY = 'openrouter_api_key';
export const TAXONOMY_CONFIG_SECRET_KEY = 'taxonomy_config';

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

export type AiProviderPreset = 'openrouter' | 'openai_compatible';

export interface TaxonomyItem {
  id: string;
  name: string;
  color: string;
  archived: boolean;
}

export interface TaxonomyConfig {
  workspaces: TaxonomyItem[];
  tags: TaxonomyItem[];
  nb_labels: TaxonomyItem[];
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

  constructor(opts: SettingsConfigServiceOptions) {
    this.secrets = opts.secrets;
    this.tenantId = opts.tenantId;
    this.defaultModel = opts.defaultModel?.trim() ?? '';
    this.onSendAsUpdated = opts.onSendAsUpdated;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.dnsLookup = opts.dnsLookup ?? ((hostname) => dnsLookupAll(hostname, { all: true }));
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

    return this.getAiProviderConfig();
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
    const targetHost = normalizeHost(parsedTarget.hostname);

    // Resolve DNS before fetching to block DNS rebinding / metadata.local SSRF bypasses.
    let resolvedIps: string[];
    if (isIP(targetHost) !== 0) {
      resolvedIps = [targetHost];
    } else {
      try {
        const records = await this.dnsLookup(targetHost);
        resolvedIps = records.map((r) => r.address);
      } catch {
        return {
          ok: false,
          status: null,
          latency_ms: 0,
          message: 'Could not reach the endpoint (DNS lookup failed).',
        };
      }
      if (resolvedIps.length === 0) {
        return {
          ok: false,
          status: null,
          latency_ms: 0,
          message: 'Could not reach the endpoint (DNS lookup returned no addresses).',
        };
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

    const targetUrl = `${baseUrl}/models`;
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

export function validateTaxonomyConfig(raw: unknown): TaxonomyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Taxonomy configuration must be an object');
  }
  const obj = raw as Record<string, unknown>;
  return {
    workspaces: obj.workspaces === undefined
      ? DEFAULT_TAXONOMY.workspaces.map((w) => ({ ...w }))
      : validateTaxonomyList(obj.workspaces, 'workspaces'),
    tags: obj.tags === undefined
      ? DEFAULT_TAXONOMY.tags.map((t) => ({ ...t }))
      : validateTaxonomyList(obj.tags, 'tags'),
    nb_labels: obj.nb_labels === undefined
      ? DEFAULT_TAXONOMY.nb_labels.map((l) => ({ ...l }))
      : validateTaxonomyList(obj.nb_labels, 'nb_labels'),
  };
}
