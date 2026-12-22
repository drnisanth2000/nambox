// GB3 (V2-32, V2-33): read-only Mail V2 routes mounted under /api/v1.
// Exposes live sync status ("Last pulled: Xm ago") and owner Gmail labels (system folders filtered out).
import type { Hono } from 'hono';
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

function cleanOwnerLabels(raw: readonly string[]): string[] {
  const out = new Set<string>();
  for (const label of raw) {
    const trimmed = label.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (
      lower === 'inbox'
      || lower === '[gmail]'
      || lower.startsWith('[gmail]/')
      || lower === '[google mail]'
      || lower.startsWith('[google mail]/')
      || trimmed.startsWith('\\')
    ) {
      continue;
    }
    out.add(trimmed);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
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
