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
  const relations: RecordRelation[] = [];

  async function readAllRecords(): Promise<Array<{ id: string; kind: string; current: Version }>> {
    const maybeStandIn = api as unknown as {
      _listAllRecordViews?: () => Array<{ id: string; kind: string; current: Version }>;
    };
    if (typeof maybeStandIn._listAllRecordViews === 'function') {
      return maybeStandIn._listAllRecordViews();
    }
    const registry = await api.getRegistry();
    const kinds = registry.kinds.map((k) => k.key).filter((k) => k !== 'study_entry');
    const out: Array<{ id: string; kind: string; current: Version }> = [];
    for (const kind of kinds) {
      let cursor: string | null = null;
      do {
        const page = await api.queryRecords({
          kinds: [kind],
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        out.push(...page.rows);
        cursor = page.next_cursor;
      } while (cursor !== null);
    }
    return out;
  }

  const VALID_RETENTION = new Set(['normal', 'ephemeral', 'archived']);

  function stringArray(v: unknown): string[] {
    if (!Array.isArray(v)) return [];
    const out = new Set<string>();
    for (const x of v) {
      if (typeof x === 'string' && x.trim()) out.add(x.trim());
    }
    return [...out];
  }

  function trimOrNull(v: unknown): string | null {
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }

  function toSlimItem(r: { id: string; kind: string; current: Version }) {
    const rawWorkspaces = stringArray(r.current.fields.workspaces);
    const workspaces = rawWorkspaces.length > 0 ? rawWorkspaces : stringArray(r.current.fields.workspace_tags);
    const tags = stringArray(r.current.fields.tags);
    const mediaTypes = stringArray(r.current.fields.media_types);
    const people = stringArray(r.current.fields.people);
    const department = trimOrNull(r.current.fields.department);
    const rawRetention = typeof r.current.fields.retention_mode === 'string'
      ? r.current.fields.retention_mode.trim().toLowerCase()
      : 'normal';
    const retentionMode = VALID_RETENTION.has(rawRetention) ? rawRetention : 'normal';
    const VALID_SENS = new Set(['normal', 'sensitive', 'phi', 'vault']);
    const rawSens = typeof r.current.fields.sensitivity === 'string'
      ? r.current.fields.sensitivity.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().toLowerCase()
      : '';
    const isHeld = typeof r.current.fields.held === 'string'
      && r.current.fields.held.normalize('NFKC').replace(/\p{Cf}/gu, '').trim().length > 0;
    const sensitivity = isHeld
      ? 'phi'
      : !rawSens
        ? 'normal'
        : VALID_SENS.has(rawSens)
          ? rawSens
          : 'phi';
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
      occurred_at: hiddenMeta ? null : trimOrNull(r.current.fields.occurred_at),
      source_date: hiddenMeta ? null : trimOrNull(r.current.fields.source_date),
      record_kind: hiddenMeta ? null : trimOrNull(r.current.fields.record_kind),
      source_channel: hiddenMeta ? null : trimOrNull(r.current.fields.source_channel),
      retention_mode: hiddenMeta ? 'normal' : retentionMode,
      media_types: hiddenMeta ? [] : mediaTypes,
      workspaces: hiddenMeta ? [] : workspaces,
      department: hiddenMeta ? null : department,
      people: hiddenMeta ? [] : people,
      tags: hiddenMeta ? [] : tags,
      waiting_on: hiddenMeta ? null : trimOrNull(r.current.fields.waiting_on),
      due_at: hiddenMeta ? null : trimOrNull(r.current.fields.due_at),
      completed_at: hiddenMeta ? null : trimOrNull(r.current.fields.completed_at),
      sensitivity,
    };
  }

  return {
    async queryRecordsSlim(q: SlimQuery = {}): Promise<SlimQueryPage> {
      const limit = q.limit ?? 50;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ApiError(422, 'invalid_params', 'Page limit must be between 1 and 100');
      }
      const kindsFilter = Array.isArray(q.kinds) && q.kinds.length > 0 ? new Set(q.kinds) : null;
      const workspace = trimOrNull(q.workspace);
      const tag = trimOrNull(q.tag);
      const department = trimOrNull(q.department);
      const cursor = trimOrNull(q.cursor);
      const all = await readAllRecords();
      const matching = all
        .filter((r) => r.kind !== 'study_entry')
        .filter((r) => !kindsFilter || kindsFilter.has(r.kind))
        .filter((r) => q.include_trashed === true || !r.current.trashed)
        .map(toSlimItem)
        .filter((item) => !workspace || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.workspaces.includes(workspace)))
        .filter((item) => !tag || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.tags.includes(tag)))
        .filter((item) => !department || (item.sensitivity !== 'phi' && item.sensitivity !== 'vault' && item.department === department))
        .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .filter((item) => cursor === null || item.id < cursor);
      const hasMore = matching.length > limit;
      const items = hasMore ? matching.slice(0, limit) : matching;
      return {
        items,
        next_cursor: hasMore && items.length > 0 ? items[items.length - 1]!.id : null,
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
      return relations
        .filter((r) => r.from_record_id === id || r.to_record_id === id)
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    },
    async createRecordRelation(fromRecordId: string, toRecordId: string, relationType: RecordRelationType): Promise<RecordRelation> {
      await api.getRecord(fromRecordId);
      await api.getRecord(toRecordId);
      if (fromRecordId === toRecordId) throw new ApiError(422, 'invalid_params', 'A record cannot link to itself');
      const existing = relations.find(
        (r) => r.from_record_id === fromRecordId && r.to_record_id === toRecordId && r.relation_type === relationType,
      );
      if (existing) {
        throw new ApiError(409, 'invalid_params', 'This link already exists');
      }
      const created: RecordRelation = {
        id: `rel-${relations.length + 1}`,
        from_record_id: fromRecordId,
        to_record_id: toRecordId,
        relation_type: relationType,
        created_at: new Date().toISOString(),
        audit_event_id: `audit-rel-${relations.length + 1}`,
      };
      relations.push(created);
      return created;
    },
    async getBootstrap(): Promise<BootstrapResponse> {
      const [setup, proposals, actions, allRecords, initialRecords] = await Promise.all([
        api.getSetup(),
        api.listProposals({ include: 'waiting' }),
        api.listActionProposals({ include: 'waiting' }),
        readAllRecords(),
        this.queryRecordsSlim({ kinds: ['mail'], limit: 50 }),
      ]);
      const inboxCount = allRecords.filter((r) => r.kind === 'mail' && !r.current.trashed).length;
      return {
        auth_status: null,
        setup,
        counts: {
          inbox: inboxCount,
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
  opts: { baseUrl?: string; onReconnect?: () => void } = {},
): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const es = new EventSource(`${baseUrl}/api/v1/events`, { withCredentials: true });
  const listeners: Array<[string, EventListener]> = [];
  let closed = false;
  let sawReady = false;
  let probingAuth = false;

  const onReady: EventListener = () => {
    if (sawReady) {
      opts.onReconnect?.();
    } else {
      sawReady = true;
    }
  };
  es.addEventListener('ready', onReady);
  listeners.push(['ready', onReady]);

  const onError: EventListener = () => {
    if (closed || probingAuth || es.readyState !== EventSource.CLOSED) return;
    if (typeof globalThis.fetch !== 'function') return;
    probingAuth = true;
    void globalThis.fetch(`${baseUrl}/api/v1/auth/status`, { credentials: 'same-origin' })
      .then(async (res) => {
        if (closed) return;
        const body = res.ok ? await res.json().catch(() => null) as { authenticated?: boolean } | null : null;
        if (res.status === 401 || (body !== null && body.authenticated === false)) {
          const g = globalThis as { dispatchEvent?: (e: unknown) => boolean; CustomEvent?: new (name: string) => unknown };
          if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
            g.dispatchEvent(new g.CustomEvent('nambox:unauthorized'));
          }
        }
      })
      .catch(() => {
        // Network still offline; stay quiet until next explicit action or mount.
      })
      .finally(() => {
        probingAuth = false;
      });
  };
  es.addEventListener('error', onError);
  listeners.push(['error', onError]);

  for (const type of LIVE_EVENT_TYPES) {
    const handler: EventListener = (ev) => {
      try {
        const parsed = JSON.parse(String((ev as MessageEvent).data)) as LiveEvent;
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
    es.addEventListener(type, handler);
    listeners.push([type, handler]);
  }

  return () => {
    closed = true;
    for (const [type, handler] of listeners) {
      es.removeEventListener(type, handler);
    }
    es.close();
  };
}
