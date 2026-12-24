// GB10 (V2-37, V2-25): Canonical Quick Capture validation & persistence.
// Writes directly to canonical `records` / `record_versions` (kind: 'note', record_kind: 'capture')
// + `audit_events` so captures land straight in the Inbox 5-step Proposal pipeline with zero duplicate tables.
import type { Sql } from 'postgres';
import { ApiError } from '../../../web/src/api/errors.js';
import { type Json, sha256Canonical, uuidv7 } from '../db/canonical.js';
import { contentHash, createRecord } from '../db/records.js';
import { withTenant } from '../db/tenant.js';

export const MAX_CAPTURE_BODY_BYTES = 65_536; // 64 KiB
export const MAX_CAPTURE_TEXT_CHARS = 32_000;
export const MAX_CAPTURE_TITLE_CHARS = 200;
export const MAX_CAPTURE_TAGS = 12;

export type CaptureSource = 'web_modal' | 'iphone_shortcut' | 'share_sheet';

const VALID_SOURCES = new Set<CaptureSource>(['web_modal', 'iphone_shortcut', 'share_sheet']);

export interface ValidatedCaptureInput {
  text: string;
  title: string;
  url: string | null;
  workspace: string | null;
  tags: string[];
  source: CaptureSource;
}

export interface CaptureRecordReceipt {
  record_id: string;
  version_id: string;
  event_id: string;
  content_hash: string;
  title: string;
  kind: 'note';
  record_kind: 'capture';
  source_channel: CaptureSource;
  inbox_state: 'triage';
  created_at: string;
  replayed?: boolean;
}

export interface CapturePersistence {
  createCaptureRecord(params: {
    input: ValidatedCaptureInput;
    actorKind: 'owner' | 'system';
    tokenId: string | null;
    idempotencyKey: string | null;
    now: Date;
  }): Promise<CaptureRecordReceipt>;
}

function deriveTitle(text: string): string {
  const firstLine = text
    .split(/\r?\n/, 1)[0]
    ?.replace(/\s+/g, ' ')
    .trim() ?? '';
  if (!firstLine) return 'Quick Capture';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function validateOptionalUrl(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw new ApiError(422, 'invalid_params', 'url must be a string');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2_048) {
    throw new ApiError(422, 'invalid_params', 'url must be 2048 characters or fewer');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(422, 'invalid_params', 'url must be a valid http or https URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiError(422, 'invalid_params', 'url must use http or https');
  }
  return parsed.toString();
}

export function validateCaptureInput(
  raw: Record<string, unknown>,
  defaultSource: CaptureSource,
): ValidatedCaptureInput {
  if (typeof raw.text !== 'string') {
    throw new ApiError(422, 'invalid_params', 'text is required');
  }
  const text = raw.text.trim();
  if (!text) {
    throw new ApiError(422, 'invalid_params', 'text must not be empty');
  }
  if (text.length > MAX_CAPTURE_TEXT_CHARS) {
    throw new ApiError(422, 'invalid_params', `text must be ${MAX_CAPTURE_TEXT_CHARS} characters or fewer`);
  }

  let title = deriveTitle(text);
  if (raw.title !== undefined && raw.title !== null && raw.title !== '') {
    if (typeof raw.title !== 'string') {
      throw new ApiError(422, 'invalid_params', 'title must be a string');
    }
    const trimmedTitle = raw.title.trim();
    if (trimmedTitle.length > MAX_CAPTURE_TITLE_CHARS) {
      throw new ApiError(422, 'invalid_params', `title must be ${MAX_CAPTURE_TITLE_CHARS} characters or fewer`);
    }
    if (trimmedTitle) title = trimmedTitle;
  }

  const url = validateOptionalUrl(raw.url);

  let workspace: string | null = null;
  if (raw.workspace !== undefined && raw.workspace !== null && raw.workspace !== '') {
    if (typeof raw.workspace !== 'string') {
      throw new ApiError(422, 'invalid_params', 'workspace must be a string');
    }
    const ws = raw.workspace.trim();
    if (ws.length > 80 || /[\u0000-\u001f\u007f]/.test(ws)) {
      throw new ApiError(422, 'invalid_params', 'workspace must be 1–80 printable characters');
    }
    if (ws) workspace = ws;
  }

  const tags: string[] = ['capture'];
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || !raw.tags.every((t) => typeof t === 'string')) {
      throw new ApiError(422, 'invalid_params', 'tags must be an array of strings');
    }
    const seen = new Set<string>(tags);
    for (const rawTag of raw.tags) {
      const clean = rawTag.trim();
      if (!clean || clean.length > 48 || /[\u0000-\u001f\u007f]/.test(clean)) continue;
      if (seen.size >= MAX_CAPTURE_TAGS) break;
      if (!seen.has(clean)) {
        seen.add(clean);
        tags.push(clean);
      }
    }
  }

  let source: CaptureSource = defaultSource;
  if (raw.source !== undefined && raw.source !== null && raw.source !== '') {
    if (typeof raw.source !== 'string' || !VALID_SOURCES.has(raw.source as CaptureSource)) {
      throw new ApiError(422, 'invalid_params', 'source must be web_modal, iphone_shortcut, or share_sheet');
    }
    source = raw.source as CaptureSource;
  }

  return { text, title, url, workspace, tags, source };
}

