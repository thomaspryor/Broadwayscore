import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { withFileMutex } = require('../../scripts/lib/codex-runner.js');
const { tryAcquireFileLock } = require('../../scripts/lib/file-lock.js');
const { makeWaiter, MutexTimeout } = require('../../scripts/lib/land-local-check.js');
const { runEarlyChecks, classify } = require('../../scripts/lib/land-early-checks.js');
const { INVARIANT_TESTS } = require('../../scripts/lib/land-fast-tests.js');

test('the first three advisory scans are also invariant checks in the fast selector', () => {
  for (const name of ['tests/unit/guidance-refs.test.mjs', 'tests/unit/tmp-git-repo-teardown-retries.test.mjs',
    'scripts/audit-venue-write-guard.test.mjs']) assert.ok(INVARIANT_TESTS.includes(name), name);
});

function sample(n, failed = 0) {
  const cases = Array.from({ length: n }, (_, i) => (i < failed ? 'not ' : '') + 'ok ' + (i + 1) + ' - x');
  return { status: failed ? 1 : 0, stderr: '', stdout: [
    'TAP version 13', ...cases, '1..' + n, '# tests ' + n, '# suites 0',
    '# pass ' + (n - failed), '# fail ' + failed, '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.5', '',
  ].join('\n') };
}

test('advisories require a complete, consistent TAP result from a fixed audit', () => {
  const ok = sample(3);
  assert.equal(classify(ok, 3), 'passed');
  assert.equal(classify(sample(3, 1), 3), 'failed');
  for (const result of [null, sample(0), sample(2), { ...ok, status: 1 }, { ...ok, signal: 'SIGKILL' },
    { ...ok, error: new Error('timeout') }, { ...ok, stderr: 'warning' }, { ...sample(3, 1), status: 0 },
    ...['', ok.stdout + ok.stdout, ok.stdout + 'extra', ok.stdout.replace('pass 3', 'pass 2'), ok.stdout.replace('ok 1 - x', ''),
      ok.stdout.replace('todo 0', 'todo 1'), ok.stdout.replace('cancelled 0', 'cancelled 1'),
      ok.stdout.replace('skipped 0', 'skipped 1'), ok.stdout.slice(0, -10)].map(stdout => ({ ...ok, stdout })),
  ]) assert.equal(classify(result, 3), 'inconclusive');
});

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'land-wait-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const lines = [], lock = path.join(dir, 'test.lock');
  return { lines, lock, log: line => lines.push(line) };
}

test('one set of bounded source scans, no child output or parent credentials in diagnostics', t => {
  const h = fixture(t);
  const calls = [];
  const verdict = runEarlyChecks({ ...h, spawn: (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (calls.length === 1) return { ...sample(3, 1), stdout: sample(3, 1).stdout.replace(' - x', ' - PRIVATE') };
    if (calls.length === 2) throw Error('PRIVATE');
    return { error: Error('PRIVATE') };
  } });
  assert.equal(verdict, 'failed');
  assert.deepEqual(calls.map(c => c.args.at(-1)), [
    'tests/unit/guidance-refs.test.mjs', 'tests/unit/tmp-git-repo-teardown-retries.test.mjs',
    'scripts/audit-venue-write-guard.test.mjs',
    'tests/unit/audit-workflow-hygiene-sparse-deps.test.mjs',
    'tests/unit/person-holds-guard.test.mjs',
  ]);
  for (const { cmd, args, opts } of calls) {
    assert.equal(cmd, process.execPath);
    for (const flag of ['--test', '--test-reporter=tap', '--experimental-test-isolation=none', '--permission']) {
      assert.ok(args.includes(flag), flag);
    }
    assert.ok(args.every(flag => !flag.startsWith('--allow-') || flag.startsWith('--allow-fs-read=')));
    assert.ok(opts.timeout > 0 && opts.timeout <= 12_000);
    assert.equal(opts.killSignal, 'SIGKILL');
    assert.ok(opts.maxBuffer > 0 && opts.maxBuffer <= 256 * 1024);
    assert.deepEqual(Object.keys(opts.env), ['LANG']);
  }
  assert.match(h.lines.join(' '), /failed.*guidance-refs/);
  assert.doesNotMatch(h.lines.join(' '), /PRIVATE|CLEAN|NEW FAILURES/);
  assert.equal(runEarlyChecks({ ...h, spawn: () => sample(35) }), 'inconclusive');
  assert.equal(runEarlyChecks({ ...h, spawn: () => sample(36) }), 'passed');
  assert.equal(runEarlyChecks({ ...h, spawn: () => null }), 'inconclusive');
});

