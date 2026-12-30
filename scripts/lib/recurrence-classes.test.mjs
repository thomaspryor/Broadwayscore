// BRO-7103: recurrence detector rules. Requires the real modules (§15).
// LIVE-DATA-LANE: reads data/shows.json (untracked core data); data/audit/opening-grades.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rc = require('./recurrence-classes.js');
const det = require('../recurrence-detector.js');
const { checkLinearDoneTransition, recurrenceWarning } = require('./linear-done-gate.js');
const { startNowUnpickableReason, pickCloudCard } = require('./cloud-worker-pick.js');
const { isSafeCheckCommand } = require('./check-paths.js');

const NOW = Date.parse('2026-11-07T12:00:00Z');
const DAY = 864e5;
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
let n = 1000;
const card = (title, daysAgo, extra = {}) => ({
  identifier: `BRO-${n++}`, title, createdAt: iso(daysAgo), state: { type: 'unstarted' }, description: '', ...extra,
});
const done = (title, daysAgo, doneDaysAgo, extra = {}) => card(title, daysAgo, {
  state: { type: 'completed' }, completedAt: iso(doneDaysAgo), ...extra,
});
const classesOf = (cards, ledger = null) => rc.detectClasses(cards, ledger, { now: NOW });
const only = (m) => { assert.equal(m.size, 1); return [...m.values()][0]; };

test('3 cards of one problem in 30 days is a recurring class', () => {
  const cls = only(classesOf([
    done('Opening night poller failed', 20, 19),
    done('Opening night poller failed', 10, 9),
    card('Opening night poller failed', 2),
  ]));
  assert.equal(cls.recurring, true);
  assert.equal(cls.inWindow, 3);
  assert.equal(cls.rootCause, null);
});

test('2 cards is not recurring; cards outside the window do not count', () => {
  const cls = only(classesOf([
    done('Bright Data breaker tripped', 45, 44),
    done('Bright Data breaker tripped', 20, 19),
    card('Bright Data breaker tripped', 2),
  ]));
  assert.equal(cls.inWindow, 2);
  assert.equal(cls.recurring, false);
});

test('canary cards are expected repeats and never recurring', () => {
  const cls = only(classesOf([1, 5, 9, 13].map((d) => done('[E2E Canary] alert chain test', d, d - 0.5))));
  assert.ok(cls.expected && /canary/.test(cls.expected));
  assert.equal(cls.recurring, false);
});

test('BRO-8036: per-submission "needs a manual check" cards never make a recurring class', () => {
  const cls = only(classesOf([1178, 935, 1056, 1062].map((n, i) => done(`Review submission #${n}: needs a manual check`, 8 + i, 7 + i))));
  assert.ok(cls.expected, 'expected repeat');
  assert.equal(cls.recurring, false);
});

test('every EXPECTED_REPEATS entry matches a real title shape', () => {
  const titles = [
    '[E2E Canary] alert chain test',
    'Review submission #1178: needs a manual check',
    'Opening-night audit 2026-11-05',
    'Week in review: Nov 2',
    'Land dependabot PR #412',
    'Commercial scorecard corrections part 3',
    'Commercial data: pending review (4 rows)',
    'Tech Scorecard weekly port 2026-11-09',
    'Recheck 2026-11-16: 5 done claims no longer hold on main',
    'P1: Opening night miss: Galileo (2026-12-06)',
    'Missing show: Destiny of Desire',
    'Feedback #1222: Galileo',
  ];
  for (const e of rc.EXPECTED_REPEATS) assert.ok(titles.some((t) => e.re.test(t)), `no title for ${e.re}`);
  // BRO-8036: per-submission queue cards are expected repeats; a different "needs a manual check" title is not.
  assert.ok(rc.expectedRepeatReason('Review submission #1178: needs a manual check'));
  assert.equal(rc.expectedRepeatReason('Feedback #12: needs a manual check'), null);
  assert.ok(rc.expectedRepeatReason('Feedback #1222: Galileo'));
  assert.ok(rc.expectedRepeatReason('P1: Feedback #12: Galileo'));
  assert.equal(rc.expectedRepeatReason('Morning digest did not arrive'), null);
  assert.equal(rc.expectedRepeatReason('Tech Scorecard weekly port did not run'), null);
});

test('per-show Feedback #N cards (BRO-9467 Galileo) are never a recurring class', () => {
  const cls = only(classesOf([
    done('Feedback #1222: Galileo', 14, 13),
    done('Feedback #1223: Galileo (Broadway)', 8, 7),
    done('Feedback #1248: Galileo', 1, 0),
  ]));
  assert.ok(cls.expected && /feedback submission/.test(cls.expected));
  assert.equal(cls.recurring, false);
});

test('Tech Scorecard weekly port cards (BRO-6295/6810/7200) are never a recurring class', () => {
  const cls = only(classesOf(['2026-10-26', '2026-11-02', '2026-11-09'].map((d, i) => done(`Tech Scorecard weekly port ${d}`, 14 - i * 7, 13 - i * 7))));
  assert.ok(cls.expected && /weekly porting/.test(cls.expected));
  assert.equal(cls.recurring, false);
});

test('main-red classes reuse BRO-3425, including filer-prefixed titles', () => {
  const cls = only(classesOf([
    done('Main test.yml red: unit tests', 20, 19),
    done('BSC Daily: main test.yml red: unit tests', 12, 11),
    card('Main test.yml red: unit tests', 2),
  ]));
  assert.equal(cls.rootCause, 'BRO-3425');
  assert.equal(rc.overrideRootCause([{ title: 'Review gap: missing cited review' }]), null);
});

test('marker card is the root cause and is never its own instance', () => {
  const key = rc.classKey('Opening night poller failed');
  const root = card('Root cause: "Opening night poller failed" keeps coming back', 1, { description: `x\n${rc.markerLine(key)}`, state: { type: 'started' } });
  const cls = only(classesOf([
    done('Opening night poller failed', 20, 19), done('Opening night poller failed', 10, 9), card('Opening night poller failed', 2), root,
  ]));
  assert.equal(cls.rootCause, root.identifier);
  assert.ok(!cls.instances.includes(root));
  assert.deepEqual(cls.extraRootCauses, []);
});

test('a root card matches by listed-instance overlap after a key change', () => {
  const a = done('Opening night poller failed', 20, 19);
  const b = done('Opening night poller failed', 10, 9);
  const c = card('Opening night poller failed', 2);
  const root = card('Root cause: old name', 1, {
    description: `- ${a.identifier}\n- ${b.identifier}\n<!-- root-cause-class: v0:some old key -->`,
  });
  assert.equal(only(classesOf([a, b, c, root])).rootCause, root.identifier);
});

test('two exact-marker root cards are reported as a duplicate', () => {
  const key = rc.classKey('Opening night poller failed');
  const r1 = card('Root 1', 3, { description: rc.markerLine(key) });
  const r2 = card('Root 2', 1, { description: rc.markerLine(key) });
  const cls = only(classesOf([done('Opening night poller failed', 20, 19), done('Opening night poller failed', 10, 9), card('Opening night poller failed', 2), r1, r2]));
  assert.equal(cls.rootCause, r1.identifier);
  assert.deepEqual(cls.extraRootCauses, [r2.identifier]);
});

test('ledger reopen needs a recorded resolve before the new incident', () => {
  const first = '2026-10-01T00:00:00Z';
  const reopened = { conditions: { k: { firstSeen: first, incidentOpenedAt: iso(3), resolvedAt: iso(5) } } };
  const quietGap = { conditions: { k: { firstSeen: first, incidentOpenedAt: iso(3) } } };
  assert.equal(rc.ledgerReopens(reopened).length, 1);
  assert.equal(rc.ledgerReopens(quietGap).length, 0);
});

test('a reopen makes a 1-card class recurring and overrides suspect', () => {
  const c = done('Cron stale: weekly grosses', 10, 9);
  const ledger = { conditions: { k: { firstSeen: iso(10), incidentOpenedAt: iso(3), resolvedAt: iso(5), linearIdentifier: c.identifier } } };
  const cls = only(classesOf([c], ledger));
  assert.equal(cls.recurring, true);
  assert.equal(cls.reopens.length, 1);
});

