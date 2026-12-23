// GB8 (V2-18, V2-25): Ephemeral Read & Digest -> Ignore & Bin.
// Produces 3-5 readable bullet pointers in an auto-flushed bounded-TTL memory cache.
// On Ignore & Bin: stores ZERO mail body, ZERO digest bullets, ZERO Outbox/Memory summary
// (preserving only the content-free §11 tombstone + minimal audit_events metadata)
// and deterministically flushes the ephemeral digest on completion, TTL expiry, or logout.
import { randomUUID } from 'node:crypto';
import type { ActionProposal, NamBoxApi } from '../../../web/src/api/contract.js';
import type { CanonicalFieldsPatch } from './types.js';

export interface EphemeralReadDigest {
  record_id: string;
  bullets: string[];
  created_at: string;
  expires_at: string;
  ephemeral: true;
  retained_in_outbox: false;
}

export interface EphemeralDigestCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface DigestEntry {
  tenantId: string;
  digest: EphemeralReadDigest;
  expiresAtMs: number;
}

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes bounded TTL

const HTML_TAG_RE = /<[^>]+>/g;
const BOILERPLATE_RE = /^(?:unsubscribe|view\s+in\s+browser|sent\s+from\s+my|this\s+email\s+was\s+sent|confidentiality\s+notice|privacy\s+policy|copyright\s+©|all\s+rights\s+reserved)/i;

/**
 * Pure plain-code (<2ms, $0 AI) Read & Digest bullet extractor.
 * Extracts up to 5 concise, readable bullet points (targeting 3-5 for typical mail,
 * and preserving available content without fabricating filler bullets for short notes).
 */
export function buildReadDigestBullets(input: { subject: string; body: string }): string[] {
  const plain = input.body
    .replace(HTML_TAG_RE, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();

  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushBullet = (raw: string, minLen = 8) => {
    const cleaned = raw
      .replace(/^[\s•*\-–—\d.)]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length < minLen) return;
    if (BOILERPLATE_RE.test(cleaned)) return;
    const clipped = cleaned.length > 160 ? `${cleaned.slice(0, 157).trimEnd()}…` : cleaned;
    const key = clipped.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(clipped);
  };

  if (input.subject.trim().length >= 4) {
    pushBullet(input.subject.trim(), 4);
  }

  for (const line of plain.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sentences = trimmed.split(/(?<=[.!?])\s+/);
    for (const sentence of sentences) {
      pushBullet(sentence);
      if (candidates.length >= 5) break;
    }
    if (candidates.length >= 5) break;
  }

  // Try clause splitting to reach 3 readable bullets when the body has multiple clauses.
  if (candidates.length < 3 && plain.length > 0) {
    const clauses = plain.split(/[;,:|]+/).map((s) => s.trim()).filter((s) => s.length >= 8);
    for (const clause of clauses) {
      pushBullet(clause);
      if (candidates.length >= 3) break;
    }
  }

  // Short-message fallback: preserve available non-empty content without fabricating filler bullets.
  if (candidates.length === 0) {
    if (input.subject.trim()) pushBullet(input.subject.trim(), 1);
    if (plain) pushBullet(plain, 1);
  }

  return candidates.slice(0, 5);
}

/**
 * Bounded-TTL in-memory cache for ephemeral Read & Digest bullets (V2-25).
 * Proactively evicts expired digests via an unref'd timer while idle, and is
 * deterministically flushed on Ignore & Bin completion, record.erase, revocation, or logout.
 */
export class EphemeralDigestCache {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, DigestEntry>();
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: EphemeralDigestCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private key(tenantId: string, recordId: string): string {
    return `${tenantId}::${recordId}`;
  }

