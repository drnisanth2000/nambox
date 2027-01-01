// V2-35: Fail-closed workspace allowlist, PHI/Vault protection, and Codebook redaction + leak-check for MCP reads.
import {
  HARD_DENIED_WORKSPACES,
  McpAuthError,
} from './types.js';

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export interface McpRecordCandidate {
  id: string;
  kind: string;
  sensitivity?: string | null;
  has_encrypted_fields?: boolean;
  fields_enc?: unknown;
  body_enc?: unknown;
  trashed?: boolean;
  workspaces?: readonly string[] | null;
  tags?: readonly string[] | null;
  occurred_at?: string | null;
  fields?: Record<string, unknown> | null;
  body?: string | null;
}

export interface SanitizedMcpRecord {
  id: string;
  kind: string;
  title: string;
  workspaces: string[];
  tags: string[];
  occurred_at: string | null;
  body: string;
  redacted: boolean;
}

export interface CustomRedactionTerm {
  term: string;
  token: string;
}

function normalizeToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().toLowerCase();
}

/** Normalizes a workspace name for case/Unicode-insensitive allowlist and deny comparisons. */
export function normalizeWorkspaceName(raw: string): string {
  return normalizeToken(raw);
}

/** Returns true if the workspace is hard-denied for MCP (`Clinic`, `Patient`, `Classified`, `Vault`). */
export function isHardDeniedWorkspace(workspace: string): boolean {
  const norm = normalizeWorkspaceName(workspace);
  if (!norm) return true;
  if (HARD_DENIED_WORKSPACES.has(norm)) return true;
  // Also catch prefixed/suffixed forms like "clinic-notes" or "my vault"
  for (const denied of HARD_DENIED_WORKSPACES) {
    if (norm === denied || norm.startsWith(`${denied} `) || norm.startsWith(`${denied}-`) || norm.startsWith(`${denied}_`)
      || norm.endsWith(` ${denied}`) || norm.endsWith(`-${denied}`) || norm.endsWith(`_${denied}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and deduplicates an MCP client's `allowed_workspaces`.
 * Fails closed (422) if any workspace is empty, contains control chars, or matches a hard-denied workspace.
 */
export function validateAllowedWorkspaces(rawList: readonly string[]): string[] {
  const dedup = new Map<string, string>();
  for (const entry of rawList) {
    if (typeof entry !== 'string') {
      throw new McpAuthError(422, 'invalid_workspace', 'Workspace names must be strings');
    }
    const clean = entry.trim();
    if (!clean || clean.length > 80 || CONTROL_RE.test(clean)) {
      throw new McpAuthError(422, 'invalid_workspace', 'Workspace names must be 1–80 printable characters');
    }
    if (isHardDeniedWorkspace(clean)) {
      throw new McpAuthError(
        422,
        'forbidden_workspace',
        `Workspace "${clean}" is hard-denied for MCP access (Clinic, Patient, Classified, and Vault are never exposed via MCP)`,
      );
    }
    const norm = normalizeWorkspaceName(clean);
    if (!dedup.has(norm)) {
      dedup.set(norm, clean);
    }
  }
  if (dedup.size === 0) {
    throw new McpAuthError(422, 'invalid_workspace', 'At least one allowed workspace is required');
  }
  return [...dedup.values()];
}

/**
 * Extracts all workspace labels attached to a record from canonical `workspaces` and `fields.workspace_tags` / `fields.workspaces`.
 */
export function extractRecordWorkspaces(record: McpRecordCandidate): string[] {
  const found = new Map<string, string>();
  const add = (val: unknown) => {
    if (typeof val !== 'string') return;
    const clean = val.trim();
    if (!clean) return;
    const norm = normalizeWorkspaceName(clean);
    if (!found.has(norm)) found.set(norm, clean);
  };
  if (Array.isArray(record.workspaces)) {
    for (const w of record.workspaces) add(w);
  }
  const f = record.fields ?? {};
  if (Array.isArray(f.workspaces)) {
    for (const w of f.workspaces) add(w);
  }
  if (Array.isArray(f.workspace_tags)) {
    for (const w of f.workspace_tags) add(w);
  }
  if (typeof f.workspace === 'string') {
    add(f.workspace);
  }
  return [...found.values()];
}

/**
 * Fail-closed check: returns true if a record is PHI, Vault, Held, Encrypted, or tagged with a hard-denied workspace.
 * Such records are ALWAYS hard-denied over MCP even if another workspace on the record is allowed.
 */
export function isMcpProtectedRecord(record: McpRecordCandidate): boolean {
  if (record.trashed === true) return true;
  if (record.has_encrypted_fields === true) return true;
  if (record.fields_enc !== undefined && record.fields_enc !== null) return true;
  if (record.body_enc !== undefined && record.body_enc !== null) return true;

  const topSens = normalizeToken(record.sensitivity);
  if (topSens === 'phi' || topSens === 'vault') return true;

  const f = record.fields ?? {};
  const fieldSens = normalizeToken(f.sensitivity);
  if (fieldSens === 'phi' || fieldSens === 'vault') return true;
  if (f.patient_classified === true) return true;
  if (f.telemetry_excluded === true) return true;
  if (f.held === true) return true;
  if (typeof f.held === 'string' && f.held.trim().length > 0) return true;

  const workspaces = extractRecordWorkspaces(record);
  for (const ws of workspaces) {
    if (isHardDeniedWorkspace(ws)) return true;
  }

  return false;
}

/**
 * Checks whether a record is accessible to a client with `allowedWorkspaces`.
 * Requires: NOT protected (PHI/Vault/Held/Encrypted/denied-workspace) AND at least one workspace in `allowedWorkspaces`.
 */
export function isRecordAllowedForClient(
  record: McpRecordCandidate,
  allowedWorkspaces: readonly string[],
): boolean {
  if (isMcpProtectedRecord(record)) return false;
  const allowedSet = new Set(
    allowedWorkspaces
      .map((w) => normalizeWorkspaceName(w))
      .filter((w) => w.length > 0 && !isHardDeniedWorkspace(w)),
  );
  if (allowedSet.size === 0) return false;
  const recordWs = extractRecordWorkspaces(record);
  if (recordWs.length === 0) return false;
  return recordWs.some((w) => allowedSet.has(normalizeWorkspaceName(w)));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/gi;
const AADHAAR_RE = /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const INDIAN_PHONE_RE = /(?:\+91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/g;
const INTL_PHONE_RE = /\+\d{1,3}[\s-]?\(?\d{2,4}\)?[\s-]?\d{3,4}[\s-]?\d{3,4}\b/g;
const LONG_ACCOUNT_RE = /\b\d{9,19}\b/g;
const BEARER_SECRET_RE = /\b(?:nbmcp_|nbcap_|nbcode_|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,})[A-Za-z0-9_-]*/g;

const LEAK_CHECK_PATTERNS: readonly RegExp[] = [
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/,
  /\b[A-Z]{5}\d{4}[A-Z]\b/i,
  /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /(?:\+91[\s-]?)?\b[6-9]\d{4}[\s-]?\d{5}\b/,
  /\b\d{9,19}\b/,
];

export const MAX_REDACTION_INPUT_CHARS = 100_000;

/**
 * Deterministic Codebook redaction + fail-closed leak check for MCP read outputs.
 * Masks emails, PAN, Aadhaar, SSN, phone numbers, long account/card numbers, bearer secrets,
 * and optional custom Codebook terms.
 * Bounds synchronous CPU work by failing closed on inputs exceeding MAX_REDACTION_INPUT_CHARS.
 */
export function sanitizeTextForMcp(
  rawText: string,
  customTerms: readonly CustomRedactionTerm[] = [],
  maxChars = 4_000,
): { text: string; redacted: boolean } {
  if (!rawText) return { text: '', redacted: false };
  if (rawText.length > MAX_REDACTION_INPUT_CHARS) {
    return { text: '[REDACTED: FIELD TOO LARGE FOR SAFE MCP SCAN]', redacted: true };
  }

  let out = rawText
    .replace(BEARER_SECRET_RE, '[SECRET]')
    .replace(EMAIL_RE, '[EMAIL]')
    .replace(PAN_RE, '[PAN]')
    .replace(AADHAAR_RE, '[AADHAAR]')
    .replace(SSN_RE, '[SSN]')
    .replace(INDIAN_PHONE_RE, '[PHONE]')
    .replace(INTL_PHONE_RE, '[PHONE]')
    .replace(LONG_ACCOUNT_RE, '[ACCOUNT]');

  if (customTerms.length > 0) {
    const valid = customTerms
      .filter((t) => typeof t.term === 'string' && t.term.trim().length >= 2 && typeof t.token === 'string')
      .sort((a, b) => b.term.length - a.term.length);
    if (valid.length > 0) {
      const lookup = new Map<string, string>();
      const alts: string[] = [];
      for (const item of valid) {
        const key = item.term.trim().toLowerCase();
        if (!lookup.has(key)) {
          lookup.set(key, item.token);
          alts.push(escapeRegExp(item.term.trim()));
        }
      }
      if (alts.length > 0) {
        const re = new RegExp(`(${alts.join('|')})`, 'gi');
        out = out.replace(re, (match) => lookup.get(match.toLowerCase()) ?? '[REDACTED]');
      }
    }
  }

  const redacted = out !== rawText;

  // Fail-closed post-redaction leak check on full redacted text BEFORE clipping.
  for (const pattern of LEAK_CHECK_PATTERNS) {
    if (pattern.test(out)) {
      return { text: '[REDACTED_FAIL_CLOSED]', redacted: true };
    }
  }

  const clipped = out.length > maxChars ? `${out.slice(0, maxChars)}…` : out;
  return { text: clipped, redacted };
}

/**
 * Produces a Codebook-sanitized view of a canonical record for MCP clients.
 * Throws fail-closed `McpAuthError(403)` if the record is PHI/Vault/Held/Encrypted.
 * Never includes `body_enc`, `fields_enc`, or raw unredacted PII (including in workspaces/tags).
 */
export function sanitizeRecordForMcp(
  record: McpRecordCandidate,
  customTerms: readonly CustomRedactionTerm[] = [],
  maxBodyChars = 4_000,
): SanitizedMcpRecord {
  if (isMcpProtectedRecord(record)) {
    throw new McpAuthError(403, 'forbidden_record', 'Protected patient, vault, or held records are not accessible via MCP');
  }
  const f = record.fields ?? {};
  const rawTitle =
    (typeof f.title === 'string' && f.title.trim())
    || (typeof f.subject === 'string' && f.subject.trim())
    || `${record.kind} record`;
  const titleRes = sanitizeTextForMcp(rawTitle, customTerms, 240);
  const bodyRes = sanitizeTextForMcp(typeof record.body === 'string' ? record.body : '', customTerms, maxBodyChars);

  let metaRedacted = false;
  const workspaces = extractRecordWorkspaces(record)
    .filter((w) => !isHardDeniedWorkspace(w))
    .map((w) => {
      const res = sanitizeTextForMcp(w, customTerms, 80);
      if (res.redacted) metaRedacted = true;
      return res.text;
    });
  const tags = Array.isArray(record.tags)
    ? record.tags
      .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      .slice(0, 20)
      .map((t) => {
        const res = sanitizeTextForMcp(t, customTerms, 80);
        if (res.redacted) metaRedacted = true;
        return res.text;
      })
    : [];

  return {
    id: record.id,
    kind: record.kind,
    title: titleRes.text,
    workspaces,
    tags,
    occurred_at: record.occurred_at ?? null,
    body: bodyRes.text,
    redacted: titleRes.redacted || bodyRes.redacted || metaRedacted,
  };
}
