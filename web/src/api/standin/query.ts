import type { Condition, FacetDef, RecordQuery, RecordView, Registry } from '../contract';
import { ApiError } from '../errors';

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
  return new ApiError(422, 'unsupported_query', `Unsupported query on ${facet}`, { facet });
}

function facetFor(registry: Registry, kind: string, key: string): FacetDef {
  const def = registry.facets.find((f) => f.key === key && f.applies_to.includes(kind));
  if (!def) throw new ApiError(422, 'unknown_facet', `Unknown facet ${key}`, { facet: key });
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

/** Subset: is, on, before, is_empty, checked per facet type; one sort facet; limit. No phi facet in `where`. */
export function runQuery(registry: Registry, rows: RecordView[], q: RecordQuery): RecordView[] {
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

  // Trashed records stay readable by id (history, restore) but never appear in a list (11.1).
  let out = rows.filter((r) => r.kind === kind && !r.current.trashed
    && conditions.every((c) => matches(c, r.current.fields[c.facet])));
  out = [...out].sort((a, b) => {
    if (sort && sortDef) {
      const d = compare(sortKey(sortDef, a.current.fields[sort.facet]), sortKey(sortDef, b.current.fields[sort.facet]));
      if (d !== 0) return sort.dir === 'desc' ? -d : d;
    }
    return compare(a.id, b.id);
  });
  return q.limit !== undefined ? out.slice(0, q.limit) : out;
}
