// GB3 (V2-32, V2-33): read-only Mail V2 routes mounted under /api/v1.
// Exposes live sync status ("Last pulled: Xm ago") and owner Gmail labels (system folders filtered out).
import type { Hono } from 'hono';
import { isSystemFolder } from './in/client.js';
import type { MailSyncStatus } from './live/worker.js';

export interface MailV2RouteDeps {
  getSyncStatus?: () => MailSyncStatus;
  listLabels?: () => Promise<string[]>;
  onError?: (err: unknown, path: string) => void;
}

const DEFAULT_SYNC_STATUS: MailSyncStatus = {
  lastPulledAt: null,
  syncing: false,
  lastError: null,
};

export function cleanOwnerLabels(raw: readonly string[]): string[] {
  const out = new Set<string>();
  for (const label of raw) {
    const trimmed = label.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (
      isSystemFolder({ path: trimmed })
      || lower.startsWith('^smartlabel_')
      || lower.startsWith('category_')
    ) {
      continue;
    }
    out.add(trimmed);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export interface CachedLabelLoader {
  load(): Promise<string[]>;
  invalidate(): void;
}

/**
 * Bounded TTL + single-flight cache for read-only IMAP LIST calls so concurrent or repeated
 * GET /api/v1/mail/labels requests never trigger an IMAP connection storm.
 */
export function createCachedLabelLoader(
  fetcher: () => Promise<string[]>,
  opts: { ttlMs?: number; now?: () => number } = {},
): CachedLabelLoader {
  const ttlMs = opts.ttlMs ?? 60_000;
  const now = opts.now ?? (() => Date.now());
  let cached: { labels: string[]; expiresAt: number } | null = null;
  let inflight: Promise<string[]> | null = null;
  let generation = 0;

  return {
    async load(): Promise<string[]> {
      if (cached && now() < cached.expiresAt) {
        return cached.labels;
      }
      if (inflight) return inflight;
      const startGen = generation;
      const p = fetcher()
        .then((raw) => {
          const clean = cleanOwnerLabels(raw);
          if (generation === startGen) {
            cached = { labels: clean, expiresAt: now() + ttlMs };
          }
          return clean;
        })
        .finally(() => {
          if (inflight === p) inflight = null;
        });
      inflight = p;
      return p;
    },
    invalidate(): void {
      generation += 1;
      cached = null;
      inflight = null;
    },
  };
}

export function mountMailV2Routes(api: Hono, deps: MailV2RouteDeps = {}): void {
  api.get('/mail/sync-status', (c) => {
    const status = deps.getSyncStatus ? deps.getSyncStatus() : DEFAULT_SYNC_STATUS;
    return c.json({
      lastPulledAt: status.lastPulledAt,
      syncing: status.syncing,
      lastError: status.lastError,
    });
  });

  api.get('/mail/labels', async (c) => {
    if (!deps.listLabels) {
      return c.json({ labels: [] });
    }
    try {
      const raw = await deps.listLabels();
      return c.json({ labels: cleanOwnerLabels(raw) });
    } catch (err) {
      deps.onError?.(err, '/mail/labels');
      return c.json(
        { code: 'mail_labels_failed', message: 'Could not read Gmail labels right now. Please try again.' },
        502,
      );
    }
  });
}
