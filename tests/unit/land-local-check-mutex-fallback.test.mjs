import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { runMutexFallback, fallbackBudgetMs } = require('../../scripts/lib/land-local-mutex-fallback.js');

function run({ lintStatus = 0, testRuns = [{ status: 0 }], busy = false, budgetMs = 240_000, changed = 'src/a.ts\nscripts/b.js\n' } = {}) {
  const calls = [], lines = [];
  let n = 0;
  const spawn = (cmd, args) => {
    calls.push(args);
    if (cmd === 'git') return { status: 0, stdout: changed };
    if (args[0].includes('eslint')) return { status: lintStatus, stdout: 'src/a.ts: no-undef' };
    const t = testRuns[Math.min(n++, testRuns.length - 1)];
    const newFailures = (t.fail || []).map((file) => ({ gate: 'unit-tests-node', file, name: 'x' }));
    return { status: t.status, stdout: `progress\n${JSON.stringify({ newFailures }, null, 2)}` };
  };
  const code = runMutexFallback({ root: '.', base: 'B', head: 'H', env: {}, budgetMs, spawn, exists: (f) => !f.includes('gone'), lock: () => (busy ? null : () => {}), log: (m) => lines.push(m) });
  return { code, calls, out: lines.join('\n') };
}

test('an expired wait still lints changed src files and runs the related tests', () => {
  const r = run();
  assert.equal(r.code, 4);
  assert.deepEqual(r.calls[1].slice(1), ['src/a.ts']); // only src/, as `npm run lint`
  assert.ok(r.calls[2].includes('scripts/lib/land-fast-tests.js'));
});

test('lint covers .mjs and leaves out files that are gone', () => {
  const r = run({ changed: 'src/a.mjs\nsrc/gone.ts\n' });
  assert.deepEqual(r.calls[1].slice(1), ['src/a.mjs']);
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
  assert.equal(timeouts.length, 3);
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