export function buildCaptureCanonicalFields(
  input: ValidatedCaptureInput,
  tokenId: string | null,
  nowIso: string,
): { [key: string]: Json } {
  return {
    title: input.title,
    record_kind: 'capture',
    source_channel: input.source,
    inbox_state: 'triage',
    occurred_at: nowIso,
    media_types: ['text'],
    workspaces: input.workspace ? [input.workspace] : [],
    tags: input.tags,
    ...(input.url ? { url: input.url } : {}),
    ...(tokenId ? { capture_token_id: tokenId } : {}),
  };
}

interface StoredIdemCapture {
  receipt: CaptureRecordReceipt;
  request_hash: string;
}

function captureRequestHash(input: ValidatedCaptureInput, tokenId: string | null): string {
  return sha256Canonical({
    text: input.text,
    title: input.title,
    url: input.url,
    workspace: input.workspace,
    tags: input.tags,
    source: input.source,
    token_id: tokenId,
  });
}

function unwrapStoredIdem(raw: unknown): StoredIdemCapture | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.request_hash === 'string' && o.receipt && typeof o.receipt === 'object') {
    return { receipt: o.receipt as CaptureRecordReceipt, request_hash: o.request_hash };
  }
  if (typeof o.record_id === 'string') {
    return { receipt: o as unknown as CaptureRecordReceipt, request_hash: '' };
  }
  return null;
}

/**
 * Production persistence: writes a canonical `note` record (record_kind: 'capture') into
 * `records` / `record_versions` + `audit_events` under tenant RLS, with idempotency deduplication.
 */
export function createDbCapturePersistence(sql: Sql, tenantId: string): CapturePersistence {
  return {
    async createCaptureRecord({ input, actorKind, tokenId, idempotencyKey, now }) {
      const nowIso = now.toISOString();
      const requestHash = captureRequestHash(input, tokenId);
      return withTenant(sql, tenantId, async (tx) => {
        if (idempotencyKey) {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}:capture:${idempotencyKey}`}, 0))`;
          const [existing] = await tx<{ response: unknown }[]>`
            SELECT response FROM idempotency_keys WHERE key = ${`capture:${idempotencyKey}`}`;
          const stored = unwrapStoredIdem(existing?.response);
          if (stored) {
            if (stored.request_hash && stored.request_hash !== requestHash) {
              throw new ApiError(
                409,
                'key_reused',
                'This Idempotency-Key was already used with a different capture payload; generate a fresh key per capture',
              );
            }
            return { ...stored.receipt, replayed: true };
          }
        }

        const fields = buildCaptureCanonicalFields(input, tokenId, nowIso);
        const content = { fields, body: input.text, attachments: [], trashed: false };
        const created = await createRecord(tx, tenantId, {
          kind: 'note',
          content,
          actor: { id: actorKind === 'owner' ? tenantId : null, kind: actorKind },
          source: 'create',
          action: 'capture.create',
          audit: {
            detail: {
              source_channel: input.source,
              ...(tokenId ? { capture_token_id: tokenId } : {}),
            },
          },
        });
        const hash = contentHash(created.recordId, 'note', content);
        const receipt: CaptureRecordReceipt = {
          record_id: created.recordId,
          version_id: created.versionId,
          event_id: created.eventId,
          content_hash: hash,
          title: input.title,
          kind: 'note',
          record_kind: 'capture',
          source_channel: input.source,
          inbox_state: 'triage',
          created_at: nowIso,
        };

        if (idempotencyKey) {
          const envelope: StoredIdemCapture = { receipt, request_hash: requestHash };
          await tx`
            INSERT INTO idempotency_keys (tenant_id, key, ok, response)
            VALUES (${tenantId}, ${`capture:${idempotencyKey}`}, true, ${JSON.stringify(envelope)}::text::jsonb)
            ON CONFLICT (tenant_id, key) DO NOTHING`;
        }

        return receipt;
      });
    },
  };
}

