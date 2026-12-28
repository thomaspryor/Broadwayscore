// BRO-9301: "did the fixes hold" is counted per fix attempt and dated from the
// LAND (a commit the card's comments name as landed), never from the card's
// filing or from re-check notes. Red-then-green: dating from the newest
// RECHECK-AFTER comment (the first draft) left 113 of 129 live root cards
// "too early"; dating from filing counted cases that came before the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('../recurrence-detector.js');
const rc = require('./recurrence-classes.js');

const DAY = 864e5;
const T0 = Date.parse('2026-10-01T12:00:00Z');
const at = (days) => new Date(T0 + days * DAY).toISOString();
const root = (id, key, comments, extra = {}) => ({
  identifier: id, description: `Root cause\nroot-cause-class: v1:${key}\n`, state: { type: 'started' },
  comments: { nodes: comments.map(([days, body]) => ({ createdAt: at(days), body })) }, ...extra,
});

test('a re-check note repeating the same hash is not a new attempt; a hand-off names none', () => {
  const c = root('BRO-1', 'k', [
    [0, 'Session report (paused) Landed abc123def. RECHECK-AFTER: 2026-10-22'],
    [5, '<!-- recheck-handoff --> Handed to a worker. RECHECK-AFTER date passed'],
    [6, 'Re-checked, no new work. Fix abc123def (landed 2026-10-01) is on main. RECHECK-AFTER: 2026-10-28'],
  ]);
  assert.deepEqual(d.fixAttemptTimes(c), [T0]);
});

test('a second landed commit later is a second attempt; commits a day apart are one', () => {
  const c = root('BRO-2', 'k', [[0, 'Landed aaaaaaaa1'], [0.5, 'Landed bbbbbbbb2'], [10, 'Outcome: landed cccccccc3']]);
  assert.deepEqual(d.fixAttemptTimes(c), [T0, T0 + 10 * DAY]);
});

test('no hash: first RECHECK-AFTER stamp, else the close; nothing: no fix yet', () => {
  assert.deepEqual(d.fixAttemptTimes(root('BRO-3', 'k', [[2, 'RECHECK-AFTER: x'], [4, 'RECHECK-AFTER: y']])), [T0 + 2 * DAY]);
  assert.deepEqual(d.fixAttemptTimes(root('BRO-4', 'k', [], { state: { type: 'completed' }, completedAt: at(3) })), [T0 + 3 * DAY]);
  assert.deepEqual(d.fixAttemptTimes(root('BRO-5', 'k', [])), []);
});

test('fixOutcomes: held, came back after the land, case before the land, too early, canceled skipped', () => {
  const now = T0 + 40 * DAY;
  const snap = { lastSeenByKey: { held: at(-5), back: at(25), before: at(0.5), fresh: at(-1), gone: at(30) }, missLastSeenByKey: {} };
  const cards = [
    root('BRO-10', 'held', [[0, 'Landed 1111111aa']]),
    root('BRO-11', 'back', [[0, 'Landed 2222222bb']]),
    root('BRO-12', 'before', [[0, 'Landed 3333333cc']]),
    root('BRO-13', 'fresh', [[35, 'Landed 4444444dd']]),
    root('BRO-14', 'gone', [[0, 'Landed 5555555ee']], { state: { type: 'canceled' } }),
  ];
  const r = d.fixOutcomes(cards, snap, now);
  assert.deepEqual({ judged: r.judged, held: r.held, cameBack: r.cameBack, tooEarly: r.tooEarly }, { judged: 3, held: 2, cameBack: 1, tooEarly: 1 });
  assert.deepEqual(r.cameBackIds, ['BRO-11']);
});

// BRO-9728. Red with the old rule: judged was 3 (held 1), so two young failures sat in a share no young success could enter.
test('fixOutcomes: a young fix that already failed is counted apart, not in the share', () => {
  const now = T0 + 40 * DAY;
  const snap = { lastSeenByKey: { held: at(-5), young: at(37), back: at(25) }, missLastSeenByKey: {} };
  const r = d.fixOutcomes([
    root('BRO-40', 'held', [[0, 'Landed 1111111aa']]),
    root('BRO-41', 'young', [[30, 'Landed 2222222bb']]),
    root('BRO-42', 'back', [[0, 'Landed 3333333cc']]),
  ], snap, now);
  assert.deepEqual([r.judged, r.held, r.cameBack, r.cameBackEarly, r.tooEarly], [2, 1, 1, 1, 0]);
  // Replaced by a second fix or not, it is an early failure until its own wait is over.
  const two = d.fixOutcomes([root('BRO-43', 'k', [[30, 'Landed aaaa1111a'], [36, 'Landed bbbb2222b']])], { lastSeenByKey: { k: at(34) } }, now, { k: [T0 + 34 * DAY] });
  assert.deepEqual([two.judged, two.cameBackEarly, two.superseded, two.tooEarly], [0, 1, 0, 1]);
});

