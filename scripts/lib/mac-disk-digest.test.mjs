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
const { buildDecisionEmail } = require('./owner-decision-email.js');
const { ownerActionFor } = require('./page-worthy-alerts.js');
const { main, cardArgs, blockedCardArgs } = require('./low-disk-card.js');
const proc = (gib, pid = 562) => ({ pid, uid: 0, gib, name: 'fseventsd' });
const sample = (gib, pid) => ({ fseventsd: proc(gib, pid), runningJobs: 2, jobIds: ['BRO-1', 'BRO-2'], activity: { builds: 1, simulators: 1, codex: 1, claude: 1, git: 0 } });
const unsafe = /restart frees it|owner has to restart|at a restart of the Mac/;

test('early warning email shows the recovery command and FileVault warning as an owner task', (t) => {
  // Reported incident measurements from BRO-10180, replayed without live reads.
  const rows = [16.57, 59, 4.6 / 1024];
  const emails = rows.filter((gib) => monitor.episodeDecision(null, proc(gib)).notify).map((gib) => {
    const args = monitor.noticeArgs(sample(gib));
    const description = args[args.indexOf('--notes') + 1];
    return buildDecisionEmail({
      decision: { identifier: 'BRO-123', title: args[1], question: description.split('\n')[0].replace('DECISION NEEDED: ', '') },
      description, secret: 'test-only-secret', now: 0,
    });
  });
  t.diagnostic(`Historical email replay: ${rows.length} records; eligible=${emails.length}; command=${emails.filter((e) => e.html.includes('sudo killall fseventsd')).length}; FileVault=${emails.filter((e) => e.html.includes('FileVault')).length}`);
  assert.equal(emails.length, 2);
  for (const { html, subject } of emails) {
    assert.match(html, /sudo killall fseventsd/);
    assert.match(html, /Mac password/);
    assert.match(html, /Do not restart the Mac.*FileVault.*password screen/);
    assert.match(html, /Open Terminal on the Mac Studio/);
    assert.match(subject, /^Task for you:/);
    assert.match(html, /Done, I did it/);
    assert.doesNotMatch(html, /Choose Option/);
  }
});

test('new daemon episodes use distinct card keys while retries keep the same key', () => {
  const first = monitor.noticeArgs(sample(16.57, 562));
  const retry = monitor.noticeArgs(sample(59, 562));
  const next = monitor.noticeArgs(sample(16.57, 563));
  const key = (args) => args[args.indexOf('--condition-key') + 1];
  assert.equal(key(first), key(retry), 'a failed state write must not create another card');
  assert.notEqual(key(first), key(next), 'a new episode must not reuse an answered card');
  for (const args of [first, retry, next]) {
    const optOut = args.indexOf('--new-anyway');
    assert.ok(optOut >= 0, 'title matching must not fold a new episode into an older open card');
    assert.ok(args[optOut + 1].trim().length >= 10, 'dedupe override needs an explicit reason');
  }
});

test('related Mac monitor alerts never advise a remote restart with FileVault on', () => {
  for (const key of ['on-monitor-launch-failed-', 'on-monitor-auth-starved-sustained-', 'on-monitor-dead-session-']) {
    const action = ownerActionFor(`${key}2026-12-29`);
    assert.match(action, /Do not restart the Mac remotely: FileVault.*password screen/);
    assert.doesNotMatch(action, /Restart the Mac|restart it if needed/);
  }
});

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
  const run = (measurement, { dry = false, fail = false, free = 47, swap = null, growth = () => 'MAC-MEMORY-GROWTH stub' } = {}) => main([
    `--repo=${dir}`, `--state=${state}`, ...(dry ? ['--dry-run'] : []),
  ], {
    free: () => free, memory: () => measurement, growth,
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
  assert.match(notes, /^Owner step 2: .*sudo killall fseventsd$/m);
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
  const early = f.notices.filter((a) => a[a.indexOf('--condition-key') + 1].startsWith('mac-fseventsd-memory'));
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

// BRO-10180: the Dec 23-28 leak left no record of which app had just started.
test('growth start is captured once per daemon, long before the 10 GiB warning, and survives a low disk', (t) => {
  const f = fixture(t);
  const seen = [];
  const growth = (p) => { seen.push([p.pid, p.gib]); return 'MAC-MEMORY-GROWTH x'; };
  const at = (gib, pid = 562) => ({ ...sample(gib), fseventsd: { ...sample(gib).fseventsd, gib, pid, uid: 0 } });
  for (const gib of [0.005, 0.24, 0.3, 0.9, 2]) assert.equal(f.run(at(gib), { growth }), 0);
  assert.deepEqual(seen, [[562, 0.3]]);
  assert.equal(f.notices.length, 0);
  f.run(at(3), { growth, free: 12 }); // low disk rebuilds the state object
  assert.equal(seen.length, 1);
  f.run(at(0.5, 900), { growth }); // a restarted daemon that leaks again is a new event
  assert.deepEqual(seen[1], [900, 0.5]);
  f.run({ ...at(1), fseventsd: null }, { growth }); // unreadable sample
  assert.equal(seen.length, 2);
});

test('growth capture names recently started apps and groups daemon errors without paths', () => {
  const now = Date.parse('2026-12-23T21:00:00Z');
  const ps = ['73114       56:17 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT', '  631 06-03:14:00 /System/WindowServer',
    ' 8698    27:18:02 bad', '  999       00:12 /bin/ls', ' 4702 01-00:00:01 /Users/someone/cmux', ' 5000    05:59:00 /Users/someone/My App'].join('\n');
  const err = '2026-12-23 15:40:00.1 E  fseventsd[562:a1] [com.apple.fsevents:daemon] SLOWDOWN: client 0xab12 (pid 73114) sleeping';
  const calls = [];
  const exec = (bin) => { calls.push(bin); return bin === '/bin/ps' ? ps : [err, err.replace('ab12', 'cd34'), 'Timestamp'].join('\n'); };
  const line = monitor.growthLog({ pid: 562, gib: 0.3 }, now, exec);
  const out = JSON.parse(line.replace(/^MAC-MEMORY-GROWTH /, ''));
  assert.deepEqual(out.started, [
    { pid: 5000, name: 'My App', at: '2026-12-23T15:01:00.000Z' }, { pid: 73114, name: 'ChatGPT', at: '2026-12-23T20:03:43.000Z' }]);
  assert.deepEqual(out.errors, [{ n: 2, text: 'SLOWDOWN: client 0x (pid 73114) sleeping' }]);
  assert.doesNotMatch(line, /Users/);
  const failed = JSON.parse(monitor.growthLog({ pid: 1, gib: 1 }, now, () => { throw Error('x'); }).replace(/^\S+ /, ''));
  assert.equal(failed.started, null);
  assert.equal(failed.errors, null);
});
