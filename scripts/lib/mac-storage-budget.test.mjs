// BRO-9649: the Mac's disk admission bar, held in one place.
//
// mac-storage-budget.py admits a job when free >= size + highest floor held +
// sum of live leases. On 2026-12-19 a fixed 30 GiB alert and a 40 GiB keeper
// floor sat below the real bar (18 app build + web worker leases + 15 worker
// floor), so app simulator tests were refused for hours without a card. These
// tests pin the JS mirror (mac-storage-budget.js) to the Python budget and to
// every place that hardcodes one of its numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const budget = require('./mac-storage-budget.js');
const { DEFAULT_DISPATCH_DISK_FLOOR_GB } = require('./dispatch-disk-floor.js');
const { blockedStreak, BLOCKED_MS, READY_STEP } = require('./app-heartbeat.js');
const lowDisk = require('./low-disk-card.js');

const {
  neededGiB, appTestNeedGiB, workerNeedGiB, readyThresholdGiB, keeperFloorGiB,
  APP_BUILD_GIB, APP_FLOOR_GIB, WORKER_FLOOR_GIB, WORKER_LEASE_GIB, HELD_FLOOR_GIB,
} = budget;

test('needed = size + floor + sum of live leases, a live floor counting at most 8', () => {
  assert.equal(neededGiB({ sizeGiB: 18, floorGiB: 5 }), 23);
  assert.equal(neededGiB({ sizeGiB: 18, floorGiB: 5, leases: [{ sizeGiB: 4, floorGiB: 15 }] }), 18 + 4 + 8);
  // a lower floor never wins over a higher one already held
  assert.equal(neededGiB({ sizeGiB: 4, floorGiB: 15, leases: [{ sizeGiB: 18, floorGiB: 5 }] }), 4 + 18 + 15);
  // a running job's floor under the cap still counts in full
  assert.equal(neededGiB({ sizeGiB: 18, floorGiB: 5, leases: [{ sizeGiB: 4, floorGiB: 7 }] }), 18 + 4 + 7);
  // Dec 30: 32-36 GiB free all day beside one web job, and 37 was asked
  assert.equal(appTestNeedGiB(1), 30);
  // a web job still waits for a running app test, and its own start bar is unchanged
  assert.equal(workerNeedGiB({ appTest: true }), 4 + 18 + 15);
  assert.equal(workerNeedGiB({ workers: 1 }), 4 + 4 + 15);
});

test('constants match the admission callers (bsc-runner.js and the app repo)', () => {
  assert.equal(WORKER_FLOOR_GIB, DEFAULT_DISPATCH_DISK_FLOOR_GB);
  assert.equal(WORKER_FLOOR_GIB, 15);
  const runner = fs.readFileSync(path.join(here, 'bsc-runner.js'), 'utf8');
  const lease = /sizeGiB:\s*opts\.worktreeMode === 'slim' \? (\d+) : (\d+),\s*floorGiB:\s*dispatchFloorGB/.exec(runner);
  assert.ok(lease, 'bsc-runner.js acquireStorage call changed shape: update WORKER_LEASE_GIB and this guard together');
  assert.deepEqual({ slim: Number(lease[1]), full: Number(lease[2]) }, { ...WORKER_LEASE_GIB });
  assert.match(runner, /dispatchFloorGB = parseDispatchFloorGB\(process\.env\.BSC_DISPATCH_DISK_FLOOR_GB\)/);
  assert.equal(APP_BUILD_GIB, 18);
  assert.equal(APP_FLOOR_GIB, 5);
});

const appStorage = path.join(process.env.BSC_APP_REPO || path.join(os.homedir(), 'BroadwayScorecard-app'), 'scripts', 'mac-runner-storage.py');
test('app repo BUILD_BUDGET and RESERVE match (when the app repo is checked out)', { skip: !fs.existsSync(appStorage) && 'app repo not checked out here' }, () => {
  const src = fs.readFileSync(appStorage, 'utf8');
  assert.equal(Number(/^BUILD_BUDGET = (\d+) \* GIB$/m.exec(src)?.[1]), APP_BUILD_GIB);
  assert.equal(Number(/^RESERVE = (\d+) \* GIB$/m.exec(src)?.[1]), APP_FLOOR_GIB);
});

