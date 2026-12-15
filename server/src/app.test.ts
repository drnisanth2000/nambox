import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { HealthResponse } from './health.js';

describe('the server shell', () => {
  it('answers /health with 200 {"ok":true}', async () => {
    const res = await createApp().request('/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body: unknown = await res.json();
    expect(body).toEqual({ ok: true });
    expect(HealthResponse.safeParse(body).success).toBe(true);
  });

  it('refuses anything but GET on /health', async () => {
    const res = await createApp().request('/health', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('answers an unknown path with 404 and no stack trace', async () => {
    const res = await createApp().request('/no-such-place');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'not_found' });
  });
});
