// GB2 (V2-24, V2-25, V2-34): typed client helpers for the V2 canonical views, lazy body,
// knowledge graph edges, and single-round-trip bootstrap endpoint.
// Kept separate from API_METHODS / NamBoxApi so existing §11.7 contract invariants stay untouched.
import type {
  BootstrapResponse,
  LiveEvent,
  LiveEventType,
  NamBoxApi,
  RecordBodyResponse,
  RecordRelation,
  RecordRelationType,
  SlimQuery,
  SlimQueryPage,
  V2ExtendedApi,
  Version,
} from './contract.js';
import { ApiError, type ApiErrorCode, type ApiErrorExtra, NetworkError } from './errors.js';
import { HttpError } from './http/HttpApi.js';

interface ErrorEnvelope {
  code?: unknown;
  message?: unknown;
  facet?: unknown;
  record_id?: unknown;
  kind?: unknown;
  current?: unknown;
}

function isApiStatus(status: number): status is ApiError['status'] {
  return status === 404 || status === 409 || status === 422 || status === 423;
}

function parseErrorExtra(body: ErrorEnvelope): ApiErrorExtra {
  const extra: ApiErrorExtra = {};
  if (typeof body.facet === 'string') extra.facet = body.facet;
  if (typeof body.record_id === 'string') extra.record_id = body.record_id;
  if (typeof body.kind === 'string') extra.kind = body.kind;
  if (
    body.current !== null
    && typeof body.current === 'object'
    && !Array.isArray(body.current)
    && typeof (body.current as Record<string, unknown>).current_version_id === 'string'
    && typeof (body.current as Record<string, unknown>).current_content_hash === 'string'
  ) {
    extra.current = body.current as { current_version_id: string; current_content_hash: string };
  }
  return extra;
}

export function createHttpV2Api(opts: { baseUrl?: string; fetch?: typeof globalThis.fetch; onUnauthorized?: () => void } = {}): V2ExtendedApi {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args));

  async function req<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    let text: string;
    try {
      res = await fetchFn(`${baseUrl}/api/v1${path}`, {
        method,
        credentials: 'same-origin',
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      });
      text = await res.text();
    } catch {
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
      const env = (parsed !== null && typeof parsed === 'object' ? parsed : {}) as ErrorEnvelope;
      const code = typeof env.code === 'string' ? env.code : 'http_error';
      const message = typeof env.message === 'string' ? env.message : `Request failed (${res.status})`;
      if (isApiStatus(res.status) && typeof env.code === 'string') {
        throw new ApiError(res.status, env.code as ApiErrorCode, message, parseErrorExtra(env));
      }
      throw new HttpError(res.status, code, message);
    }

    return parsed as T;
  }

  return {
    queryRecordsSlim(q: SlimQuery = {}): Promise<SlimQueryPage> {
      return req('POST', '/records/slim-query', q);
    },
    getRecordBody(id: string): Promise<RecordBodyResponse> {
      return req('GET', `/records/${encodeURIComponent(id)}/body`);
    },
    getRecordAsOf(id: string, asOfIso: string): Promise<Version & { erased_at: string | null }> {
      return req('GET', `/records/${encodeURIComponent(id)}/as-of?at=${encodeURIComponent(asOfIso)}`);
    },
    listRecordRelations(id: string): Promise<RecordRelation[]> {
      return req('GET', `/records/${encodeURIComponent(id)}/relations`);
    },
    createRecordRelation(fromRecordId: string, toRecordId: string, relationType: RecordRelationType): Promise<RecordRelation> {
      return req('POST', `/records/${encodeURIComponent(fromRecordId)}/relations`, {
        to_record_id: toRecordId,
        relation_type: relationType,
      });
    },
    getBootstrap(): Promise<BootstrapResponse> {
      return req('GET', '/bootstrap');
    },
  };
}

