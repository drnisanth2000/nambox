// D1: the build settings give an unsigned Apple-silicon disk image, and only approved packages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('builds an unsigned dmg for Apple silicon', () => {
  assert.deepEqual(pkg.build.mac.target, [{ target: 'dmg', arch: ['arm64'] }]);
  assert.equal(pkg.build.mac.identity, null);
  assert.equal(pkg.main, 'src/main.js');
});

test('uses only the packages the design approves (Electron and electron-builder)', () => {
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), ['electron', 'electron-builder']);
});
