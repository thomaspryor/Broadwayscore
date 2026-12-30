// BRO-9627: the low-disk card files once the hourly GC has left the Mac short
// twice in a row, at most daily, and the card is one the Mac lane accepts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { main: cardMain, decide, readAppTestLease, fileWhenUnsaved, cardArgs, blockedCardArgs, appTestNeedGb, REFILE_MS } = require('./low-disk-card.js');
const { blockedStreak, readyFromJobs, recordHeartbeat, readRecordedHeartbeat, recordPath, FRESH_MS } = require('./app-heartbeat.js');
const { main: checkMain, checkAppTests } = require('../check-mac-disk-free.js');
const { swapDiskNote } = require('./swap-pressure.js');
const { wrapIfSandboxed } = require('./readonly-check-sandbox.js');
const { checksEnv } = require('./autonomous-checks.js');
const { hasMacOnlyLine, macLaneVerdict } = require('./mac-only-marker.js');
const { evaluateVerifiability } = require('./verify-gate.js');

const NOW = Date.parse('2026-12-19T21:00:00Z');
const MIN = 60e3;
const iso = (ms) => new Date(ms).toISOString();
const run = (state, free, nowMs = NOW) => decide({ state, free, floorGb: 30, nowMs });

// RULE21, BRO-9890: an admitted simulator suite can hold disk for 70 minutes.
test('a live app-test lease preserves the timer without filing or starting it', () => {
  const appTestLease = { startedAt: iso(NOW) };
  const state = { lowSince: iso(NOW - 60 * MIN), filedAt: iso(NOW - 2 * REFILE_MS), blockedFiledAt: iso(NOW) };
  for (const previous of [null, state]) {
    for (const free of [23.8, 41.3]) {
      const d = decide({ state: previous, free, floorGb: 41, nowMs: NOW + 70 * MIN, appTestLease });
      assert.deepEqual(d, { file: false, low: false, state: previous || {} });
      assert.equal(fileWhenUnsaved({ ...d, nowMs: NOW + 70 * MIN }), false);
    }
  }
  const first = decide({ free: 23.8, floorGb: 41, nowMs: NOW, appTestLease });
  assert.deepEqual(decide({ state: first.state, free: 23.8, floorGb: 41, nowMs: NOW + 70 * MIN, appTestLease }).state, {});
});

test('lease suppression is bounded and never hides the app hard floor', () => {
  const state = { lowSince: iso(NOW - 70 * MIN) };
  const ask = (appTestLease, free = 23.8) => decide({ state, free, floorGb: 41, nowMs: NOW, appTestLease });
  assert.equal(ask(null).file, true, '70 minutes without a lease');
  assert.equal(ask({ startedAt: iso(NOW - 180 * MIN) }).file, true, 'three-hour cap');
  assert.equal(ask({ startedAt: iso(NOW - 181 * MIN) }).file, true, 'stuck lease');
  assert.equal(ask({ startedAt: iso(NOW - 70 * MIN) }, 4.9).file, true, 'under 5 GiB');
  assert.equal(ask({ startedAt: iso(NOW - 70 * MIN) }, 5).file, false, 'at the hard floor');
  for (const startedAt of ['invalid', iso(NOW + MIN)]) assert.equal(ask({ startedAt }).file, true);
});

