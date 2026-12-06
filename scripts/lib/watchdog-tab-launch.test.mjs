import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { launchVerifiedTab, bootedHeartbeat } = createRequire(import.meta.url)('./watchdog-tab-launch.js');

function rig({ bootsOnAttempt = [] } = {}) {
  let t = 1_000_000; let attempt = 0; let hb = null; const closed = []; const journal = [];
  return {
    closed, journal,
    run: (extra = {}) => launchVerifiedTab({
      now: () => t, sleep: (ms) => { t += ms; if (bootsOnAttempt.includes(attempt) && t % 5000 === 0) hb = { ts: new Date(t).toISOString(), mode: 'idle', pid: 1 }; },
      create: () => { attempt++; hb = { ts: new Date(t).toISOString(), mode: 'starting' }; return `workspace:${attempt}`; },
      close: (r) => closed.push(r), readHeartbeat: () => hb, journal: (j) => journal.push(j), verifySec: 20, ...extra,
    }),
  };
}

test('stale starting heartbeat is not booted; fresh real one is', () => {
  assert.equal(bootedHeartbeat({ ts: new Date(2000).toISOString(), mode: 'starting' }, 1000), false);
  assert.equal(bootedHeartbeat({ ts: new Date(500).toISOString(), mode: 'idle' }, 1000), false);
  assert.equal(bootedHeartbeat({ ts: new Date(2000).toISOString(), mode: 'idle' }, 1000), true);
  assert.equal(bootedHeartbeat(null, 0), false);
});

test('first launch boots: ok, nothing closed or journaled', () => {
  const r = rig({ bootsOnAttempt: [1] }); const out = r.run();
  assert.deepEqual([out.ok, out.ref, out.attempt], [true, 'workspace:1', 1]);
  assert.equal(r.closed.length, 0); assert.equal(r.journal.length, 0);
});

test('dead first launch is closed, journaled and retried', () => {
  const r = rig({ bootsOnAttempt: [2] }); const out = r.run();
  assert.deepEqual([out.ok, out.ref, out.attempt], [true, 'workspace:2', 2]);
  assert.deepEqual(r.closed, ['workspace:1']);
  assert.equal(r.journal[0].reason, 'dashboard-never-booted');
});

test('every launch dead: fails after all attempts, all closed', () => {
  const r = rig(); const out = r.run({ attempts: 3 });
  assert.equal(out.ok, false); assert.equal(out.ref, null);
  assert.deepEqual(r.closed, ['workspace:1', 'workspace:2', 'workspace:3']);
  assert.equal(r.journal.length, 3);
});

test('create() returning null is journaled and retried', () => {
  let n = 0; const journal = [];
  const out = launchVerifiedTab({ now: () => 0, sleep() {}, create: () => (++n < 3 ? null : 'workspace:9'), close() {}, readHeartbeat: () => ({ ts: new Date(1).toISOString(), mode: 'idle' }), journal: (j) => journal.push(j), attempts: 3 });
  assert.equal(out.ok, true); assert.equal(out.attempt, 3);
  assert.deepEqual(journal.map((j) => j.reason), ['new-workspace-failed', 'new-workspace-failed']);
});

test('verifySec 0 skips verification', () => {
  const out = launchVerifiedTab({ now: () => 0, sleep() {}, create: () => 'workspace:1', close() {}, readHeartbeat: () => null, verifySec: 0 });
  assert.equal(out.ok, true); assert.equal(out.unverified, true);
});

test('heartbeat from a dead pid does not verify', () => {
  assert.equal(bootedHeartbeat({ ts: new Date(2000).toISOString(), mode: 'dashboard', pid: 9 }, 1000, () => false), false);
  assert.equal(bootedHeartbeat({ ts: new Date(2000).toISOString(), mode: 'dashboard', pid: 9 }, 1000, () => true), true);
});
