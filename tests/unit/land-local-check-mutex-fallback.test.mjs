import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runMutexFallback, fallbackBudgetMs } = require('../../scripts/lib/land-local-mutex-fallback.js');

function run({ lane = { status: 0, stdout: 'live-data-lane: 0 undeclared live test(s)' }, lintStatus = 0, testRuns = [{ status: 0 }], busy = false, budgetMs = 240_000, changed = 'src/a.ts\nscripts/b.js\n' } = {}) {
  const calls = [], options = [], lines = [];
  let n = 0;
  let released = false;
  const spawn = (cmd, args, opts) => {
    calls.push(args);
    options.push(opts);
    if (cmd === 'git') return { status: 0, stdout: changed };
    if (args[0].includes('eslint')) return { status: lintStatus, stdout: 'src/a.ts: no-undef' };
    if (args[0] === 'scripts/live-data-lane.js') return lane;
    const t = testRuns[Math.min(n++, testRuns.length - 1)];
    const newFailures = (t.fail || []).map((file) => ({ gate: 'unit-tests-node', file, name: 'x' }));
    return { status: t.status, stdout: `progress\n${JSON.stringify({ newFailures }, null, 2)}` };
  };
  const code = runMutexFallback({ root: '.', base: 'B', head: 'H', env: { LAND_BASE: 'wrong-base', LIVE_DATA_LANE_TRACE_TIMEOUT_MS: '600000' }, budgetMs, spawn, exists: (f) => !f.includes('gone'), lock: () => (busy ? null : () => { released = true; }), log: (m) => lines.push(m) });
  return { code, calls, options, released, out: lines.join('\n') };
}

test('an expired wait still lints changed src files and runs the related tests', () => {
  const r = run();
  assert.equal(r.code, 4);
  assert.deepEqual(r.calls.find((a) => a[0].includes('eslint')).slice(1), ['src/a.ts']); // only src/, as `npm run lint`
  assert.ok(r.calls.some((a) => a[0] === 'scripts/lib/land-fast-tests.js'));
});

test('lint covers .mjs and leaves out files that are gone', () => {
  const r = run({ changed: 'src/a.mjs\nsrc/gone.ts\n' });
  assert.deepEqual(r.calls.find((a) => a[0].includes('eslint')).slice(1), ['src/a.mjs']);
});

test('a repeated test failure is reported and exits 1', () => {
  const r = run({ testRuns: [{ status: 1, fail: ['tests/unit/a.test.mjs'] }] });
  assert.equal(r.code, 1);
  assert.match(r.out, /TESTS FAILED[\s\S]*a\.test\.mjs/);
});

test('a failure that does not repeat is a load flake, not a refusal', () => {
  const r = run({ testRuns: [{ status: 1, fail: ['tests/unit/a.test.mjs'] }, { status: 0 }] });
  assert.equal(r.code, 4);
});

test('a first failure that cannot be repeated is shown but does not refuse', () => {
  const r = run({ testRuns: [{ status: 1, fail: ['tests/unit/a.test.mjs'] }, { status: 3 }] });
  assert.equal(r.code, 4);
  assert.match(r.out, /could not repeat[\s\S]*a\.test\.mjs/);
});

test('a fractional budget never reaches spawnSync as a fractional timeout', () => {
  const timeouts = [];
  runMutexFallback({ root: '.', base: 'B', head: 'H', env: {}, budgetMs: 80_000.544, lock: () => () => {}, exists: () => true, log: () => {},
    spawn: (cmd, args, opts) => { timeouts.push(opts.timeout); return { status: 0, stdout: cmd === 'git' ? 'src/a.ts\n' : '{}' }; } });
  assert.equal(timeouts.length, 4);
  assert.ok(timeouts.every(Number.isInteger), String(timeouts));
});

test('a lint error is reported and exits 1', () => {
  const r = run({ lintStatus: 1 });
  assert.equal(r.code, 1);
  assert.match(r.out, /LINT FAILED[\s\S]*no-undef/);
});

