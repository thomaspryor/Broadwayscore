// BRO-8815: storage-deferral-skip.js recognises ONLY the Mac disk-budget refusal,
// and every test that builds a real fixture checkout routes through it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { storageDeferralDetail, skipForStorageDeferral } = require('./storage-deferral-skip.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('storageDeferralDetail: recognises the budget refusal in each shape a test sees', () => {
  const thrown = Object.assign(new Error('Storage deferred: 19.3 GiB free, 23.0 GiB needed'), { code: 'BSC_DISK_PRESSURE' });
  assert.match(storageDeferralDetail(thrown), /^Storage deferred: 19\.3 GiB free/);
  assert.equal(storageDeferralDetail({ stderr: 'Error: Storage deferred: 2 GiB free\n    at x' }), 'Storage deferred: 2 GiB free');
  assert.equal(storageDeferralDetail({ verdict: 'verify-cmd-disk-pressure', reason: 'Verification deferred until the Mac has room: Storage deferred: 3 GiB free' }), 'Storage deferred: 3 GiB free');
  assert.equal(storageDeferralDetail('Storage deferred: 1 GiB'), 'Storage deferred: 1 GiB');
});

test('storageDeferralDetail: anything else is a real result, never skipped', () => {
  const crashed = Object.assign(new Error('Storage reservation did not return a token'), { code: 'BSC_DISK_PRESSURE' });
  const timedOut = Object.assign(new Error('spawnSync /usr/bin/python3 ETIMEDOUT'), { code: 'BSC_DISK_PRESSURE' });
  for (const x of [crashed, timedOut, { verdict: 'verify-cmd-disk-pressure', reason: 'Verification deferred until the Mac has room: ETIMEDOUT' }, null, undefined, new Error('Command failed'), { stderr: 'fatal: lock' }, { verdict: 'own-verify-failed', reason: 'x' }, { stdout: '{}', stderr: '' }, 'fail']) {
    assert.equal(storageDeferralDetail(x), null, JSON.stringify(x));
  }
});

test('skipForStorageDeferral: skips with the budget message, returns false otherwise', () => {
  const calls = [];
  const t = { skip: (m) => calls.push(m) };
  assert.equal(skipForStorageDeferral(t, new Error('boom')), false);
  assert.equal(calls.length, 0);
  assert.equal(skipForStorageDeferral(t, Object.assign(new Error('Storage deferred: 1 GiB'), { code: 'BSC_DISK_PRESSURE' })), true);
  assert.match(calls[0], /disk budget refused a fixture checkout \(Storage deferred: 1 GiB\)/);
});

// Class guard: a test that builds a REAL checkout (makeFreshCheckout(...) or
// makeVerifyCmdEvidence({...})) turns red whenever this Mac is short on disk,
// which blocks the post-merge test floor. Stubs (`x.makeVerifyCmdEvidence = `)
// don't reach the budget and are not counted.
test('every test building a real fixture checkout handles the disk-budget refusal', () => {
  const dirs = ['scripts/lib', 'tests/unit'];
  const offenders = [];
  for (const d of dirs) {
    for (const name of fs.readdirSync(path.join(ROOT, d))) {
      if (!/\.test\.m?[jt]s$/.test(name) || name === 'storage-deferral-skip.test.mjs') continue;
      const src = fs.readFileSync(path.join(ROOT, d, name), 'utf8');
      if (!/\bmakeFreshCheckout\((?![.)])|\bmakeVerifyCmdEvidence\((?![.)])/.test(src)) continue;
      if (!/skipForStorageDeferral\(/.test(src)) offenders.push(`${d}/${name}`);
    }
  }
  assert.deepEqual(offenders, [], 'route the real checkout through storage-deferral-skip.js (BRO-8815)');
});
