// D1: where the Mac app finds the NamBox address. Synthetic addresses only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAddress, resolveAddress } from '../src/config.js';

test('accepts an https address', () => {
  const r = checkAddress('https://nambox.example.test');
  assert.equal(r.ok, true);
  assert.equal(r.url.origin, 'https://nambox.example.test');
});

test('accepts http only on this computer, for development', () => {
  assert.equal(checkAddress('http://localhost:5173').ok, true);
  assert.equal(checkAddress('http://127.0.0.1:8080').ok, true);
  assert.equal(checkAddress('http://nambox.example.test').ok, false);
});

test('refuses missing, malformed and non-web addresses', () => {
  for (const bad of [undefined, null, '', '   ', 'not an address', 'file:///etc/hosts', 'javascript:alert(1)', 42]) {
    assert.equal(checkAddress(bad).ok, false, String(bad));
  }
});

test('refuses an address carrying a user name or password', () => {
  const r = checkAddress('https://owner:[PASSWORD]@nambox.example.test');
  assert.equal(r.ok, false);
  assert.match(r.reason, /user name or password/);
});

test('the environment variable wins over the settings file', () => {
  const r = resolveAddress({ env: { NAMBOX_URL: 'https://dev.example.test' },
    fileText: '{"address":"https://nambox.example.test"}' });
  assert.equal(r.ok && r.url.hostname, 'dev.example.test');
});

test('reads the settings file', () => {
  const r = resolveAddress({ env: {}, fileText: '{"address":"https://nambox.example.test"}' });
  assert.equal(r.ok && r.url.hostname, 'nambox.example.test');
});

test('no file, broken JSON or a missing address field each give a reason, never a crash', () => {
  assert.deepEqual(resolveAddress({ env: {}, fileText: null }), { ok: false, reason: 'No NamBox address is set' });
  assert.equal(resolveAddress({ env: {}, fileText: '{oops' }).ok, false);
  assert.equal(resolveAddress({ env: {}, fileText: 'null' }).ok, false);
  assert.equal(resolveAddress({ env: {}, fileText: '{"addr":"https://x.example.test"}' }).ok, false);
});