test('inconclusive results, a busy fallback lock and a spent budget stay skipped', () => {
  assert.equal(run({ lintStatus: 2, testRuns: [{ status: 3 }] }).code, 4);
  assert.equal(run({ busy: true }).calls.length, 0);
  assert.equal(run({ budgetMs: 10_000 }).calls.length, 0);
  assert.equal(fallbackBudgetMs(25 * 60_000, 20 * 60_000), 240_000);
  assert.equal(fallbackBudgetMs(25 * 60_000, 24 * 60_000), 30_000);
});

test('the CLI calls the fallback when the mutex wait expires', () => {
  const src = require('fs').readFileSync(require.resolve('../../scripts/lib/land-local-check.js'), 'utf8');
  assert.match(src, /instanceof MutexTimeout[\s\S]*const code = runMutexFallback\([\s\S]*return code;/);
});

// RULE21 BRO-10349: keep the guard in this blocking suite. The locked acceptance
// filename ends in -live-data.test.mjs, which the collector puts in the live lane.
test('fallback traces changed unit tests against the supplied base before related tests', () => {
  const r = run();
  const laneIndex = r.calls.findIndex((a) => a[0] === 'scripts/live-data-lane.js');
  assert.ok(laneIndex >= 0, 'the mutex fallback must run the live-data rule');
  assert.deepEqual(r.calls[laneIndex], ['scripts/live-data-lane.js', '--verify-changed', '--refuse-undeclared', '--base=B']);
  assert.ok(laneIndex < r.calls.findIndex((a) => a[0] === 'scripts/lib/land-fast-tests.js'));
  const { timeout, env } = r.options[laneIndex];
  assert.ok(Number.isInteger(timeout) && timeout > 0 && timeout <= 60_000);
  assert.ok(Number(env.LIVE_DATA_LANE_TRACE_TIMEOUT_MS) * 2 < timeout, 'both trace runners fit with time to report');
  assert.equal(env.LAND_BASE, 'wrong-base', 'the explicit base flag overrides inherited LAND_BASE');
  assert.equal(r.code, 4, 'a clean partial check is still not a full pass');
  assert.equal(r.released, true);
});

test('an undeclared live-data test refuses the fallback even when related tests pass', () => {
  const r = run({ lane: { status: 1, stdout: '::error::tests/unit/probe.test.mjs reads live data (data/shows.json) but would run in the blocking batch' } });
  assert.equal(r.code, 1);
  assert.match(r.out, /LIVE DATA FAILED[\s\S]*probe\.test\.mjs[\s\S]*data\/shows\.json/);
  assert.equal(r.calls.filter((a) => a[0] === 'scripts/live-data-lane.js').length, 1, 'a confirmed data read needs no load-flake retry');
  assert.equal(r.released, true);
});

test('declared live reads, fixtures and no changed tests do not refuse the fallback', () => {
  for (const stdout of ['live-data-lane: 0 undeclared live test(s), 0 stale marker(s).', 'live-data-lane: 0 changed unit test file(s) since B']) {
    const r = run({ lane: { status: 0, stdout }, changed: '' });
    assert.equal(r.code, 4);
    assert.match(r.out, /fallback live-data: no undeclared live tests/);
  }
});

test('missing checker, timeout, crash and incomplete trace stay visibly inconclusive', () => {
  for (const lane of [
    { status: 1, stderr: 'Cannot find module scripts/live-data-lane.js' },
    { status: null, signal: 'SIGTERM', error: new Error('ETIMEDOUT') },
    { status: 2, stderr: 'unexpected runner error' },
    { status: 0, stdout: 'live-data-lane: NOT VERIFIED locally (reason: incomplete trace); land.yml will judge it.' },
  ]) {
    const r = run({ lane });
    assert.equal(r.code, 4);
    assert.match(r.out, /fallback live-data: inconclusive/);
    assert.equal(r.released, true);
    assert.ok(r.calls.some((a) => a[0] === 'scripts/lib/land-fast-tests.js'));
  }
});

test('a live-data skip does not erase an independent lint failure', () => {
  assert.equal(run({ lane: { status: null }, lintStatus: 1 }).code, 1);
});
