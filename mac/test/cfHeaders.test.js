import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCloudflareHeaderInjector } from '../src/cfHeaders.js';

test('buildCloudflareHeaderInjector injects headers strictly for matching origin and replaces stale variants', () => {
  const appUrl = new URL('https://nambox.example.test/');
  let creds = {
    serverOrigin: 'https://nambox.example.test',
    cfClientId: 'cf-id-synth',
    cfClientSecret: 'cf-secret-synth',
  };
  const handler = buildCloudflareHeaderInjector({ appUrl, getCredentials: () => creds });

  let out;
  handler(
    {
      url: 'https://nambox.example.test/api/v1/auth/status',
      requestHeaders: {
        'cf-access-client-id': 'stale-id',
        'CF-Access-Client-Secret': 'stale-secret',
        Accept: 'application/json',
      },
    },
    (res) => { out = res; },
  );
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], 'cf-id-synth');
  assert.equal(out.requestHeaders['CF-Access-Client-Secret'], 'cf-secret-synth');
  assert.equal(out.requestHeaders['cf-access-client-id'], undefined);
  assert.equal(out.requestHeaders.Accept, 'application/json');

  // Never leaks or forwards pre-existing CF headers to third-party origins or non-http(s) URLs.
  handler(
    {
      url: 'https://other.example.test/hook',
      requestHeaders: {
        Accept: '*/*',
        'CF-Access-Client-Id': 'preexisting-id',
        'cf-access-client-secret': 'preexisting-secret',
      },
    },
    (res) => { out = res; },
  );
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], undefined);
  assert.equal(out.requestHeaders['cf-access-client-secret'], undefined);

  // Supports dynamic origin changes via getAppOrigin without re-registering listener.
  let dynamicOrigin = 'https://first.example.test';
  creds = { serverOrigin: 'https://second.example.test', cfClientId: 'cf-2', cfClientSecret: 'cs-2' };
  const dynamicHandler = buildCloudflareHeaderInjector({
    getAppOrigin: () => dynamicOrigin,
    getCredentials: () => creds,
  });
  dynamicHandler({ url: 'https://second.example.test/api/v1/auth/status', requestHeaders: {} }, (res) => { out = res; });
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], undefined);
  dynamicOrigin = 'https://second.example.test';
  dynamicHandler({ url: 'https://second.example.test/api/v1/auth/status', requestHeaders: {} }, (res) => { out = res; });
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], 'cf-2');
  assert.equal(out.requestHeaders['CF-Access-Client-Secret'], 'cs-2');

  // Skips injection when stored credentials are bound to a different origin.
  creds = {
    serverOrigin: 'https://different.example.test',
    cfClientId: 'cf-id-synth',
    cfClientSecret: 'cf-secret-synth',
  };
  handler(
    { url: 'https://nambox.example.test/api/v1/account', requestHeaders: {} },
    (res) => { out = res; },
  );
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], undefined);
  assert.equal(out.requestHeaders['CF-Access-Client-Secret'], undefined);

  // Skips injection when either ID or secret is missing.
  creds = { serverOrigin: 'https://nambox.example.test', cfClientId: 'only-id', cfClientSecret: null };
  handler(
    { url: 'https://nambox.example.test/api/v1/account', requestHeaders: {} },
    (res) => { out = res; },
  );
  assert.equal(out.requestHeaders['CF-Access-Client-Id'], undefined);
});
