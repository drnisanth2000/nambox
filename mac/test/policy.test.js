// D1: what the app window may open.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WEB_PREFERENCES, decideNavigation, decideRedirect, isLoginPage } from '../src/policy.js';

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

test('a blob address on the NamBox origin is still blocked', () => {
  assert.equal(decideNavigation('blob:https://nambox.example.test/3f1c', app), 'block');
  assert.equal(decideNavigation('blob:https://nambox.example.test/3f1c', app, 'https://owner-team.cloudflareaccess.com/'), 'block');
});

test('a NamBox page redirecting to an outside site goes to the browser', () => {
  const home = 'https://nambox.example.test/inbox';
  assert.equal(decideRedirect('https://elsewhere.example/', app, home, false), 'browser');
  assert.equal(decideRedirect('https://nambox.example.test/today', app, home, false), 'stay');
  assert.equal(decideRedirect('file:///etc/hosts', app, home, false), 'block');
});

test('a redirect chain through the login keeps its https steps in the app, even before a page shows', () => {
  const home = 'https://nambox.example.test/today';
  assert.equal(decideRedirect('https://owner-team.cloudflareaccess.com/cdn-cgi/access/login', app, home, false), 'stay');
  assert.equal(decideRedirect('https://accounts.google.example/signin', app, home, true), 'stay');
  assert.equal(decideRedirect('http://accounts.google.example/signin', app, home, true), 'browser');
  assert.equal(decideRedirect('javascript:alert(1)', app, home, true), 'block');
});

test('only https Cloudflare login addresses count as the login page', () => {
  assert.equal(isLoginPage('https://owner-team.cloudflareaccess.com/x'), true);
  assert.equal(isLoginPage('http://owner-team.cloudflareaccess.com/x'), false);
  assert.equal(isLoginPage('https://cloudflareaccess.com.evil.example/'), false);
  assert.equal(isLoginPage('not a url'), false);
});

test('the page runs sandboxed with no Node.js access', () => {
  assert.deepEqual({ ...WEB_PREFERENCES }, {
    contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
    allowRunningInsecureContent: false, webviewTag: false,
  });
  assert.equal(Object.isFrozen(WEB_PREFERENCES), true);
});
