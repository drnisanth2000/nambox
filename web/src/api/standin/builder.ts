import type {
  FacetChange, Fields, IntentItem, Proposal, ProposalIntent, ProposalItem, ProposalOrigin,
} from '../contract';
import { ApiError } from '../errors';
import { canonicalJson, contentHash } from '../hash';
import { newId, type Store } from './store';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Expiry windows (153). Owner edits are approved in the same call, so theirs never shows. */
function windowMs(origin: ProposalOrigin): number {
  if (origin === 'revert') return 30 * MINUTE;
  return 7 * DAY;
}

function checkFacet(store: Store, kind: string, key: string): void {
  const def = store.registry.facets.find((f) => f.key === key && f.applies_to.includes(kind));
  if (!def) throw new ApiError(422, 'unknown_facet', `Unknown facet ${key}`, { facet: key });
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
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

async function buildItem(store: Store, intent: IntentItem): Promise<ProposalItem> {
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
    kind = intent.kind;
    recordId = newId(store, kind);
  } else {
    const rec = store.records.get(intent.record_id);
    if (!rec) throw new ApiError(404, 'not_found', `No record ${intent.record_id}`);
    const base = intent.base_version_id ? store.versions.get(intent.base_version_id) : undefined;
    if (!base || base.record_id !== rec.id) {
      throw new ApiError(404, 'not_found', `No version ${intent.base_version_id} of ${rec.id}`);
    }
    recordId = rec.id;
    kind = rec.kind;
    baseFields = base.fields;
    baseBody = base.body;
    baseTrashed = base.trashed;
    baseVersionId = base.id;
    baseHash = base.content_hash;
  }

  for (const key of [...Object.keys(set), ...unset]) checkFacet(store, kind, key);

  const fields: Fields = { ...baseFields, ...structuredClone(set) };
  for (const key of unset) delete fields[key];
  // PROVISIONAL: missing_required, 11.6 says a record cannot be saved without a required facet
  for (const def of store.registry.facets) {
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

  const hash = await contentHash({ record_id: recordId, kind, fields, body, trashed });
  if (baseHash !== null && hash === baseHash) {
    throw new ApiError(422, 'no_change', `Nothing would change on ${recordId}`, { record_id: recordId });
  }
  return {
    record_id: recordId, kind, base_version_id: baseVersionId, base_content_hash: baseHash,
    fields, body, trashed, content_hash: hash, changes,
  };
}

/** The five steps of 11.10, minus encryption: resolve, merge, validate, hash, set expiry. Stores nothing. */
export async function buildProposal(store: Store, intent: ProposalIntent, now: Date): Promise<Proposal> {
  // PROVISIONAL: empty_proposal, 11.8 names no code for a proposal with no items
  if (intent.items.length === 0) throw new ApiError(422, 'empty_proposal', 'A proposal needs at least one item');
  const items: ProposalItem[] = [];
  const seen = new Set<string>();
  for (const item of intent.items) {
    const built = await buildItem(store, item);
    if (seen.has(built.record_id)) {
      throw new ApiError(422, 'duplicate_item', `Two items for ${built.record_id}`, { record_id: built.record_id });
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
    id: newId(store, 'proposal'), state: 'pending', origin: intent.origin,
    on_behalf_of: intent.on_behalf_of ?? null, rationale: intent.rationale,
    expires_at: new Date(now.getTime() + windowMs(intent.origin)).toISOString(),
    created_at: now.toISOString(), decided_at: null, items, owner_note: null,
  };
}
