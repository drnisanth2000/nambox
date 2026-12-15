// D1: the build settings give an ad-hoc signed Apple-silicon disk image (no Apple Developer account), and only approved packages.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('builds an ad-hoc signed dmg for Apple silicon, with the NamBox icon', () => {
  assert.deepEqual(pkg.build.mac.target, [{ target: 'dmg', arch: ['arm64'] }]);
  // "-" is an ad-hoc signature: free, no Apple account. With none at all, Apple-silicon Macs
  // call a downloaded app "damaged" and offer no Open Anyway.
  assert.equal(pkg.build.mac.identity, '-');
  assert.equal(pkg.build.mac.hardenedRuntime, false);
  assert.equal(pkg.build.mac.icon, 'build/icon.png');
  assert.ok(existsSync(new URL('../build/icon.png', import.meta.url)));
  assert.equal(pkg.main, 'src/main.js');
  // Electron names the settings folder after productName: ~/Library/Application Support/NamBox,
  // as the README and the "address not set" page say.
  assert.equal(pkg.productName, 'NamBox');
});

test('uses only the packages the design approves (Electron and electron-builder)', () => {
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['electron', 'electron-builder']);
});
