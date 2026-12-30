// BRO-9840: a digest problem that goes quiet for a morning is not fixed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const h = require('./health-row-history.js');
const { decideWaitingCard, rowOfCard } = require('./health-row-waiting-cards.js');
const { rowAbsentCheckCmd } = require('./health-row-check-cmd.js');
const { addRowReturns, fixOutcomes } = require('../recurrence-detector.js');
const render = require('./autonomous-email-render.js');
const { planAutofix, buildCardNotes } = require('./digest-autofix.js');

const DAY = 86400000;
const ROOT = path.join(import.meta.dirname, '..', '..');
const ROW = 'Data quality: cross-outlet attribution drift';
const NOW = Date.now();
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const warn = (name = ROW, extra = {}) => ({ name, status: 'warn', message: 'x', ...extra });
/** One run a day; `on` says on which days-ago the row was listed. */
const replay = (on, from = 60, to = 0) => {
  let hist = {};
  for (let d = from; d >= to; d--) hist = h.updateRowHistory(hist, on(d) ? [warn()] : [], iso(d));
  return hist;
};
const runCheck = (snap, row = ROW, env = {}) => {
  const file = path.join(makeTmpDir(after, 'rowhist-'), 's.json');
  fs.writeFileSync(file, JSON.stringify({ generatedAt: iso(0), errors: [], warns: [], ...snap }));
  return spawnSync('node', rowAbsentCheckCmd(row).split(' ').slice(1), { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HEALTH_SNAPSHOT_OVERRIDE: file, ...env } });
};

test('a gap counts as a return only when runs saw the row gone for 36h', () => {
  const rec = h.rowRecord(replay((d) => d > 50 || (d < 40 && d > 35) || d === 33), ROW);
  assert.equal(rec.times, 3);
  assert.equal(h.rowRecord(replay((d) => d !== 30), ROW).times, 1, 'missing from one daily run is the same appearance');
  let hist = h.updateRowHistory({}, [warn()], iso(3));
  hist = h.updateRowHistory(hist, [], iso(2.9));
  hist = h.updateRowHistory(hist, [warn()], iso(2));
  assert.equal(h.rowRecord(hist, ROW).times, 1, 'gone for under 36h is the same appearance');
});

test('a check that did not run says nothing: its row is neither back nor gone', () => {
  const start = h.updateRowHistory({}, [warn()], iso(10));
  for (const silent of [{ name: ROW, status: 'pass', message: 'Skipped (off-season)' }, { name: `${ROW} (unmeasurable here)`, status: 'warn', unmeasurable: true }]) {
    let hist = start;
    for (let d = 9; d >= 0; d--) hist = h.updateRowHistory(hist, [silent], iso(d));
    assert.equal(hist[h.historyKey(ROW)].absentSince, undefined);
    assert.ok(h.quietWait(hist, ROW, NOW + 60 * DAY, {}), '60 unmeasured days are not a fix');
    assert.equal(h.justConfirmed(hist, ROW, h.rowRecord(hist, ROW).quietUntilMs + 1), false);
  }
  const reports = h.updateRowHistory(start, [{ name: ROW, status: 'pass', message: 'ok' }], iso(9));
  assert.equal(h.quietWait(reports, ROW, NOW + 60 * DAY, {}), null);
  assert.ok(h.quietWait(h.updateRowHistory(reports, [], iso(8)), ROW, NOW + 60 * DAY, {}), 'a check that normally reports and is missing (crashed) did not measure it');
  assert.ok(h.updateRowHistory(start, [], iso(5))[h.historyKey(ROW)].absentSince);
});

test('the acceptance check does not pass on one quiet morning, and does after 21 days', () => {
  const quiet = runCheck({ rowHistory: replay((d) => d > 5) });
  assert.equal(quiet.status, 3, quiet.stderr);
  assert.match(quiet.stderr, /TOO EARLY[\s\S]*Close it the same day/);
  assert.doesNotMatch(quiet.stderr, /RECHECK-AFTER: \d/, 'BRO-10359: it hands out no date to park on');
  assert.ok(require('./quiet-wait.js').failsOnlyOnClock(quiet.stderr), 'the nightly recheck reads this as the clock, not a failure');
  assert.equal(runCheck({ rowHistory: replay((d) => d > 22) }).status, 0);
  assert.equal(runCheck({ rowHistory: replay((d) => d > 5), warns: [{ name: ROW }] }).status, 1);
  assert.equal(runCheck({ rowHistory: replay((d) => d > 5) }, 'Data quality: never seen before').status, 0, 'never listed: nothing owed');
  assert.equal(runCheck({ rowHistory: replay((d) => d > 5) }, ROW, { HEALTH_ROW_QUIET_DISABLED: '1' }).status, 0);
});

