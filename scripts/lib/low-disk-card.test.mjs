// BRO-9627: the low-disk card files once the hourly GC has left the Mac short
// twice in a row, at most daily, and the card is one the Mac lane accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { decide, fileWhenUnsaved, cardArgs, blockedCardArgs, appTestNeedGb, REFILE_MS } = require('./low-disk-card.js');
const { blockedStreak, readyFromJobs } = require('./app-heartbeat.js');
const { main: checkMain } = require('../check-mac-disk-free.js');
const { hasMacOnlyLine, macLaneVerdict } = require('./mac-only-marker.js');
const { evaluateVerifiability } = require('./verify-gate.js');

const NOW = Date.parse('2026-12-19T21:00:00Z');
const MIN = 60e3;
const iso = (ms) => new Date(ms).toISOString();
const run = (state, free, nowMs = NOW) => decide({ state, free, floorGb: 30, nowMs });

test('files only when still low 45+ minutes after the first low reading', () => {
  const first = run(null, 24);
  assert.deepEqual(first, { file: false, low: true, state: { lowSince: iso(NOW) } });
  assert.equal(run(first.state, 24, NOW + 5 * MIN).file, false, 'extra GC runs minutes apart do not count');
  assert.equal(run(first.state, 24, NOW + 60 * MIN).file, true);
  assert.deepEqual(run(first.state, 30), { file: false, low: false, state: {} });
});

test('while low it refiles at most daily; a failed filing is retried next run', () => {
  const filed = { lowSince: iso(NOW - 60 * MIN), filedAt: iso(NOW) };
  assert.equal(run(filed, 20, NOW + REFILE_MS - 1).file, false);
  assert.equal(run(filed, 20, NOW + REFILE_MS).file, true);
  assert.equal(run({ lowSince: filed.lowSince }, 20).file, true, 'no filedAt was saved, so it tries again');
});

test('hovering around the floor does not refile inside a day', () => {
  let s = { lowSince: iso(NOW - 60 * MIN), filedAt: iso(NOW) };
  [31, 28, 28, 31, 28, 28].forEach((free, i) => {
    const d = run(s, free, NOW + (i + 1) * 60 * MIN);
    assert.equal(d.file, false, `free ${free}`);
    s = d.state;
  });
});

test('a disk too full to save state files at once, even after a card weeks ago', () => {
  const weeksAgo = { filedAt: iso(NOW - 20 * REFILE_MS) };
  const d = run(weeksAgo, 0);
  assert.equal(d.file, false);
  assert.equal(fileWhenUnsaved({ ...d, nowMs: NOW }), true);
  assert.equal(fileWhenUnsaved({ low: true, state: { filedAt: iso(NOW - MIN) }, nowMs: NOW }), false);
  assert.equal(fileWhenUnsaved({ low: false, state: {}, nowMs: NOW }), false);
});

test('an unmeasurable disk never files and keeps the state', () => {
  const s = { lowSince: iso(NOW) };
  assert.deepEqual(run(s, NaN), { file: false, low: false, state: s });
});

test('off the Mac the VERIFY check says "cannot verify" (3), never fail', () => {
  assert.equal(checkMain([], 'linux'), 3);
  assert.equal(checkMain(['--min-gb=1000000000'], 'darwin'), 1);
});

test('the card carries what --mac-only --dispatch requires', () => {
  const a = cardArgs({ free: 24.2, floorGb: 30 });
  const val = (f) => a[a.indexOf(f) + 1];
  assert.ok(a.includes('--dispatch'));
  assert.equal(val('--condition-key'), 'mac-low-disk');
  const body = `MAC-ONLY: ${val('--mac-only')}\n\n${val('--notes')}`;
  assert.ok(hasMacOnlyLine(body));
  assert.equal(macLaneVerdict({ title: a[1], description: body }).verdict, 'mac-queue');
  assert.equal(evaluateVerifiability(body, []).cmd, 'node scripts/check-mac-disk-free.js --min-gb=30');
});

// BRO-9649: on 2026-12-19 tests were refused 22:49Z-23:49Z with the disk above any fixed floor.
const beats = (...mins) => mins.map(([ago, ready]) => ({ at: iso(NOW - ago * MIN), ready }));

test('an unbroken hour of skipped ready steps is blocked; less, or a success between, is not', () => {
  assert.deepEqual(blockedStreak(beats([5, false], [25, false], [45, false], [66, false], [76, true]), NOW),
    { blocked: true, since: iso(NOW - 66 * MIN) });
  assert.equal(blockedStreak(beats([5, false], [45, false], [56, true], [90, false]), NOW).blocked, false);
  assert.equal(blockedStreak(beats([5, true], [15, false], [90, false]), NOW).blocked, false);
  assert.equal(blockedStreak(beats([5, false], [15, null], [90, false]), NOW).blocked, false, 'unreadable run ends the streak');
  assert.equal(blockedStreak(beats([50, false], [130, false]), NOW).blocked, false, 'a Mac that stopped beating');
  assert.equal(blockedStreak([], NOW).blocked, false);
});

test('the ready step is read by name; an absent step is unknown, not blocked', () => {
  const jobs = (conclusion) => [{ steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Disk ready for a build', conclusion }] }];
  assert.equal(readyFromJobs(jobs('success')), true);
  assert.equal(readyFromJobs(jobs('skipped')), false);
  assert.equal(readyFromJobs([{ steps: [{ name: 'Set up job', conclusion: 'success' }] }]), null);
  assert.equal(readyFromJobs([]), null);
});

test('filing one card does not forget the other', () => {
  const s = { filedAt: iso(NOW - MIN), blockedFiledAt: iso(NOW - 2 * MIN) };
  assert.deepEqual(run(s, 50).state, s);
});

test('the app-test card is urgent, on its own key, and asks for the two-worker admission sum', () => {
  const a = blockedCardArgs({ free: 31.2, since: iso(NOW) });
  const val = (f) => a[a.indexOf(f) + 1];
  assert.equal(val('--priority'), '1');
  assert.equal(val('--condition-key'), 'mac-app-tests-disk-blocked');
  assert.equal(appTestNeedGb(), 41);
  assert.match(val('--notes'), /needs about 41 GiB/);
  const body = `MAC-ONLY: ${val('--mac-only')}\n\n${val('--notes')}`;
  assert.equal(macLaneVerdict({ title: a[1], description: body }).verdict, 'mac-queue');
  assert.equal(evaluateVerifiability(body, []).cmd, 'node scripts/check-mac-disk-free.js --app-tests');
});