test('suspect classes: all canceled, or all within 24h', () => {
  const canceled = only(classesOf([1, 5, 9].map((d) => card('Watchdog parked redispatch', d, { state: { type: 'canceled' }, canceledAt: iso(d) }))));
  assert.match(canceled.suspect, /canceled/);
  assert.equal(canceled.recurring, false);
  const burst = only(classesOf([0.1, 0.2, 0.3].map((d) => card('Reddit post ready', 2 + d))));
  assert.match(burst.suspect, /24 hours/);
  assert.equal(burst.recurring, false);
});

test('prevention claims: failed when the class came back, unclaimed counted apart', () => {
  const a = done('Opening night poller failed', 20, 18);
  const b = done('Opening night poller failed', 15, 14);
  const c = card('Opening night poller failed', 2);
  const cls = only(classesOf([a, b, c]));
  const claims = rc.checkPreventionClaims(cls, { [a.identifier]: ['Outcome\nPREVENTION: retry guard + test ; cousins: none'] });
  const ca = claims.find((x) => x.card === a.identifier);
  const cb = claims.find((x) => x.card === b.identifier);
  assert.equal(ca.failed, true);
  assert.equal(ca.recurredAs, b.identifier);
  assert.match(ca.claim, /retry guard/);
  assert.equal(cb.claim, null);
  assert.equal(cb.failed, false);
  assert.deepEqual(rc.preventionLines('- **PREVENTION:** x\nfoo\nPREVENTION: y'), ['x', 'y']);
});

test('workKind and rootCauseShare', () => {
  const inst = [done('Opening night poller failed', 20, 3), done('Opening night poller failed', 10, 2), card('Opening night poller failed', 2)];
  const sys = done('Add West End lottery page', 6, 1);
  const root = done('Root', 6, 1, { description: rc.markerLine('k') });
  const canary = done('[E2E Canary] alert chain', 3, 1);
  const cards = [...inst, sys, root, canary];
  const classes = classesOf(cards);
  assert.equal(rc.workKind(inst[0], classes), 'instance');
  assert.equal(rc.workKind(sys, classes), 'system');
  assert.equal(rc.workKind(root, classes), 'root-cause');
  const share = rc.rootCauseShare(cards, classes, { from: NOW - 7 * DAY, to: NOW });
  assert.equal(share.total, 4); // canary left out
  assert.equal(share.share, 50);
});

const SNAP = {
  generatedAt: new Date(NOW - 3600e3).toISOString(),
  instances: { 'BRO-1': { rootCause: 'BRO-9', classKey: 'opening night poller failed' } },
  classes: [{ key: 'opening night poller failed', rootCause: 'BRO-9', rootCauseState: 'started', rootCauseStartedAt: new Date(NOW - 2 * 864e5).toISOString() }],
};

test('close warning names the root card and the blocking date; silent once linked', () => {
  const w = rc.recurrenceCloseWarning('BRO-1', SNAP);
  assert.match(w, /BRO-9/);
  assert.match(w, new RegExp(rc.CLOSE_GATE_BLOCKING_FROM));
  assert.equal(rc.recurrenceCloseWarning('BRO-1', SNAP, ['BRO-9']), null);
  assert.equal(rc.recurrenceCloseWarning('BRO-2', SNAP), null);
  assert.equal(rc.recurrenceCloseWarning('BRO-1', null), null);
});

test('done gate: warning added, allowed never changed, comment naming root silences it', () => {
  const base = { targetStateType: 'completed', identifier: 'BRO-1', recurrenceSnapshot: SNAP, description: '', commentText: 'PR-EVIDENCE: merged deployed checked (https://x)' };
  const r = checkLinearDoneTransition(base);
  const r0 = checkLinearDoneTransition({ ...base, recurrenceSnapshot: null });
  assert.equal(r.allowed, r0.allowed);
  assert.match(r.warning, /BRO-9/);
  assert.equal(recurrenceWarning({ ...base, commentText: 'fixed via BRO-9' }), null);
  assert.equal(recurrenceWarning({ ...base, identifier: undefined }), null);
});

test('routing: started root skips the instance; P0 and stale snapshot never do', () => {
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, SNAP, NOW), 'routed-to-root-cause');
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 1 }, SNAP, NOW), null);
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 2 }, SNAP, NOW), null, 'High (main red) is never held back');
  const noStart = { ...SNAP, classes: [{ ...SNAP.classes[0], rootCauseStartedAt: null }] };
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, noStart, NOW), null, 'no start time: no endless hold');
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, SNAP, NOW + 3 * DAY), null);
  const paused = { ...SNAP, classes: [{ ...SNAP.classes[0], rootCauseState: 'backlog' }] };
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, paused, NOW), null);
  const todoNew = { ...SNAP, classes: [{ ...SNAP.classes[0], rootCauseState: 'unstarted', rootCauseStartedNow: true, rootCauseCreatedAt: iso(1) }] };
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, todoNew, NOW), 'routed-to-root-cause');
  const todoOld = { ...SNAP, classes: [{ ...todoNew.classes[0], rootCauseCreatedAt: iso(3) }] };
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, todoOld, NOW), null);
});

test('pickCloudCard counts routed instances under routed-to-root-cause', () => {
  const iss = { identifier: 'BRO-1', title: 'Opening night poller failed', priority: 3, state: { type: 'unstarted' }, description: '' };
  const r = pickCloudCard([iss], { nowMs: NOW, recurrence: SNAP });
  assert.equal(r.skipped['routed-to-root-cause'], 1);
  const r0 = pickCloudCard([iss], { nowMs: NOW, recurrence: null });
  assert.equal(r0.skipped['routed-to-root-cause'], undefined);
});

test('improvementLine states the share and the class count', () => {
  const line = rc.improvementLine({ share: { thisWeek: { share: 72.6, total: 351 }, lastWeek: { share: 79.4 } }, recurringCount: 31, withRootCause: 7, preventions: { failed: 2 } });
  assert.match(line, /73% of the 351 cards/);
  assert.match(line, /31 problems keep coming back; 7 have a card/);
  assert.match(line, /24 more/);
  assert.match(line, /2 fixes claimed/);
  assert.doesNotMatch(line, /—/);
  assert.equal(rc.improvementLine(null), null);
});

test('buildSnapshot + root card text pass the picker and the safe-check allowlist', () => {
  const cards = [
    done('Opening night poller failed for "Some Show" (3 reviews)', 20, 19),
    done('Opening night poller failed for "Other Show" (5 reviews)', 10, 9),
    card('Opening night poller failed for "Third Show" (1 reviews)', 2),
    card('[E2E Canary] alert chain', 1), card('[E2E Canary] alert chain', 4), card('[E2E Canary] alert chain', 8),
  ];
  const snap = det.buildSnapshot({ cards, ledger: null, now: NOW, complete: true });
  assert.equal(snap.recurringCount, 1);
  assert.equal(snap.withRootCause, 0);
  assert.equal(snap.expected.length, 1);
  const cls = snap.classes[0];
  const title = det.rootCardTitle(cls);
  const desc = det.rootCardDescription(cls);
  assert.doesNotMatch(title, /Some Show|Third Show/);
  assert.match(title, /3 cards in 30 days/);
  assert.equal(startNowUnpickableReason({ title, description: desc, priority: 2, mode: 'dispatch' }), null);
  const verify = desc.match(/^VERIFY: (.+)$/m)[1];
  assert.ok(isSafeCheckCommand(verify), verify);
  assert.ok(isSafeCheckCommand('node scripts/recurrence-detector.js --check'));
  assert.ok(!isSafeCheckCommand('node scripts/recurrence-detector.js --apply'));
  assert.ok(!isSafeCheckCommand('node scripts/recurrence-detector.js --check-class x;rm -rf / --quiet'));
  assert.doesNotMatch(desc, /DECISION NEEDED/);
  assert.doesNotMatch(desc, /RECHECK[- ]AFTER\s*:/);
  assert.equal(rc.rootCauseMarker(desc).key, cls.key);
});