test('internal rows keep the old rule', () => {
  const name = 'Infra: worktree GC log';
  const hist = h.updateRowHistory({}, [warn(name)], iso(2));
  assert.equal(h.quietWait(hist, name, NOW, {}), null);
  const mac = 'Stuck pipeline items';
  assert.equal(h.quietWait(h.updateRowHistory({}, [warn(mac)], iso(2)), mac, NOW, {}), null, 'CI history cannot judge a row only the Mac measures');
});

test('the recheck date helper knows when this check can pass, and only from a fresh snapshot', () => {
  const ask = (snap) => {
    const file = path.join(makeTmpDir(after, 'rowhist-'), 's.json');
    fs.writeFileSync(file, JSON.stringify({ generatedAt: iso(0), errors: [], warns: [], ...snap }));
    const r = spawnSync('node', ['-e', `console.log(JSON.stringify(require('./scripts/lib/recheck-earliest-pass.js').earliestPassFor(${JSON.stringify(rowAbsentCheckCmd(ROW))})))`], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, HEALTH_SNAPSHOT_OVERRIDE: file } });
    return JSON.parse(r.stdout.trim().split('\n').pop());
  };
  const rowHistory = replay((d) => d > 5);
  assert.equal(ask({ rowHistory }).atMs, h.rowRecord(rowHistory, ROW).quietUntilMs);
  assert.equal(ask({ rowHistory, warns: [{ name: ROW }] }), null);
  assert.equal(ask({ rowHistory, generatedAt: iso(4) }), null);
});

test('only a CI-measured problem is ever announced as fixed, on the day its wait ends', () => {
  const hist = replay((d) => d > 21, 60, 0);
  const end = h.rowRecord(hist, ROW).quietUntilMs;
  assert.equal(h.justConfirmed(hist, ROW, end - 1), false);
  assert.equal(h.justConfirmed(hist, ROW, end + 1), true);
  assert.equal(h.justConfirmed(hist, ROW, end + DAY), false);
  const mac = h.updateRowHistory(h.updateRowHistory({}, [warn('Stuck pipeline items')], iso(30)), [], iso(29));
  assert.equal(h.justConfirmed(mac, 'Stuck pipeline items', h.rowRecord(mac, 'Stuck pipeline items').quietUntilMs + 1), false);
  assert.ok(Object.keys(h.historyOf({ rowHistory: {} })).length > 100, 'the committed seed is there and an empty history falls back to it');
});

const issue = (over = {}) => ({ identifier: 'BRO-1', state: { name: 'Paused' }, description: `## Acceptance criteria\n\`${rowAbsentCheckCmd(ROW)}\` passes.`, ...over });
const stamp = (daysAgo, dueInDays) => ({ body: `Paused.\nRECHECK-AFTER: ${iso(-dueInDays).slice(0, 10)}`, createdAt: iso(daysAgo) });

test('a paused card goes back to a worker the day its problem returns, once', () => {
  const history = replay((d) => d > 20 || d < 1);
  const base = { issue: issue(), comments: [stamp(15, 10)], snapshot: { warns: [{ name: ROW }] }, history, nowMs: NOW };
  assert.equal(rowOfCard(issue().description), ROW);
  assert.equal(decideWaitingCard(base).action, 'handoff');
  const { RECHECK_HANDOFF_MARKER } = require('./recheck-stamp.js');
  assert.equal(decideWaitingCard({ ...base, comments: [stamp(15, 10), { body: `${RECHECK_HANDOFF_MARKER}\nx`, createdAt: iso(1) }] }), null);
  const oneDay = replay((d) => d !== 14);
  assert.equal(h.rowRecord(oneDay, ROW).times, 1);
  assert.equal(decideWaitingCard({ ...base, history: oneDay }).action, 'handoff', 'gone for a single day, then back');
  assert.equal(decideWaitingCard({ ...base, history: replay(() => true) }), null, 'never went away: its date decides');
  assert.equal(decideWaitingCard({ ...base, issue: issue({ state: { name: 'In Progress' } }) }), null);
});

