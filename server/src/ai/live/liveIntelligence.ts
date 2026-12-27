// R23, R24, R25, R26: Live Contextual Intelligence, 2-Layer Privacy Enforcement,
// Custom Codebook Terms, and On-Demand 3-Engine Proposal Runner.
//
// Security & Privacy Invariants:
// - Layer 2 (R25): Patient / Classified (`phi`), `vault`, or `held` records are HARD BLOCKED (403)
//   from external AI and excluded from 3-engine Study/telemetry — zero cloud transmission.
// - Layer 1 (R25): Codebook redaction (emails, phones, Aadhaar, PAN, long account numbers,
//   plus owner's custom highlighted terms) runs before any prompt is sent externally.
// - Zero AI calls in the approval/commit path: /api/v1/ai/* strictly returns draft suggestions only.
// - SSRF-guarded outbound OpenAI-compatible calls (`validateAiProviderBaseUrl` + DNS check + redirect: 'manual').
import { lookup as dnsLookupAll } from 'node:dns/promises';
import { ApiError } from '../../../../web/src/api/errors.js';
import type { Actor } from '../../db/records.js';
import type { ResolvedAiProviderCredentials, SecretStoreLike } from '../../setup/SettingsConfigService.js';
import { assertSafeOutboundUrl, DnsLookupError } from '../../setup/SettingsConfigService.js';

export const CODEBOOK_CUSTOM_TERMS_SECRET_KEY = 'codebook_custom_terms';
const MAX_CUSTOM_TERMS = 100;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CHAT_TIMEOUT_MS = 15_000;

export interface CustomCodebookTerm {
  term: string;
  token: string;
}

export interface RecordLike {
  id: string;
  kind: string;
  sensitivity?: string;
  has_encrypted_fields?: boolean;
  current: {
    id: string;
    content_hash: string;
    trashed: boolean;
    fields: Record<string, unknown>;
    body: string;
  };
}

export interface LiveAiCallResult {
  text: string;
  redacted_prompt: string;
  raw_response: string;
  provider: string;
  model: string;
  used_external: boolean;
}

function normalizeSensitivity(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().toLowerCase();
}

/** Layer 2 Privacy Guard (R25, Major #4): Fail-closed check for PHI, Patient/Classified, Vault, Encrypted, or Held records. */
export function isPhiOrProtectedRecord(record: RecordLike): boolean {
  if (record.has_encrypted_fields === true) return true;
  const topSens = normalizeSensitivity(record.sensitivity);
  if (topSens === 'phi' || topSens === 'vault') return true;
  const f = record.current.fields ?? {};
  const fieldSens = normalizeSensitivity(f.sensitivity);
  if (fieldSens === 'phi' || fieldSens === 'vault') return true;
  if (f.patient_classified === true) return true;
  if (f.telemetry_excluded === true) return true;
  if (f.held === true) return true;
  if (typeof f.held === 'string' && f.held.trim().length > 0) return true;
  return false;
}

export class PhiLocalOnlyError extends Error {
  readonly status = 403 as const;
  readonly code = 'phi_local_only' as const;

  constructor(message = 'Patient / Classified records are strictly local-only and cannot be sent to external AI.') {
    super(message);
    this.name = 'PhiLocalOnlyError';
  }
}

