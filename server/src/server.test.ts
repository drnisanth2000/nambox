import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { parseAllowedHosts, startServer } from './server.js';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawGet(port: number, hostHeader: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method: 'GET', headers: { Host: hostHeader } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('server entrypoint (F2)', () => {
  it('parses and normalizes comma-separated allowed hosts (stripping ports)', () => {
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts('  ')).toBeUndefined();
    expect(parseAllowedHosts('NamBox.example.test:443, localhost:3000, nambox.example.test')).toEqual([
      'nambox.example.test',
      'localhost',
    ]);
  });

  it('rejects invalid port numbers and fails closed in production without NAMBOX_ALLOWED_HOSTS', async () => {
    await expect(startServer({ PORT: '0' })).rejects.toThrow(/Invalid PORT/);
    await expect(startServer({ PORT: 'not-a-port' })).rejects.toThrow(/Invalid PORT/);
    await expect(startServer({ NODE_ENV: 'production', PORT: '3000' })).rejects.toThrow(
      /NAMBOX_ALLOWED_HOSTS must be set in production/,
    );
  });

  it('serves /health on loopback for Docker HEALTHCHECK, rejects disallowed Hosts with 421, and cleans up signal listeners on close', async () => {
    const port = await getFreePort();
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');

    const running = await startServer({
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      NAMBOX_ALLOWED_HOSTS: 'nambox.example.test',
    });
    try {
      expect(await rawGet(port, `127.0.0.1:${port}`, '/health')).toBe(200);
      expect(await rawGet(port, 'nambox.example.test', '/health')).toBe(200);
      expect(await rawGet(port, 'evil.example.test', '/health')).toBe(421);
    } finally {
      await running.close();
    }

    expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
  });
});
