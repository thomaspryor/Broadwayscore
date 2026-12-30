import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const key = 'dispatch-launch-refusals';

// Exercise the real runner and alert persistence. Only the process launch,
// storage admission and dispatch journal are faked; no worker is started.
function fixture(t, { spawn = true, storageError = false, resolveError = false, conditions, platform = 'darwin', floor = '0', memory = { critical: false }, memoryGuard = '1' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-recovery-'));
  const ledgerPath = path.join(root, 'alerts.json');
  const initial = conditions || {
    [key]: { status: 'open', lastSeen: '2026-12-14T18:18:06.526Z', linearIdentifier: 'BRO-9331' },
    unrelated: { status: 'open', lastSeen: '2026-12-14T18:18:06.526Z' },
  };
  fs.writeFileSync(ledgerPath, JSON.stringify({ conditions: initial }));
  const savedEnv = new Map();
  for (const [name, value] of Object.entries({
    ALERT_LEDGER_PATH: ledgerPath, BSC_RUNNER_DISABLED: '0',
    BSC_DISPATCH_DISK_FLOOR_GB: floor, BSC_DISPATCH_MEM_GUARD: memoryGuard, BSC_MAC_MAX_JOBS: '0',
  })) {
    savedEnv.set(name, process.env[name]);
    process.env[name] = value;
  }
  const savedModules = new Map();
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  function replace(name, exports) {
    const id = require.resolve(`../../scripts/lib/${name}.js`);
    savedModules.set(id, require.cache[id]);
    if (exports) require.cache[id] = { id, filename: id, loaded: true, exports };
    else delete require.cache[id];
  }
  t.after(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
    for (const [id, cached] of savedModules) {
      if (cached) require.cache[id] = cached;
      else delete require.cache[id];
    }
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  replace('repo-root', { ...require('../../scripts/lib/repo-root.js'), MAIN_REPO_ROOT: root });
  const events = [];
  replace('dispatch-ledger', {
    ...require('../../scripts/lib/dispatch-ledger.js'), appendEntry: entry => events.push(entry),
  });
  replace('mac-storage-budget', { acquireStorage: () => {
    if (storageError) throw new Error('Storage deferred: 32.3 GiB free, 37.0 GiB needed');
    return () => {};
  } });
  replace('claude-cli', { runClaudeCli: async opts => {
    if (spawn) opts.onSpawn(process.pid);
    return { ok: false, stage: 'error', errorDetail: 'fixture stops after admission' };
  } });
  replace('owner-alert-router');
  const router = require('../../scripts/lib/owner-alert-router.js');
  if (resolveError) t.mock.method(router, 'resolveCondition', () => { throw new Error('fixture write failure'); });
  replace('bsc-runner');
  const { runJob } = require('../../scripts/lib/bsc-runner.js');
  return {
    run: () => runJob({ taskId: 'test:launch-recovery', prompt: 'fixture', isolate: false,
      memoryPressureFn: () => memory, jobToWaitForFn: () => null }),
    read: () => JSON.parse(fs.readFileSync(ledgerPath)).conditions,
    initial, events,
  };
}

test('BRO-9331: an admitted worker resolves the refusal alert and preserves unrelated incidents', async t => {
  const f = fixture(t);
  await f.run();
  const after = f.read();
  assert.equal(after[key].status, 'resolved');
  assert.ok(Number.isFinite(Date.parse(after[key].resolvedAt)));
  assert.match(after[key].resolveReason, /spawn/i);
  assert.equal(after[key].linearIdentifier, 'BRO-9331');
  assert.deepEqual(after.unrelated, f.initial.unrelated);
});

test('BRO-9331: a journaled launch without a spawned process is not recovery', async t => {
  const f = fixture(t, { spawn: false });
  await f.run();
  assert.ok(f.events.some(e => e.event === 'job-spawned'), 'the journal precedes the actual spawn');
  assert.deepEqual(f.read(), f.initial);
});

test('BRO-9331: a disk refusal leaves the alert open', async t => {
  const f = fixture(t, { storageError: true });
  assert.equal((await f.run()).stage, 'disk-pressure');
  assert.deepEqual(f.read(), f.initial);
  assert.ok(f.events.some(e => e.event === 'job-abandoned'));
});

test('BRO-9331: a Linux worker cannot resolve an alert about the Mac', async t => {
  const f = fixture(t, { platform: 'linux' });
  await f.run();
  assert.deepEqual(f.read(), f.initial);
});

test('BRO-9331: missing and already resolved alerts are not manufactured or rewritten', async t => {
  for (const conditions of [{}, { [key]: { status: 'resolved', resolvedAt: '2026-12-15T00:00:00Z' } }]) {
    await t.test(JSON.stringify(conditions), async child => {
      const f = fixture(child, { conditions });
      await f.run();
      assert.deepEqual(f.read(), conditions);
    });
  }
});

test('BRO-9331: alert persistence failure does not interrupt a spawned worker', async t => {
  const f = fixture(t, { resolveError: true });
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  assert.equal((await f.run()).stage, 'error');
  assert.deepEqual(f.read(), f.initial);
  assert.ok(errors.some(message => /fixture write failure/.test(message)));
});


test('pressure alerts resolve on measured Mac recovery, preserving other alerts', async t => {
  const conditions = {
    'bsc-runner:disk-pressure': { status: 'open', lastNotifiedAt: '2026-01-01T00:00:00Z' },
    'dispatch-memory-pressure': { status: 'open', lastNotifiedAt: '2026-01-01T00:00:00Z' },
    unrelated: { status: 'open' },
  };
  const f = fixture(t, { conditions, floor: '1', memory: { level: 'normal', critical: false } });
  await f.run();
  const after = f.read();
  assert.equal(after['bsc-runner:disk-pressure'].status, 'resolved');
  assert.equal(after['dispatch-memory-pressure'].status, 'resolved');
  assert.deepEqual(after.unrelated, conditions.unrelated);
});

test('disabled or unknown pressure measurements and Linux cannot clear alerts', async t => {
  for (const options of [
    { floor: '0', memory: null },
    { floor: '0', memory: { level: 'normal', critical: false }, memoryGuard: '0' },
    { floor: '0', memory: { level: 'critical', critical: true } },
    { floor: '1', memory: { level: 'normal', critical: false }, platform: 'linux' },
  ]) {
    await t.test(JSON.stringify(options), async child => {
      const conditions = { 'bsc-runner:disk-pressure': { status: 'open', lastNotifiedAt: '2026-01-01T00:00:00Z' }, 'dispatch-memory-pressure': { status: 'open', lastNotifiedAt: '2026-01-01T00:00:00Z' } };
      const f = fixture(child, { ...options, conditions });
      await f.run();
      assert.deepEqual(f.read(), conditions);
    });
  }
});

test('a refused space reservation leaves the disk alert open', async t => {
  const conditions = { 'bsc-runner:disk-pressure': { status: 'open', lastNotifiedAt: '2026-01-01T00:00:00Z' } };
  const f = fixture(t, { conditions, floor: '1', storageError: true });
  await f.run();
  assert.deepEqual(f.read(), conditions);
});