test('history drops readings made with the old counting', () => {
  const h = d.withFixOutcomesHistory([{ week: '2026-12-14', judged: 72, held: 23, cameBack: 49 }], { judged: 51, held: 26, cameBack: 25 }, Date.parse('2026-12-22T09:00:00Z'));
  assert.deepEqual(h.map((p) => p.held), [26]);
  assert.match(rc.fixHeldLine({ fixOutcomes: { judged: 76, held: 26, cameBack: 50, at: '2026-12-21T08:00:00Z' } }, Date.parse('2026-12-21T15:00:00Z')).text, /being recounted/);
});

test('fixOutcomes: a failed first attempt then a quiet second attempt counts one of each', () => {
  const now = T0 + 60 * DAY;
  const snap = { lastSeenByKey: { k: at(5) }, missLastSeenByKey: {} };
  const r = d.fixOutcomes([root('BRO-20', 'k', [[0, 'Landed aaaa1111a'], [7, 'Landed bbbb2222b']])], snap, now, { k: [T0 + 5 * DAY] });
  assert.deepEqual({ held: r.held, cameBack: r.cameBack }, { held: 1, cameBack: 1 });
});

test('caseTimesFrom maps the snapshot instances to their cards\' filing times', () => {
  const byKey = d.caseTimesFrom([{ identifier: 'BRO-7', createdAt: at(1) }], { instances: { 'BRO-7': { classKey: 'k' }, 'BRO-8': { classKey: 'k' } } });
  assert.deepEqual(byKey, { k: [T0 + DAY] });
});

test('weekly history keeps one point per Monday, newest 8', () => {
  let h = [];
  for (let w = 0; w < 10; w++) h = d.withFixOutcomesHistory(h, { judged: w, held: w, cameBack: 0 }, Date.parse('2026-12-14T09:00:00Z') + w * 7 * DAY);
  assert.equal(h.length, 8);
  h = d.withFixOutcomesHistory(h, { judged: 99, held: 1, cameBack: 98 }, Date.parse('2027-02-16T09:00:00Z'));
  assert.equal(h.length, 8);
  assert.equal(h[h.length - 1].judged, 99);
});

test('fixHeldLine: denominator, last week by date, small-sample note, tone, stale', () => {
  const at = '2026-12-14T15:00:00Z';
  const now = Date.parse('2026-12-15T08:00:00Z');
  const snap = { fixOutcomes: { method: 2, judged: 55, held: 16, cameBack: 39, cameBackEarly: 7, tooEarly: 124, at }, fixOutcomesHistory: [{ week: '2026-12-07', judged: 50, held: 15 }, { week: '2026-12-14', judged: 55, held: 16 }] };
  const l = rc.fixHeldLine(snap, now);
  assert.match(l.text, /^Fixes that held: 16 of 55 fixes old enough to judge \(at least 3 to 4 weeks since they landed\)\. 39 came back\. 7 newer fixes have already come back too\. Last week: 15 of 50\./);
  assert.match(l.text, /124 more are quiet so far but too new to judge/);
  assert.equal(l.tone, 'warn');
  // A point two weeks back is not "last week".
  const gap = rc.fixHeldLine({ ...snap, fixOutcomesHistory: [{ week: '2026-11-30', judged: 40, held: 30 }, { week: '2026-12-14', judged: 55, held: 16 }] }, now);
  assert.match(gap.text, /No reading from last week yet\./);
  const small = rc.fixHeldLine({ fixOutcomes: { method: 2, judged: 4, held: 4, cameBack: 0, tooEarly: 0, at } }, now);
  assert.match(small.text, /Small sample, read loosely\./);
  assert.equal(small.tone, 'good');
  assert.match(rc.fixHeldLine({ fixOutcomes: { ...snap.fixOutcomes, stale: true } }, now).text, /not measured this morning \(last measured 2026-12-14\)/);
  assert.match(rc.fixHeldLine(snap, Date.parse('2026-12-20T08:00:00Z')).text, /not measured this morning/);
  assert.equal(rc.fixHeldLine({}), null);
});

test('an all-markets miss marker stored as \\* is read back as * (BRO-8025)', () => {
  const now = T0 + 60 * DAY;
  const card = { identifier: 'BRO-30', description: 'root-cause-class: v1:missed-at-first-pass:\\*:timeout-london', state: { type: 'started' }, comments: [{ createdAt: at(0), body: 'Landed abcdef1234' }] };
  const r = d.fixOutcomes([card], { lastSeenByKey: {}, missLastSeenByKey: { 'missed-at-first-pass:*:timeout-london': at(20) } }, now);
  assert.equal(r.cameBack, 1);
});

