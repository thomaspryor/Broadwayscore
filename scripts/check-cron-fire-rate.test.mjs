// BRO-8547: GitHub throttles this repo's hourly-or-denser schedules to a few runs a day. Judging a
// CRITICAL_CRONS workflow against its literal cron filed "send-welcome-emails.yml is running 3% of
// the time it should" daily (BRO-8361, BRO-8431, BRO-8514). A listed hourly-or-denser workflow is
// judged against one scheduled run per declared band; everything sparser keeps the literal cron.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { judgeBasis, criticalEntries, MIN_JUDGED_FIRES, MIN_FIRES_PER_DAY_FOR_BAND } = require('./check-cron-fire-rate.js');
const { fireRateVerdict, expectedFireTimes } = require('./lib/cron-fire-rate.js');
const { extractCrons } = require('./lib/cron-coverage');
const WF = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.github', 'workflows');
const DAYS = 14;
const yml = (f) => fs.readFileSync(path.join(WF, f), 'utf8');
const entry = (f) => criticalEntries().find((e) => e.workflow === f);
const realCronExpected = (f) => expectedFireTimes(extractCrons(yml(f)), Date.UTC(2026, 10, 16), Date.UTC(2026, 10, 30)).length;

function verdictFor(wf, actual) {
  const b = judgeBasis({ cronExpected: realCronExpected(wf), days: DAYS, entry: entry(wf), yml: yml(wf), minRatio: 0.75 });
  return { b, v: fireRateVerdict({ workflow: wf, expected: b.expected, actual, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }) };
}

// BRO-9316: send-welcome-emails opted into cron-redispatch at a 1h band (the getting-started series is due at set
// times), so it is judged on runs of any event against one per hour, at half that.
test('send-welcome-emails: judged on its 1h redispatch band once opted in (BRO-9316)', () => {
  assert.ok(entry('send-welcome-emails.yml'), 'still listed in CRITICAL_CRONS');
  assert.equal(realCronExpected('send-welcome-emails.yml'), 1344);
  const { b, v } = verdictFor('send-welcome-emails.yml', 226); // social-autopost's measured pace at the same band
  assert.equal(b.expected, DAYS * 24);
  assert.equal(b.anyEvent, true, 'redispatched runs count');
  assert.equal(v.shortfall, false);
  assert.equal(verdictFor('send-welcome-emails.yml', 100).v.shortfall, true, 'a stalled redispatch sweep still alerts');
});

test('send-welcome-emails: a dead or near-dead schedule still alerts', () => {
  assert.equal(verdictFor('send-welcome-emails.yml', 0).v.shortfall, true);
  assert.equal(verdictFor('send-welcome-emails.yml', 10).v.shortfall, true);
});

// BRO-9481: process-feedback opted into cron-redispatch at a 1h band (its */10 cron landed 44 runs in 14 days, so
// reader feedback waited 10-16h). It is now judged on runs of any event against one per hour, at half that, so the
// old 44-run pace is a shortfall by design and a healthy redispatched pace passes.
test('cousin: process-feedback is judged on its 1h redispatch band once opted in (BRO-9481)', () => {
  const { b, v } = verdictFor('process-feedback.yml', 226);
  assert.equal(b.anyEvent, true, 'redispatched runs count');
  assert.equal(b.expected, DAYS * 24);
  assert.equal(v.shortfall, false);
  assert.equal(verdictFor('process-feedback.yml', 44).v.shortfall, true, 'the old throttled pace now alerts');
});

test('money-signup-notify: judged on its 1h redispatch band (BRO-9481)', () => {
  assert.ok(entry('money-signup-notify.yml'), 'listed in CRITICAL_CRONS');
  const { b, v } = verdictFor('money-signup-notify.yml', 226);
  assert.deepEqual([b.anyEvent, b.expected, v.shortfall], [true, DAYS * 24, false]);
});

test('unlisted workflow firing 3+/day is judged on one run a day (BRO-8364)', () => {
  const b = judgeBasis({ cronExpected: 168, days: DAYS, entry: undefined, yml: '', minRatio: 0.75 });
  assert.deepEqual(b, { expected: DAYS, anyEvent: false, minRatio: 0.75, basis: 'daily-floor' });
});

