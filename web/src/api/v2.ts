// GB2 (V2-24, V2-25, V2-34): typed client helpers for the V2 canonical views, lazy body,
// knowledge graph edges, and single-round-trip bootstrap endpoint.
// Kept separate from API_METHODS / NamBoxApi so existing §11.7 contract invariants stay untouched.
import type {
  BootstrapResponse,
  NamBoxApi,
  RecordBodyResponse,
  RecordRelation,
  RecordRelationType,
  SlimQuery,
  SlimQueryPage,
  V2ExtendedApi,
  Version,
} from './contract.js';
import { ApiError } from './errors.js';

export function createHttpV2Api(opts: { baseUrl?: string; fetch?: typeof globalThis.fetch } = {}): V2ExtendedApi {
  const baseUrl = (opts.baseUrl ?? '').replace(/\/+$/, '');
  const fetchFn = opts.fetch ?? ((...args) => globalThis.fetch(...args));

  async function req<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetchFn(`${baseUrl}/api/v1${path}`, {
      method,
      credentials: 'same-origin',
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    if (!res.ok) {
      if (res.status === 401) {
        const g = globalThis as { dispatchEvent?: (ev: unknown) => boolean; CustomEvent?: new (type: string) => unknown };
        if (typeof g.dispatchEvent === 'function' && typeof g.CustomEvent === 'function') {
          g.dispatchEvent(new g.CustomEvent('nambox:unauthorized'));
        }
      }
      throw new ApiError(res.status === 404 || res.status === 409 || res.status === 422 || res.status === 423 ? res.status : 422, 'invalid_params', `Request failed (${res.status})`);
    }
    return (await res.json()) as T;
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
      const kind = q.kinds?.[0] ?? 'mail';
      const page = await api.queryRecords({
        kinds: [kind],
        limit: q.limit ?? 50,
        ...(q.cursor ? { cursor: q.cursor } : {}),
      });
      const rows = q.include_trashed ? page.rows : page.rows.filter((r) => !r.current.trashed);
      return {
        items: rows.map((r) => ({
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
          occurred_at: typeof r.current.fields.occurred_at === 'string' ? r.current.fields.occurred_at : null,
          source_date: typeof r.current.fields.source_date === 'string' ? r.current.fields.source_date : null,
          record_kind: typeof r.current.fields.record_kind === 'string' ? r.current.fields.record_kind : null,
          source_channel: typeof r.current.fields.source_channel === 'string' ? r.current.fields.source_channel : null,
          retention_mode: 'normal',
          media_types: [],
          workspaces: Array.isArray(r.current.fields.workspace_tags)
            ? (r.current.fields.workspace_tags as string[]).filter((x): x is string => typeof x === 'string')
            : [],
          department: null,
          people: [],
          tags: [],
          waiting_on: null,
          due_at: null,
          completed_at: null,
          sensitivity: typeof r.current.fields.sensitivity === 'string' ? r.current.fields.sensitivity : 'normal',
        })),
        next_cursor: page.next_cursor,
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
