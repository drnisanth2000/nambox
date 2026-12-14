import { describe, expect, it } from 'vitest';
import { actionHash, canonicalJson, contentHash, sha256Hex } from './hash';

describe('canonicalJson', () => {
  it('sorts keys at every depth, keeps array order, and has no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,1]},"b":1}',
    );
  });
});

describe('sha256Hex', () => {
  it('hashes abc to the known digest', async () => {
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('contentHash', () => {
  it('is equal for objects that differ only in key order', async () => {
    const one = { record_id: 'r1', kind: 'note', fields: { a: 1, b: 2 }, body: 'x', trashed: false };
    const two = { trashed: false, body: 'x', fields: { b: 2, a: 1 }, kind: 'note', record_id: 'r1' };
    expect(await contentHash(one)).toBe(await contentHash(two));
  });
});

describe('actionHash', () => {
  it('changes when one param changes', async () => {
    const a = await actionHash('browser.open', { url: 'https://example.test/a' });
    const b = await actionHash('browser.open', { url: 'https://example.test/b' });
    expect(a).not.toBe(b);
  });
});

describe('canonicalJson, __proto__ keys', () => {
  it('keeps a parsed __proto__ key as data, so its value changes the hash', async () => {
    const a = JSON.parse('{"__proto__":{"tag":"a"}}') as Record<string, unknown>;
    const b = JSON.parse('{"__proto__":{"tag":"b"}}') as Record<string, unknown>;
    expect(canonicalJson(a)).toBe('{"__proto__":{"tag":"a"}}');
    expect(await actionHash('browser.open', a)).not.toBe(await actionHash('browser.open', b));
  });
});