// The injected TAP results check the minimum from the runner, including a
// complete but too-short stream. These are independent of discovery order.
for (const [file, minimum] of [
  ['tests/unit/audit-workflow-hygiene-sparse-deps.test.mjs', 9],
  ['tests/unit/person-holds-guard.test.mjs', 6],
]) {
  test(file + ' needs a complete result and never prints its output', t => {
    const h = fixture(t);
    const check = result => runEarlyChecks({
      ...h, spawn: (_, args) => args.at(-1) === file ? result : sample(36),
    });
    const failure = sample(minimum, 1);
    assert.equal(check(sample(minimum - 1)), 'inconclusive');
    assert.equal(check(sample(minimum)), 'passed');
    assert.equal(check(failure), 'failed');
    assert.equal(check(sample(minimum + 1)), 'passed');
    assert.equal(check({ ...failure, stdout: failure.stdout.replace(' - x', ' - PRIVATE' + 'x'.repeat(150000)) }), 'failed');
    assert.equal(check({ ...failure, stdout: failure.stdout.slice(0, -10) }), 'inconclusive');
    assert.equal(check({ ...failure, error: Error('PRIVATE overflow') }), 'inconclusive');
    assert.equal(check({ ...failure, signal: 'SIGKILL' }), 'inconclusive');
    assert.equal(check({ ...failure, stderr: 'PRIVATE' }), 'inconclusive');
    assert.ok(h.lines.includes('Advisory scan failed: ' + file));
    assert.doesNotMatch(h.lines.join(' '), /PRIVATE/);
    assert.equal(check(sample(minimum)), 'passed'); // still acquires the lock
  });
}

test('a second waiting session cannot launch another set or release a live holder', t => {
  const h = fixture(t), release = tryAcquireFileLock(h.lock);
  assert.ok(release);
  try {
    let started = 0;
    assert.equal(runEarlyChecks({ ...h, spawn: () => started++ }), 'busy');
    assert.equal(started, 0);
    assert.equal(tryAcquireFileLock(h.lock), null);
  } finally { release(); }
});

test('a newly opened empty lock remains busy while its owner writes the PID', t => {
  const h = fixture(t);
  let launches = 0;
  writeFileSync(h.lock, '');
  const recent = new Date(Date.now() - 500);
  utimesSync(h.lock, recent, recent);
  assert.equal(runEarlyChecks({ ...h, spawn: () => { launches++; } }), 'busy');
  assert.equal(launches, 0);
  assert.equal(readFileSync(h.lock, 'utf8'), '');
});

test('a stale advisory lock can recover without changing linked files', t => {
  const h = fixture(t);
  writeFileSync(h.lock, '');
  utimesSync(h.lock, 1, 1);
  assert.equal(runEarlyChecks({ ...h, spawn: () => sample(36) }), 'passed');
  if (process.platform === 'win32') return;
  const marker = h.lock + '.marker';
  writeFileSync(marker, 'keep');
  utimesSync(marker, 1, 1);
  let launches = 0;
  for (const [name, link, suffix] of [
    ['soft', symlinkSync, ''], ['hard', linkSync, ''], ['gate', symlinkSync, '.steal-gate'],
  ]) {
    const lock = h.lock + '.' + name;
    link(marker, lock + suffix);
    assert.equal(runEarlyChecks({ ...h, lock, spawn: () => { launches++; } }), 'inconclusive');
    assert.equal(readFileSync(marker, 'utf8'), 'keep');
  }
  const alias = h.lock + '.directory';
  symlinkSync(path.dirname(h.lock), alias, 'dir');
  assert.equal(runEarlyChecks({ ...h, lock: path.join(alias, 'another'), spawn: () => { launches++; } }), 'inconclusive');
  assert.equal(launches, 0);
});

test('real mutex, no wait or repeated polls, advisory never replaces the locked run', t => {
  const h = fixture(t);
  let attempts = 0, locked = 0;
  const wait = makeWaiter(Date.now(), 30_000, () => { attempts++; throw Error('inconclusive'); });
  const act = () => ++locked;
  assert.equal(withFileMutex(h.lock, act, { onWait: wait, pollMs: 1 }), 1);
  assert.equal(attempts, 0);
  const release = tryAcquireFileLock(h.lock);
  let polls = 0;
  assert.equal(withFileMutex(h.lock, act, { onWait: () => {
    if (++polls === 3) release();
    wait();
  }, pollMs: 1 }), 2);
  assert.equal(attempts, 1);
  assert.equal(polls, 3);
  assert.equal(locked, 2);
});

test('time already spent waiting still counts, and a short wait never starts work it cannot finish', () => {
  let attempts = 0;
  const start = Date.now();
  const expired = makeWaiter(start - 60_000, 20_000, () => attempts++);
  assert.throws(expired, MutexTimeout);
  const short = makeWaiter(start, 5000, () => attempts++);
  short();
  assert.equal(attempts, 0);
});

test('reserve the next poll and count an unexpectedly slow scan against the original deadline', t => {
  let now = 0, attempts = 0;
  t.mock.method(Date, 'now', () => now);
  makeWaiter(now, 26_000, () => attempts++)();
  assert.equal(attempts, 0);
  const wait = makeWaiter(now, 30_000, () => { attempts++; now += 30_001; });
  assert.throws(wait, MutexTimeout);
  assert.equal(attempts, 1);
});

test('even a successful first scan in a busy queue cannot restart or extend the deadline', t => {
  let now = 1000, attempts = 0, entered = false;
  t.mock.method(Date, 'now', () => now);
  const h = fixture(t);
  const release = tryAcquireFileLock(h.lock);
  assert.ok(release);
  try {
    const wait = makeWaiter(now, 20 * 60_000, () => { attempts++; now += 5000; });
    assert.throws(() => withFileMutex(h.lock, () => { entered = true; }, {
      onWait: () => { wait(); now += 60_000; }, pollMs: 1,
    }), MutexTimeout);
    assert.equal(now, 1000 + 20 * 60_000 + 5000);
    assert.equal(attempts, 1);
    assert.equal(entered, false);
    assert.equal(tryAcquireFileLock(h.lock), null);
  } finally { release(); }
});