test('a card that only waits for the quiet days goes to a worker to be proven today, once (BRO-10359)', () => {
  const history = replay((d) => d > 5);
  const waits = { ...stamp(6, 14), body: `${stamp(6, 14).body}\nNeeds 21 quiet days.` };
  const ask = (comments) => decideWaitingCard({ issue: issue(), comments, snapshot: {}, history, nowMs: NOW });
  const d = ask([waits]);
  assert.equal(d.action, 'handoff');
  assert.match(d.ask, /Close it the same day/);
  const { RECHECK_HANDOFF_MARKER } = require('./recheck-stamp.js');
  assert.equal(ask([waits, { body: `${RECHECK_HANDOFF_MARKER}\nx`, createdAt: iso(1) }]), null, 'once per wait');
  assert.equal(ask([{ ...waits, body: 'Paused until the first preview.\nRECHECK-AFTER: 2027-01-20' }]), null, 'a wait for an event keeps its date');
});

test('a return on a still-open card counts against the fix even though no card was filed', () => {
  const rc = require('./recurrence-classes.js');
  const key = rc.cardClassKey({ title: `BSC Daily: ${ROW}` });
  const history = replay((d) => d > 40 || d === 6 || d === 5);
  const root = { identifier: 'BRO-9', state: { type: 'started', name: 'Paused' }, description: `root-cause-class: v1:${key}`, comments: [{ body: 'Landed on main https://github.com/x/y/commit/abcdef1234567', createdAt: iso(28) }] };
  const snap = { knownKeys: [key], lastSeenByKey: {}, classes: [] };
  assert.equal(fixOutcomes([root], snap, NOW, {}).held, 1, 'without the row history the fix reads as held');
  const times = {};
  assert.equal(addRowReturns(snap, times, [], history, NOW, new Set()), 1);
  const out = fixOutcomes([root], snap, NOW, times);
  assert.equal(out.held, 0);
  assert.equal(out.cameBack, 1);
  const filed = [{ identifier: 'BRO-5', title: `BSC Daily: ${ROW}`, createdAt: iso(4) }];
  assert.equal(addRowReturns({ knownKeys: [key], lastSeenByKey: {} }, {}, filed, history, NOW, new Set()), 0, 'a return with its own card is not counted twice');
  assert.equal(addRowReturns({ knownKeys: [], lastSeenByKey: {} }, {}, [], history, NOW, new Set()), 0, 'never starts a class');
});

test('the email says a problem has come back, and does not call a quiet morning fixed', () => {
  assert.match(render.renderHandledList({ visitorHandledItems: [{ plain: 'P', since: 'Dec 18', sinceDays: 5, times: 6, firstEver: 'Oct 21' }] }), /since Dec 18, 6th time since Oct 21/);
  assert.doesNotMatch(render.renderHandledList({ visitorHandledItems: [{ plain: 'P', since: 'Dec 18', sinceDays: 5 }] }), / time since /);
});

test('the card for a returning problem carries its past dates', () => {
  const health = { errors: [{ ...warn(), firstSeen: iso(4) }], warns: [], rowHistory: replay((d) => d > 40 || d < 5) };
  const notes = buildCardNotes(planAutofix({ health, tasks: [] })[0]);
  assert.match(notes, /keeps coming back[\s\S]*2 separate times/);
  assert.match(notes, /Close it the same day/);
  assert.doesNotMatch(notes, /pause (?:this|the) card with/i);
  const { extractVerifyCmd } = require('./autonomous-verify-cmd.js');
  const { isSafeCheckCommand } = require('./verify-gate.js');
  const v = extractVerifyCmd(notes, isSafeCheckCommand);
  assert.ok(JSON.stringify(v).includes('check-health-row-absent.js'), 'the acceptance command is still the one that arms');
});
