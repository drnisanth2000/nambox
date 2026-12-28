// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { CF_REAUTH_EVENT, CfReauthError, namboxFetch } from './transport';

describe('namboxFetch (R3-02, C4)', () => {
  it('always sets credentials: same-origin and redirect: manual', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    await namboxFetch('/api/v1/account', { method: 'GET', redirect: 'follow' }, { fetchImpl, retryDelayMs: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(init?.credentials).toBe('same-origin');
    expect(init?.redirect).toBe('manual');
  });

  it('detects opaqueredirect and 302 responses, dispatches nambox:cf-reauth, and throws CfReauthError without retrying', async () => {
    const onReauth = vi.fn();
    window.addEventListener(CF_REAUTH_EVENT, onReauth);
    try {
      const opaqueRes = { type: 'opaqueredirect', status: 0, ok: false } as unknown as Response;
      const fetchOpaque = vi.fn<typeof fetch>().mockResolvedValue(opaqueRes);

      await expect(
        namboxFetch('/api/v1/bootstrap', { method: 'GET' }, { fetchImpl: fetchOpaque, retryDelayMs: 0 }),
      ).rejects.toMatchObject({ name: 'CfReauthError', code: 'cf_reauth' });
      expect(fetchOpaque).toHaveBeenCalledTimes(1);
      expect(onReauth).toHaveBeenCalledTimes(1);

      const redirectRes = { type: 'basic', status: 302, ok: false } as unknown as Response;
      const fetch302 = vi.fn<typeof fetch>().mockResolvedValue(redirectRes);
      await expect(
        namboxFetch('/api/v1/bootstrap', { method: 'GET' }, { fetchImpl: fetch302, retryDelayMs: 0 }),
      ).rejects.toBeInstanceOf(CfReauthError);
      expect(fetch302).toHaveBeenCalledTimes(1);
      expect(onReauth).toHaveBeenCalledTimes(2);
    } finally {
      window.removeEventListener(CF_REAUTH_EVENT, onReauth);
    }
  });

  it('retries GET once on transient 503 and returns the second response', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    const res = await namboxFetch('/api/v1/account', { method: 'GET' }, { fetchImpl, retryDelayMs: 0 });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries readOnly POST once on network TypeError', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ items: [] }), { status: 200 }));

    const res = await namboxFetch(
      '/api/v1/records/slim-query',
      { method: 'POST', body: '{}' },
      { fetchImpl, readOnly: true, retryDelayMs: 0 },
    );
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never retries POST mutations on 503 or TypeError', async () => {
    const fetch503 = vi.fn<typeof fetch>().mockResolvedValue(new Response('unavailable', { status: 503 }));
    const res = await namboxFetch(
      '/api/v1/proposals',
      { method: 'POST', body: '{}' },
      { fetchImpl: fetch503, retryDelayMs: 0 },
    );
    expect(res.status).toBe(503);
    expect(fetch503).toHaveBeenCalledTimes(1);

    const fetchNet = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(
      namboxFetch('/api/v1/proposals', { method: 'POST', body: '{}' }, { fetchImpl: fetchNet, retryDelayMs: 0 }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(fetchNet).toHaveBeenCalledTimes(1);
  });

  it('never retries 401 or 4xx responses on GET', async () => {
    const fetch401 = vi.fn<typeof fetch>().mockResolvedValue(new Response('unauth', { status: 401 }));
    const res = await namboxFetch('/api/v1/account', { method: 'GET' }, { fetchImpl: fetch401, retryDelayMs: 0 });
    expect(res.status).toBe(401);
    expect(fetch401).toHaveBeenCalledTimes(1);
  });
});
