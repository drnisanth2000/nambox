// D1: what the app window may open.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WEB_PREFERENCES, decideNavigation } from '../src/policy.js';

const app = new URL('https://nambox.example.test/today');

test('NamBox pages stay in the app window', () => {
  assert.equal(decideNavigation('https://nambox.example.test/inbox', app), 'stay');
  assert.equal(decideNavigation('https://nambox.example.test/', app), 'stay');
});

test("Cloudflare's login page stays in the app window", () => {
  assert.equal(decideNavigation('https://owner-team.cloudflareaccess.com/cdn-cgi/access/login', app), 'stay');
  assert.equal(decideNavigation('http://owner-team.cloudflareaccess.com/', app), 'browser');
});

test('a look-alike address is not NamBox', () => {
  assert.equal(decideNavigation('https://nambox.example.test.evil.example/', app), 'browser');
  assert.equal(decideNavigation('http://nambox.example.test/', app), 'browser');
  assert.equal(decideNavigation('https://nambox.example.test:8443/', app), 'browser');
  assert.equal(decideNavigation('https://cloudflareaccess.com.evil.example/', app), 'browser');
});

test("other web pages open in the owner's browser", () => {
  assert.equal(decideNavigation('https://mail.google.com/', app), 'browser');
});

test('during a login (window on a non-NamBox https page), the login steps stay in the app', () => {
  const login = 'https://owner-team.cloudflareaccess.com/cdn-cgi/access/login';
  assert.equal(decideNavigation('https://accounts.example.test/signin', app, login), 'stay');
  assert.equal(decideNavigation('https://nambox.example.test/today', app, 'https://accounts.example.test/signin'), 'stay');
  assert.equal(decideNavigation('http://accounts.example.test/', app, login), 'browser');
  assert.equal(decideNavigation('file:///etc/hosts', app, login), 'block');
});

test('from a NamBox page, outside links still go to the browser', () => {
  assert.equal(decideNavigation('https://mail.google.com/', app, 'https://nambox.example.test/inbox'), 'browser');
  assert.equal(decideNavigation('https://mail.google.com/', app, ''), 'browser');
  assert.equal(decideNavigation('https://mail.google.com/', app, 'not a url'), 'browser');
});

test('files, scripts and unknown schemes are blocked', () => {
  for (const t of ['file:///Users/owner/Documents/x.pdf', 'javascript:alert(1)', 'data:text/html,hi', 'smb://share', 'not a url']) {
    assert.equal(decideNavigation(t, app), 'block', t);
  }
});

test('the page runs sandboxed with no Node.js access', () => {
  assert.deepEqual({ ...WEB_PREFERENCES }, {
    contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false,
  });
  assert.equal(Object.isFrozen(WEB_PREFERENCES), true);
});
