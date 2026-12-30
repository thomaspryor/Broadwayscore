// BRO-10299 / GHSA-37g9-w4hg-h9qr. Check what npm actually installs, including
// nested copies when a tool pins its own ws. The affected range is >=8.0.0 <8.23.0.
// The lock selects 8.23.4. npm ci checks the override. This test protects the
// advisory floor even after a tool update makes the override unnecessary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function checkLock(packages) {
  assert.ok(packages && typeof packages === 'object' && !Array.isArray(packages), 'Missing packages map');
  const copies = Object.entries(packages).filter(([path]) => /(^|\/)node_modules\/ws$/.test(path));
  assert.ok(copies.length, 'No ws entries found. Verify removal or a lockfile format change.');
  for (const [path, entry] of copies) {
    const version = entry?.version;
    const v = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
    assert.ok(typeof version === 'string' && v, 'Missing or invalid version at ' + path);
    if (Number(v[1]) !== 8) continue;
    const [, , minor, patch, prerelease] = v;
    assert.ok(Number(minor) > 23 || (Number(minor) === 23 && (Number(patch) > 0 || !prerelease)),
      path + ' has ws ' + version + '. Use at least 8.23.0 in the 8.x line.');
  }
}

test('all installed ws 8 copies meet the security floor', () => {
  checkLock(JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')).packages);
});

test('check nested pins, prereleases and incomplete locks without pinning other majors', () => {
  const top = { 'node_modules/ws': { version: '8.23.0' } };
  const nested = version => ({ ...top, 'node_modules/tool/node_modules/ws': { version } });
  for (const version of ['8.0.0', '8.21.3', '8.22.2', '8.23.0-rc.1']) {
    assert.throws(() => checkLock(nested(version)), /tool\/node_modules\/ws has ws/);
  }
  assert.throws(() => checkLock(nested(undefined)), /Missing or invalid version at .*tool/);
  assert.throws(() => checkLock(undefined), /Missing packages map/);
  assert.throws(() => checkLock({ 'node_modules/isomorphic-ws': {} }), /No ws entries/);
  for (const version of ['8.23.0', '8.23.1', '8.23.4', '8.24.0', '9.0.0']) checkLock(nested(version));
});
