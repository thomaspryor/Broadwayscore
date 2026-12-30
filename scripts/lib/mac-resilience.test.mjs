// BRO-8530: decision tests for the Mac resilience guard. Fixtures are the real
// process shapes from the 2026-11-29 20:2x storm on the Mac Studio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const lib = require('./mac-resilience.js');

const XGIT = '/Applications/Xcode.app/Contents/Developer/usr/libexec/git-core/git';
const PS = `
 4163     1   05:20 ${XGIT} maintenance run --auto --quiet --detach
 4164  4163   05:19 ${XGIT} repack -d -l --cruft --cruft-expiration=2.weeks.ago --quiet --write-midx
 4260  4164   05:12 ${XGIT} pack-objects --local --quiet --delta-base-offset --honor-pack-keep .git/objects/pack/.tmp-4164-pack --keep-true-parents
 4519     1   05:07 ${XGIT} maintenance run --auto --quiet --detach
 4520  4519   05:07 ${XGIT} repack -d -l --cruft --cruft-expiration=2.weeks.ago --quiet --write-midx
 4531  4520   05:06 ${XGIT} pack-objects --local --quiet --delta-base-offset --honor-pack-keep .git/objects/pack/.tmp-4520-pack --keep-true-parents
22422 17338   00:24 /Applications/Xcode.app/Contents/Developer/usr/bin/git -C /Users/tompryor/Broadwayscore/.claude/worktrees/job-x checkout --force HEAD
23000 22999   00:03 ${XGIT} pack-objects --all-progress-implied --revs --stdout --thin --delta-base-offset
 2691  1000 1-02:03:04 /Users/tompryor/.local/bin/claude
`;

test('parseEtime handles mm:ss, hh:mm:ss, d-hh:mm:ss', () => {
  assert.equal(lib.parseEtime('05:20'), 320);
  assert.equal(lib.parseEtime('01:00:00'), 3600);
  assert.equal(lib.parseEtime('1-02:03:04'), 93784);
  assert.equal(lib.parseEtime('junk'), 0);
});

test('real storm: every auto-maintenance tree is killed, nothing else', () => {
  const plan = lib.planRepackKills(lib.parsePs(PS));
  assert.deepEqual(plan.kill, [4163, 4164, 4260, 4519, 4520, 4531]);
  // checkout and push/fetch pack-objects (--stdout) are never touched
  assert.ok(!plan.kill.includes(22422));
  assert.ok(!plan.kill.includes(23000));
  assert.ok(!plan.kill.includes(2691));
});

test('manual concurrent repacks: oldest survives, rest killed with children', () => {
  const ps = `
  100 1 10:00 /usr/bin/git gc --quiet
  101 100 09:59 ${XGIT} repack -d -l
  200 1 02:00 /usr/bin/git repack -a -d
  201 200 01:59 ${XGIT} pack-objects --local objects/pack/.tmp-200-pack
  300 1 01:00 /usr/bin/git -C /x -c pack.threads=2 gc --quiet
  `;
  const plan = lib.planRepackKills(lib.parsePs(ps));
  assert.deepEqual(plan.kill, [200, 201, 300]);
});

test('protected controlled gc survives even when younger than a stray repack', () => {
  const ps = `
  100 1 10:00 /usr/bin/git repack -a -d
  300 299 01:00 /usr/bin/git -C /x -c gc.auto=0 -c pack.threads=2 gc --quiet
  301 300 00:59 ${XGIT} repack -d -l
  `;
  const plan = lib.planRepackKills(lib.parsePs(ps), { protectPids: [300] });
  assert.deepEqual(plan.kill, [100]);
});

test('-c gc.auto=0 option is not mistaken for an auto gc', () => {
  assert.equal(lib.planRepackKills(lib.parsePs(`300 1 01:00 /usr/bin/git -c gc.auto=0 gc --quiet`)).kill.length, 0);
});

test('quiet machine: no kills', () => {
  const plan = lib.planRepackKills(lib.parsePs(` 5 1 00:10 /usr/bin/git status\n 6 1 00:10 node x.js`));
  assert.deepEqual(plan.kill, []);
  assert.equal(plan.repackCount, 0);
});