test('a fix replaced before its wait ended is superseded, not "too new" forever', () => {
  const now = T0 + 70 * DAY;
  const r = d.fixOutcomes([root('BRO-31', 'q', [[0, 'Landed aaaa1111a'], [9, 'Landed bbbb2222b']])], { lastSeenByKey: {}, missLastSeenByKey: {} }, now);
  assert.deepEqual({ superseded: r.superseded, tooEarly: r.tooEarly, held: r.held }, { superseded: 1, tooEarly: 0, held: 1 });
});

test('only hashes named as landed count as fixes', () => {
  const n = (body) => d.fixAttemptTimes({ comments: [{ createdAt: at(0), body }], state: { type: 'started' } }).length;
  assert.equal(n('Landed 7604b7b8b (https://github.com/o/r/commit/7604b7b8b117641354517c6315fc14db7fa0c867).'), 1);
  assert.equal(n('Fix d274ca8ae (landed 2026-12-08T16:06Z) is on main'), 1);
  assert.equal(n('Session report: Landed 4d0bf97 (land run 46990741919).'), 1);
  assert.equal(n('BRO-9400 landed. Unrelated id deadbeefcafe in prose'), 0);
});

test('improvementLine drops the filing- and close-dated "came back" counts once fixOutcomes exists', () => {
  const base = { share: { thisWeek: { share: 50, total: 2 }, lastWeek: {} }, recurringCount: 1, withRootCause: 1, preventions: { failed: 3 }, classes: [{ recurredAfterRootClosed: ['BRO-2'] }] };
  assert.match(rc.improvementLine(base), /came back anyway/);
  const withFo = rc.improvementLine({ ...base, fixOutcomes: { judged: 1, held: 1, cameBack: 0 } });
  assert.doesNotMatch(withFo, /came back/);
});

// BRO-9301: the nightly auto-close waits for the quiet days since the NEWEST fix, not only
// since the class's last case. Red-then-green: without checkClassFixTooRecent the 2-day-old
// fix below closes (BRO-7574 closed 2 days after its land on 2026-12-08 and came back).
const core = require('./autonomous-recheck-core.js');
const { decideHandoff } = require('./recheck-handoff.js');
const NOW = Date.parse('2026-12-08T14:00:00Z');
const cardWith = (landedDaysAgo, slug = 'missed-at-first-pass-off-broadway-one-minute-critic') => {
  const records = [
    { createdAt: null, body: 'an undated note' },
    { createdAt: new Date(NOW - landedDaysAgo * DAY).toISOString(), body: `Session report (paused) Landed e9d39791aa. RECHECK-AFTER: 2026-11-30 VERIFY: node scripts/recurrence-detector.js --check-class ${slug} --quiet` },
  ];
  return { card: { stateType: 'backlog', notes: '', comments: records.map((r) => r.body), commentRecords: records }, target: { verifyCmd: `node scripts/recurrence-detector.js --check-class ${slug} --quiet` } };
};

test('auto-close refuses a --check-class card whose fix is younger than its quiet days', () => {
  const { card, target } = cardWith(2);
  const v = core.decideAutoClose({ card, target, result: { status: 'pass' }, now: new Date(NOW) });
  assert.equal(v.close, false);
  assert.match(v.reason, /fix landed 2 day\(s\) ago; its class needs 28 quiet days after the fix/);
  // Not a dead end: the refusal is a wait, so nothing is handed to a worker.
  assert.equal(decideHandoff({ card, target, result: { status: 'pass' }, closeVerdict: v, nowMs: NOW }).handoff, false);
});

test('the floor lifts once the quiet days have passed since the fix; other commands are untouched', () => {
  assert.equal(core.checkClassFixTooRecent(cardWith(30).card, cardWith(30).target.verifyCmd, NOW), null);
  assert.match(core.checkClassFixTooRecent(cardWith(10, 'codex-runner-landing-cards').card, cardWith(10, 'codex-runner-landing-cards').target.verifyCmd, NOW), /needs 21 quiet days/);
  assert.equal(core.checkClassFixTooRecent(cardWith(2).card, 'node scripts/check-health-row-absent.js --row-b64 eA==', NOW), null);
  assert.equal(core.checkClassFixTooRecent({ stateType: 'started', commentRecords: [] }, cardWith(2).target.verifyCmd, NOW), null);
  assert.match(core.checkClassFixTooRecent(cardWith(25).card, "node scripts/recurrence-detector.js --check-class='missed-at-first-pass-broadway-x' --quiet", NOW), /needs 28 quiet days/);
});
