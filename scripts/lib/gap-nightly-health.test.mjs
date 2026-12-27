// LIVE-DATA-LANE: replays the real bot-written data/audit/gap-recovery-nightly.jsonl and
// gap-recovery-attempts.jsonl (BRO-8737 acceptance: busy streak 11-26..11-28, backlog not
// shrinking 12-01/12-02, two uploads stuck on 12-03).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const H = require('./gap-nightly-health.js');
const N = require('./gap-recovery-nightly.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NIGHTLY = path.join(ROOT, 'data', 'audit', 'gap-recovery-nightly.jsonl');
const ATTEMPTS = path.join(ROOT, 'data', 'audit', 'gap-recovery-attempts.jsonl');
const PLIST = path.join(ROOT, 'scripts', 'launchd', 'com.broadwayscore.gap-recovery-nightly.plist');
const at = (s) => Date.parse(s);
const rows = fs.existsSync(NIGHTLY) ? N.readNightlyRows(NIGHTLY) : [];
// Replay: evaluate a rule as it would have run when the row with ts prefix `ts` was written.
const replay = (ts, fn) => {
  const i = rows.findIndex((r) => r.ts.startsWith(ts));
  assert.ok(i >= 0, `ledger row ${ts} present`);
  return fn(rows.slice(0, i + 1), Date.parse(rows[i].ts));
};

// ---- trigger ---------------------------------------------------------------
test('trigger: launchd at the calendar time is scheduled; kickstart in the evening or a hand run is manual', () => {
  const env = { XPC_SERVICE_NAME: H.LAUNCHD_LABEL, GAP_NIGHTLY_TRIGGER: 'scheduled' };
  const tz = 'America/New_York';
  assert.equal(H.decideTrigger({ env, startMs: at('2026-12-03T06:30:00Z'), tz }), 'scheduled');
  // 2026-12-03 20:39Z: launchctl kickstart (same launchd env) at 15:39 local -> manual
  assert.equal(H.decideTrigger({ env, startMs: at('2026-12-03T20:39:00Z'), tz }), 'manual');
  assert.equal(H.decideTrigger({ env: {}, startMs: at('2026-12-03T06:30:00Z'), tz }), 'manual');
  // a plist loaded before GAP_NIGHTLY_TRIGGER existed still counts via launchd's own XPC_SERVICE_NAME
  assert.equal(H.decideTrigger({ env: { XPC_SERVICE_NAME: H.LAUNCHD_LABEL }, startMs: at('2026-12-03T06:31:00Z'), tz }), 'scheduled');
});

test('trigger: legacy ledger rows are inferred from their start time (real ledger)', () => {
  if (!rows.length) return;
  const manual = rows.filter((r) => H.rowTrigger(r) === 'manual').map((r) => r.runId);
  const known = ['nightly-2026-11-09T0453-29229', 'nightly-2026-11-25T0322-4381', 'nightly-2026-11-30T0131-78163'];
  assert.deepEqual(manual.filter((id) => id < 'nightly-2026-12-03T07'), known);
  // the 2026-12-03 20:39Z kickstart, once published, is manual too
  const kick = rows.find((r) => /^nightly-2026-12-03T2039-/.test(r.runId));
  if (kick) assert.equal(H.rowTrigger(kick), 'manual');
  assert.equal(H.rowTrigger({ trigger: 'manual', runId: 'nightly-2026-12-03T0630-1' }), 'manual');
});

test('buildNightlyRow records trigger; a manual early run cannot make the next scheduled night look stalled', () => {
  const r = N.buildNightlyRow({ runId: 'nightly-2026-12-03T2039-1', status: 'ran', summary: { landed: 40 }, counts: null, prevRows: [], ceiling: 200, nowMs: at('2026-12-03T22:00:00Z'), trigger: 'manual' });
  assert.equal(r.trigger, 'manual');
  const { stallAlert } = require('./gap-nightly-stall.js');
  const hist = [
    { ts: '2026-12-03T06:57:00Z', runId: 'nightly-2026-12-03T0630-1', status: 'ran', recovered: 0, trigger: 'scheduled' },
    { ts: '2026-12-03T22:00:00Z', runId: 'nightly-2026-12-03T2039-1', status: 'ran', recovered: 40, trigger: 'manual' },
    { ts: '2026-12-04T06:45:00Z', runId: 'nightly-2026-12-04T0630-1', status: 'ran', recovered: 0, trigger: 'scheduled' },
  ];
  assert.equal(stallAlert(hist, at('2026-12-04T07:00:00Z')), null, 'manual recoveries credit the next scheduled night');
  // without the manual run the same two empty scheduled nights are a stall
  assert.ok(stallAlert([hist[0], hist[2]], at('2026-12-04T07:00:00Z')));
  // a manual busy row is not a night: one scheduled busy night + one manual busy is not 2 nights
  assert.equal(stallAlert([
    { ts: '2026-12-03T06:57:00Z', status: 'ran', recovered: 5, trigger: 'scheduled' },
    { ts: '2026-12-03T20:39:00Z', status: 'busy', trigger: 'manual' },
    { ts: '2026-12-04T06:30:00Z', status: 'busy', trigger: 'scheduled' },
  ], at('2026-12-04T07:00:00Z')), null);
});

// ---- rule 1: weekly progress ---------------------------------------------------
test('progress: real ledger fires on 12-01 and 12-02, names the biggest bucket; not on 11-23 or 12-03', () => {
  if (!rows.length) return;
  for (const d of ['2026-12-01', '2026-12-02']) {
    const a = replay(d, (h, now) => H.progressAlert(h, now));
    assert.ok(a, d);
    assert.equal(a.key, 'backlog_not_shrinking');
    assert.equal(a.bucket, 'openWaiting', d);
    assert.match(a.text, /from 5,059 to 5,0\d\d/);
  }
  assert.equal(replay('2026-11-23', (h, now) => H.progressAlert(h, now)), null, '11-16 -> 11-23 fell 10.7%');
  // 12-03: 5,059 -> 4,878 is a 3.6% fall, above the card's 3% bar, so the rule correctly stays quiet.
  assert.equal(replay('2026-12-03', (h, now) => H.progressAlert(h, now)), null);
  // busy nights carry no fresh count: the busy-streak alert covers them, not a stale progress verdict
  assert.equal(replay('2026-11-28', (h, now) => H.progressAlert(h, now)), null);
});

test('progress: needs 5 scheduled nights in the window; manual rows do not count', () => {
  const mk = (d, open, trigger = 'scheduled') => ({ ts: `2026-12-0${d}T06:45:00Z`, status: 'ran', openTotal: open, recovered: 10, trigger });
  const four = [mk(1, 1000), mk(2, 999), mk(3, 999), mk(4, 998)];
  assert.equal(H.progressAlert(four, at('2026-12-04T07:00:00Z')), null);
  const five = [...four, mk(5, 997)];
  assert.ok(H.progressAlert(five, at('2026-12-05T07:00:00Z')));
  const manual = [...four, mk(5, 997, 'manual')];
  assert.equal(H.progressAlert(manual, at('2026-12-05T07:00:00Z')), null);
  const shrinking = [mk(1, 1000), mk(2, 990), mk(3, 980), mk(4, 975), mk(5, 960)];
  assert.equal(H.progressAlert(shrinking, at('2026-12-05T07:00:00Z')), null);
  // openLive wins once the exhaustion card adds it
  const live = five.map((r, i) => ({ ...r, openLive: 1000 - i * 20 }));
  assert.equal(H.progressAlert(live, at('2026-12-05T07:00:00Z')), null);
  // a window where only the newest rows carry openLive compares openTotal (no false "shrinking")
  const mixed = five.map((r, i) => (i >= 3 ? { ...r, openLive: 400 } : r));
  assert.ok(H.progressAlert(mixed, at('2026-12-05T07:00:00Z')));
});

// ---- rule 4: busy streak -------------------------------------------------------
test('busy streak: real ledger fires on 11-26, 11-27, 11-28 (11-25 was the first busy night)', () => {
  if (!rows.length) return;
  assert.equal(replay('2026-11-25T06', (h) => H.busyStreakAlert(h)), null);
  for (const d of ['2026-11-26', '2026-11-27', '2026-11-28']) {
    const a = replay(d, (h) => H.busyStreakAlert(h));
    assert.ok(a, d);
    assert.equal(a.key, 'nightly_busy_streak');
  }
  assert.equal(replay('2026-11-30T06', (h) => H.busyStreakAlert(h)), null, 'ran again on 11-30');
});

test('busy streak names the lock holder pid and command; buildNightlyRow carries it', () => {
  const prev = [{ ts: '2026-11-25T06:30:10Z', runId: 'nightly-2026-11-25T0630-1', status: 'busy' }];
  const holder = { pid: 4242, label: 'recover-batch', since: '2026-11-24T22:00:00Z', command: 'node scripts/gap-recovery-batch.js --all' };
  const r = N.buildNightlyRow({ runId: 'nightly-2026-11-26T0630-2', status: 'busy', counts: null, prevRows: prev, ceiling: 200, nowMs: at('2026-11-26T06:30:09Z'), trigger: 'scheduled', busyHolder: holder });
  const a = r.alerts.find((x) => x.key === 'nightly_busy_streak');
  assert.ok(a);
  assert.match(a.text, /process 4242 \(node scripts\/gap-recovery-batch\.js --all\)/);
  assert.ok(!r.alerts.some((x) => x.key === 'nightly_stalled'), 'no duplicate generic stall line');
  assert.match(N.renderDigestLine([...prev, r], at('2026-11-26T12:00:00Z')), /process 4242/);
});

// ---- rule 3: stuck uploads ------------------------------------------------------
test('stuck uploads: real attempts ledger at 12-03 06:57Z lists the review files (row said 2)', () => {
  if (!fs.existsSync(ATTEMPTS)) return;
  // readRows, not the file alone: these rows are old enough to live in its archive shards.
  const ledger = require('./gap-recovery-ledger.js').readRows(ATTEMPTS).filter((j) => Date.parse(j.ts) <= at('2026-12-03T06:57:26Z'));
  const keys = N.pendingStuckKeys(ledger, at('2026-12-03T06:57:26Z'));
  assert.equal(keys.length, N.pendingStuckCount(ledger, at('2026-12-03T06:57:26Z')));
  assert.ok(keys.length >= 1, 'pending pushes older than 24h existed on 12-03');
  assert.ok(keys.every((k) => /\.json$/.test(k)));
  const a = H.pendingStuckFilesAlert(keys);
  assert.equal(a.key, 'pending_push_stuck_files');
  assert.ok(a.text.includes(keys[0]));
});

test('stuck uploads: buildNightlyRow names the files after the retry; busy nights do not (nothing was retried)', () => {
  const old = '2026-12-01T06:00:00Z';
  const ledgerRows = [
    { ts: old, reviewKey: 'a-show/nytimes--x.json', strategy: 'REFETCH_FREE', outcome: 'pending_push' },
    { ts: old, reviewKey: 'b-show/wsj--y.json', strategy: 'ARCHIVE', outcome: 'pending_push' },
    { ts: old, reviewKey: 'c-show/x.json', strategy: 'ARCHIVE', outcome: 'pending_push' },
    { ts: '2026-12-02T06:00:00Z', reviewKey: 'c-show/x.json', strategy: 'ARCHIVE', outcome: 'recovered' },
  ];
  const now = at('2026-12-03T07:00:00Z');
  const r = N.buildNightlyRow({ runId: 'nightly-2026-12-03T0630-1', status: 'ran', summary: { landed: 1 }, counts: null, ledgerRows, prevRows: [], ceiling: 200, nowMs: now, trigger: 'scheduled' });
  assert.deepEqual(r.pendingStuckFiles, ['a-show/nytimes--x.json', 'b-show/wsj--y.json']);
  assert.match(r.alerts.find((x) => x.key === 'pending_push_stuck_files').text, /a-show\/nytimes--x\.json, b-show\/wsj--y\.json/);
  const busy = N.buildNightlyRow({ runId: 'nightly-2026-12-03T0630-1', status: 'busy', counts: null, ledgerRows, prevRows: [], ceiling: 200, nowMs: now });
  assert.ok(!busy.alerts.some((x) => x.key === 'pending_push_stuck_files'));
});

// ---- rule 5: plist drift ----------------------------------------------------------
test('plist drift: a launchd run whose env differs from the repo plist alerts; a hand run is not judged', () => {
  const text = fs.readFileSync(PLIST, 'utf8');
  const want = H.plistEnv(text);
  const good = { ...want, XPC_SERVICE_NAME: H.LAUNCHD_LABEL };
  assert.deepEqual(H.plistDrift(text, good), []);
  // the pre-12-03 loaded copy: ceiling 60, no trigger key
  const stale = { ...good, GAP_RECOVERY_NIGHTLY_CEILING: '60' };
  delete stale.GAP_NIGHTLY_TRIGGER;
  const d = H.plistDrift(text, stale);
  assert.deepEqual(d.map((x) => x.key).sort(), ['GAP_NIGHTLY_TRIGGER', 'GAP_RECOVERY_NIGHTLY_CEILING']);
  const a = H.plistDriftAlert(d);
  assert.equal(a.key, 'plist_drift');
  assert.match(a.text, /GAP_RECOVERY_NIGHTLY_CEILING is 60 \(repo: 200\)/);
  assert.deepEqual(H.plistDrift(text, { GAP_RECOVERY_NIGHTLY_CEILING: '60' }), [], 'no XPC_SERVICE_NAME: hand run');
  const r = N.buildNightlyRow({ runId: 'nightly-2026-12-04T0630-1', status: 'ran', summary: {}, counts: null, prevRows: [], ceiling: 200, nowMs: at('2026-12-04T07:00:00Z'), plistDrift: d });
  assert.ok(r.alerts.some((x) => x.key === 'plist_drift'));
  assert.equal(r.plistDrift.length, 2);
});

test('every EnvironmentVariables key in the repo plist is read by the code', () => {
  const keys = Object.keys(H.plistEnv(fs.readFileSync(PLIST, 'utf8'))).filter((k) => k !== 'PATH');
  assert.ok(keys.includes('GAP_NIGHTLY_TRIGGER') && keys.includes('GAP_RECOVERY_NIGHTLY_CEILING'));
  const files = [];
  for (const dir of ['scripts', 'scripts/lib']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir))) if (/\.js$/.test(f) && !/\.test\./.test(f)) files.push(path.join(ROOT, dir, f));
  }
  const src = files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  for (const k of keys) {
    assert.ok(new RegExp(`env(?:\\.|\\[['"])${k}\\b`).test(src), `plist key ${k} is set but no script reads env.${k}`);
  }
  assert.deepEqual(H.plistSchedule(fs.readFileSync(PLIST, 'utf8')), { hour: 1, minute: 30 });
});