test('comment-by-number query can include archived cards (old Done cards are auto-archived)', () => {
  const { buildIssueCommentsByNumberQuery } = require('./linear-dispatch.js');
  assert.doesNotMatch(buildIssueCommentsByNumberQuery(), /includeArchived/);
  assert.match(buildIssueCommentsByNumberQuery({ includeArchived: true }), /issues\(first: 50, includeArchived: true, filter:/);
  const src = require('node:fs').readFileSync(new URL('../recurrence-detector.js', import.meta.url), 'utf8');
  assert.match(src, /listIssueComments\([^)]*includeArchived: true/);
});

test('a class that comes back after its root card closed is surfaced, not silenced', () => {
  const inst = [{ identifier: 'BRO-1', createdAt: '2026-10-01T00:00:00Z' }, { identifier: 'BRO-2', createdAt: '2026-10-20T00:00:00Z' }];
  const done = { state: { type: 'completed' }, completedAt: '2026-10-10T00:00:00Z' };
  assert.deepEqual(rc.recurredAfterRootClosed(done, inst), ['BRO-2']);
  assert.deepEqual(rc.recurredAfterRootClosed({ state: { type: 'canceled' }, canceledAt: '2026-09-01T00:00:00Z' }, inst), ['BRO-1', 'BRO-2']);
  assert.deepEqual(rc.recurredAfterRootClosed({ state: { type: 'started' } }, inst), []);
  assert.deepEqual(rc.recurredAfterRootClosed(null, inst), []);
  const line = rc.improvementLine({ share: { thisWeek: { share: 50, total: 2 }, lastWeek: {} }, recurringCount: 1, withRootCause: 1, classes: [{ recurredAfterRootClosed: ['BRO-2'] }] });
  assert.match(line, /1 problem came back after the card fixing the cause was closed/);
});

test('marker is a plain line (Linear drops HTML comments); the old comment form still parses', () => {
  const line = rc.markerLine('opening night poller failed');
  assert.ok(!line.includes('<!--'));
  assert.deepEqual(rc.rootCauseMarker(`START-NOW: x\n\n${line}\n`), { version: 'v1', key: 'opening night poller failed' });
  assert.deepEqual(rc.rootCauseMarker('a\n<!-- root-cause-class: v0:some old key -->'), { version: 'v0', key: 'some old key' });
  assert.equal(rc.rootCauseMarker('prose that mentions root-cause-class: in a sentence'), null);
  assert.ok(det.rootCardDescription({ key: 'k', slug: 'k', reasons: ['3 cards'], instances: ['BRO-1'] }).includes(line.replace('opening night poller failed', 'k')));
});

test('status comments name their cases on line one, so a rerun never repeats them', () => {
  const body = det.statusComment(['BRO-11', 'BRO-12'], false);
  assert.ok(body.startsWith(`${rc.STATUS_COMMENT_MARKER} BRO-11, BRO-12\n`));
  assert.match(det.statusComment(['BRO-13'], true), /fix did not hold/);
  const seen = det.alreadyNoted([{ body }, { body: 'a person said BRO-99' }]);
  assert.deepEqual([...seen].sort(), ['BRO-11', 'BRO-12']);
});

test('an old card absorbed into a class is not reported as a new case (BRO-7116)', () => {
  // Real case: BRO-6733 (filed 2026-10-31) joined "review gap missing cited"
  // through the files-touched merge on 2026-11-15; the detector told BRO-7116
  // the problem was "still coming back" and the card was re-dispatched.
  const created = new Map(Object.entries({ 'BRO-6733': '2026-10-31T18:38:13.572Z', 'BRO-7200': '2026-11-10T20:00:00.000Z', 'BRO-7095': '2026-11-07T21:27:15.426Z' }));
  const rootAt = '2026-11-08T09:03:49.306Z'; // BRO-7116 filed
  assert.deepEqual(det.freshCaseIds(['BRO-7095', 'BRO-6733'], ['BRO-7095'], created, rootAt), []);
  // Filed after the root card but joined late (its fix landed days later,
  // after several runs): still a new case.
  assert.deepEqual(det.freshCaseIds(['BRO-7095', 'BRO-6733', 'BRO-7200'], ['BRO-7095'], created, rootAt), ['BRO-7200']);
  // Miss-class show ids (no createdAt) and a root with no date keep the old rule.
  assert.deepEqual(det.freshCaseIds(['a-show', 'b-show'], ['a-show'], created, rootAt), ['b-show']);
  assert.deepEqual(det.freshCaseIds(['BRO-6733'], [], created, null), ['BRO-6733']);
  // apply() must go through it, not a bare "not in the previous list" filter.
  const src = require('fs').readFileSync(new URL('../recurrence-detector.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async function apply('), src.indexOf('// ---------- weekly independent sample'));
  assert.match(body, /freshCaseIds\(cls\.instances/);
});

test('a root card In Progress for more than 14 days stops holding its cases back', () => {
  const started = (d) => ({ ...SNAP, classes: [{ ...SNAP.classes[0], rootCauseState: 'started', rootCauseStartedAt: iso(d) }] });
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, started(3), NOW), 'routed-to-root-cause');
  assert.equal(rc.rootCauseRouteReason({ identifier: 'BRO-1', priority: 3 }, started(20), NOW), null);
});

test('a routed START-NOW card says why it was held back', () => {
  const iss = { identifier: 'BRO-1', title: 'Opening night poller failed', priority: 3, state: { type: 'unstarted' }, description: 'START-NOW: go' };
  const r = pickCloudCard([iss], { nowMs: NOW, recurrence: SNAP });
  assert.equal(r.startNowSkipped['BRO-1'], 'routed-to-root-cause');
});

test('declared close answers move the share: full ROOT-CAUSE block counts as root-cause, NO-ROOT-CAUSE as a spot fix', () => {
  const a = done('Widget page shows wrong totals', 3, 1);
  const b = done('Gizmo crashes on load', 3, 1);
  const classes = rc.detectClasses([a, b], { conditions: {} }, { now: NOW, windowDays: 30 });
  const block = 'ROOT-CAUSE: totals summed the wrong field\nCLASS-GUARD: scripts/lib/totals.test.mjs\nRED-THEN-GREEN: failed with the fix reverted, passed with it\nCOUSINS: searched other sum sites, none';
  const r = rc.rootCauseShare([a, b], classes, { from: NOW - 7 * DAY, to: NOW + DAY, commentsById: { [a.identifier]: [block], [b.identifier]: ['NO-ROOT-CAUSE: one-off bad upstream file'] } });
  assert.deepEqual([r['root-cause'], r.instance, r.share], [1, 1, 50]);
});

test('improvementLine adds the independent sample share while it is fresh', () => {
  const base = { share: { thisWeek: { share: 70, total: 100 }, lastWeek: null }, recurringCount: 3, withRootCause: 1 };
  const S = { generatedAt: new Date().toISOString(), graded: 8, rootCause: 3, spot: 5, share: 37.5, calibrationOk: true };
  const fresh = rc.improvementLine({ ...base, sample: S });
  assert.match(fresh, /independent check of 8 fixes .* found 3 of 8 fixed the cause/);
  const stale = rc.improvementLine({ ...base, sample: { ...S, generatedAt: '2026-01-01T00:00:00Z' } });
  assert.ok(!/independent/.test(stale));
  const thin = rc.improvementLine({ ...base, sample: { ...S, graded: 8, rootCause: 1, spot: 1, share: 50 } });
  assert.ok(!/independent/.test(thin), 'fewer than 4 decided grades publish nothing');
  const unchecked = rc.improvementLine({ ...base, sample: { ...S, calibrationOk: undefined } });
  assert.ok(!/independent/.test(unchecked), 'no anchor checked: withheld');
  const drifted = rc.improvementLine({ ...base, sample: { ...S, calibrationOk: false } });
  assert.ok(!/independent/.test(drifted), 'a drifted grader does not publish a share');
});

