// RULE21: early daemon warnings must not depend on low disk, swap, or digest throttle.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { macDiskLine, statusDescription } = require('./mac-disk-digest.js');
const { swapDiskNote } = require('./swap-pressure.js');
const monitor = require('./fseventsd-monitor.js');
const { main, cardArgs, blockedCardArgs } = require('./low-disk-card.js');
const proc = (gib, pid = 562) => ({ pid, uid: 0, gib, name: 'fseventsd' });
const sample = (gib, pid) => ({ fseventsd: proc(gib, pid), runningJobs: 2, jobIds: ['BRO-1', 'BRO-2'], activity: { builds: 1, simulators: 1, codex: 1, claude: 1, git: 0 } });
const unsafe = /restart frees it|owner has to restart|at a restart of the Mac/;

test('both low-disk callers and the 140-character digest carry the safe remedy', () => {
  const swapNote = swapDiskNote({ swap: { totalMB: 31.6 * 1024 }, top: proc(59) });
  for (const args of [cardArgs({ free: 14, floorGb: 41, swapNote }), blockedCardArgs({ free: 14, since: '2026-12-28', swapNote })]) {
    const notes = args[args.indexOf('--notes') + 1];
    assert.match(notes, /^sudo killall fseventsd$/m);
    assert.match(notes, /password/);
    assert.match(notes, /FileVault.*password screen/);
    assert.doesNotMatch(notes, unsafe);
  }
  for (const freeGb of [14, 47]) {
    const line = statusDescription(macDiskLine({ freeGb, floorGb: 41, worktrees: { total: 9, job: 3 }, sizes: [], hog: { swapGb: 32, memGb: 59, command: 'fseventsd', system: true } }));
    assert.ok(line.length <= 140);
    assert.match(line, /sudo killall fseventsd/);
    assert.match(line, /FileVault locks remote access\./);
    assert.doesNotMatch(line, unsafe);
  }
  const other = swapDiskNote({ swap: { totalMB: 21000 }, top: { ...proc(38), name: 'WindowServer', uid: 88 } });
  assert.match(other, /never stop it automatically/);
  assert.doesNotMatch(other, /sudo killall|owner has to restart/);
});

