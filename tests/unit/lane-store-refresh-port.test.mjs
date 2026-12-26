// BRO-8909 W2a: the lane's best-effort ask to the show-refresh publisher. Real functions only (CLAUDE.md section 15);
// exec is a stub, so no gh call is made. Synthetic show ids only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const port = require('../../scripts/lib/opening-night-lane/store-refresh-port.js');
const real = require('../../scripts/lib/opening-night-lane/real-ports.js');
const deployPort = require('../../scripts/lib/opening-night-lane/deploy-port.js');
const { planStoreRefresh, modeFromEnv, createStoreRefreshPort, MODES, MIN_GAP_MS } = port;

const SHOW = 'test-show-2026';

test('modeFromEnv: off unless explicitly shadow or on; typos and case are safe', () => {
  assert.equal(modeFromEnv({}), 'off');
  assert.equal(modeFromEnv({ OPENING_NIGHT_LANE_STORE_REFRESH: 'shadow' }), 'shadow');
  assert.equal(modeFromEnv({ OPENING_NIGHT_LANE_STORE_REFRESH: ' ON ' }), 'on');
  for (const v of ['', '1', 'true', 'onn', 'write', undefined]) assert.equal(modeFromEnv({ OPENING_NIGHT_LANE_STORE_REFRESH: v }), 'off', String(v));
});

test('planStoreRefresh: off never dispatches; shadow is a dry run; on writes; the gap coalesces', () => {
  assert.deepEqual(planStoreRefresh({ mode: 'off', show: SHOW, now: 1 }), { action: 'skip', write: false, reason: 'mode-off' });
  assert.deepEqual(planStoreRefresh({ mode: 'bogus', show: SHOW, now: 1 }), { action: 'skip', write: false, reason: 'mode-off' });
  assert.deepEqual(planStoreRefresh({ mode: 'shadow', show: SHOW, now: 1 }), { action: 'dispatch', write: false, reason: 'dispatch-shadow' });
  assert.deepEqual(planStoreRefresh({ mode: 'on', show: SHOW, now: 1 }), { action: 'dispatch', write: true, reason: 'dispatch-write' });
  const t = 1_000_000;
  assert.equal(planStoreRefresh({ mode: 'on', show: SHOW, now: t + MIN_GAP_MS - 1, lastDispatchAt: t }).reason, 'coalesced');
  assert.equal(planStoreRefresh({ mode: 'on', show: SHOW, now: t + MIN_GAP_MS, lastDispatchAt: t }).action, 'dispatch');
  for (const bad of ['', 'A;b', 'x y', 'UPPER', '-x', undefined]) assert.equal(planStoreRefresh({ mode: 'on', show: bad, now: 1 }).reason, 'bad-show-id', String(bad));
  assert.equal(planStoreRefresh({ mode: 'on', show: SHOW, now: NaN }).reason, 'no-clock');
});

test('port: dispatches the publisher with source, shows and write, and coalesces a burst to one run', async () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args]); return ''; };
  let t = 5_000_000;
  const p = createStoreRefreshPort({ show: SHOW, mode: MODES.SHADOW, exec, now: () => t });
  assert.equal((await p.refresh()).dispatched, true);
  t += 5_000;
  assert.deepEqual(await p.refresh(), { dispatched: false, reason: 'coalesced' });
  t += MIN_GAP_MS;
  assert.equal((await p.refresh()).dispatched, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['gh', 'workflow', 'run', 'publish-show-refresh.yml', '--ref', 'main', '-f', 'source=lane-press-night', '-f', `shows=${SHOW}`, '-f', 'write=false']);
  assert.deepEqual(p.stats(), { dispatched: 2, coalesced: 1, failed: 0, skipped: 0, watchdogRedispatched: 0, watchdogOk: 0 });
  const on = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec, now: () => t });
  await on.refresh();
  assert.equal(calls.at(-1).at(-1), 'write=true');
});

test('port: off dispatches nothing; a failing or throwing gh never throws into publish', async () => {
  const calls = [];
  const off = createStoreRefreshPort({ show: SHOW, mode: MODES.OFF, exec: (...a) => calls.push(a) });
  assert.equal((await off.refresh()).reason, 'mode-off');
  assert.equal(calls.length, 0);
  const boom = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: () => { throw new Error('HTTP 403 Resource not accessible by integration'); }, sleep: async () => {} });
  const r = await boom.refresh();
  assert.equal(r.dispatched, false);
  assert.equal(r.reason, 'dispatch-failed');
  assert.equal(boom.stats().failed, 1);
  // a rate limit retries with the shared backoff, then succeeds
  let n = 0; const slept = [];
  const flaky = createStoreRefreshPort({ show: SHOW, mode: MODES.ON, exec: () => { if (n++ < 2) throw new Error('HTTP 429 rate limit'); return ''; }, sleep: async (ms) => { slept.push(ms); } });
  assert.equal((await flaky.refresh()).dispatched, true);
  assert.deepEqual(slept, [5000, 15000]);
});