// ---- rule 6: browser login --------------------------------------------------------
test('browser login: alerts on the first scheduled night the browser route is down, once per streak', () => {
  const night = (d, extra) => ({ ts: `2026-12-0${d}T06:50:00Z`, runId: `nightly-2026-12-0${d}T0630-1`, status: 'ran', trigger: 'scheduled', ...extra });
  const down = { byStrategy: { BROWSER_SESSION: { attempted: 12, accepted: 0, outcomes: { 'browser_unavailable:browser_unavailable': 12 } } } };
  const up = { byStrategy: { BROWSER_SESSION: { attempted: 22, accepted: 22, outcomes: { 'pending_push:accepted': 22 } } } };
  const h1 = [night(1, up), night(2, down)];
  const a = H.browserLoginAlert(h1);
  assert.equal(a.key, 'browser_login_needed');
  assert.match(a.text, /logged-in session for the browser route: 12 subscriber reviews/);
  assert.equal(H.browserLoginAlert([...h1, night(3, down)]), null, 'second night of the streak is quiet');
  assert.ok(H.browserLoginAlert([...h1, night(3, up), night(4, { browserGate: 'no_console_session' })]), 'a new streak alerts again (gate shut with 0 attempts counts)');
  // a manual run or a cookie-renew lock blip does not alert
  assert.equal(H.browserLoginAlert([night(1, up), { ...night(2, down), trigger: 'manual' }]), null);
  assert.equal(H.browserLoginAlert([night(1, up), night(2, { byStrategy: { BROWSER_SESSION: { outcomes: { 'browser_unavailable:cookie_renew_lock_held': 3 } } } })]), null);
  // buildNightlyRow wires summary.browserGate onto the row and raises the alert
  const r = N.buildNightlyRow({ runId: 'nightly-2026-12-03T0630-1', status: 'ran', summary: { browserGate: 'ioreg_failed: spawnSync ioreg ENOENT' }, counts: null, prevRows: [night(1, up)], ceiling: 200, nowMs: at('2026-12-03T07:00:00Z'), trigger: 'scheduled' });
  assert.equal(r.browserGate, 'ioreg_failed: spawnSync ioreg ENOENT');
  assert.ok(r.alerts.some((x) => x.key === 'browser_login_needed'));
});

