import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('./mac-job-limit.js');

const NOW = Date.parse('2026-12-21T12:00:00Z');
const at = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
function leases(t, rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-limit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [taskId, lease] of Object.entries(rows)) {
    // CI's ext4 stamps folders at ~4 ms steps (APFS: ns); keep the order distinct.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    fs.mkdirSync(path.join(root, taskId));
    if (lease) fs.writeFileSync(path.join(root, taskId, 'lease.json'), JSON.stringify(lease));
  }
  return { root, nowMs: NOW, isLive: (l) => l.pid === 1 };
}
const mac = { platform: 'darwin', env: {}, nowMs: NOW, testRun: false };

test('limit: 1 on the Mac until the end date, off elsewhere, env wins', () => {
  assert.equal(L.macJobLimit(mac), 1);
  assert.equal(L.macJobLimit({ ...mac, nowMs: L.MAC_JOB_LIMIT_UNTIL }), Infinity);
  assert.equal(L.macJobLimit({ ...mac, platform: 'linux' }), Infinity);
  assert.equal(L.macJobLimit({ ...mac, testRun: true }), Infinity);
  assert.equal(L.macJobLimit({ ...mac, env: { BSC_MAC_MAX_JOBS: '0' } }), Infinity);
  assert.equal(L.macJobLimit({ ...mac, env: { BSC_MAC_MAX_JOBS: '3' } }), 3);
  assert.equal(L.macJobLimit({ ...mac, env: { BSC_MAC_MAX_JOBS: 'lots' } }), 1);
});

test('a running or starting job takes the slot; a dead or stuck one does not', (t) => {
  assert.equal(L.freeJobSlots({ limit: 1, ...leases(t, {}) }), 1);
  assert.equal(L.freeJobSlots({ limit: 1, ...leases(t, { a: { pid: 1, acquiredAt: at(90) } }) }), 0);
  assert.equal(L.freeJobSlots({ limit: 1, ...leases(t, { a: { pid: null, acquiredAt: at(10) } }) }), 0);
  assert.equal(L.freeJobSlots({ limit: 1, ...leases(t, { a: { pid: 2, acquiredAt: at(5) } }) }), 1);
  assert.equal(L.freeJobSlots({ limit: 1, ...leases(t, { a: { pid: null, acquiredAt: at(16) } }) }), 1);
  assert.equal(L.freeJobSlots({ limit: 1, root: '/nonexistent-job-leases', isLive: () => true }), 1);
  assert.equal(L.freeJobSlots({ limit: Infinity, ...leases(t, { a: { pid: 1, acquiredAt: at(5) } }) }), Infinity);
});

// Every moment of two overlapping starts: folder made, then lease written. The
// later one may even carry the earlier timestamp; folder order still decides.
test('simultaneous starts: one winner at every interleaving, never a mutual refusal', (t) => {
  const full = (id, min) => ({ jobId: `${id}-1`, pid: null, acquiredAt: at(min) });
  for (const [first, second] of [[full('x', 0), full('y', 1)], [full('x', 1), full('y', 0)], [null, full('y', 0)]]) {
    const deps = { limit: 1, ...leases(t, { x: first, y: second }), nowMs: Date.now() };
    deps.isLive = () => true;
    assert.equal(L.jobToWaitFor('x', deps), null);
    assert.equal(L.jobToWaitFor('y', deps).taskId, 'x');
  }
  // The name is only a tie-break: here z was claimed first.
  const named = { limit: 1, ...leases(t, { z: full('z', 0), a: full('a', 1) }) };
  assert.equal(L.jobToWaitFor('z', named), null);
  assert.equal(L.jobToWaitFor('a', named).taskId, 'z');
});

test('an abandoned empty lease folder stops counting', (t) => {
  const deps = { limit: 1, ...leases(t, { x: null }), nowMs: Date.now() + L.UNWRITTEN_GRACE_MS + 1000 };
  assert.equal(L.freeJobSlots(deps), 1);
});