test('done gate refuses an unlinked instance close after the blocking date, fresh snapshot only, rollback wins', () => {
  const at = Date.parse(`${rc.CLOSE_GATE_BLOCKING_FROM}T06:00:00Z`);
  const fresh = { ...SNAP, generatedAt: new Date(at - 36e5).toISOString() };
  const base = { targetStateType: 'completed', identifier: 'BRO-1', recurrenceSnapshot: fresh, description: '', commentText: 'PR-EVIDENCE: merged deployed checked (https://x)', nowMs: at };
  assert.equal(recurrenceWarning({ ...base, nowMs: at - 2 * DAY }).blocking, false);
  const r = recurrenceWarning(base);
  assert.equal(r.blocking, true);
  assert.match(r.message, /rollback: RECURRENCE_CLOSE_GATE=advisory/);
  assert.equal(recurrenceWarning({ ...base, commentText: 'root fix in BRO-9' }), null);
  assert.equal(recurrenceWarning({ ...base, recurrenceSnapshot: { ...fresh, generatedAt: new Date(at - 3 * DAY).toISOString() } }).blocking, false, 'a stale snapshot fails open');
  // Full gate: a refusal that is already in place keeps its own verdict; otherwise ours applies.
  const ok = { ...base, description: 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/abcdef12345)', commentText: '', verifyEvidence: () => ({ verified: true, reason: 'on main', checked: [] }) };
  const g = checkLinearDoneTransition(ok);
  assert.deepEqual([g.allowed, g.verdict], [false, 'root-cause-not-named']);
  assert.equal(checkLinearDoneTransition({ ...ok, nowMs: at - 2 * DAY }).allowed, true, 'advisory before the date');
  assert.equal(rc.recurrenceCloseBlocking(fresh, at, { RECURRENCE_CLOSE_GATE: 'advisory' }), false);
});

// ---------- BRO-7105 follow-ups ----------

test('BRO-7105: differently titled cards that fixed the same files join one class', () => {
  const a = done('Roundup listed review not captured for giant', 20, 19);
  const b = done('Roundup listed review not captured for cats', 12, 11);
  const c = done('BWW roundup parser drops critic', 5, 4);
  const noise = done('Homepage hero spacing', 6, 5);
  const files = new Map([
    [a.identifier, ['scripts/gather-reviews.js', 'scripts/lib/roundup-parse.js']],
    [b.identifier, ['scripts/gather-reviews.js', 'scripts/lib/roundup-parse.js']],
    [c.identifier, ['scripts/lib/roundup-parse.js', 'scripts/gather-reviews.js', 'scripts/lib/roundup-parse.test.mjs']],
    [noise.identifier, ['src/app/page.tsx']],
  ]);
  const without = rc.detectClasses([a, b, c, noise], null, { now: NOW });
  assert.ok(![...without.values()].some((x) => x.recurring), 'titles alone: no class reaches 3');
  const withFiles = rc.detectClasses([a, b, c, noise], null, { now: NOW, filesById: files });
  const rec = [...withFiles.values()].filter((x) => x.recurring);
  assert.equal(rec.length, 1);
  assert.equal(rec[0].inWindow, 3);
  assert.deepEqual(rec[0].instances.map((x) => x.identifier).sort(), [a, b, c].map((x) => x.identifier).sort());
  assert.ok(rec[0].mergedFrom.length >= 1);
  assert.ok([...withFiles.values()].some((x) => x.instances.includes(noise) && !x.recurring), 'unrelated card stays apart');
});

test('BRO-7105: hub files and data/docs never join classes', () => {
  const cards = [];
  const files = new Map();
  // 30 unrelated cards all touching a hub file plus their own file.
  for (let i = 0; i < 30; i++) {
    const x = done(`Unrelated problem number ${['alpha', 'beta', 'gamma', 'delta', 'eps'][i % 5]} ${i}`, 10 + (i % 5), 9);
    cards.push(x);
    files.set(x.identifier, ['scripts/lib/linear-client.js', `scripts/own-${i}.js`]);
  }
  const m = rc.detectClasses(cards, null, { now: NOW, filesById: files });
  assert.ok(![...m.values()].some((x) => x.mergedFrom), 'a shared hub file is not a signal');
  const log = '\0BRO-1: fix x\n\ndata/shows.json\ndocs/a.md\nscripts/a.js\n\0Revert "BRO-2: y"\n\nscripts/b.js\n\0BRO-3 BRO-4: z\n\npackage.json\n';
  const f = rc.filesByCardFromLog(log);
  assert.deepEqual(f.get('BRO-1'), ['scripts/a.js']);
  assert.equal(f.has('BRO-2'), false, 'reverts skipped');
  assert.equal(f.has('BRO-3'), false, 'noise-only commit gives no files');
});

test('BRO-8750: shared review plan infrastructure does not join unrelated fixes', () => {
  const cards = [
    done('Approved plans cannot flag locked review non-review', 20, 19),
    done('Fix-plan review edits miss files same run outlet heal renames', 12, 11),
    done('Clear stale duplicateOfCleared notes blocking duplicateOf on review files', 5, 4),
  ];
  const log = cards.map((c) => `\0${c.identifier}: fix\n\nscripts/lib/review-field-edit.js\nscripts/lib/review-field-edit.test.mjs\nscripts/lib/review-write-guard.js\n`).join('');
  const files = rc.filesByCardFromLog(log);
  const classes = rc.detectClasses(cards, null, { now: NOW, filesById: files });
  assert.equal(classes.size, 3);
  assert.ok(![...classes.values()].some((c) => c.recurring));
});

test('BRO-7105: an absorbed class keeps its root card and its --check-class key', () => {
  const root = card('Root cause: roundup parser', 200, { description: rc.markerLine('roundup parser drops critic') + '\n' });
  const a = done('Roundup listed review not captured', 20, 19);
  const b = done('Roundup listed review not captured', 12, 11);
  const c = done('Roundup parser drops critic', 5, 4);
  const files = new Map([[a.identifier, ['scripts/x.js', 'scripts/y.js']], [b.identifier, ['scripts/x.js', 'scripts/y.js']], [c.identifier, ['scripts/x.js', 'scripts/y.js']]]);
  const classes = rc.detectClasses([root, a, b, c], null, { now: NOW, filesById: files });
  const rec = [...classes.values()].find((x) => x.recurring);
  assert.equal(rec.rootCause, root.identifier, 'marker of the absorbed key still matches, no second root card');
  const snap = det.buildSnapshot({ cards: [root, a, b, c], ledger: null, now: NOW, complete: true, filesById: files });
  const keys = Object.keys(snap.lastSeenByKey);
  assert.ok(keys.includes(rec.key) && rec.mergedFrom.every((k) => keys.includes(k)));
  assert.ok(rec.mergedFrom.every((k) => snap.knownKeys.includes(k)));

  assert.equal(snap.filesSignal, true);
  assert.equal(det.buildSnapshot({ cards: [root, a, b, c], ledger: null, now: NOW, complete: true }).filesSignal, false, 'a title-only run is visible in the snapshot');
});

test('BRO-7105: root-card lookup has no date window', async () => {
  const calls = [];
  const old = { identifier: 'BRO-1', title: 'old root', updatedAt: '2024-01-01T00:00:00Z', description: rc.markerLine('k') };
  const lc = {
    async listIssuesByProvenance(o) { calls.push(o); return [old].filter((c) => c.updatedAt >= o.since); },
    async getIssue() { return null; },
  };
  const got = await det.fetchRootCards([], lc);
  assert.ok(got.some((c) => c.identifier === 'BRO-1'), 'a root card untouched for two years is still found');
  assert.equal(calls[0].since, det.ROOT_LOOKUP_SINCE);
  assert.ok(Date.parse(calls[0].since) <= Date.parse('2000-01-01'));
});

test('BRO-7105: --apply refuses outside CI unless --force-local', () => {
  assert.match(det.applyRefusal({}, ['node', 'x', '--apply']), /CI only/);
  assert.equal(det.applyRefusal({ GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'Daily Data Health Check' }, ['node', 'x', '--apply']), null);
  assert.match(det.applyRefusal({ GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW: 'Worker run' }, ['node', 'x', '--apply']), /CI only/, 'another Actions job is not in the serializing group');
  assert.equal(det.applyRefusal({}, ['node', 'x', '--apply', '--force-local']), null);
  assert.equal(det.applyRefusal({}, ['node', 'x']), null, 'dry run is never refused');
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env }; delete env.GITHUB_ACTIONS;
  const r = spawnSync(process.execPath, [new URL('../recurrence-detector.js', import.meta.url).pathname, '--apply', '--input', '/dev/null'], { env, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /refusing/);
});

