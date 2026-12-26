import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { createRunnerTimings } = require('../../scripts/codex/runner-timings.js');
const { withFileMutex, launchRunDir } = require('../../scripts/lib/codex-runner.js');

function fixture(opts = {}) {
  let t = 50;
  const lines = [];
  const timer = createRunnerTimings({
    slot: 2, card: () => 'BRO-123', write: line => lines.push(line), now: () => t, ...opts,
  });
  return { lines, timer, wait: n => { t += n; } };
}

test('measure both locks together, stop waiting at entry, and time the work inside them', () => {
  const { lines, timer, wait } = fixture();
  const sentinel = { exit: 1, text: 'private' };
  const ret = timer.locked('land', enter => {
    wait(90);
    wait(15);
    const val = enter();
    wait(10); // unlocked during teardown
    return val;
  }, () => {
    wait(11);
    return timer.time('branch', () => { wait(19); return sentinel; }, 'unit-tests-node', 27);
  });
  assert.equal(ret, sentinel);
  assert.deepEqual(lines.map(s => s.replace('runner-time slot=2 card=BRO-123 ', '')), [
    'phase=land-wait start', 'phase=land-wait end ms=105', 'phase=land-held start',
    'phase=branch gate=unit-tests-node files=27 start', 'phase=branch gate=unit-tests-node files=27 end ms=19',
    'phase=land-held end ms=30',
  ]);
});

test('timeout before entry preserves the object and records no work', () => {
  const { lines, timer, wait } = fixture();
  const timeout = new Error('private');
  let called = false;
  assert.throws(() => timer.locked('build', () => { wait(123); throw timeout; }, () => { called = true; }),
    e => e === timeout);
  assert.equal(called, false);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /phase=build-wait threw ms=123$/);
  assert.doesNotMatch(lines.join(), /private|held/);
});

test('a check throwing never becomes an acquisition failure and still releases the lock', () => {
  const { lines, timer, wait } = fixture();
  let releases = 0;
  const error = new Error('sensitive');
  assert.throws(() => timer.locked('land', enter => {
    try { wait(3); return enter(); } finally { releases++; }
  }, () => timer.time('isolated', () => { wait(4); throw error; }, 'scripts-lib-tests', 2)), e => e === error);
  assert.equal(releases, 1);
  assert.equal(lines.length, 6);
  assert.match(lines[1], /land-wait end ms=3$/);
  assert.match(lines[4], /isolated gate=scripts-lib-tests files=2 threw ms=4$/);
  assert.match(lines[5], /land-held threw ms=4$/);
  assert.doesNotMatch(lines.join(), /sensitive/);
});

test('broken logger, clock or context cannot drop, repeat or change a required operation', () => {
  const bad = () => { throw new Error('log failure'); };
  for (const opts of [{ write: bad }, { card: bad }, { now: bad }, { now: () => NaN },
    { now: () => Infinity }, { now: () => Symbol() }, { now: () => 1n }]) {
    const { timer } = fixture(opts);
    let calls = 0;
    const err = new Error('real refusal');
    const run = op => timer.locked('build', enter => enter(),
      () => timer.time('build-branch', () => { calls++; return op(); }));
    assert.equal(run(() => false), false);
    assert.throws(() => run(() => { throw err; }), e => e === err);
    assert.equal(calls, 2);
  }
});

test('there is no channel for arbitrary text, paths, test output or non-finite counters', () => {
  const bad = 'BRO-3\nSECRET';
  for (const unsafe of [bad, 'toString', '__proto__', Symbol(), null, Infinity, -1, 0.5, 1e25, { toString: () => bad }]) {
    const { lines, timer } = fixture({ card: () => unsafe, slot: unsafe });
    const ok = () => 42;
    assert.equal(timer.time(unsafe, ok), 42);
    assert.equal(timer.time('review', ok, unsafe, unsafe), 42);
    assert.equal(timer.time('base', ok, 'unit-tests-node', unsafe), 42);
    assert.equal(timer.locked(unsafe, enter => enter(), ok), 42);
    assert.doesNotMatch(lines.join(), /SECRET|Infinity|toString|__proto__|NaN|Symbol|\[object|[-.]\d|e\+/);
  }
});

test('the current card is read at each start. The end records the same card', () => {
  let id = 'BRO-1';
  const { timer, lines, wait } = fixture({ slot: 0, card: () => id });
  timer.time('exec', () => { id = 'BRO-2'; wait(3.6); });
  timer.time('review', () => { wait(17); });
  timer.time('base', () => { wait(2); }, 'lint-workflows');
  assert.match(lines[1], /slot=0 card=BRO-1 phase=exec end ms=4$/);
  assert.match(lines[3], /card=BRO-2 phase=review end ms=17$/);
  assert.match(lines[5], /card=BRO-2 phase=base gate=lint-workflows end ms=2$/);
});

test('the lock callback holds both real mutexes. A refusal at either boundary leaves other holders alone', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-timing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const launch = launchRunDir(dir, 2, { pollMs: 1 });
  const outer = path.join(dir, 'land-checks.lock');
  const inner = path.join(dir, 'container.lock');
  const refusal = new Error('lock deadline');
  const refuse = () => { throw refusal; };
  const acquire = enter => launch.withMutex('land-checks',
    () => withFileMutex(inner, enter, { onWait: refuse, pollMs: 1 }), refuse);
  for (const lock of [outer, inner]) {
    const { lines, timer } = fixture();
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    assert.throws(() => timer.locked('build', acquire, () => assert.fail('unexpected entry')), e => e === refusal);
    assert.equal(lines.length, 2);
    assert.match(lines[1], /build-wait threw ms=0$/);
    assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
    fs.unlinkSync(lock);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  const { lines, timer } = fixture();
  assert.throws(() => timer.locked('land', acquire, () => {
    for (const file of [outer, inner]) assert.equal(fs.readFileSync(file, 'utf8'), String(process.pid));
    throw refusal;
  }), e => e === refusal);
  assert.equal(lines.length, 4);
  assert.match(lines[1], /land-wait end ms=0$/);
  assert.match(lines[3], /land-held threw ms=0$/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('zero durations and file counts are recorded. An end write cannot replace a verdict or an exception', () => {
  const { timer, lines } = fixture();
  timer.time('branch', () => {}, 'unit-tests-node', 0);
  assert.match(lines[1], /files=0 end ms=0$/);
  let endWrites = 0;
  const failing = fixture({ write: s => { if (s.includes(' ms=')) { endWrites++; throw new Error('disk'); } } });
  const verdict = { code: -1 };
  assert.equal(failing.timer.time('exec', () => verdict), verdict);
  assert.throws(() => failing.timer.time('review', () => { throw verdict; }), e => e === verdict);
  assert.equal(endWrites, 2);
});
