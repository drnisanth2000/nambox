import type {
  FacetChange, FacetDef, Fields, IntentItem, Proposal, ProposalIntent, ProposalItem, ProposalOrigin, Registry,
  Version,
} from '../contract.js';
import { ApiError } from '../errors.js';
import { canonicalJson, contentHash } from '../hash.js';

/**
 * What the builder reads from a backend: the registry, records and versions by id, and new ids.
 * Synchronous, so a server loads what an intent names before it builds (A3).
 */
export interface BuildContext {
  registry: Registry;
  record(id: string): { id: string; kind: string; current_version_id: string } | undefined;
  version(id: string): Version | undefined;
  newId(prefix: string): string;
  /** The backend's content hash; the stand-in's five-key hash when left out. PROVISIONAL: 11.1 settles it. */
  contentHash?: (item: { record_id: string; kind: string; fields: Fields; body: string; trashed: boolean }) => Promise<string>;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Expiry windows (153). Owner edits are approved in the same call, so theirs never shows. */
function windowMs(origin: ProposalOrigin): number {
  if (origin === 'revert') return 30 * MINUTE;
  return 7 * DAY;
}

function checkFacet(ctx: BuildContext, kind: string, key: string): void {
  const def = ctx.registry.facets.find((f) => f.key === key && f.applies_to.includes(kind));
  if (!def) throw new ApiError(422, 'unknown_facet', 'There is no such field', { facet: key });
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function isRealDate(text: string): boolean {
  const m = DATE.exec(text);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** Whether `value` can be held by a facet of this type. Types not listed are not checked yet. */
function valueFits(def: FacetDef, value: unknown): boolean {
  const optionKeys = (def.options ?? []).map((o) => o.key);
  switch (def.type) {
    case 'select':
      return typeof value === 'string' && optionKeys.includes(value);
    case 'multi_select':
      return Array.isArray(value) && value.every((v) => typeof v === 'string' && optionKeys.includes(v))
        && new Set(value).size === value.length;
    case 'date':
      return typeof value === 'string' && isRealDate(value);
    case 'datetime': {
      if (typeof value !== 'string') return false;
      const m = DATETIME.exec(value);
      return m !== null && isRealDate(m[1]!) && !Number.isNaN(Date.parse(value));
    }
    case 'number':
    case 'money':
      return typeof value === 'number' && Number.isFinite(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'text':
    case 'long_text':
    case 'url':
    case 'email':
    case 'phone':
      if (def.cardinality === 'many') {
        return Array.isArray(value) && value.every((v) => typeof v === 'string');
      }
      return typeof value === 'string';
    default:
      return true;
  }
}

const NON_NEG_PAISE_KEYS = new Set(['sale_amount_paise', 'vendor_cost_paise', 'gst_fees_paise']);

function checkValue(ctx: BuildContext, kind: string, key: string, value: unknown): void {
  const def = ctx.registry.facets.find((f) => f.key === key && f.applies_to.includes(kind));
  if (def && !valueFits(def, value)) {
    // PROVISIONAL: invalid_value, 11.6 names no code for a value its facet cannot take
    throw new ApiError(422, 'invalid_value', `${def.label} has a value it cannot take`, { facet: key });
  }
  if (kind === 'deal') {
    if (NON_NEG_PAISE_KEYS.has(key) && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
      throw new ApiError(422, 'invalid_value', `${key} must be a non-negative integer in paise`, { facet: key });
    }
    if (key === 'net_margin_paise' && (typeof value !== 'number' || !Number.isSafeInteger(value))) {
      throw new ApiError(422, 'invalid_value', `${key} must be an integer in paise`, { facet: key });
    }
  }
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);
}

/** What makes items one decision (11.10): the same facets set and unset, the same body and trash change. */
function changeShape(intent: IntentItem): string {
  return canonicalJson({
    set: Object.keys(intent.set ?? {}).sort(),
    unset: [...(intent.unset ?? [])].sort(),
    body: intent.body !== undefined,
    trashed: intent.trashed ?? null,
  });
}

async function buildItem(ctx: BuildContext, intent: IntentItem): Promise<ProposalItem> {
  const set = intent.set ?? {};
  const unset = intent.unset ?? [];

  let recordId: string;
  let kind: string;
  let baseFields: Fields = {};
  let baseBody = '';
  let baseTrashed = false;
  let baseVersionId: string | null = null;
  let baseHash: string | null = null;

  if (intent.record_id === null) {
    // PROVISIONAL: missing_kind, 11.8 names no code for a create without a kind
    if (!intent.kind) throw new ApiError(422, 'missing_kind', 'A new record needs a kind');
    // PROVISIONAL: unknown_kind, 11.8 names no code for a create of a kind the registry lacks
    if (!ctx.registry.kinds.some((k) => k.key === intent.kind)) {
      throw new ApiError(422, 'unknown_kind', 'There is no such kind of record', { kind: intent.kind });
    }
    kind = intent.kind;
    recordId = ctx.newId(kind);
  } else {
    const rec = ctx.record(intent.record_id);
    if (!rec) throw new ApiError(404, 'not_found', 'No such record');
    const base = intent.base_version_id ? ctx.version(intent.base_version_id) : undefined;
    if (!base || base.record_id !== rec.id) {
      throw new ApiError(404, 'not_found', 'No such version of this record');
    }
    recordId = rec.id;
    kind = rec.kind;
    baseFields = base.fields;
    baseBody = base.body;
    baseTrashed = base.trashed;
    baseVersionId = base.id;
    baseHash = base.content_hash;
    if (rec.current_version_id !== base.id) {
      const cur = ctx.version(rec.current_version_id)!;
      throw new ApiError(409, 'record_moved', 'This record has a newer version', {
        record_id: rec.id, current: { current_version_id: cur.id, current_content_hash: cur.content_hash },
      });
    }
    // PROVISIONAL: record_trashed, a trashed record accepts only a pure restore
    const pureRestore = intent.trashed === false && Object.keys(set).length === 0
      && unset.length === 0 && intent.body === undefined;
    if (base.trashed && !pureRestore) {
      throw new ApiError(422, 'record_trashed', 'This record is in Trash. Restore it first.', { record_id: rec.id });
    }
  }

  for (const key of unset) {
    if (Object.hasOwn(set, key)) {
      // PROVISIONAL: conflicting_change, one key both set and unset
      throw new ApiError(422, 'conflicting_change', 'A field cannot be set and cleared at once', { facet: key });
    }
  }
  for (const key of [...Object.keys(set), ...unset]) checkFacet(ctx, kind, key);
  for (const [key, value] of Object.entries(set)) checkValue(ctx, kind, key, value);

  const fields: Fields = { ...baseFields, ...structuredClone(set) };
  for (const key of unset) delete fields[key];
  // PROVISIONAL: missing_required, 11.6 says a record cannot be saved without a required facet
  for (const def of ctx.registry.facets) {
    if (def.required && def.applies_to.includes(kind) && isEmpty(fields[def.key])) {
      throw new ApiError(422, 'missing_required', `${def.label} is required`, { facet: def.key });
    }
  }
  const body = intent.body ? intent.body.text : baseBody;
  const trashed = intent.trashed ?? baseTrashed;

  const changes: FacetChange[] = [];
  for (const key of new Set([...Object.keys(baseFields), ...Object.keys(fields)])) {
    if (canonicalJson(baseFields[key]) !== canonicalJson(fields[key])) {
      changes.push({ facet: key, old: baseFields[key], new: fields[key] });
    }
  }
  if (body !== baseBody) changes.push({ facet: 'body', old: baseBody, new: body });
  if (trashed !== baseTrashed) changes.push({ facet: 'trashed', old: baseTrashed, new: trashed });

  const hash = await (ctx.contentHash ?? contentHash)({ record_id: recordId, kind, fields, body, trashed });
  if (baseVersionId !== null) {
    // The hash was awaited: the record may have moved meanwhile.
    const cur = ctx.version(ctx.record(recordId)?.current_version_id ?? '');
    if (cur && cur.id !== baseVersionId) {
      throw new ApiError(409, 'record_moved', 'This record has a newer version', {
        record_id: recordId, current: { current_version_id: cur.id, current_content_hash: cur.content_hash },
      });
    }
  }
  if (baseHash !== null && hash === baseHash) {
    throw new ApiError(422, 'no_change', 'Nothing would change', { record_id: recordId });
  }
  return {
    record_id: recordId, kind, base_version_id: baseVersionId, base_content_hash: baseHash,
    fields, body, trashed, content_hash: hash, changes,
  };
}

/** The five steps of 11.10, minus encryption: resolve, merge, validate, hash, set expiry. Stores nothing. */
export async function buildProposal(ctx: BuildContext, intent: ProposalIntent, now: Date): Promise<Proposal> {
  // PROVISIONAL: empty_proposal, 11.8 names no code for a proposal with no items
  if (intent.items.length === 0) throw new ApiError(422, 'empty_proposal', 'A proposal needs at least one item');
  const items: ProposalItem[] = [];
  const seen = new Set<string>();
  for (const item of intent.items) {
    const built = await buildItem(ctx, item);
    if (seen.has(built.record_id)) {
      throw new ApiError(422, 'duplicate_item', 'A proposal may change a record only once', { record_id: built.record_id });
    }
    seen.add(built.record_id);
    items.push(built);
  }
  // PROVISIONAL: mixed_change_shapes, 11.10 refuses unrelated edits batched together
  const shape = changeShape(intent.items[0]!);
  if (intent.items.some((item) => changeShape(item) !== shape)) {
    throw new ApiError(422, 'mixed_change_shapes', 'Items in one proposal must make the same change');
  }
  return {
    id: ctx.newId('proposal'), state: 'pending', origin: intent.origin,
    on_behalf_of: intent.on_behalf_of ?? null, rationale: intent.rationale,
    expires_at: new Date(now.getTime() + windowMs(intent.origin)).toISOString(),
    created_at: now.toISOString(), decided_at: null, items, owner_note: null,
  };
}