test('BRO-7105: loadFilesById deepens a shallow clone and survives git failing', () => {
  const calls = [];
  const exec = (args) => {
    calls.push(args[0]);
    if (args[0] === 'rev-parse') return 'true\n';
    if (args[0] === 'fetch') return '';
    return '\0BRO-9: fix\n\nscripts/a.js\n';
  };
  assert.deepEqual(det.loadFilesById(30, { exec }).get('BRO-9'), ['scripts/a.js']);
  assert.deepEqual(calls, ['rev-parse', 'fetch', 'log']);
  assert.equal(det.loadFilesById(30, { exec: () => { throw new Error('no git'); } }), null);
});

test('BRO-7105: only fix cards feed the files signal', () => {
  const fix = done('Fix opening night poller crash', 5, 4);
  const feat = done('Add opening night poller dashboard', 5, 4);
  const all = new Map([[fix.identifier, ['scripts/a.js', 'scripts/b.js']], [feat.identifier, ['scripts/a.js', 'scripts/b.js']]]);
  assert.deepEqual([...det.fixCardFiles([fix, feat], all).keys()], [fix.identifier]);
});

test('BRO-7105: one shared file is not enough, and joins never chain', () => {
  const a = done('Alpha problem one', 10, 9); const b = done('Beta problem two', 8, 7); const c = done('Gamma problem three', 6, 5);
  const one = rc.detectClasses([a, b], null, { now: NOW, filesById: new Map([[a.identifier, ['scripts/x.js']], [b.identifier, ['scripts/x.js']]]) });
  assert.equal(one.size, 2, 'a single shared file joins nothing');
  // Alpha (2 cards) ~ Beta 0.6, Beta ~ Gamma 0.75, Alpha ~ Gamma 0.4: Beta
  // joins Alpha, Gamma must stay out (reviewer repro, 2026-11-08).
  const a2 = done('Alpha problem one', 9, 8);
  const F = (...f) => f.map((x) => `scripts/${x}.js`);
  const m = rc.detectClasses([a, a2, b, c], null, { now: NOW, filesById: new Map([
    [a.identifier, F('a', 'b', 'c', 'd')], [a2.identifier, F('a', 'b', 'c', 'd')],
    [b.identifier, F('a', 'b', 'c', 'e')], [c.identifier, F('b', 'c', 'e')]]) });
  const alpha = [...m.values()].find((x) => x.instances.some((i) => i.identifier === a.identifier));
  assert.equal(alpha.instances.length, 3, 'Beta joined Alpha');
  assert.ok(!alpha.instances.some((i) => i.identifier === c.identifier), 'Gamma did not chain in through Beta');
  assert.ok([...m.values()].some((x) => x.instances.length === 1 && x.instances[0].identifier === c.identifier));
});

test('BRO-7105: two classes that each have a root card never join', () => {
  const ra = card('Root cause: alpha', 300, { description: rc.markerLine('alpha problem one') + '\n' });
  const rb = card('Root cause: beta', 300, { description: rc.markerLine('beta problem two') + '\n' });
  const a = done('Alpha problem one', 10, 9); const a2 = done('Alpha problem one', 9, 8); const b = done('Beta problem two', 8, 7);
  const files = new Map([[a.identifier, ['scripts/x.js', 'scripts/y.js']], [a2.identifier, ['scripts/x.js', 'scripts/y.js']], [b.identifier, ['scripts/x.js', 'scripts/y.js']]]);
  const m = rc.detectClasses([ra, rb, a, a2, b], null, { now: NOW, filesById: files });
  for (const cls of m.values()) assert.equal(cls.extraRootCauses.length, 0, `${cls.key} reads as having duplicate root cards`);
  assert.ok([...m.values()].some((x) => x.instances.some((i) => i.identifier === b.identifier) && x.instances.length === 1), 'beta kept its own class');
});

// BRO-7132: the root-cause share read comments newest first, so the oldest
// value of a close field won. The detector must hand them over oldest first.
test('commentBodiesOldestFirst sorts Linear page order and the detector uses it', async () => {
  const fs = await import('node:fs');
  const nodes = [
    { body: 'COUSINS: newer, searched data/ and src/, fixed two', createdAt: '2026-11-08T16:00:00Z' },
    { body: 'COUSINS: older line', createdAt: '2026-11-08T10:00:00Z' },
  ];
  const bodies = rc.commentBodiesOldestFirst(nodes);
  assert.deepEqual(bodies, ['COUSINS: older line', 'COUSINS: newer, searched data/ and src/, fixed two']);
  const { parseRootCauseBlock } = require('./root-cause-close.js');
  assert.match(parseRootCauseBlock(bodies).fields.COUSINS, /^newer/);
  const src = fs.readFileSync(new URL('../recurrence-detector.js', import.meta.url), 'utf8');
  assert.match(src, /commentsById\[id\] = rc\.commentBodiesOldestFirst\(nodes\)/);
});

test('preventionLines reads CLASS-GUARD lines too, the format the close check asks for (BRO-7132)', () => {
  assert.deepEqual(rc.preventionLines('CLASS-GUARD: scripts/a.test.mjs\n**PREVENTION**: b\nNO-PREVENTION: docs only'), ['scripts/a.test.mjs', 'b']);
});

test('BRO-7334: an expected-repeat class answers --check-class as quiet, not as a case coming back', () => {
  const cards = [28, 21, 14, 7].map((d) => done('Tech Scorecard weekly port 2026-10-' + String(30 - d).padStart(2, '0'), d, d - 1));
  const snap = det.buildSnapshot({ cards, ledger: null, now: NOW, complete: true });
  const key = snap.expected.find((e) => /weekly port/.test(e.key)).key;
  assert.ok(!(key in snap.lastSeenByKey), 'expected class has no last-seen date');
  assert.ok(snap.knownKeys.includes(key), 'but the slug stays known, so a typo is still refused');
});

// ---------- BRO-7375: first-pass misses ----------
const og = require('./opening-grade.js');
const pm = require('./press-night-manual-actions.js');

const grade = (showId, daysAgo, signals, category = 'off-broadway') => ({
  showId, title: showId, category, embargoAt: iso(daysAgo), signals,
});
const sig = (outletId, extra = {}) => ({ kind: 'ingest-dispatch', at: iso(1), outletId, cause: 'discovery-gap', source: `abcd1234 ingest-urls: 1 review(s) for x`, ...extra });

test('BRO-7375: the same market+outlet missed on 3 shows makes one recurring class; on 2 it does not', () => {
  const three = og.firstPassMisses([grade('a', 5, [sig('nytimes')]), grade('b', 6, [sig('nytimes')]), grade('c', 7, [sig('nytimes'), sig('nytimes', { at: iso(2) })])]);
  const cls = rc.missClasses(three, [], { now: NOW });
  assert.equal([...cls.keys()].filter((k) => !k.includes(':*:')).length, 1);
  const c = cls.get('missed-at-first-pass:off-broadway:nytimes');
  assert.equal(c.recurring, true);
  assert.equal(c.inWindow, 3);
  assert.deepEqual(c.instances.map((i) => i.identifier), ['c', 'b', 'a']);
  const two = og.firstPassMisses([grade('a', 5, [sig('wsj')]), grade('b', 6, [sig('wsj')])]);
  assert.equal(rc.missClasses(two, [], { now: NOW }).get('missed-at-first-pass:off-broadway:wsj').recurring, false);
  // Same outlet in another market is another class.
  const mixed = og.firstPassMisses([grade('a', 5, [sig('nytimes')]), grade('b', 6, [sig('nytimes')]), grade('c', 7, [sig('nytimes')], 'broadway')]);
  // ...but BRO-8025: 3 shows in 3 markets within 60 days is one recurring all-markets class.
  const rec = [...rc.missClasses(mixed, [], { now: NOW }).values()].filter((x) => x.recurring);
  assert.deepEqual(rec.map((x) => x.key), ['missed-at-first-pass:*:nytimes']);
});