test('class guard: throttled unlisted crons (evidence-review-catchup 32/168, audit-reverse-discovery 26/56, enrich-reviews 28/58) do not alert, a dead one still does', () => {
  for (const [expected, actual] of [[168, 32], [56, 26], [58, 28]]) {
    const b = judgeBasis({ cronExpected: expected, days: DAYS, entry: undefined, yml: '', minRatio: 0.75 });
    assert.equal(fireRateVerdict({ workflow: 'w.yml', expected: b.expected, actual, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, false, `${actual}/${expected} should pass`);
  }
  const dead = judgeBasis({ cronExpected: 168, days: DAYS, entry: undefined, yml: '', minRatio: 0.75 });
  assert.equal(fireRateVerdict({ workflow: 'w.yml', expected: dead.expected, actual: 3, cancelled: 0, minRatio: dead.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, true, '3 runs in 14 days must still alert');
});

test('daily-floor boundary: 10 of 14 runs alerts, 11 passes (0.75 x 14 = 10.5)', () => {
  const b = judgeBasis({ cronExpected: 168, days: DAYS, entry: undefined, yml: '', minRatio: 0.75 });
  assert.equal(fireRateVerdict({ workflow: 'w.yml', expected: b.expected, actual: 10, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, true);
  assert.equal(fireRateVerdict({ workflow: 'w.yml', expected: b.expected, actual: 11, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, false);
});

test('unlisted workflow sparser than 3/day keeps the literal cron', () => {
  const b = judgeBasis({ cronExpected: 28, days: DAYS, entry: undefined, yml: '', minRatio: 0.75 });
  assert.equal(b.basis, 'cron');
  assert.equal(b.expected, 28);
});

test('sparser than hourly keeps the literal cron: twice-daily losing 70% still alerts', () => {
  const e = { workflow: 'x.yml', maxHours: 36 };
  const twiceDaily = judgeBasis({ cronExpected: 28, days: DAYS, entry: e, yml: '', minRatio: 0.75 });
  assert.equal(twiceDaily.basis, 'cron');
  assert.equal(fireRateVerdict({ workflow: 'x.yml', expected: twiceDaily.expected, actual: 8, cancelled: 0, minRatio: 0.75 }).shortfall, true);
  assert.equal(judgeBasis({ cronExpected: 2, days: DAYS, entry: { workflow: 'w.yml', maxHours: 192 }, yml: '', minRatio: 0.75 }).basis, 'cron');
});

test('band floor never drops below the judge minimum', () => {
  const b = judgeBasis({ cronExpected: 336, days: DAYS, entry: { workflow: 'x.yml', maxHours: 200 }, yml: '', minRatio: 0.75 });
  assert.equal(b.expected, MIN_JUDGED_FIRES);
  assert.equal(fireRateVerdict({ workflow: 'x.yml', expected: b.expected, actual: 0, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, true);
});

test('redispatch opt-in is unchanged: any-event runs, ratio <= 0.5, band floor', () => {
  const opted = judgeBasis({ cronExpected: 1344, days: DAYS, entry: { workflow: 'y.yml', maxHours: 12 },
    yml: 'on:\n  workflow_dispatch:\n    inputs:\n      redispatched:\n        type: boolean\n', minRatio: 0.75 });
  assert.deepEqual(opted, { expected: 28, anyEvent: true, minRatio: 0.5, basis: 'redispatch-band:12h' });
});

test('real registry: band basis exactly for opted-in or 3+/day crons', () => {
  let checked = 0;
  for (const e of criticalEntries()) {
    const f = path.join(WF, e.workflow);
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    let cronExpected;
    try { cronExpected = realCronExpected(e.workflow); } catch { continue; }
    if (!cronExpected) continue;
    const b = judgeBasis({ cronExpected, days: DAYS, entry: e, yml: text, minRatio: 0.75 });
    const opted = /^\s+redispatched\s*:\s*$/m.test(text);
    const wantBand = opted || cronExpected >= DAYS * MIN_FIRES_PER_DAY_FOR_BAND;
    assert.equal(b.basis !== 'cron', wantBand, `${e.workflow} (${cronExpected} fires) basis ${b.basis}`);
    checked++;
  }
  assert.ok(checked > 20, `registry parsed (${checked} entries)`);
});

test('CRITICAL_CRONS lists each workflow once (judgeBasis takes the first entry)', () => {
  const seen = new Map();
  for (const e of criticalEntries()) seen.set(e.workflow, (seen.get(e.workflow) || 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
});

// BRO-8612: mirror-to-gitlab.yml (every 6h, 56 fires/14d) landed 59-66% under GitHub's throttling and
// re-filed "running N% of the time it should" four times (BRO-8371, 8373, 8558, 8590).
test('mirror-to-gitlab: 33 of 56 scheduled runs (59%, the BRO-8590 measurement) is not a shortfall', () => {
  assert.ok(entry('mirror-to-gitlab.yml'), 'still listed in CRITICAL_CRONS');
  assert.equal(realCronExpected('mirror-to-gitlab.yml'), 56);
  const { b, v } = verdictFor('mirror-to-gitlab.yml', 33);
  assert.equal(b.basis, 'critical-band:18h');
  assert.equal(v.shortfall, false);
});

test('mirror-to-gitlab: a dead or near-dead schedule still alerts', () => {
  assert.equal(verdictFor('mirror-to-gitlab.yml', 0).v.shortfall, true);
  assert.equal(verdictFor('mirror-to-gitlab.yml', 6).v.shortfall, true);
});

// Class guard: every CRITICAL_CRONS workflow at 4+ fires/day that is not opted into redispatch must be
// judged on its band, never the literal cron. Reverting the threshold to hourly-or-denser fails this.
test('threshold constant stays at 3/day (BRO-8612)', () => assert.equal(MIN_FIRES_PER_DAY_FOR_BAND, 3));

test('class guard: every listed 3+/day cron is judged on its band, not the literal cron', () => {
  const bad = [];
  for (const e of criticalEntries()) {
    let n; try { n = realCronExpected(e.workflow); } catch { continue; }
    if (n < DAYS * 3) continue; // hardcoded: the constant must not move with the guard
    const b = judgeBasis({ cronExpected: n, days: DAYS, entry: e, yml: yml(e.workflow), minRatio: 0.75 });
    if (b.basis === 'cron') bad.push(e.workflow);
  }
  assert.deepEqual(bad, []);
});

// BRO-9755: class guard. A rolling 14-day count cannot clear for days after a fix lands, and each new percent in the
// row title filed a new card (BRO-8360 2%, BRO-8513 2%, BRO-9716 31%). Reverting recoveringWindow brings these red.
const { recoveringWindow } = require('./lib/cron-fire-rate.js');
const { RECENT_DAYS } = require('./check-cron-fire-rate.js');
test('recovering window: process-feedback at ~18 runs a day (real Dec 17-22 pace) is catching up, not short (BRO-9755)', () => {
  const b = judgeBasis({ cronExpected: realCronExpected('process-feedback.yml'), days: DAYS, entry: entry('process-feedback.yml'), yml: yml('process-feedback.yml'), minRatio: 0.75 });
  assert.equal(fireRateVerdict({ workflow: 'process-feedback.yml', expected: b.expected, actual: 141, cancelled: 0, minRatio: b.minRatio, minExpected: MIN_JUDGED_FIRES }).shortfall, true, '14d count alone still short');
  assert.equal(recoveringWindow({ expectedPerDay: b.expected / DAYS, days: DAYS, lastDayActual: 18, recentActual: 18 * RECENT_DAYS, recentDays: RECENT_DAYS, minRatio: b.minRatio }), true);
});
test('recovering window: a stalled or dead sweep still alerts (BRO-9755)', () => {
  const a = { expectedPerDay: 24, recentDays: RECENT_DAYS, minRatio: 0.5 };
  assert.equal(recoveringWindow({ ...a, recentActual: 3 }), false, '1 run a day (the old throttled pace)');
  assert.equal(recoveringWindow({ ...a, recentActual: 0 }), false);
  assert.equal(recoveringWindow({ ...a, recentActual: null }), false, 'API failure never excuses a shortfall');
  assert.equal(recoveringWindow({ ...a, recentActual: 35 }), false, '36 is the 0.5 x 72 floor');
  assert.equal(recoveringWindow({ ...a, recentActual: 36 }), true);
});
test('recovering window: a sweep that died mid-window, or a short --days, never reads as recovering (BRO-9755 review)', () => {
  const a = { expectedPerDay: 24, recentDays: RECENT_DAYS, minRatio: 0.5, days: DAYS };
  assert.equal(recoveringWindow({ ...a, recentActual: 40, lastDayActual: 0 }), false, 'ran 40 in 3d then nothing in the last day');
  assert.equal(recoveringWindow({ ...a, recentActual: 40, lastDayActual: null }), false);
  assert.equal(recoveringWindow({ ...a, recentActual: 40, lastDayActual: 12 }), true);
  assert.equal(recoveringWindow({ ...a, days: 1, recentActual: 40, lastDayActual: 12 }), false, '--days=1 would look outside the judged window');
});
test('wiring: main() applies the guard only to redispatch rows and never resolves while recovering', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-cron-fire-rate.js'), 'utf8');
  assert.match(src, /verdict\.shortfall && basis\.anyEvent/);
  assert.match(src, /else if \(r\.recovering\) \{/);
  assert.match(src, /lastDayActual/);
});