/**
 * In-memory canonical capture store for unit/HTTP tests without Postgres.
 * Bounded idempotency map satisfies V2-25; in-flight map serializes concurrent same-key requests.
 */
export function createMemoryCapturePersistence(): CapturePersistence & {
  records: Array<{ receipt: CaptureRecordReceipt; fields: Record<string, Json>; body: string }>;
  clear(): void;
} {
  const stored: Array<{ receipt: CaptureRecordReceipt; fields: Record<string, Json>; body: string }> = [];
  const idem = new Map<string, StoredIdemCapture>();
  const inflight = new Map<string, { requestHash: string; promise: Promise<CaptureRecordReceipt> }>();
  const MAX_IDEM = 512;

  return {
    records: stored,
    clear() {
      stored.length = 0;
      idem.clear();
      inflight.clear();
    },
    async createCaptureRecord({ input, tokenId, idempotencyKey, now }) {
      const requestHash = captureRequestHash(input, tokenId);
      if (idempotencyKey) {
        const cached = idem.get(idempotencyKey);
        if (cached) {
          if (cached.request_hash !== requestHash) {
            throw new ApiError(
              409,
              'key_reused',
              'This Idempotency-Key was already used with a different capture payload; generate a fresh key per capture',
            );
          }
          return { ...cached.receipt, replayed: true };
        }
        const running = inflight.get(idempotencyKey);
        if (running) {
          if (running.requestHash !== requestHash) {
            throw new ApiError(
              409,
              'key_reused',
              'This Idempotency-Key was already used with a different capture payload; generate a fresh key per capture',
            );
          }
          const settled = await running.promise;
          return { ...settled, replayed: true };
        }
      }

      const work = (async (): Promise<CaptureRecordReceipt> => {
        const nowIso = now.toISOString();
        const recordId = uuidv7();
        const versionId = uuidv7();
        const eventId = uuidv7();
        const fields = buildCaptureCanonicalFields(input, tokenId, nowIso);
        const hash = contentHash(recordId, 'note', { fields, body: input.text, attachments: [], trashed: false });
        const receipt: CaptureRecordReceipt = {
          record_id: recordId,
          version_id: versionId,
          event_id: eventId,
          content_hash: hash,
          title: input.title,
          kind: 'note',
          record_kind: 'capture',
          source_channel: input.source,
          inbox_state: 'triage',
          created_at: nowIso,
        };
        stored.push({ receipt, fields, body: input.text });
        if (idempotencyKey) {
          if (idem.size >= MAX_IDEM) {
            const first = idem.keys().next().value;
            if (first !== undefined) idem.delete(first);
          }
          idem.set(idempotencyKey, { receipt, request_hash: requestHash });
        }
        return receipt;
      })();

      if (idempotencyKey) {
        inflight.set(idempotencyKey, { requestHash, promise: work });
        try {
          return await work;
        } finally {
          inflight.delete(idempotencyKey);
        }
      }
      return work;
    },
  };
}
