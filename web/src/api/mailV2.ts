// GB3 (V2-07, V2-32, V2-33): typed client helpers for Mail V2 sync status, mirrored Gmail labels,
// tab/label classification, and workspace defaults. Kept separate from API_METHODS so the §11.7
// contract invariant in HttpApi.test.ts remains untouched (matching web/src/api/v2.ts).
import type { NamBoxApi, Registry, RecordView } from './contract.js';
import { NetworkError } from './errors.js';
import { HttpError } from './http/HttpApi.js';
import { CfReauthError, namboxFetch } from './http/transport.js';

export type GmailCategory = 'primary' | 'promotions' | 'social' | 'updates' | 'forums';
export type GmailFolderKind = 'inbox' | 'bin' | 'spam' | 'all_mail';
export type GmailTabKey = 'primary' | 'promotions' | 'bin' | 'spam';

export interface MailSyncStatus {
  lastPulledAt: string | null;
  syncing: boolean;
  lastError: string | null;
}

export interface MailV2Api {
  getSyncStatus(): Promise<MailSyncStatus>;
  listLabels(): Promise<string[]>;
}

export const GMAIL_TABS: ReadonlyArray<{ key: GmailTabKey; label: string; readOnly: boolean }> = [
  { key: 'primary', label: 'Primary', readOnly: false },
  { key: 'promotions', label: 'Promotions', readOnly: false },
  { key: 'bin', label: 'Bin', readOnly: true },
  { key: 'spam', label: 'Spam', readOnly: true },
];

export const DEFAULT_WORKSPACES = ['Clinic', 'Home & Bills', 'Education', 'Personal'] as const;

export function isGmailTabKey(value: string | null | undefined): value is GmailTabKey {
  return value === 'primary' || value === 'promotions' || value === 'bin' || value === 'spam';
}

export function isReadOnlyMailTab(tab: GmailTabKey): boolean {
  return tab === 'bin' || tab === 'spam';
}

/** Human-readable relative timestamp for the "Last pulled" header chip (V2-33). */
export function formatLastPulled(lastPulledAt: string | null, nowMs: number = Date.now()): string {
  if (!lastPulledAt) return 'Not pulled yet';
  const parsed = Date.parse(lastPulledAt);
  if (!Number.isFinite(parsed)) return 'Not pulled yet';
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 45) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export interface WorkspaceOption {
  key: string;
  label: string;
}

/** Derives workspace navigation options preserving opt.key for routing/matching and opt.label for display. */
export function deriveWorkspaceOptions(registry: Registry | undefined): WorkspaceOption[] {
  const seen = new Set<string>();
  const out: WorkspaceOption[] = [];
  const add = (rawKey: string, rawLabel?: string) => {
    const key = rawKey.trim();
    if (!key) return;
    const norm = key.toLowerCase();
    const label = (rawLabel ?? key).trim() || key;
    if (seen.has(norm)) {
      const existing = out.find((o) => o.key.toLowerCase() === norm);
      if (existing && rawLabel && rawLabel.trim()) existing.label = label;
      return;
    }
    seen.add(norm);
    out.push({ key, label });
  };
  for (const name of DEFAULT_WORKSPACES) add(name, name);
  const wsFacet = registry?.facets.find((f) => f.key === 'workspace_tags');
  if (wsFacet?.options) {
    for (const opt of wsFacet.options) add(opt.key, opt.label || opt.key);
  }
  return out;
}

/** Derives workspace navigation list from the registry, ensuring V2-07 defaults are always present. */
export function deriveWorkspaces(registry: Registry | undefined): string[] {
  return deriveWorkspaceOptions(registry).map((o) => o.label);
}

const EXACT_BIN_FOLDERS = new Set([
  '[gmail]/trash',
  '[gmail]/bin',
  '[google mail]/trash',
  '[google mail]/bin',
]);

const EXACT_SPAM_FOLDERS = new Set([
  '[gmail]/spam',
  '[gmail]/junk',
  '[google mail]/spam',
  '[google mail]/junk',
]);

/** Returns canonical Gmail tab bucket for a mail record without mutating anything. */
export function tabOfMailRecord(row: Pick<RecordView, 'current'>): GmailTabKey {
  const gmail = row.current.fields.gmail as { folder_kind?: unknown; category?: unknown; folder?: unknown } | undefined;
  const folderKind = typeof gmail?.folder_kind === 'string' ? gmail.folder_kind.trim().toLowerCase() : '';
  if (folderKind === 'bin') return 'bin';
  if (folderKind === 'spam') return 'spam';
  if (folderKind !== 'inbox' && folderKind !== 'all_mail') {
    const folder = typeof gmail?.folder === 'string' ? gmail.folder.trim().toLowerCase() : '';
    if (EXACT_BIN_FOLDERS.has(folder)) return 'bin';
    if (EXACT_SPAM_FOLDERS.has(folder)) return 'spam';
  }
  const category = typeof gmail?.category === 'string' ? gmail.category.trim().toLowerCase() : '';
  if (category === 'promotions') return 'promotions';
  return 'primary';
}