test('BRO-8025: an outlet missing 2 shows in each of 3 markets reaches an all-markets 60-day class', () => {
  const rows = og.firstPassMisses([
    grade('a1', 5, [sig('guardian')], 'broadway'), grade('a2', 9, [sig('guardian')], 'broadway'),
    grade('b1', 20, [sig('guardian')], 'west-end'), grade('b2', 25, [sig('guardian')], 'west-end'),
    grade('c1', 40, [sig('guardian')], 'off-broadway'), grade('c2', 50, [sig('guardian')], 'off-broadway'),
  ]);
  const cls = rc.missClasses(rows, [], { now: NOW });
  const all = cls.get('missed-at-first-pass:*:guardian');
  assert.equal(all.recurring, true);
  assert.equal(all.inWindow, 6);
  assert.equal(all.windowDays, 60);
  assert.equal([...cls.values()].filter((x) => x.recurring && x.outletId === 'guardian').length, 1, 'no single-market class reaches 3');
  // Outside 60 days it does not count.
  const old = og.firstPassMisses([grade('a', 5, [sig('guardian')], 'broadway'), grade('b', 70, [sig('guardian')], 'west-end'), grade('c', 80, [sig('guardian')], 'off-broadway')]);
  assert.equal(rc.missClasses(old, [], { now: NOW }).get('missed-at-first-pass:*:guardian').recurring, false);
});

test('BRO-8025: the all-markets class never duplicates a market class and never hides an uncovered market', () => {
  // 3 off-broadway + 1 west-end: market class recurring, wildcard has only 1 uncovered show.
  const rows = og.firstPassMisses([grade('a', 2, [sig('wsj')]), grade('b', 3, [sig('wsj')]), grade('c', 4, [sig('wsj')]), grade('d', 5, [sig('wsj')], 'west-end')]);
  const cls = rc.missClasses(rows, [], { now: NOW });
  assert.equal(cls.get('missed-at-first-pass:off-broadway:wsj').recurring, true);
  assert.equal(cls.get('missed-at-first-pass:*:wsj').recurring, false);
  // Market root card (stale, last miss long ago) covers only its own shows: 3 recent shows in other markets still reach the wildcard.
  const rows2 = og.firstPassMisses([grade('o', 40, [sig('x1')]), grade('a', 2, [sig('x1')], 'west-end'), grade('b', 3, [sig('x1')], 'west-end'), grade('c', 4, [sig('x1')], 'broadway')]);
  const card = { identifier: 'BRO-1', createdAt: iso(1), state: { type: 'started' }, description: rc.markerLine('missed-at-first-pass:off-broadway:x1') };
  const c2 = rc.missClasses(rows2, [card], { now: NOW });
  assert.equal(c2.get('missed-at-first-pass:*:x1').recurring, true);
  assert.equal(c2.get('missed-at-first-pass:*:x1').inWindow, 3);
  // Wildcard root exists first: a later recurring market class points at it instead of filing another card.
  const rows3 = og.firstPassMisses([grade('a', 2, [sig('y1')]), grade('b', 3, [sig('y1')]), grade('c', 4, [sig('y1')])]);
  const wcard = { identifier: 'BRO-2', createdAt: iso(10), state: { type: 'started' }, description: rc.markerLine('missed-at-first-pass:*:y1') };
  const c3 = rc.missClasses(rows3, [wcard], { now: NOW });
  assert.equal(c3.get('missed-at-first-pass:off-broadway:y1').rootCause, 'BRO-2');
  // A persisted row with the reserved '*' category is ignored, not counted.
  assert.equal(rc.missClasses([{ showId: 's', outletId: 'z', category: '*', cause: 'discovery-gap', embargoAt: iso(3) }], [], { now: NOW }).size, 0);
});

test('BRO-8025: a marker Linear stored with an escaped * still reads back as the same class key', () => {
  const key = 'missed-at-first-pass:*:guardian';
  assert.equal(rc.rootCauseMarker(rc.markerLine(key).replace('*', '\\*')).key, key);
  assert.equal(rc.rootCauseMarker(rc.markerLine(key)).key, key);
});