test('shared dispatch helper: ghDispatcher still sends the lane deploy dispatch unchanged', async () => {
  const calls = [];
  const res = await deployPort.ghDispatcher({ exec: (cmd, args) => { calls.push([cmd, ...args]); return ''; } })();
  assert.deepEqual(res, { ok: true });
  assert.deepEqual(calls[0], ['gh', 'workflow', 'run', 'vercel-deploy.yml', '--ref', 'main', '-f', 'source=lane-press-night']);
});

// The wiring: real ports call the store refresh after the deploy dispatch, only with the env switch.
function realPorts(env, calls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8909rp-'));
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'reviews.json'), '{"reviews":[]}');
  fs.writeFileSync(path.join(dir, 'reviews.json'), '{"reviews":[]}');
  const exec = (cmd, args) => { calls.push([cmd, ...args]); return ''; };
  const ports = real.createRealPublishPorts({ show: SHOW, repoDir: dir, coreDir: dir, holder: 'h', env, exec, sleep: async () => {}, durationsFile: path.join(dir, 'no-durations.json') });
  return { ports, dir };
}
const wfOf = (calls) => calls.filter((c) => c[1] === 'workflow').map((c) => c[3]);

test('wiring: deploy() with the store switch off dispatches only the deploy; shadow adds one dry-run publisher dispatch after it', async () => {
  const calls = [];
  const off = realPorts({ OPENING_NIGHT_LANE_DEPLOY_DISPATCH: '1', OPENING_NIGHT_LANE_NIGHT_CAP: '0' }, calls);
  await off.ports.deploy({ show: SHOW, night: '2026-12-08', expectedUrls: ['https://example.com/a'] });
  await off.ports.settleStoreRefresh();
  assert.deepEqual(wfOf(calls), ['vercel-deploy.yml']);
  fs.rmSync(off.dir, { recursive: true, force: true });

  const calls2 = [];
  const sh = realPorts({ OPENING_NIGHT_LANE_DEPLOY_DISPATCH: '1', OPENING_NIGHT_LANE_NIGHT_CAP: '0', OPENING_NIGHT_LANE_STORE_REFRESH: 'shadow' }, calls2);
  await sh.ports.deploy({ show: SHOW, night: '2026-12-08', expectedUrls: ['https://example.com/a'] });
  await sh.ports.settleStoreRefresh();
  assert.deepEqual(wfOf(calls2), ['vercel-deploy.yml', 'publish-show-refresh.yml'], 'the deploy dispatch is queued before the publisher ask');
  assert.ok(calls2.find((c) => c[3] === 'publish-show-refresh.yml').includes('write=false'));
  fs.rmSync(sh.dir, { recursive: true, force: true });

  // no deploy dispatcher at all (the default for local runs and unit tests): nothing is dispatched, even with the switch on
  const calls3 = [];
  const none = realPorts({ OPENING_NIGHT_LANE_STORE_REFRESH: 'on' }, calls3);
  const out = await none.ports.deploy({ show: SHOW, night: '2026-12-08', expectedUrls: [] });
  await none.ports.settleStoreRefresh();
  assert.equal(wfOf(calls3).length, 0);
  assert.match(out.shippedBy, /core-data push/);
  fs.rmSync(none.dir, { recursive: true, force: true });
});

test('the lane workflow runs the store refresh in shadow by default and never hard-codes on (BRO-8909 goal 1)', () => {
  const y = fs.readFileSync(new URL('../../.github/workflows/opening-night-lane-live.yml', import.meta.url), 'utf8');
  const lines = y.split('\n').filter((l) => /^\s*OPENING_NIGHT_LANE_STORE_REFRESH:/.test(l));
  assert.equal(lines.length, 1, 'exactly one env line sets the mode');
  // Evaluate the expression: until stage 3 is armed by a reviewed edit, no repo variable value can reach 'on'.
  const expr = lines[0].replace(/^\s*OPENING_NIGHT_LANE_STORE_REFRESH:\s*\$\{\{\s*|\s*\}\}\s*$/g, '');
  const evalMode = (v) => new Function('vars', `return (${expr});`)({ OPENING_NIGHT_LANE_STORE_REFRESH: v });
  for (const [v, want] of [[undefined, 'shadow'], ['', 'shadow'], ['shadow', 'shadow'], ['off', 'off'], ['on', 'shadow'], ['ON', 'shadow']]) {
    assert.equal(evalMode(v), want, `var=${v}`);
  }
  assert.doesNotMatch(y, /OPENING_NIGHT_LANE_STORE_REFRESH:\s*'?on'?\s*$/m, 'arming is the repo variable or a reviewed edit of the default');
});

test('port: a coalesced batch gets exactly one trailing dispatch after the gap', async () => {
  let t = 1_000_000; const calls = []; const timers = [];
  const p = createStoreRefreshPort({ show: SHOW, mode: 'shadow', now: () => t, exec: async (c, a) => { calls.push(a); return { status: 0, stdout: '', stderr: '' }; }, sleep: async () => {}, setTimer: (fn, ms) => timers.push({ fn, ms }) });
  await p.refresh();
  t += 5000; await p.refresh(); t += 5000; await p.refresh();
  assert.equal(timers.length, 1, 'one trailing timer however many batches coalesced');
  assert.ok(timers[0].ms >= 20_000);
  t += 31_000; timers[0].fn(); await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2, 'initial + one trailing dispatch');
});