/** Extracts clean owner labels from a mail record. */
export function labelsOfMailRecord(row: Pick<RecordView, 'current'>): string[] {
  const state = row.current.fields.gmail_state as { labels?: unknown } | undefined;
  if (!Array.isArray(state?.labels)) return [];
  return state.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0 && !l.startsWith('\\'));
}

export function createHttpMailV2Api(
  opts: { baseUrl?: string; fetch?: typeof globalThis.fetch; onUnauthorized?: () => void } = {},
): MailV2Api {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args));

  async function getJson<T>(path: string): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await namboxFetch(`${baseUrl}/api/v1${path}`, {
        method: 'GET',
      }, { fetchImpl: fetchFn, readOnly: true });
      text = await res.text();
    } catch (err) {
      if (err instanceof CfReauthError) throw err;
      throw new NetworkError('Could not reach the NamBox server');
    }
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (res.ok) throw new NetworkError('The server sent an unreadable response');
      }
    }
    if (!res.ok) {
      if (res.status === 401) {
        const g = globalThis as { dispatchEvent?: (ev: unknown) => boolean; CustomEvent?: new (type: string) => unknown };
        if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
          g.dispatchEvent(new g.CustomEvent('nambox:unauthorized'));
        }
        opts.onUnauthorized?.();
      }
      const env = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as { code?: unknown; message?: unknown };
      const code = typeof env.code === 'string' ? env.code : 'http_error';
      const message = typeof env.message === 'string' ? env.message : `Request failed (${res.status})`;
      throw new HttpError(res.status, code, message);
    }
    return parsed as T;
  }

  return {
    async getSyncStatus(): Promise<MailSyncStatus> {
      const data = await getJson<Partial<MailSyncStatus>>('/mail/sync-status');
      return {
        lastPulledAt: typeof data?.lastPulledAt === 'string' ? data.lastPulledAt : null,
        syncing: Boolean(data?.syncing),
        lastError: typeof data?.lastError === 'string' ? data.lastError : null,
      };
    },
    async listLabels(): Promise<string[]> {
      const data = await getJson<{ labels?: unknown }>('/mail/labels');
      if (!Array.isArray(data?.labels)) return [];
      return data.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0);
    },
  };
}

/** Synthetic stand-in MailV2Api: never makes network requests; derives labels from existing mail records. */
export function createStandInMailV2Api(
  api: NamBoxApi,
  opts: { now?: () => number; initialLastPulledAt?: string | null } = {},
): MailV2Api {
  const now = opts.now ?? (() => Date.now());
  const state: MailSyncStatus = {
    lastPulledAt: opts.initialLastPulledAt !== undefined ? opts.initialLastPulledAt : new Date(now() - 2 * 60_000).toISOString(),
    syncing: false,
    lastError: null,
  };

  return {
    async getSyncStatus(): Promise<MailSyncStatus> {
      return { ...state };
    },
    async listLabels(): Promise<string[]> {
      const out = new Set<string>();
      try {
        const page = await api.queryRecords({ kinds: ['mail'], limit: 100 });
        for (const row of page.rows) {
          for (const l of labelsOfMailRecord(row)) out.add(l);
          const tags = row.current.fields.workspace_tags;
          if (Array.isArray(tags)) {
            for (const t of tags) {
              if (typeof t === 'string' && t.trim()) out.add(t.trim());
            }
          }
        }
      } catch {
        return [];
      }
      return [...out].sort((a, b) => a.localeCompare(b));
    },
  };
}

/** Cursor-paginated non-trashed record loader with cycle protection shared by shell views and CommandPalette. */
export async function loadAllKindRecords(api: NamBoxApi, kind: string): Promise<RecordView[]> {
  const rows: RecordView[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await api.queryRecords({ kinds: [kind], limit: 100, cursor });
    for (const row of page.rows) {
      if (!row.current.trashed) rows.push(row);
    }
    cursor = page.next_cursor;
    if (cursor !== null && seen.has(cursor)) throw new Error('The record list repeated a page');
    if (cursor !== null) seen.add(cursor);
  } while (cursor);
  return rows;
}