/** Synthetic stand-in adapter matching V2ExtendedApi for tests and offline preview. */
export function createStandInV2Api(api: NamBoxApi): V2ExtendedApi {
  return {
    async queryRecordsSlim(q: SlimQuery = {}): Promise<SlimQueryPage> {
      const kinds = q.kinds && q.kinds.length > 0 ? q.kinds : ['mail'];
      const pages = await Promise.all(
        kinds.map((k) =>
          api.queryRecords({
            kinds: [k],
            limit: q.limit ?? 50,
            ...(q.cursor ? { cursor: q.cursor } : {}),
          }),
        ),
      );
      const merged = pages.flatMap((p) => p.rows);
      const mapped = merged
        .filter((r) => q.include_trashed || !r.current.trashed)
        .map((r) => {
          const workspaces = Array.isArray(r.current.fields.workspaces) && (r.current.fields.workspaces as unknown[]).length > 0
            ? (r.current.fields.workspaces as string[]).filter((x): x is string => typeof x === 'string')
            : Array.isArray(r.current.fields.workspace_tags)
              ? (r.current.fields.workspace_tags as string[]).filter((x): x is string => typeof x === 'string')
              : [];
          const tags = Array.isArray(r.current.fields.tags)
            ? (r.current.fields.tags as string[]).filter((x): x is string => typeof x === 'string')
            : [];
          const department = typeof r.current.fields.department === 'string' ? r.current.fields.department : null;
          const sensitivity = typeof r.current.fields.sensitivity === 'string' ? r.current.fields.sensitivity.toLowerCase() : 'normal';
          const hiddenMeta = sensitivity === 'phi' || sensitivity === 'vault';
          return {
            id: r.id,
            kind: r.kind,
            current_version_id: r.current.id,
            seq: r.current.seq,
            trashed: r.current.trashed,
            fields: r.current.fields,
            content_hash: r.current.content_hash,
            created_at: r.current.created_at,
            version_created_at: r.current.created_at,
            source: r.current.source,
            erased_at: null,
            occurred_at: hiddenMeta ? null : (typeof r.current.fields.occurred_at === 'string' ? r.current.fields.occurred_at : null),
            source_date: hiddenMeta ? null : (typeof r.current.fields.source_date === 'string' ? r.current.fields.source_date : null),
            record_kind: hiddenMeta ? null : (typeof r.current.fields.record_kind === 'string' ? r.current.fields.record_kind : null),
            source_channel: hiddenMeta ? null : (typeof r.current.fields.source_channel === 'string' ? r.current.fields.source_channel : null),
            retention_mode: 'normal',
            media_types: [],
            workspaces: hiddenMeta ? [] : workspaces,
            department: hiddenMeta ? null : department,
            people: [],
            tags: hiddenMeta ? [] : tags,
            waiting_on: null,
            due_at: null,
            completed_at: null,
            sensitivity,
          };
        })
        .filter((item) => !q.workspace || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.workspaces.includes(q.workspace)))
        .filter((item) => !q.tag || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.tags.includes(q.tag)))
        .filter((item) => !q.department || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.department === q.department));
      return {
        items: mapped.slice(0, q.limit ?? 50),
        next_cursor: pages.length === 1 ? pages[0]!.next_cursor : null,
      };
    },
    async getRecordBody(id: string): Promise<RecordBodyResponse> {
      const view = await api.getRecord(id);
      return {
        record_id: view.id,
        version_id: view.current.id,
        body: view.current.body,
        content_hash: view.current.content_hash,
        erased_at: null,
      };
    },
    async getRecordAsOf(id: string, asOfIso: string): Promise<Version & { erased_at: string | null }> {
      const ms = Date.parse(asOfIso);
      if (!Number.isFinite(ms)) {
        throw new ApiError(422, 'invalid_params', 'Provide a valid ISO timestamp for as-of replay');
      }
      const versions = await api.getVersions(id);
      const matching = versions.filter((v) => Date.parse(v.created_at) <= ms).sort((a, b) => b.seq - a.seq);
      if (matching.length === 0) throw new ApiError(404, 'not_found', 'No version existed at that time');
      return { ...matching[0]!, erased_at: null };
    },
    async listRecordRelations(id: string): Promise<RecordRelation[]> {
      await api.getRecord(id);
      return [];
    },
    async createRecordRelation(fromRecordId: string, toRecordId: string, relationType: RecordRelationType): Promise<RecordRelation> {
      await api.getRecord(fromRecordId);
      await api.getRecord(toRecordId);
      if (fromRecordId === toRecordId) throw new ApiError(422, 'invalid_params', 'A record cannot link to itself');
      return {
        id: `rel-${fromRecordId}-${toRecordId}`,
        from_record_id: fromRecordId,
        to_record_id: toRecordId,
        relation_type: relationType,
        created_at: new Date().toISOString(),
        audit_event_id: `audit-rel-${fromRecordId}`,
      };
    },
    async getBootstrap(): Promise<BootstrapResponse> {
      const [setup, proposals, actions, initialRecords] = await Promise.all([
        api.getSetup(),
        api.listProposals({ include: 'waiting' }),
        api.listActionProposals({ include: 'waiting' }),
        this.queryRecordsSlim({ kinds: ['mail'], limit: 50 }),
      ]);
      return {
        auth_status: null,
        setup,
        counts: {
          inbox: initialRecords.items.length,
          pending_proposals: proposals.length,
          pending_actions: actions.length,
        },
        initial_records: initialRecords,
      };
    },
  };
}

const LIVE_EVENT_TYPES: readonly LiveEventType[] = [
  'records.changed',
  'proposals.changed',
  'actions.changed',
  'record.erased',
];

/** Subscribes to content-free SSE invalidation events from GET /api/v1/events. */
export function subscribeLiveEvents(
  onEvent: (event: LiveEvent) => void,
  opts: { baseUrl?: string } = {},
): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const es = new EventSource(`${baseUrl}/api/v1/events`, { withCredentials: true });
  const listeners: Array<[LiveEventType, (e: MessageEvent) => void]> = [];

  for (const type of LIVE_EVENT_TYPES) {
    const handler = (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as LiveEvent;
        if (type === 'record.erased') {
          const g = globalThis as { dispatchEvent?: (e: unknown) => boolean; CustomEvent?: new (name: string) => unknown };
          if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
            g.dispatchEvent(new g.CustomEvent('nambox:record-erased'));
          }
        }
        onEvent({ ...parsed, type });
      } catch {
        // Ignore malformed heartbeat/event frames.
      }
    };
    es.addEventListener(type, handler as EventListener);
    listeners.push([type, handler]);
  }

  return () => {
    for (const [type, handler] of listeners) {
      es.removeEventListener(type, handler as EventListener);
    }
    es.close();
  };
}