test('collector finds a small fseventsd outside the top five and counts real job leases', () => {
  const top = 'PID UID MEM COMMAND\n10 501 20G node\n11 501 4G Xcode\n12 501 3G Simulator\n13 501 2G Codex\n14 501 1G Claude\n562 0 4.6M fseventsd\n';
  const measured = monitor.sampleMacMemory({ platform: 'darwin', exec: (bin, args) => {
    assert.equal(bin, '/usr/bin/top');
    assert.ok(!args.includes('-n'), 'top-five filtering loses the healthy baseline');
    return top;
  }, jobs: () => [{ taskId: 'BRO-1' }, { taskId: 'BRO-2' }] });
  assert.equal(measured.fseventsd.gib, 4.6 / 1024);
  assert.equal(measured.runningJobs, 2);
  assert.deepEqual(measured.activity, { builds: 1, simulators: 1, codex: 1, claude: 1, git: 0 });
  const unavailable = monitor.sampleMacMemory({ platform: 'darwin', exec: () => { throw Error('top failed'); }, jobs: () => { throw Error('unreadable'); } });
  assert.equal(unavailable.fseventsd, null);
  assert.equal(unavailable.runningJobs, null);
  assert.equal(unavailable.activity.builds, null);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fseventsd-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const state = path.join(dir, 'state.json');
  const notices = [], logs = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  t.mock.method(console, 'error', (line) => logs.push(line));
  const run = (measurement, { dry = false, fail = false, free = 47, swap = null } = {}) => main([
    `--repo=${dir}`, `--state=${state}`, ...(dry ? ['--dry-run'] : []),
  ], {
    free: () => free, memory: () => measurement,
    // Keeps this suite independent of GitHub, the real Mac and all live data.
    heartbeats: () => { throw Error('offline fixture'); },
    swap: () => swap, top: () => measurement?.fseventsd,
    file: (_, args) => { if (fail) throw Error('filing failed'); notices.push(args); return 'BRO-123'; },
  });
  return { state, notices, logs, run };
}

test('hourly caller logs every sample and warns once per episode before disk is low', (t) => {
  const f = fixture(t);
  for (const gib of [4.6 / 1024, 10, 10.01, 16.57, 59, 9, 11]) assert.equal(f.run(sample(gib)), 0);
  assert.equal(f.notices.length, 1, 'hysteresis prevents repeated notices around 10 GiB');
  const args = f.notices[0], notes = args[args.indexOf('--notes') + 1];
  assert.ok(args.includes('--park'));
  assert.ok(!args.includes('--dispatch'));
  assert.match(notes, /^DECISION NEEDED:/);
  assert.match(notes, /^sudo killall fseventsd$/m);
  assert.match(notes, /Mac password/);
  assert.match(notes, /FileVault.*password screen/);
  const measurements = f.logs.filter((l) => l.startsWith('MAC-MEMORY ')).map((l) => JSON.parse(l.slice(11)));
  assert.equal(measurements.length, 7);
  assert.ok(measurements.every((m) => m.freeGiB === 47 && m.runningJobs === 2 && m.at && m.activity.builds === 1));
  f.run({ ...sample(59), fseventsd: null });
  f.run(sample(59));
  assert.equal(f.notices.length, 1, 'failed readings do not rearm');
  f.run(sample(4.6 / 1024));
  f.run(sample(16.57));
  assert.equal(f.notices.length, 2, 'measured recovery rearms');
  f.run(sample(16.57, 563));
  assert.equal(f.notices.length, 3, 'a new daemon can start a new episode between samples');
});

test('failed filing retries; dry-run never files or changes episode state', (t) => {
  const f = fixture(t);
  f.run(sample(16.57), { dry: true });
  assert.equal(fs.existsSync(f.state), false);
  assert.equal(f.notices.length, 0);
  f.run(sample(16.57), { fail: true });
  assert.equal(JSON.parse(fs.readFileSync(f.state)).fseventsd.notifiedAt, undefined);
  f.run(sample(16.57));
  assert.equal(f.notices.length, 1);
  const saved = fs.readFileSync(f.state, 'utf8');
  f.run(sample(0.004), { dry: true });
  assert.equal(fs.readFileSync(f.state, 'utf8'), saved);
  f.run(sample(16.57));
  assert.equal(f.notices.length, 1);
});

test('recorded incident replay: two high readings warn, recovered baseline does not', (t) => {
  // Sizes reported on BRO-10180 and BRO-9646, Dec 25-29. No live data dependency.
  const rows = [16.57, 59, 4.6 / 1024];
  const f = fixture(t);
  // Dec 25 free disk was not reported, so keep it unknown, not invented.
  f.run(sample(rows[0]), { free: NaN });
  f.run(sample(rows[1]), { free: 14, swap: { totalMB: 31.6 * 1024 } });
  f.run(sample(rows[2]), { free: 40 });
  const measured = f.logs.filter((l) => l.startsWith('MAC-MEMORY ')).map((l) => JSON.parse(l.slice(11)));
  const early = f.notices.filter((a) => a[a.indexOf('--condition-key') + 1] === 'mac-fseventsd-memory');
  t.diagnostic(`Historical replay: 3 records; memory logs=${measured.length}; early notices=${early.length}; sizes GiB=${rows.join(',')}`);
  assert.equal(measured.length, 3);
  assert.equal(early.length, 1, '16.57 warns; 59 is the same episode; 4.6 MB rearms');
  assert.equal(JSON.parse(fs.readFileSync(f.state)).fseventsd, undefined);
  assert.deepEqual(rows.map((gib) => monitor.episodeDecision(null, proc(gib)).notify), [true, true, false]);
  const previous = { pid: 562, notifiedAt: '2026-12-28T00:00:00Z' };
  for (const invalid of [null, proc(NaN), proc(-1), { ...proc(59), uid: 501 }]) {
    assert.deepEqual(monitor.episodeDecision(previous, invalid), { state: previous, notify: false });
  }
});
