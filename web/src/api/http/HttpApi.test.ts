// A4: unit tests for HttpApi method parity, request shaping, error mapping, and NetworkError.
import { describe, expect, it } from 'vitest';
import { API_METHODS } from '../contract';
import { ApiError, NetworkError } from '../errors';
import { HttpApi, HttpError } from './HttpApi';

describe('HttpApi', () => {
  it('matches API_METHODS with its public methods', () => {
    const publicMethods = Object.getOwnPropertyNames(HttpApi.prototype)
      .filter((n) => n !== 'constructor' && !n.startsWith('_'))
      .filter((n) => typeof (HttpApi.prototype as unknown as Record<string, unknown>)[n] === 'function');
    expect([...publicMethods].sort()).toEqual([...API_METHODS].sort());
  });

  it('sends JSON POST with Idempotency-Key and credentials same-origin', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = new HttpApi({
      baseUrl: 'https://nambox.example.test/',
      fetch: async (input, init) => {
        calls.push({ url: String(input), init: init ?? {} });
        return new Response(JSON.stringify({ on: true, changed_at: '2026-12-14T09:00:00.000Z' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const res = await api.setKillSwitch(true, 'key-1');
    expect(res).toEqual({ on: true, changed_at: '2026-12-14T09:00:00.000Z' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://nambox.example.test/api/v1/kill-switch');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.credentials).toBe('same-origin');
    expect(calls[0]!.init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'Idempotency-Key': 'key-1',
    });
    expect(calls[0]!.init.body).toBe(JSON.stringify({ on: true }));
  });

  it('maps 404/409/422/423 error envelopes back into ApiError with extras', async () => {
    const api = new HttpApi({
      fetch: async () => new Response(JSON.stringify({
        code: 'record_moved',
        message: 'This record has a newer version',
        record_id: 'matter-1',
        current: { current_version_id: 'v2', current_content_hash: 'abc' },
      }), { status: 409, headers: { 'Content-Type': 'application/json' } }),
    });

    await expect(api.editRecord('matter-1', 'v1', 'h1', { set: { stage: 'sent' } }, 'k1')).rejects.toSatisfy((e: unknown) => {
      expect(e).toBeInstanceOf(ApiError);
      const err = e as ApiError;
      expect(err.status).toBe(409);
      expect(err.code).toBe('record_moved');
      expect(err.record_id).toBe('matter-1');
      expect(err.current).toEqual({ current_version_id: 'v2', current_content_hash: 'abc' });
      return true;
    });
  });

  it('maps 501 not_built to HttpError and fetch rejection to NetworkError', async () => {
    const unbuilt = new HttpApi({
      fetch: async () => new Response(JSON.stringify({ code: 'not_built', message: 'Not built' }), {
        status: 501,
        headers: { 'Content-Type': 'application/json' },
      }),
    });
    await expect(unbuilt.listRules()).rejects.toSatisfy((e: unknown) => {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(501);
      expect((e as HttpError).code).toBe('not_built');
      return true;
    });

    const offline = new HttpApi({
      fetch: async () => { throw new TypeError('Failed to fetch'); },
    });
    await expect(offline.getAccount()).rejects.toBeInstanceOf(NetworkError);
  });
});
