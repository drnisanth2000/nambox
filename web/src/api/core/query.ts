import type { Condition, FacetDef, QueryPage, RecordQuery, RecordView, Registry } from '../contract.js';
import { ApiError } from '../errors.js';
import { canonicalJson } from '../hash.js';

type Op = Condition['op'];

/** The subset of 11.6's operator table this stand-in runs, by facet type. Anything else is a 422. */
function operatorsFor(type: FacetDef['type']): ReadonlySet<Op> {
  switch (type) {
    case 'date':
    case 'datetime':
      return new Set<Op>(['on', 'before', 'is_empty']);
    case 'long_text':
    case 'multi_select':
    case 'file':
      return new Set<Op>(['is_empty']);
    default:
      return new Set<Op>(['is', 'is_empty']);
  }
}

function unsupported(facet: string): ApiError {
  return new ApiError(422, 'unsupported_query', 'This query is not supported', { facet });
}

function facetFor(registry: Registry, kind: string, key: string): FacetDef {
  const def = registry.facets.find((f) => f.key === key && f.applies_to.includes(kind));
  if (!def) throw new ApiError(422, 'unknown_facet', 'There is no such field', { facet: key });
  return def;
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

function matches(c: Condition, value: unknown): boolean {
  switch (c.op) {
    case 'is': return value === c.value;
    case 'on': return typeof value === 'string' && value.slice(0, 10) === c.value;
    case 'before': return typeof value === 'string' && typeof c.value === 'string' && value.slice(0, 10) < c.value;
    case 'is_empty': return isEmpty(value);
  }
}

function sortKey(def: FacetDef, value: unknown): string | number {
  if (def.type === 'select') {
    return def.options?.find((o) => o.key === value)?.position ?? Number.MAX_SAFE_INTEGER;
  }
  if (typeof value === 'number') return value;
  return value === undefined || value === null ? '' : String(value);
}

function compare(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

/** The cursor is bound to the query it came from: kind, sort facet and direction. */
interface Position { k: string | number | null; id: string; kind: string; s: string | null; d: string | null; w: string }

/** A cheap synchronous digest (FNV-1a); it only tells two filters apart, it protects nothing. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

function encodeCursor(p: Position): string {
  const bytes = new TextEncoder().encode(JSON.stringify(p));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor: string, expect: Pick<Position, 'kind' | 's' | 'd' | 'w'>): Position {
  const bad = unsupported(expect.s ?? '');
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw bad;
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    const p = parsed as Partial<Position> | null;
    const keyOk = p !== null && typeof p === 'object'
      && (p.k === null || typeof p.k === 'string' || typeof p.k === 'number');
    if (!keyOk || typeof p.id !== 'string') throw bad;
    if (p.kind !== expect.kind || p.s !== expect.s || p.d !== expect.d || p.w !== expect.w) throw bad;
    return { k: p.k as Position['k'], id: p.id, kind: p.kind, s: p.s, d: p.d, w: p.w };
  } catch {
    throw bad;
  }
}

/** Subset: is, on, before, is_empty, checked per facet type; one sort facet; limit; keyset cursor. No phi facet in `where`. */
export function runQuery(registry: Registry, rows: RecordView[], q: RecordQuery): QueryPage {
  const kind = q.kinds[0];
  const conditions = q.where?.all ?? [];
  for (const c of conditions) {
    const def = facetFor(registry, kind, c.facet);
    if (def.sensitivity === 'phi') throw unsupported(c.facet);
    if (!operatorsFor(def.type).has(c.op)) throw unsupported(c.facet);
  }
  if ((q.sort?.length ?? 0) > 1) throw unsupported(q.sort?.[1]?.facet ?? '');
  const sort = q.sort?.[0];
  const sortDef = sort ? facetFor(registry, kind, sort.facet) : null;
  if (sortDef?.sensitivity === 'phi') throw unsupported(sortDef.key);

  const keyOf = (r: RecordView): string | number | null =>
    sort && sortDef ? sortKey(sortDef, r.current.fields[sort.facet]) : null;
  // Sort key in the query's direction, then record id ascending.
  const order = (a: RecordView, b: RecordView): number => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    if (ka !== null && kb !== null) {
      const d = compare(ka, kb);
      if (d !== 0) return sort?.dir === 'desc' ? -d : d;
    }
    return compare(a.id, b.id);
  };

  // A short digest of the filter, so a cursor cannot be replayed against another one.
  const bound = () => ({ kind, s: sort?.facet ?? null, d: sort?.dir ?? null, w: digest(canonicalJson(q.where ?? null)) });
  if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit > 0)) throw unsupported('limit');

  // Trashed records stay readable by id (history, restore) but never appear in a list (11.1).
  let out = rows.filter((r) => r.kind === kind && !r.current.trashed
    && conditions.every((c) => matches(c, r.current.fields[c.facet])));
  out = [...out].sort(order);
  if (q.cursor !== undefined && q.cursor !== null) {
    const after = decodeCursor(q.cursor, bound());
    const rank = (r: RecordView): number => {
      // Compare r with the cursor position: negative before it, positive after it.
      const k = keyOf(r);
      if (k !== null && after.k !== null) {
        const d = compare(k, after.k);
        if (d !== 0) return sort?.dir === 'desc' ? -d : d;
      }
      return compare(r.id, after.id);
    };
    out = out.filter((r) => rank(r) > 0);
  }
  if (q.limit === undefined || out.length <= q.limit) return { rows: out, next_cursor: null };
  const page = out.slice(0, q.limit);
  const last = page[page.length - 1];
  return { rows: page, next_cursor: last ? encodeCursor({ k: keyOf(last), id: last.id, ...bound() }) : null };
}