test('argv0 anchoring: wrappers, greps and prompts mentioning git gc are not repacks', () => {
  const ps = `
  10 1 05:00 /bin/zsh -c cd /x && /usr/bin/git gc --auto
  11 1 05:00 grep /git repack
  12 1 05:00 /Users/tompryor/.local/bin/claude -p run git maintenance run --auto now
  13 1 05:00 /usr/bin/git --no-pager -c gc.auto=0 maintenance run --auto
  `;
  const plan = lib.planRepackKills(lib.parsePs(ps));
  assert.deepEqual(plan.kill, [13]);
});

test('detectDowntime: real reboot gap is down; sleep gap, 2-min tick and first run are not', () => {
  // Real 2026-11-28 event: last alive 17:25 ET, boot 17:38 ET, login 2026-11-29 20:17 ET.
  const prev = Date.parse('2026-11-28T22:25:00Z');
  const boot = Date.parse('2026-11-28T22:38:54Z');
  const now = Date.parse('2026-11-30T01:20:00Z');
  assert.equal(lib.detectDowntime({ prevAliveMs: prev, nowMs: now, bootMs: boot }).down, true);
  // 8h overnight sleep: boot is long before the stamp
  assert.equal(lib.detectDowntime({ prevAliveMs: prev, nowMs: prev + 8 * 3600e3, bootMs: prev - 86400e3 }).down, false);
  assert.equal(lib.detectDowntime({ prevAliveMs: now - 120000, nowMs: now, bootMs: boot }).down, false);
  assert.equal(lib.detectDowntime({ prevAliveMs: undefined, nowMs: now, bootMs: boot }).down, false);
});

test('latestSlotInWindow: daily, multi-slot and weekly calendar entries', () => {
  const from = new Date(2026, 10, 28, 17, 25).getTime(); // Sat local
  const to = new Date(2026, 10, 29, 20, 20).getTime();   // Sun local
  assert.equal(lib.latestSlotInWindow([{ Hour: 7, Minute: 35 }], from, to), new Date(2026, 10, 29, 7, 35).getTime());
  assert.equal(lib.latestSlotInWindow([{ Hour: 9, Minute: 0 }, { Hour: 21, Minute: 0 }], from, to), new Date(2026, 10, 29, 9, 0).getTime());
  assert.equal(lib.latestSlotInWindow([{ Weekday: 0, Hour: 9, Minute: 0 }], from, to), new Date(2026, 10, 29, 9, 0).getTime());
  assert.equal(lib.latestSlotInWindow([{ Weekday: 5, Hour: 8, Minute: 0 }], from, to), null);
  assert.equal(lib.latestSlotInWindow([], from, to), null);
  // short outage that covered no slot
  assert.equal(lib.latestSlotInWindow([{ Hour: 7, Minute: 35 }], from, from + 3600e3 * 4), null);
});

test('catchUpPlan: only loaded jobs whose slot fell in the gap; weekly review capped at 24h late', () => {
  const schedules = {
    'com.broadwayscore.gap-recovery-nightly': [{ Hour: 1, Minute: 30 }],
    'com.broadwayscore.newsletter-sunday-review': [{ Weekday: 0, Hour: 9, Minute: 0 }],
    'com.broadwayscore.digest-autofix': [{ Hour: 7, Minute: 35 }],
  };
  const loaded = Object.keys(schedules);
  const from = new Date(2026, 10, 28, 17, 25).getTime();
  const sunNight = new Date(2026, 10, 29, 20, 20).getTime();
  assert.deepEqual(lib.catchUpPlan({ loadedLabels: loaded, schedules, downFromMs: from, nowMs: sunNight }),
    ['com.broadwayscore.gap-recovery-nightly', 'com.broadwayscore.digest-autofix', 'com.broadwayscore.newsletter-sunday-review']);
  // Same outage discovered Tuesday: the Sunday review is >24h late, skip it
  const tue = new Date(2026, 11, 1, 10, 0).getTime();
  assert.deepEqual(lib.catchUpPlan({ loadedLabels: loaded, schedules, downFromMs: from, nowMs: tue }),
    ['com.broadwayscore.gap-recovery-nightly', 'com.broadwayscore.digest-autofix']);
  // Unloaded job never resurrected
  assert.deepEqual(lib.catchUpPlan({ loadedLabels: [], schedules, downFromMs: from, nowMs: sunNight }), []);
  for (const retired of ['morning-digest', 'backfill-gather', 'feedback-overnight']) {
    assert.ok(!lib.CATCH_UP_JOBS.some((j) => j.label.endsWith(retired)), retired);
  }
});