test('gui-session finds ioreg even when PATH lacks /usr/sbin (the 11-25 batch: 303 browser_unavailable rows)', () => {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/sbin/ioreg')) return;
  const saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  try {
    delete require.cache[require.resolve('./gui-session.js')];
    const g = require('./gui-session.js').guiSessionAvailable();
    assert.ok(!/ioreg_failed/.test(g.reason), g.reason);
  } finally { process.env.PATH = saved; }
});

// ---- rule 7: auth failures per outlet ------------------------------------------------
test('auth: an outlet failing login 2 nights running raises an ACTION alert naming it, and it reaches the digest line', () => {
  const s1 = { authFailedOutlets: ['times-uk'], authOkOutlets: ['nytimes'] };
  const r1 = N.buildNightlyRow({ runId: 'nightly-2026-12-03T0630-1', status: 'ran', summary: s1, counts: null, prevRows: [], ceiling: 200, nowMs: at('2026-12-03T07:00:00Z'), trigger: 'scheduled' });
  assert.ok(!r1.alerts.some((x) => x.key === 'browser_session_lost'), 'one night is not a streak');
  // a busy night in between carries the streak
  const busy = N.buildNightlyRow({ runId: 'nightly-2026-12-04T0630-1', status: 'busy', counts: null, prevRows: [r1], ceiling: 200, nowMs: at('2026-12-04T06:31:00Z'), trigger: 'scheduled' });
  const r2 = N.buildNightlyRow({ runId: 'nightly-2026-12-05T0630-1', status: 'ran', summary: s1, counts: null, prevRows: [r1, busy], ceiling: 200, nowMs: at('2026-12-05T07:00:00Z'), trigger: 'scheduled' });
  const a = r2.alerts.find((x) => x.key === 'browser_session_lost');
  assert.ok(a);
  assert.match(a.text, /times-uk login has failed 2 nights in a row/);
  assert.match(N.renderDigestLine([r1, busy, r2], at('2026-12-05T12:00:00Z')), /Needs attention: .*times-uk login has failed 2 nights/);
});