test('the lease reader requires an app reservation on this disk with a live process identity', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'low-disk-lease-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const leaseFile = path.join(dir, 'leases.json');
  const read = () => readAppTestLease(dir, leaseFile);
  const start = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='],
    { encoding: 'utf8', env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } }).trim();
  const app = { device: fs.statSync(dir).dev, pid: process.pid, start, bytes: 18 * 1024 ** 3, floor: 5 * 1024 ** 3 };
  const write = (entries) => fs.writeFileSync(leaseFile, JSON.stringify(entries));
  assert.equal(read(), null, 'no budget yet');
  write({ app });
  const expected = { startedAt: iso(Date.parse(`${start} UTC`)) };
  assert.deepEqual(read(), expected);
  const old = { lowSince: iso(Date.now() - 70 * MIN) };
  assert.equal(decide({ state: old, free: 23.8, floorGb: 41, nowMs: Date.now(), appTestLease: read() }).file, false);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  for (const overrides of [
    { device: app.device + 1 }, { bytes: 4 * 1024 ** 3, floor: 15 * 1024 ** 3 },
    { floor: 15 * 1024 ** 3 }, { start: 'Fri Dec 19 21:00:00 2025' },
    { start: '' }, { pid: exited.pid }, { pid: -1 }, { pid: String(process.pid) },
  ]) {
    write({ app: { ...app, ...overrides } });
    assert.equal(read(), null, JSON.stringify(overrides));
    assert.equal(decide({ state: old, free: 23.8, floorGb: 41, nowMs: Date.now(), appTestLease: read() }).file, true);
  }
  write({ junk: null, worker: { ...app, bytes: 4 * 1024 ** 3 }, app });
  assert.deepEqual(read(), expected, 'unrelated leases do not mask the app');
  for (const invalid of ['{', 'null', '[]', '42']) {
    fs.writeFileSync(leaseFile, invalid);
    assert.equal(read(), null, invalid);
  }
});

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
  assert.equal(appTestNeedGb(), 34);
  assert.match(val('--notes'), /needs about 34 GiB \(18 build \+ 2 x 4 worker leases \+ 8 reserve\)/);
  const body = `MAC-ONLY: ${val('--mac-only')}\n\n${val('--notes')}`;
  assert.equal(macLaneVerdict({ title: a[1], description: body }).verdict, 'mac-queue');
  assert.equal(evaluateVerifiability(body, []).cmd, 'node scripts/check-mac-disk-free.js --app-tests');
});

// BRO-9661: the Done gate has no GitHub login and refuses gh, so the card's own VERIFY always
// exited 3 there and no card of this alarm could ever close.
function tempRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'app-beat-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const main = path.join(dir, 'main');
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' });
  git('init', '-q', main);
  git('-C', main, 'commit', '-q', '--allow-empty', '-m', 'x');
  git('-C', main, 'worktree', 'add', '-q', '--detach', path.join(dir, 'wt'));
  return { main, wt: path.join(dir, 'wt') };
}

