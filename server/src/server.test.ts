import { describe, expect, it } from 'vitest';
import { parseAllowedHosts, startServer } from './server.js';

describe('server entrypoint (F2)', () => {
  it('parses comma-separated allowed hosts', () => {
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts('  ')).toBeUndefined();
    expect(parseAllowedHosts('nambox.example.com, localhost')).toEqual(['nambox.example.com', 'localhost']);
  });

  it('rejects invalid port numbers', async () => {
    await expect(startServer({ PORT: '0' })).rejects.toThrow(/Invalid PORT/);
    await expect(startServer({ PORT: 'not-a-port' })).rejects.toThrow(/Invalid PORT/);
  });
});