const py = spawnSync('python3', ['--version']).status === 0;
test('JS mirror agrees with the real mac-storage-budget.py on live leases', { skip: !py && 'python3 missing' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bsc-budget-'));
  try {
    const state = path.join(home, '.bsc-mac-runner-storage', 'budget-v1');
    fs.mkdirSync(state, { recursive: true });
    const start = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='],
      { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim();
    const dev = Number(execFileSync('python3', ['-c', 'import os,sys;print(os.stat(sys.argv[1]).st_dev)', home], { encoding: 'utf8' }).trim());
    const GIB = 1024 ** 3;
    const leases = [{ sizeGiB: 4, floorGiB: 15 }, { sizeGiB: 3, floorGiB: 15 }, { sizeGiB: 5, floorGiB: 15 }];
    const entries = Object.fromEntries(leases.map((l, i) => [`t${i}`,
      { device: dev, pid: process.pid, start, bytes: l.sizeGiB * GIB, floor: l.floorGiB * GIB }]));
    fs.writeFileSync(path.join(state, 'leases.json'), JSON.stringify(entries));
    // An impossible size forces the refusal, whose message carries the real sum.
    const size = 1e6;
    const r = spawnSync('python3', [path.join(here, 'mac-storage-budget.py'), 'peek', '--path', home,
      '--size-gib', String(size), '--floor-gib', '5'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    const m = /([\d.]+) GiB needed/.exec(r.stderr);
    assert.ok(m, `python refused without a needed figure: ${r.stderr}`);
    assert.equal(Number(m[1]), neededGiB({ sizeGiB: size, floorGiB: 5, leases }));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('"Disk ready for a build" line = max(app-test need, next-worker need)', () => {
  for (const workers of [0, 1, 2, 3]) {
    for (const mode of ['slim', 'full']) {
      const app = APP_BUILD_GIB + workers * WORKER_LEASE_GIB[mode] + Math.max(APP_FLOOR_GIB, workers ? HELD_FLOOR_GIB : 0);
      const worker = WORKER_LEASE_GIB[mode] * (workers + 1) + WORKER_FLOOR_GIB;
      assert.equal(appTestNeedGiB(workers, mode), app);
      assert.equal(workerNeedGiB({ workers, mode }), worker);
      assert.equal(readyThresholdGiB({ workers, mode }), Math.max(app, worker));
    }
  }
  assert.equal(appTestNeedGiB(0), 23); // the old fixed figure is only right with no web worker
  assert.equal(workerNeedGiB({ workers: 1, appTest: true }), 4 + 4 + 18 + 15);
});

test('two web workers: hold at least 45 GiB free (18 app + 3 x 4 leases + 15 floor)', () => {
  // Admission with two full leases is 34. The keeper holds one more full lease
  // above it, because measured free already counts bytes a running job wrote
  // while its lease still reserves them.
  assert.equal(readyThresholdGiB({ workers: 2 }), 34);
  assert.equal(keeperFloorGiB(), 18 + 12 + 15);
  assert.equal(keeperFloorGiB(), 45);
  for (const mode of ['slim', 'full']) assert.ok(keeperFloorGiB() > readyThresholdGiB({ workers: 2, mode }));
});

test('the hourly keeper acts before free space crosses the line', () => {
  const gc = fs.readFileSync(path.join(root, 'scripts', 'gc-merged-worktrees.sh'), 'utf8');
  const floor = Number(/^HEADROOM_FLOOR_GB="\$\{WORKTREE_GC_HEADROOM_FLOOR_GB:-(\d+)\}"$/m.exec(gc)?.[1]);
  assert.equal(floor, keeperFloorGiB(), 'gc-merged-worktrees.sh headroom default must equal keeperFloorGiB()');
  assert.ok(floor > readyThresholdGiB({ workers: 2 }));
  // The standalone tiers CLI defaults to the same floor.
  const out = execFileSync('node', [path.join(here, 'disk-headroom-tiers.js'), '--dry-run', `--free-gb=${floor + 100}`], { encoding: 'utf8' });
  assert.match(out, new RegExp(`RESULT .*below_floor=0`));
  const tiers = fs.readFileSync(path.join(here, 'disk-headroom-tiers.js'), 'utf8');
  assert.match(tiers, /Number\(arg\('floor-gb'\) \|\| require\('\.\/mac-storage-budget\.js'\)\.keeperFloorGiB\(\)\)/);
});

test('low-disk alerts fire at the two-worker bar, not a fixed 30 or 40', () => {
  const bar = readyThresholdGiB({ workers: 2 });
  const gc = fs.readFileSync(path.join(root, 'scripts', 'gc-merged-worktrees.sh'), 'utf8');
  const reports = [...gc.matchAll(/WORKTREE_GC_DISK_REPORT_FLOOR_GB:-(\d+)\}/g)].map((m) => Number(m[1]));
  assert.ok(reports.length >= 2, 'mac/disk report floor default not found');
  for (const r of reports) assert.equal(r, bar, 'gc-merged-worktrees.sh DISK_REPORT_FLOOR default must equal readyThresholdGiB()');
  // the low-disk card gets no fixed --floor-gb unless the env sets one
  assert.match(gc, /low-disk-card\.js" [^\n]*\$\{WORKTREE_GC_LOW_DISK_CARD_GB:\+--floor-gb=/);
  assert.match(fs.readFileSync(path.join(here, 'low-disk-card.js'), 'utf8'), /Number\(get\('floor-gb'\) \|\| readyThresholdGiB\(\)\)/);
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'check-mac-disk-free.js'), 'utf8'), /: require\('\.\/lib\/mac-storage-budget\.js'\)\.readyThresholdGiB\(\);/);
});

test('worker floor follows BSC_DISPATCH_DISK_FLOOR_GB like bsc-runner.js does', () => {
  const old = process.env.BSC_DISPATCH_DISK_FLOOR_GB;
  try {
    process.env.BSC_DISPATCH_DISK_FLOOR_GB = '25';
    assert.equal(budget.workerFloorGiB(), 25);
    assert.equal(appTestNeedGiB(2), 18 + 8 + HELD_FLOOR_GIB);
    assert.equal(keeperFloorGiB(), 18 + 12 + 25); // cleaning follows the whole floor
    assert.equal(workerNeedGiB({ workers: 1 }), 8 + 25);
    process.env.BSC_DISPATCH_DISK_FLOOR_GB = 'junk';
    assert.equal(budget.workerFloorGiB(), DEFAULT_DISPATCH_DISK_FLOOR_GB);
  } finally {
    if (old === undefined) delete process.env.BSC_DISPATCH_DISK_FLOOR_GB; else process.env.BSC_DISPATCH_DISK_FLOOR_GB = old;
  }
});

test('a default-floor low-disk card verifies against the live formula, not a frozen number', () => {
  const verify = (floorGb) => lowDisk.cardArgs({ free: 20, floorGb }).find((a) => a.includes('VERIFY:')).split('\n').find((l) => l.startsWith('VERIFY:'));
  assert.equal(verify(readyThresholdGiB()), 'VERIFY: node scripts/check-mac-disk-free.js');
  assert.equal(verify(30), 'VERIFY: node scripts/check-mac-disk-free.js --min-gb=30');
});

test('alerts when "Disk ready for a build" stays skipped for 60 minutes', () => {
  assert.equal(READY_STEP, 'Disk ready for a build');
  assert.equal(BLOCKED_MS, 60 * 60e3);
  const now = Date.parse('2026-12-19T23:50:00Z');
  const runs = (mins) => mins.map((m) => ({ at: new Date(now - m * 60e3).toISOString(), ready: false }));
  assert.equal(blockedStreak(runs([1, 11, 21, 31, 41, 51, 61]), now).blocked, true);
  assert.equal(blockedStreak(runs([1, 11, 21, 31, 41, 51]), now).blocked, false);
  // a ready run inside the hour breaks the streak
  const broken = runs([1, 11, 21, 31, 41, 51, 61]);
  broken[3].ready = true;
  assert.equal(blockedStreak(broken, now).blocked, false);
  // the card names the live admission figure, is urgent, and dedupes on one key
  const args = lowDisk.blockedCardArgs({ free: 26.6, since: '2026-12-19T22:49:00Z' });
  const notes = args[args.indexOf('--notes') + 1];
  assert.match(notes, new RegExp(`needs about ${appTestNeedGiB(2)} GiB`));
  assert.equal(args[args.indexOf('--priority') + 1], '1');
  assert.equal(args[args.indexOf('--condition-key') + 1], 'mac-app-tests-disk-blocked');
  assert.equal(lowDisk.appTestNeedGb(), appTestNeedGiB(2));
});