/** Asserts Layer 2 hard local-only block (403) before any external AI transmission. */
export function assertNotPhiForExternalAi(record: RecordLike): void {
  if (isPhiOrProtectedRecord(record)) {
    throw new PhiLocalOnlyError();
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Layer 1 Privacy Redaction (R25, Major #5): Masks emails, Indian phones (compact, spaced, or dashed),
 * case-insensitive Indian PAN, Aadhaar, long account numbers, and all tenant custom highlighted Codebook
 * terms via single-pass longest-first alternation.
 */
export function redactForExternalAi(rawText: string, customTerms: readonly CustomCodebookTerm[]): string {
  if (!rawText) return '';
  let out = rawText
    // Emails
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[EMAIL]')
    // Indian PAN (case-insensitive ABCDE1234F / abcde1234f)
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, '[PAN]')
    // Indian Aadhaar (12 digits with optional spaces/dashes)
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, '[AADHAAR]')
    // Phone numbers (+91 or 10-digit Indian mobile, including 5+5 spaced/dashed) — before generic 9-18 digit account match
    .replace(/(?:\+91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g, '[PHONE]')
    // Long account / card numbers (9-18 digits)
    .replace(/\b\d{9,18}\b/g, '[ACCOUNT]');

  if (customTerms.length > 0) {
    const tokenByLower = new Map<string, string>();
    const uniqueTerms: string[] = [];
    for (const entry of customTerms) {
      const trimmed = entry.term.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (!tokenByLower.has(lower)) {
        tokenByLower.set(lower, entry.token);
        uniqueTerms.push(trimmed);
      }
    }
    if (uniqueTerms.length > 0) {
      uniqueTerms.sort((a, b) => b.length - a.length);
      const re = new RegExp(uniqueTerms.map(escapeRegExp).join('|'), 'gi');
      out = out.replace(re, (match) => tokenByLower.get(match.toLowerCase()) ?? match);
    }
  }
  return out;
}

export function validateCustomCodebookTerm(raw: unknown): CustomCodebookTerm {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(422, 'invalid_params', 'Custom Codebook term must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const term = typeof obj.term === 'string' ? obj.term.trim() : '';
  const token = typeof obj.token === 'string' ? obj.token.trim() : '';
  if (!term || term.length < 2 || term.length > 120 || CONTROL_RE.test(term)) {
    throw new ApiError(422, 'invalid_params', 'term must be 2-120 printable characters');
  }
  if (!token || token.length > 40 || CONTROL_RE.test(token) || /\s/.test(token)) {
    throw new ApiError(422, 'invalid_params', 'token must be 1-40 non-whitespace printable characters');
  }
  return { term, token };
}

export class CustomCodebookStore {
  constructor(
    private readonly secrets: SecretStoreLike,
    private readonly tenantId: string,
  ) {}

  private get ownerActor(): Actor {
    return { id: this.tenantId, kind: 'owner' };
  }

  async list(): Promise<CustomCodebookTerm[]> {
    const raw = await this.secrets.get(this.tenantId, CODEBOOK_CUSTOM_TERMS_SECRET_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is CustomCodebookTerm => {
        if (!x || typeof x !== 'object') return false;
        const o = x as Record<string, unknown>;
        return typeof o.term === 'string' && typeof o.token === 'string';
      });
    } catch {
      return [];
    }
  }

  async add(raw: unknown): Promise<CustomCodebookTerm[]> {
    const entry = validateCustomCodebookTerm(raw);
    const existing = await this.list();
    const idx = existing.findIndex((t) => t.term.toLowerCase() === entry.term.toLowerCase());
    const tokenCollision = existing.some(
      (t, i) => i !== idx && t.token.toLowerCase() === entry.token.toLowerCase(),
    );
    if (tokenCollision) {
      throw new ApiError(422, 'invalid_params', `Token ${entry.token} is already assigned to another term`);
    }
    if (idx === -1 && existing.length >= MAX_CUSTOM_TERMS) {
      throw new ApiError(422, 'invalid_params', `At most ${MAX_CUSTOM_TERMS} custom Codebook terms are allowed`);
    }
    const next = idx >= 0
      ? existing.map((t, i) => (i === idx ? entry : t))
      : [...existing, entry];
    await this.secrets.put(
      this.tenantId,
      CODEBOOK_CUSTOM_TERMS_SECRET_KEY,
      JSON.stringify(next),
      this.ownerActor,
    );
    return next;
  }

  async removeByToken(token: string): Promise<CustomCodebookTerm[]> {
    const existing = await this.list();
    const next = existing.filter((t) => t.token !== token);
    await this.secrets.put(
      this.tenantId,
      CODEBOOK_CUSTOM_TERMS_SECRET_KEY,
      JSON.stringify(next),
      this.ownerActor,
    );
    return next;
  }
}

export async function callOpenAiCompatibleChat(opts: {
  provider: ResolvedAiProviderCredentials | null;
  systemPrompt: string;
  redactedUserPrompt: string;
  fallbackText: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}): Promise<LiveAiCallResult> {
  const { provider, systemPrompt, redactedUserPrompt, fallbackText } = opts;
  if (!provider || !provider.base_url || !provider.model) {
    return {
      text: fallbackText,
      redacted_prompt: redactedUserPrompt,
      raw_response: JSON.stringify({ mode: 'local_fallback', output: fallbackText }, null, 2),
      provider: 'Local deterministic fallback',
      model: 'local/deterministic',
      used_external: false,
    };
  }

  const dnsLookup = opts.dnsLookup ?? ((h) => dnsLookupAll(h, { all: true }));
  let validBaseUrl: string;
  try {
    validBaseUrl = await assertSafeOutboundUrl(provider.base_url, provider.preset, dnsLookup);
  } catch (err) {
    if (err instanceof DnsLookupError) {
      return {
        text: fallbackText,
        redacted_prompt: redactedUserPrompt,
        raw_response: JSON.stringify({ mode: 'fallback_after_dns_error', output: fallbackText }, null, 2),
        provider: provider.nickname,
        model: provider.model,
        used_external: false,
      };
    }
    throw err;
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${validBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(provider.api_key ? { Authorization: `Bearer ${provider.api_key}` } : {}),
      },
      body: JSON.stringify({
        model: provider.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: redactedUserPrompt },
        ],
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(CHAT_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return {
        text: fallbackText,
        redacted_prompt: redactedUserPrompt,
        raw_response: JSON.stringify({ mode: 'fallback_after_http_error', status: res.status, output: fallbackText }, null, 2),
        provider: provider.nickname,
        model: provider.model,
        used_external: false,
      };
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content?.trim() || fallbackText;
    return {
      text: content,
      redacted_prompt: redactedUserPrompt,
      raw_response: JSON.stringify({ model: provider.model, content }, null, 2),
      provider: provider.nickname,
      model: provider.model,
      used_external: true,
    };
  } catch {
    return {
      text: fallbackText,
      redacted_prompt: redactedUserPrompt,
      raw_response: JSON.stringify({ mode: 'fallback_after_network_error', output: fallbackText }, null, 2),
      provider: provider.nickname,
      model: provider.model,
      used_external: false,
    };
  }
}

/** Deterministic <5ms structural classifier for Local ML / Rules proposals (R23, R26). */
export function classifyRecordLocally(record: RecordLike): {
  workspace: string;
  tags: string[];
  disposition: 'keep' | 'archive' | 'bin';
  confidence: number;
  rationale: string;
} {
  const title = typeof record.current.fields.title === 'string' ? record.current.fields.title : '';
  const sender = typeof record.current.fields.sender === 'string' ? record.current.fields.sender : '';
  const combined = `${title} ${sender}`.toLowerCase();

  if (/\b(invoice|receipt|statement|gst|tax|billing|upi|payment|bank)\b/.test(combined)) {
    return {
      workspace: 'Home & Bills',
      tags: ['Invoices'],
      disposition: 'archive',
      confidence: 0.91,
      rationale: 'Financial/billing subject & sender pattern detected locally.',
    };
  }
  if (/\b(clinic|hospital|lab|roster|opd|pharmacy|medical)\b/.test(combined)) {
    return {
      workspace: 'Clinic',
      tags: ['Operations'],
      disposition: 'keep',
      confidence: 0.88,
      rationale: 'Clinic operations keyword match detected locally.',
    };
  }
  if (/\b(college|course|exam|lecture|student|university|syllabus)\b/.test(combined)) {
    return {
      workspace: 'Education',
      tags: ['Reference'],
      disposition: 'archive',
      confidence: 0.86,
      rationale: 'Education keyword match detected locally.',
    };
  }
  if (/\b(unsubscribe|newsletter|promo|offer|sale|digest)\b/.test(combined)) {
    return {
      workspace: 'Personal',
      tags: [],
      disposition: 'bin',
      confidence: 0.84,
      rationale: 'Bulk newsletter/promotional pattern detected locally.',
    };
  }
  return {
    workspace: 'Personal',
    tags: [],
    disposition: 'keep',
    confidence: 0.72,
    rationale: 'Default personal triage suggestion (review recommended).',
  };
}

/** Parses natural-language draft revision instructions into a safe partial draft patch (draft-only). */
export function parseRevisionPatch(instruction: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const negatedUrgent = /\b(?:not|never|don't|do\s+not)\s+(?:(?:mark|set)\s+)?urgent\b/i.test(instruction);
  if (!negatedUrgent && /\b(?:(?:mark|set)\s+)?urgent\b/i.test(instruction)) {
    patch.priority = 'urgent';
  }
  const negatedKeep = /\b(?:not|never|don't|do\s+not)\s+keep(?:\s+in\s+inbox)?\b/i.test(instruction);
  const negatedBin = /\b(?:not|never|don't|do\s+not)\s+(?:move\s+to\s+bin|bin(?:\s+(?:this|it|mail))?)\b/i.test(instruction);
  const negatedArchive = /\b(?:not|never|don't|do\s+not)\s+archive(?:\s+(?:this|it|mail))?\b/i.test(instruction);

  if (!negatedKeep && /\bkeep(?:\s+in\s+inbox)?\b/i.test(instruction)) {
    patch.disposition = 'keep';
  } else if (!negatedBin && /\b(?:move\s+to\s+bin|bin\s+(?:this|it|mail))\b/i.test(instruction)) {
    patch.disposition = 'bin';
  } else if (!negatedArchive && /\barchive(?:\s+(?:this|it|mail))?\b/i.test(instruction)) {
    patch.disposition = 'archive';
  }
  return patch;
}