test('gcDue: only 03-05h, at most once per ~day', () => {
  const now = Date.now();
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 2 }), false);
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 3 }), true);
  assert.equal(lib.gcDue({ lastGcMs: now - 3600e3, nowMs: now, localHour: 4 }), false);
  assert.equal(lib.gcDue({ lastGcMs: now - 23 * 3600e3, nowMs: now, localHour: 5 }), true);
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 6 }), false);
});

test('planStaleLockRemovals: only empty *.lock files >=24h old', () => {
  const now = Date.now();
  const old = now - 25 * 3600e3;
  const c = [
    { path: '.git/logs/refs/remotes/origin/land/x.lock', size: 0, mtimeMs: old },
    { path: '.git/worktrees/wt/index.lock', size: 0, mtimeMs: old },
    { path: '.git/index.lock', size: 0, mtimeMs: now - 3600e3 }, // young main lock kept
    { path: '.git/logs/a.lock', size: 5, mtimeMs: old },          // non-empty kept
    { path: '.git/logs/HEAD', size: 0, mtimeMs: old },            // not a lock
  ];
  assert.deepEqual(lib.planStaleLockRemovals(c, now).map((x) => x.path),
    ['.git/logs/refs/remotes/origin/land/x.lock', '.git/worktrees/wt/index.lock']);
  assert.deepEqual(lib.planStaleLockRemovals(null, now), []);
});

// BRO-10266: git maps packs without limit on 64-bit, mapped pages count toward
// RSS, and the nightly gc was killed at the 6GB cap while really using ~2.4GB.
test('gcArgs bounds how much pack git maps, so the memory cap reads real use', () => {
  const args = lib.gcArgs('/repo');
  assert.deepEqual(args.slice(0, 2), ['-C', '/repo']);
  assert.deepEqual(args.slice(-2), ['gc', '--quiet']);
  const conf = Object.fromEntries(args.flatMap((a, i) => (a === '-c' ? [args[i + 1].split('=')] : [])));
  const bytes = (v) => parseInt(v, 10) * { m: 1024 ** 2, g: 1024 ** 3 }[v.slice(-1)];
  assert.ok(bytes(conf['core.packedGitLimit']) <= 1024 ** 3);
  assert.ok(bytes(conf['core.packedGitWindowSize']) * 8 <= bytes(conf['core.packedGitLimit']), 'several windows fit');
  assert.equal(conf['gc.auto'], '0');
});

test('gc health: two failed nights in a row report, one does not, a good night clears, the off switch is neutral', () => {
  const t = Date.UTC(2026, 11, 29, 8);
  const one = lib.nextGcHealth(undefined, { ok: false, why: 'memory 6.19 GB > 6.00 GB cap', nowMs: t });
  assert.deepEqual(lib.gcFailing({ '/r': one }, ['/r']), []);
  assert.equal(lib.nextGcHealth(one, { ok: null, nowMs: t }), one);
  assert.equal(lib.nextGcHealth(one, { ok: false, why: 'rerun', nowMs: t + 60e3 }).failures, 1, 'same night');
  const two = lib.nextGcHealth({ ...one, filedAt: 'x' }, { ok: false, why: 'again', nowMs: t + 864e5 });
  assert.deepEqual(two, { failures: 2, since: new Date(t).toISOString(), night: new Date(t + 864e5).toDateString(), why: 'again', filedAt: 'x' });
  assert.deepEqual(lib.gcFailing({ '/r': two, '/ok': undefined, '/dropped': two }, ['/r', '/ok']).map(([r]) => r), ['/r']);
  assert.equal(lib.nextGcHealth(two, { ok: true, nowMs: t }), undefined);
  const args = lib.gcCardArgs([['/r', two]]);
  assert.equal(args[args.indexOf('--condition-key') + 1], 'mac-git-gc-failing');
  assert.match(args.at(-1), /`\/r`: 2 nights in a row[\s\S]*VERIFY: node scripts\/mac-resilience-guard\.js --gc-health/);
});

test('the guard runs gcArgs, records every result and files the card', () => {
  const src = fs.readFileSync(new URL('../mac-resilience-guard.js', import.meta.url), 'utf8');
  assert.match(src, /spawn\('\/usr\/bin\/nice', \['-n', '15', GIT, \.\.\.lib\.gcArgs\(repo\)\]/);
  assert.match(src, /health\[repo\] = lib\.nextGcHealth\(prev, \{ \.\.\.\(await runCappedGc\(repo\)\)/);
  assert.match(src, /lib\.gcCardArgs\(failing\)/);
});