test('lockHolderInfo reads the holder command with ps (this process as the holder)', () => {
  const h = H.lockHolderInfo({ pid: process.pid, label: 'test', acquiredAt: '2026-12-03T20:38:56Z' });
  assert.equal(h.pid, process.pid);
  assert.equal(h.since, '2026-12-03T20:38:56Z');
  if (process.platform !== 'win32') assert.match(String(h.command), /node/);
  assert.equal(H.lockHolderInfo({ pid: 999999999 }, () => '').command, null);
  assert.equal(H.lockHolderInfo(null), null);
});

test('review fixes: busy/manual rows do not repeat yesterday\'s progress or browser alert; one stuck-upload line', () => {
  const mk = (d, extra = {}) => ({ ts: `2026-12-0${d}T06:45:00Z`, runId: `nightly-2026-12-0${d}T0630-1`, status: 'ran', openTotal: 1000, recovered: 5, trigger: 'scheduled', ...extra });
  const five = [mk(1), mk(2), mk(3), mk(4), mk(5)];
  assert.ok(H.progressAlert(five, at('2026-12-05T07:00:00Z')));
  const busyTonight = [...five, { ts: '2026-12-06T06:30:00Z', status: 'busy', trigger: 'scheduled' }];
  assert.equal(H.progressAlert(busyTonight, at('2026-12-06T06:31:00Z')), null);
  const down = { byStrategy: { BROWSER_SESSION: { outcomes: { 'browser_unavailable:gui': 4 } } } };
  const h = [mk(1), mk(2, down)];
  assert.ok(H.browserLoginAlert(h));
  assert.equal(H.browserLoginAlert([...h, { ts: '2026-12-03T06:30:00Z', status: 'busy', trigger: 'scheduled' }]), null);
  // a manual credit does not make a busy night productive
  const { stallAlert } = require('./gap-nightly-stall.js');
  assert.ok(stallAlert([
    { ts: '2026-12-03T06:30:00Z', status: 'busy', trigger: 'scheduled' },
    { ts: '2026-12-03T20:39:00Z', status: 'ran', recovered: 30, trigger: 'manual' },
    { ts: '2026-12-04T06:30:00Z', status: 'busy', trigger: 'scheduled' },
  ], at('2026-12-04T07:00:00Z')));
  const ledgerRows = [{ ts: '2026-12-01T06:00:00Z', reviewKey: 'a/x.json', strategy: 'ARCHIVE', outcome: 'pending_push' }];
  const r = N.buildNightlyRow({ runId: 'nightly-2026-12-03T0630-1', status: 'ran', summary: {}, counts: null, ledgerRows, prevRows: [], ceiling: 200, nowMs: at('2026-12-03T07:00:00Z'), trigger: 'scheduled' });
  assert.deepEqual(r.alerts.filter((a) => /pending_push/.test(a.key)).map((a) => a.key), ['pending_push_stuck_files']);
  // window is 4h: a 06:00 local kickstart is manual
  assert.equal(H.decideTrigger({ env: { XPC_SERVICE_NAME: H.LAUNCHD_LABEL }, startMs: at('2026-12-03T11:00:00Z'), tz: 'America/New_York' }), 'manual');
});