test('BRO-8025: replaying opening-grades.json shape: repeat outlets spread across markets reach a class only via the all-markets rule', () => {
  const doc = JSON.parse(fs.readFileSync(new URL('../../data/audit/opening-grades.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(doc.firstPassMisses), 'opening-grades.json has firstPassMisses');
  // Live data only has to replay without throwing and keep per-market keys intact; the
  // detection claim itself is pinned by the fixed fixtures above.
  const cls = [...rc.missClasses(doc.firstPassMisses, [], { now: Date.now() }).values()];
  assert.ok(cls.every((c) => c.key === `${c.cause === 'text-gap' ? 'text-' : ''}missed-at-first-pass:${c.category}:${c.outletId}`));
});

test('BRO-7375: a commit that only modified the file is a text miss, one that created it is a discovery miss', () => {
  assert.equal(og.causeOfSignal({ kind: 'ingest-dispatch', source: 'x ingest-urls: 1', fileChange: 'modified' }), 'text-gap');
  assert.equal(og.causeOfSignal({ kind: 'hand-commit', source: 'x feat: gap-recovery driver final - 4 accepted', fileChange: 'added' }), 'discovery-gap');
  // No file status (older grade files): the subject decides, and a text
  // recovery is not a review discovery missed (the NYT off-Broadway trio).
  assert.equal(og.causeOfSignal({ kind: 'hand-commit', source: 'd6b21599 feat: NYT browser recovery - 16 reviews recovered (task #831)' }), 'text-gap');
  assert.equal(og.causeOfSignal({ kind: 'hand-commit', source: '11f18855 feat: gap-recovery driver final - 4 accepted (BRO-7171 Stage 2)' }), 'text-gap');
  assert.equal(og.causeOfSignal({ kind: 'ingest-dispatch', source: 'x ingest-urls: 1 review(s) for y' }), 'discovery-gap');
  assert.equal(og.causeOfSignal({ kind: 'hand-commit', source: 'x fix byline for critic', fileChange: 'modified' }), 'attribution');
  // An old grade file stamped the recovery commits discovery-gap; re-caused here.
  const rows = og.firstPassMisses([grade('a', 5, [sig('nytimes', { kind: 'hand-commit', source: '11f18855 feat: gap-recovery driver final - 4 accepted (BRO-7171 Stage 2)' })])]);
  assert.equal(rows[0].cause, 'text-gap');
  assert.doesNotMatch(rows[0].via, /BRO-\d/); // a root card quoting it would list another card
  assert.equal(rc.missKey(rows[0]), 'text-missed-at-first-pass:off-broadway:nytimes');
  // No outlet: nothing to repeat on.
  assert.equal(og.firstPassMisses([grade('a', 5, [sig(null)])]).length, 0);
});

test('BRO-7375: --name-status logs carry added files; each (commit, outlet) is its own signal', () => {
  const raw = `\x1eaaaaaaaa11|2026-11-08T05:00:00Z|Tom|t@x.com|feat: recovery batch\nA\tshow-x/nytimes--a.json\nM\tshow-x/wsj--b.json\nM\tother/vulture--c.json\n`;
  const [c] = pm.parseGitLog(raw);
  assert.deepEqual(c.files, ['show-x/nytimes--a.json', 'show-x/wsj--b.json', 'other/vulture--c.json']);
  assert.deepEqual(c.added, ['show-x/nytimes--a.json']);
  assert.equal(pm.parseGitLog(`\x1eaaaaaaaa11|2026-11-08T05:00:00Z|Tom|t@x.com|s\nshow-x/nytimes--a.json\n`)[0].added, undefined);
  const show = { id: 'show-x', title: 'X', category: 'off-broadway', openingDate: '2026-11-07' };
  const g = og.gradeOpening({ show, commits: [{ ...c, sha: 'aaaaaaaa11', at: '2026-11-08T05:00:00Z' }], nowMs: Date.parse('2026-11-09T00:00:00Z') });
  const bySig = Object.fromEntries(g.signals.filter((s) => s.kind === 'hand-commit').map((s) => [s.outletId, s.cause]));
  assert.deepEqual(bySig, { nytimes: 'discovery-gap', wsj: 'text-gap' });
});

test('BRO-7375: misses are dated by opening night, so one late batch over old shows makes no class', () => {
  const old = og.firstPassMisses([grade('a', 40, [sig('nytimes')]), grade('b', 41, [sig('nytimes')]), grade('c', 45, [sig('nytimes')])]);
  assert.equal(rc.missClasses(old, [], { now: NOW }).get('missed-at-first-pass:off-broadway:nytimes').recurring, false);
});

test('BRO-7375: miss history keeps older shows, lets the current grades replace a show, and prunes old openings', () => {
  const prev = [
    { showId: 'gone', outletId: 'o', category: 'off-broadway', cause: 'discovery-gap', embargoAt: iso(20) },
    { showId: 'regraded', outletId: 'o', category: 'off-broadway', cause: 'discovery-gap', embargoAt: iso(5) },
    { showId: 'ancient', outletId: 'o', category: 'off-broadway', cause: 'discovery-gap', embargoAt: iso(80) },
  ];
  const cur = [{ showId: 'regraded', outletId: 'o', category: 'off-broadway', cause: 'text-gap', embargoAt: iso(5) }];
  const out = og.mergeMissHistory(prev, cur, { nowMs: NOW, gradedShows: ['regraded'] });
  assert.deepEqual(out.map((r) => `${r.showId}:${r.cause}`), ['gone:discovery-gap', 'regraded:text-gap']);
});

test('BRO-7375: a miss root card is found by its marker, never captures a card class, and is filed before card classes', () => {
  const misses = og.firstPassMisses(['a', 'b', 'c'].map((id, i) => grade(id, 3 + i, [sig('nytimes', { kind: 'hand-commit', source: 'x NYT browser recovery (BRO-7171)' })])));
  const snap0 = det.buildSnapshot({ cards: [card('Thing broke', 2), card('Thing broke', 3), card('Thing broke', 4)], ledger: {}, now: NOW, complete: true, misses });
  assert.equal(snap0.classes[0].kind, 'first-pass-miss');
  const cls = snap0.classes[0];
  assert.equal(cls.key, 'text-missed-at-first-pass:off-broadway:nytimes');
  assert.equal(cls.rootCause, null);
  assert.equal(snap0.instances.a, undefined); // show ids never enter the card-keyed map
  assert.ok(snap0.lastSeenByKey[cls.key]);
  assert.ok(snap0.knownKeys.includes(cls.key));
  const desc = det.rootCardDescription(cls);
  assert.equal(rc.listedIds(desc).size, 0);
  assert.deepEqual(rc.rootCauseMarker(desc), { version: 'v1', key: cls.key });
  assert.match(desc, /VERIFY: node scripts\/recurrence-detector\.js --check-class text-missed-at-first-pass-off-broadway-nytimes --quiet/);
  assert.ok(isSafeCheckCommand(desc.match(/VERIFY: (.+)/)[1]));
  assert.match(det.rootCardTitle(cls), /first pass keeps getting no full text from nytimes \(Off-Broadway, 3 shows/);
  // Next run: the filed card owns the class; card classes ignore it.
  const root = card('Root cause: x', 0, { description: `${desc}\nBRO-1 BRO-2`, state: { type: 'unstarted' } });
  const snap1 = det.buildSnapshot({ cards: [root, card('Thing broke', 2), card('Thing broke', 3), card('Thing broke', 4)], ledger: {}, now: NOW, complete: true, misses });
  assert.equal(snap1.classes.find((c) => c.kind === 'first-pass-miss').rootCause, root.identifier);
  assert.equal(snap1.classes.find((c) => !c.kind).rootCause, null);
  // Status comments list show ids; the next run reads them back.
  const body = det.statusComment(['d-show', 'e-show'], false, 'first-pass-miss');
  assert.deepEqual([...det.alreadyNoted([{ body }])].sort(), ['d-show', 'e-show']);
  assert.ok(det.alreadyNoted([{ body: det.statusComment(['BRO-5'], false) }]).has('BRO-5'));
});

test('BRO-7375 ship-check: byline/date/duplicate subjects are not text misses; deletes and renames are not discoveries', () => {
  assert.equal(og.causeOfSubject('dc3961ec BRO-7041: re-credited Time Out row so it refetches'), 'attribution');
  assert.notEqual(og.causeOfSubject('fix publishDate on recovered review'), 'text-gap');
  assert.notEqual(og.causeOfSubject('dedupe recovered duplicate url'), 'text-gap');
  const c = pm.parseGitLog('\x1eaaaaaaaa11|2026-11-08T05:00:00Z|T|t@x.com|s\nD\tshow-x/nyt--old.json\nA\tshow-x/nyt--new.json\nD\tshow-x/wsj--a.json\nA\tshow-x/vulture--b.json\n')[0];
  assert.equal(pm.fileChangeOf(c, ['show-x/nyt--old.json', 'show-x/nyt--new.json']), 'modified'); // rename
  assert.equal(pm.fileChangeOf(c, ['show-x/wsj--a.json']), 'deleted');
  assert.equal(pm.fileChangeOf(c, ['show-x/vulture--b.json']), 'added');
  assert.equal(og.causeOfSignal({ kind: 'ingest-dispatch', source: 'x', fileChange: 'deleted' }), 'other');
});

test('BRO-7375 ship-check: a review found late and then given its text by hand is one discovery miss, not both', () => {
  const rows = og.firstPassMisses([grade('a', 5, [sig('nytimes', { fileChange: 'added' }), sig('nytimes', { kind: 'hand-commit', source: 'x NYT browser recovery', fileChange: 'modified' })])]);
  assert.deepEqual(rows.map((r) => r.cause), ['discovery-gap']);
});

test('BRO-7375: reviews the aggregator-gap sweep CREATED in opening week are first-pass misses but not hand signals', () => {
  const show = { id: 'show-y', title: 'Y', category: 'off-broadway', openingDate: '2026-11-07' };
  const commits = pm.parseGitLog('\x1ebbbbbbbb22|2026-11-08T15:00:00Z|GitHub Action|action@github.com|ingest: audit-aggregator-gap auto-ingested review-texts\nA\tshow-y/nytimes--a.json\nM\tshow-y/wsj--b.json\nA\tother/vulture--c.json\n')
    .map((c) => ({ ...c, sha: 'bbbbbbbb22' }));
  const g = og.gradeOpening({ show, commits, nowMs: Date.parse('2026-11-09T00:00:00Z') });
  assert.equal(g.signals.length, 0);
  assert.deepEqual(g.sweepFinds.map((s) => s.outletId), ['nytimes']);
  const rows = og.firstPassMisses([g]);
  assert.deepEqual(rows.map((r) => [r.outletId, r.cause, r.by]), [['nytimes', 'discovery-gap', 'sweep']]);
});

test('BRO-7375 ship-check: miss history dedupes, and a miss class with a root card stays listed below the bar', () => {
  const r = { showId: 's', outletId: 'o', category: 'off-broadway', cause: 'discovery-gap', embargoAt: iso(3) };
  assert.equal(og.mergeMissHistory([r], [r], { nowMs: NOW, gradedShows: [] }).length, 1);
  const misses = og.firstPassMisses([grade('a', 3, [sig('nytimes')])]);
  const root = card('Root', 10, { description: rc.markerLine('missed-at-first-pass:off-broadway:nytimes') });
  const snap = det.buildSnapshot({ cards: [root], ledger: {}, now: NOW, complete: true, misses });
  const cls = snap.classes.find((c) => c.kind === 'first-pass-miss');
  assert.equal(cls.rootCause, root.identifier);
  assert.deepEqual(cls.instances, ['a']);
});

test('BRO-7375 ship-check: a miss class never reads quiet when the grades were missing or stale', () => {
  const misses = og.firstPassMisses(['a', 'b', 'c'].map((id, i) => grade(id, 40 + i, [sig('wsj')])));
  const snap = det.buildSnapshot({ cards: [], ledger: {}, now: Date.now(), complete: true, misses, missesFresh: false, prevKnown: ['missed-at-first-pass:off-broadway:wsj'] });
  assert.equal(det.checkClass('missed-at-first-pass-off-broadway-wsj', true, snap), 3);
  const fresh = { ...snap, missesFresh: true };
  assert.equal(det.checkClass('missed-at-first-pass-off-broadway-wsj', true, fresh), 0);
});

test('BRO-7375: a sweep find before the embargo or in its first hours raced the poller and is not a miss', () => {
  const show = { id: 'show-z', title: 'Z', category: 'off-broadway', openingDate: '2026-11-07' };
  const emb = og.estimateEmbargoMs(show.openingDate, show.category);
  const at = (h) => new Date(emb + h * 3600e3).toISOString();
  const log = [-5, 2, 8].map((h, i) => `\x1ecccccc${i}0|${at(h)}|GitHub Action|action@github.com|ingest: audit-aggregator-gap auto-ingested review-texts\nA\tshow-z/o${i}--a.json\n`).join('');
  const commits = pm.parseGitLog(log).map((c) => ({ ...c }));
  const g = og.gradeOpening({ show, commits, nowMs: emb + 48 * 3600e3 });
  assert.deepEqual(g.sweepFinds.map((s) => s.outletId), ['o2']);
});

test('BRO-7654: the title recheck-route.js really files is an expected repeat, never a recurring class', async () => {
  const { buildRouteBatch } = await import('./recheck-route.js').then((m) => m.default || m);
  const row = (id) => ({ event: 'recheck', cardId: id, name: 'n', status: 'fail', verifyCmd: 'node scripts/x.js', detail: 'FAIL', sha: 'abc', ts: '2026-11-16T00:00:00Z' });
  const real = buildRouteBatch({ rows: [row('BRO-9001')], ledgerEntries: [], now: Date.parse('2026-11-16T12:00:00Z') });
  assert.ok(real.title, 'router produced no title; update this test to the new buildRouteBatch signature');
  assert.ok(rc.expectedRepeatReason(real.title), `router title not exempt: ${real.title}`);
  const cls = only(classesOf([20, 14, 8, 2].map((d, i) => done(`Recheck 2026-11-${String(10 + i * 2).padStart(2, '0')}: ${i + 1} done claims no longer hold on main`, d, d - 1))));
  assert.equal(cls.recurring, false);
});

test('BRO-8797: a miss class needs 28 quiet days AND a graded opening in its market; none yet is its own answer', () => {
  const key = 'missed-at-first-pass:off-broadway:wsj';
  assert.equal(det.quietDaysFor(key), 28);
  assert.equal(det.quietDaysFor('stale-gather'), 21);
  const day = 864e5;
  const last = new Date(Date.now() - 30 * day).toISOString();
  const base = { complete: true, missesFresh: true, lastSeenByKey: { [key]: last }, knownKeys: [key] };
  const at = (d) => new Date(Date.now() - d * day).toISOString().slice(0, 10);
  // No opening in the market since the last case: no opportunity yet (exit 3, not a pass).
  assert.equal(det.checkClass(key, true, { ...base, gradedOpenings: [{ showId: 'x', category: 'broadway', at: at(10) }, { showId: 'y', category: 'off-broadway', at: at(40) }] }), 3);
  // One graded opening in the market after the last case: quiet means fixed.
  assert.equal(det.checkClass(key, true, { ...base, gradedOpenings: [{ showId: 'z', category: 'off-broadway', at: at(10) }] }), 0);
  // An older snapshot without the field keeps the old answer.
  assert.equal(det.checkClass(key, true, base), 0);
  // 25 quiet days is not enough for a miss class (it would be for a 21-day class).
  assert.equal(det.checkClass(key, true, { ...base, lastSeenByKey: { [key]: new Date(Date.now() - 25 * day).toISOString() }, gradedOpenings: [] }), 1);
  // Openings come from closed review windows only, merged with the previous snapshot's.
  const merged = det.gradedOpeningsFrom({ grades: [{ showId: 'a', category: 'broadway', openingDate: at(2), windowClosed: false }, { showId: 'b', category: 'broadway', openingDate: at(9), windowClosed: true }] }, [{ showId: 'c', category: 'off-broadway', at: at(20) }], Date.now());
  assert.deepEqual(merged.map((o) => o.showId), ['c', 'b']);
});

test('BRO-8881: a class whose alert keeps firing without a new card is not quiet', () => {
  const key = 'audit outlet registry gaps';
  const at = (d) => new Date(Date.now() - d * 864e5).toISOString();
  const cond = (d) => ({ conditions: { 'test-yml:data-validation-red:audit-outlet-registry-gaps': { status: 'resolved', lastSeen: at(d) }, 'x:unrelated': { lastSeen: at(0) } } });
  const listed = { complete: true, windowDays: 30, lastSeenByKey: { [key]: at(23) }, knownKeys: [key] };
  const agedOut = { ...listed, lastSeenByKey: {} };
  for (const snap of [listed, agedOut]) {
    assert.equal(det.checkClass('audit-outlet-registry-gaps', true, snap, cond(0)), 1);
    assert.equal(det.checkClass('audit-outlet-registry-gaps', true, snap, cond(22)), 0);
    assert.equal(det.checkClass('audit-outlet-registry-gaps', true, snap, { conditions: {} }), 0);
    const e = det.earliestClassPass('audit-outlet-registry-gaps', snap, Date.now(), cond(1));
    assert.equal(Math.round((e.atMs - Date.now()) / 864e5), 20);
  }
  // A colon inside the alert's own name (a real tracked key).
  assert.equal(det.lastAlertAt('sync baseline drift', { conditions: { 'health-check:Sync: baseline drift': { lastSeen: at(2) } } }).slice(0, 10), at(2).slice(0, 10));
});

test('BRO-8797 ship-check: a miss class quiet past the 30-day window still needs a graded opening since its last case', () => {
  const key = 'missed-at-first-pass:west-end:stage';
  const day = 864e5;
  const at = (d) => new Date(Date.now() - d * day).toISOString();
  const base = { complete: true, missesFresh: true, windowDays: 30, lastSeenByKey: {}, knownKeys: [key], missLastSeenByKey: { [key]: at(45) } };
  assert.equal(det.checkClass(key, true, { ...base, gradedOpenings: [{ showId: 'b', category: 'broadway', at: at(5).slice(0, 10) }] }), 3);
  assert.equal(det.checkClass(key, true, { ...base, gradedOpenings: [{ showId: 'w', category: 'west-end', at: at(20).slice(0, 10) }] }), 0);
  // The last case carries over between runs and the newer one wins.
  const snap = det.buildSnapshot({ cards: [], ledger: null, now: Date.now(), complete: true, prevMissLastSeen: { [key]: at(45), 'missed-at-first-pass:broadway:old': at(200) } });
  assert.equal(snap.missLastSeenByKey[key].slice(0, 10), at(45).slice(0, 10));
  assert.equal(snap.missLastSeenByKey['missed-at-first-pass:broadway:old'], undefined);
});

test('BRO-8797: all-markets and text-miss classes use the same opening test', () => {
  const day = 864e5;
  const d = (n) => new Date(Date.now() - n * day).toISOString();
  const op = [{ showId: 'o', category: 'off-west-end', at: d(3).slice(0, 10) }];
  for (const key of ['missed-at-first-pass:*:wsj', 'text-missed-at-first-pass:off-west-end:tr']) {
    assert.equal(det.quietDaysFor(key), 28, key);
    const snap = { complete: true, missesFresh: true, lastSeenByKey: { [key]: d(30) }, knownKeys: [key] };
    assert.equal(det.checkClass(key, true, { ...snap, gradedOpenings: op }), 0, key);
    assert.equal(det.checkClass(key, true, { ...snap, gradedOpenings: [] }), 3, key);
  }
});

test('BRO-7654: the VERIFY line every root-cause card builder writes is a strong auto-close command for the recheck', () => {
  const core = require('./autonomous-recheck-core.js');
  const verifyOf = (desc) => (/^VERIFY: (.+)$/m.exec(desc) || [])[1];
  const plain = verifyOf(det.rootCardDescription({ key: 'done claims longer hold main', slug: det.slugOf('done claims longer hold main'), instances: ['BRO-1', 'BRO-2', 'BRO-3'], reasons: [], inWindow: 3, windowDays: 30 }));
  const miss = verifyOf(det.rootCardDescription({ kind: 'first-pass-miss', key: 'missed-at-first-pass:*:wsj', slug: det.slugOf('missed-at-first-pass:*:wsj'), outletId: 'wsj', category: 'off-broadway', instances: [], shows: [], inWindow: 3, windowDays: 30 }));
  for (const cmd of [plain, miss]) {
    assert.ok(cmd && cmd.startsWith('node scripts/recurrence-detector.js --check-class '), String(cmd));
    assert.equal(core.isStrongAutoCloseCommand(cmd), true, cmd);
  }
});