test("the app-test card's own VERIFY gets a verdict under the Done gate's sandbox, from the recorded beat", (t) => {
  const { main, wt } = tempRepo(t);
  // The files the check needs, placed in a worktree the way the gate's fresh checkout has them.
  for (const f of ['check-mac-disk-free.js', 'lib/app-heartbeat.js']) {
    const to = path.join(wt, 'scripts', f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(new URL(`../${f}`, import.meta.url), to);
  }
  const a = blockedCardArgs({ free: 31.2, since: iso(NOW) });
  const { cmd } = evaluateVerifiability(a[a.indexOf('--notes') + 1], []);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-beat-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const gate = () => {
    const w = wrapIfSandboxed(cmd, cmd.split(' '));
    assert.equal(w.sandboxed, true);
    return spawnSync(process.execPath, w.argv.slice(1), { cwd: wt, encoding: 'utf8', env: checksEnv({ home }) });
  };
  assert.equal(gate().status, 3, 'no record: cannot tell, never a pass');
  for (const [ready, status] of [[true, 0], [false, 1]]) {
    assert.equal(recordHeartbeat(main, { at: new Date().toISOString(), ready }), true);
    const r = gate();
    assert.equal(r.status, status, r.stderr);
  }
});

test('a record is only believed while recent and well formed', (t) => {
  const { main, wt } = tempRepo(t);
  assert.equal(readRecordedHeartbeat(wt, NOW), null);
  recordHeartbeat(main, { at: iso(NOW), ready: true });
  assert.deepEqual(readRecordedHeartbeat(wt, NOW + FRESH_MS), { at: iso(NOW), ready: true });
  assert.equal(readRecordedHeartbeat(wt, NOW + FRESH_MS + 1), null);
  assert.equal(readRecordedHeartbeat(wt, NOW - 60 * MIN), null, 'dated in the future');
  recordHeartbeat(main, { at: iso(NOW), ready: null });
  assert.equal(readRecordedHeartbeat(wt, NOW), null, 'an unreadable beat replaces an older pass');
  fs.writeFileSync(recordPath(main), '{"ready":');
  assert.equal(readRecordedHeartbeat(wt, NOW), null);
});

test('a live answer beats the record; a Mac that stopped beating is "cannot tell"', (t) => {
  const { main, wt } = tempRepo(t);
  const ask = (live) => checkAppTests({ repo: wt, nowMs: NOW, live });
  const old = () => recordHeartbeat(main, { at: iso(NOW - 30 * MIN), ready: true });
  const down = () => { throw new Error('gh: not logged in'); };
  old();
  assert.equal(ask(down), 0, 'GitHub out of reach: the record answers');
  assert.equal(ask(() => []), 3, 'GitHub answered with nothing: the record does not overrule it');
  assert.equal(ask(() => beats([5, false])), 1);
  assert.equal(ask(() => beats([5, true])), 0);
  assert.equal(ask(() => beats([90, true])), 3, 'an old beat is not a pass, and the record does not overrule it');
  assert.equal(ask(down), 3, 'the old beat replaced the record');
  assert.equal(ask(() => beats([5, null])), 3);
  assert.equal(ask(() => beats([5, false])), 1);
  assert.equal(ask(down), 1, 'a live run saves what it read');
});

// BRO-9661: four sessions searched worktrees for space that swap files held.
test('a run that files either card puts the measured swap and process above the cleanup steps', (t) => {
  const { main: repo } = tempRepo(t);
  const stateFile = path.join(repo, '.git', 'state.json');
  // One clock read: the streak needs exactly 60 minutes, so a tick between reads made it 1 ms short.
  const now = Date.now();
  const ago = (min) => iso(now - min * MIN);
  const skipped = [5, 35, 65].map((m) => ({ at: ago(m), ready: false }));
  const file = (heartbeats, swapGiB) => {
    fs.writeFileSync(stateFile, JSON.stringify({ lowSince: ago(60) }));
    const filed = [];
    const code = cardMain([`--repo=${repo}`, `--state=${stateFile}`], {
      file: (_, args) => { filed.push(args); return 'BRO-1'; },
      heartbeats: () => heartbeats,
      free: () => 24,
      memory: () => null,
      lease: () => null, // never the real Mac lease file: a live app build made this test fail (BRO-9605 land)
      swap: () => ({ totalMB: swapGiB * 1024 }),
      top: () => ({ pid: 562, uid: 0, gib: 38, name: 'fseventsd' }),
    });
    assert.equal(code, 0);
    assert.equal(filed.length, 1);
    return { key: filed[0][filed[0].indexOf('--condition-key') + 1], notes: filed[0][filed[0].indexOf('--notes') + 1] };
  };
  for (const [heartbeats, key] of [[skipped, 'mac-app-tests-disk-blocked'], [[{ at: ago(5), ready: true }], 'mac-low-disk']]) {
    const card = file(heartbeats, 21);
    assert.equal(card.key, key);
    assert.match(card.notes, /Swap files hold 21\.0 GiB.*fseventsd \(pid 562, uid 0\) at 38\.0 GiB/);
    assert.ok(card.notes.indexOf('Swap files') < card.notes.indexOf('1. '));
    assert.ok(evaluateVerifiability(card.notes, []).cmd.startsWith('node scripts/check-mac-disk-free.js'));
    assert.doesNotMatch(file(heartbeats, 2).notes, /Swap files/);
  }
});

// BRO-9646: 19 GB of swap from a leaking system daemon looked like a worktree problem in the digest too.
test('swap held by a leaking process leads the digest line', () => {
  const { macDiskLine, statusDescription } = require('./mac-disk-digest.js');
  const hog = { swapGb: 19, memGb: 37, command: 'fseventsd', system: true };
  const line = (h) => macDiskLine({ freeGb: 19, floorGb: 41, worktrees: { total: 9, job: 3 }, sizes: [{ label: 'Caches', kb: 8 * 1024 ** 2 }], hog: h });
  assert.match(statusDescription(line(hog)), /fseventsd 37GB; Tom: sudo killall fseventsd \(password\)\. Do not reboot: FileVault/);
  assert.equal(line(null), 'LOW DISK: Mac 19GB free < 41GB floor after GC + cache tiers. Biggest: Caches 8.0GB.');
});
