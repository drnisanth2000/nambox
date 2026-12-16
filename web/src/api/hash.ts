// PROVISIONAL: close to JCS, not JCS; the server owns canonicalisation (11.1)
import type { ActionType, Fields } from './contract.js';

/** Sorted object keys at every depth, arrays in given order, no whitespace. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === 'object') {
    // Null prototype: a parsed "__proto__" key stays an own property instead of
    // changing the prototype, so it is serialised and hashed like any other key.
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(v).sort()) {
      out[key] = sortKeys((v as Record<string, unknown>)[key]);
    }
    return out;
  }
  return v;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function contentHash(item: {
  record_id: string;
  kind: string;
  fields: Fields;
  body: string;
  trashed: boolean;
}): Promise<string> {
  const { record_id, kind, fields, body, trashed } = item;
  return sha256Hex(canonicalJson({ record_id, kind, fields, body, trashed }));
}

export function actionHash(action_type: ActionType, params: Record<string, unknown>): Promise<string> {
  return sha256Hex(canonicalJson({ action_type, params }));
}