test('codex review: old busy streak does not mask a later outage; manual credit expires after 36h', () => {
  const { stallAlert } = require('./gap-nightly-stall.js');
  const hist = [
    { ts: '2026-12-01T06:30:00Z', status: 'busy', trigger: 'scheduled' },
    { ts: '2026-12-02T06:30:00Z', status: 'busy', trigger: 'scheduled' },
    { ts: '2026-12-08T20:00:00Z', status: 'ran', recovered: 9, trigger: 'manual' },
  ];
  assert.equal(H.busyStreakAlert(hist), null);
  assert.match(stallAlert(hist, at('2026-12-08T20:00:00Z')).text, /has not recorded a run/);
  const credit = [
    { ts: '2026-12-01T20:00:00Z', status: 'ran', recovered: 9, trigger: 'manual' },
    { ts: '2026-12-07T06:45:00Z', status: 'ran', recovered: 0, trigger: 'scheduled' },
    { ts: '2026-12-08T06:45:00Z', status: 'ran', recovered: 0, trigger: 'scheduled' },
  ];
  assert.ok(stallAlert(credit, at('2026-12-08T07:00:00Z')), 'a week-old manual recovery is no credit');
});

// BRO-8841: 2026-12-06 nightly, 4 thestage reviews failed with launch_failed (chromium not installed),
// and the digest told the owner the Mac needed a login.
test('browser launch failure is not reported as a missing login', () => {
  const night = (d, extra) => ({ ts: `2026-12-0${d}T06:50:00Z`, runId: `nightly-2026-12-0${d}T0630-1`, status: 'ran', trigger: 'scheduled', ...extra });
  const up = { byStrategy: { BROWSER_SESSION: { outcomes: { 'pending_push:accepted': 2 } } } };
  const launch = { byStrategy: { BROWSER_SESSION: { outcomes: { 'browser_unavailable:launch_failed': 4, 'pending_push:accepted': 2 } } } };
  const a = H.browserLoginAlert([night(4, up), night(5, launch)]);
  assert.equal(a.key, 'browser_launch_failed');
  assert.match(a.text, /would not start, so 4 subscriber reviews/);
  assert.doesNotMatch(a.text, /logged-in/);
  const mixed = { byStrategy: { BROWSER_SESSION: { outcomes: { 'browser_unavailable:launch_failed': 1, 'browser_unavailable:gui': 3 } } } };
  assert.equal(H.browserLoginAlert([night(4, up), night(5, mixed)]).key, 'browser_login_needed', 'any login-type failure keeps the login alert');
  assert.equal(H.browserLoginAlert([night(4, up), night(5, { ...launch, browserGate: 'no_console_session' })]).key, 'browser_login_needed', 'a shut gate is a login problem');
});

test('BRO-10090: the published attempt ledger is being archived, no file near the 100 MiB push limit (real files)', () => {
  const A = require('./gap-recovery-archive.js');
  // 75 MB, not the 20 MB archive limit: an older checkout may put archived rows back until the next publish.
  if (fs.existsSync(ATTEMPTS)) assert.ok(fs.statSync(ATTEMPTS).size < 75e6, 'the active ledger is not being archived');
  const dir = A.archiveDirOf(ATTEMPTS);
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) assert.ok(fs.statSync(path.join(dir, f)).size <= A.SHARD_MAX_BYTES, `${f} is over the shard size`);
});