  private rescheduleTimer(): void {
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.entries.size === 0) return;
    let earliest = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.expiresAtMs < earliest) earliest = entry.expiresAtMs;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(1, earliest - this.now());
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      this.sweepExpired();
      this.rescheduleTimer();
    }, delayMs);
    if (typeof this.sweepTimer.unref === 'function') {
      this.sweepTimer.unref();
    }
  }

  put(tenantId: string, recordId: string, bullets: string[]): EphemeralReadDigest {
    const nowMs = this.now();
    this.sweepExpired();
    const cacheKey = this.key(tenantId, recordId);
    this.entries.delete(cacheKey);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const expiresAtMs = nowMs + this.ttlMs;
    const digest: EphemeralReadDigest = {
      record_id: recordId,
      bullets: [...bullets],
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(expiresAtMs).toISOString(),
      ephemeral: true,
      retained_in_outbox: false,
    };
    this.entries.set(cacheKey, { tenantId, digest, expiresAtMs });
    this.rescheduleTimer();
    return digest;
  }

  get(tenantId: string, recordId: string): EphemeralReadDigest | null {
    const cacheKey = this.key(tenantId, recordId);
    const entry = this.entries.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAtMs <= this.now()) {
      this.entries.delete(cacheKey);
      this.rescheduleTimer();
      return null;
    }
    return entry.digest;
  }

  flushRecord(tenantId: string, recordId: string): boolean {
    const removed = this.entries.delete(this.key(tenantId, recordId));
    if (removed) this.rescheduleTimer();
    return removed;
  }

  flushTenant(tenantId: string): number {
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.tenantId === tenantId) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    if (removed > 0) this.rescheduleTimer();
    return removed;
  }

  flushAll(): number {
    const count = this.entries.size;
    this.entries.clear();
    this.rescheduleTimer();
    return count;
  }

  sweepExpired(): number {
    const nowMs = this.now();
    let removed = 0;
    for (const [k, entry] of this.entries) {
      if (entry.expiresAtMs <= nowMs) {
        this.entries.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  /** Clears all entries and cancels any pending expiry timer during teardown. */
  dispose(): void {
    this.flushAll();
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface IgnoreAndBinTombstonePlan {
  record_id: string;
  /** Content-free canonical fields: zero body, zero digest, zero summary. */
  tombstone_fields: CanonicalFieldsPatch;
  tombstone_body: '';
  retained_body: false;
  retained_summary: false;
  retained_digest: false;
  ephemeral_digest_flushed: boolean;
  audit_metadata: {
    disposition: 'ignored_and_binned';
    retention_mode: 'ephemeral';
    record_id: string;
  };
  action_proposal?: ActionProposal;
}

/**
 * Prepares the content-free V2-18 Ignore & Bin tombstone + single-item §11 `mail.trash` proposal
 * (with `erase_content: true` so approval erases canonical body/history while keeping the tombstone),
 * and deterministically flushes the ephemeral digest ONLY after proposal creation succeeds.
 * Never executes Gmail trash directly without owner approval.
 */
export async function prepareIgnoreAndBin(input: {
  tenantId: string;
  recordId: string;
  digestCache: EphemeralDigestCache;
  records?: Pick<NamBoxApi, 'createActionProposal'>;
  idempotencyKey?: string;
}): Promise<IgnoreAndBinTombstonePlan> {
  const tombstoneFields: CanonicalFieldsPatch = {
    tombstone: true,
    disposition: 'ignored_and_binned',
    retention_mode: 'ephemeral',
  };

  let actionProposal: ActionProposal | undefined;
  if (input.records) {
    actionProposal = await input.records.createActionProposal(
      'mail.trash',
      { mail_id: input.recordId, erase_content: true },
      'Ignore & Bin after ephemeral Read & Digest (zero body/summary retained)',
      input.recordId,
      input.idempotencyKey ?? `ignore-bin-${input.recordId}-${randomUUID()}`,
    );
  }

  // Flush only after proposal creation succeeds so transient errors do not discard the readable digest.
  const flushed = input.digestCache.flushRecord(input.tenantId, input.recordId);

  return {
    record_id: input.recordId,
    tombstone_fields: tombstoneFields,
    tombstone_body: '',
    retained_body: false,
    retained_summary: false,
    retained_digest: false,
    ephemeral_digest_flushed: flushed,
    audit_metadata: {
      disposition: 'ignored_and_binned',
      retention_mode: 'ephemeral',
      record_id: input.recordId,
    },
    ...(actionProposal ? { action_proposal: actionProposal } : {}),
  };
}
