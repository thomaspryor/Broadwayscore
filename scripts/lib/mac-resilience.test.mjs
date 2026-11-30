// BRO-8530: decision tests for the Mac resilience guard. Fixtures are the real
// process shapes from the 2026-11-29 20:2x storm on the Mac Studio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('detectDowntime: 27h FileVault gap is down; 2-min tick is not; first run is not', () => {
  const now = Date.parse('2026-11-30T01:20:00Z');
  assert.equal(lib.detectDowntime({ prevAliveMs: Date.parse('2026-11-28T22:25:00Z'), nowMs: now }).down, true);
  assert.equal(lib.detectDowntime({ prevAliveMs: now - 120000, nowMs: now }).down, false);
  assert.equal(lib.detectDowntime({ prevAliveMs: undefined, nowMs: now }).down, false);
});

test('catchUpPlan: only loaded labels; Sunday-only job only on Sunday ET', () => {
  const loaded = ['com.broadwayscore.gap-recovery-nightly', 'com.broadwayscore.newsletter-sunday-review', 'com.other'];
  // Sun 2026-11-29 20:20 ET
  const sun = Date.parse('2026-11-30T01:20:00Z');
  assert.deepEqual(lib.catchUpPlan({ loadedLabels: loaded, nowMs: sun }),
    ['com.broadwayscore.gap-recovery-nightly', 'com.broadwayscore.newsletter-sunday-review']);
  const mon = sun + 24 * 3600 * 1000;
  assert.deepEqual(lib.catchUpPlan({ loadedLabels: loaded, nowMs: mon }), ['com.broadwayscore.gap-recovery-nightly']);
  assert.ok(!lib.CATCH_UP_JOBS.some((j) => j.label === 'com.broadwayscore.morning-digest'));
});

test('gcDue: only 03-05h, at most once per ~day', () => {
  const now = Date.now();
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 2 }), false);
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 3 }), true);
  assert.equal(lib.gcDue({ lastGcMs: now - 3600e3, nowMs: now, localHour: 4 }), false);
  assert.equal(lib.gcDue({ lastGcMs: now - 23 * 3600e3, nowMs: now, localHour: 5 }), true);
  assert.equal(lib.gcDue({ lastGcMs: 0, nowMs: now, localHour: 6 }), false);
});
