// BRO-8547: GitHub throttles this repo's sub-hourly schedules to a few runs a day. Judging a
// CRITICAL_CRONS workflow against its literal cron filed "send-welcome-emails.yml is running 3% of
// the time it should" daily (BRO-8361, BRO-8431, BRO-8514). A listed workflow is judged against one
// run per declared band; an unlisted one keeps the literal cron.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { judgeBasis, criticalEntries } = require('./check-cron-fire-rate.js');
const { fireRateVerdict } = require('./lib/cron-fire-rate.js');
const WF = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
const yml = (f) => fs.readFileSync(path.join(WF, f), 'utf8');
const entry = (f) => criticalEntries().find((e) => e.workflow === f);

function verdictFor(wf, cronExpected, actual, days = 14) {
  const b = judgeBasis({ cronExpected, days, entry: entry(wf), yml: yml(wf), minRatio: 0.75 });
  return { b, v: fireRateVerdict({ workflow: wf, expected: b.expected, actual, cancelled: 0, minRatio: b.minRatio }) };
}

test('send-welcome-emails: 44 throttled runs in 14 days (the BRO-8514 measurement) is not a shortfall', () => {
  assert.ok(entry('send-welcome-emails.yml'), 'still listed in CRITICAL_CRONS');
  const { b, v } = verdictFor('send-welcome-emails.yml', 1344, 44);
  assert.equal(b.expected, Math.floor((14 * 24) / 13));
  assert.equal(b.anyEvent, false, 'not opted into redispatch: scheduled runs only');
  assert.equal(v.shortfall, false);
});

test('send-welcome-emails: a dead schedule still alerts', () => {
  assert.equal(verdictFor('send-welcome-emails.yml', 1344, 0).v.shortfall, true);
  assert.equal(verdictFor('send-welcome-emails.yml', 1344, 10).v.shortfall, true);
});

test('cousin: process-feedback */10 (44 of 2,016) is judged on its 12h band', () => {
  assert.equal(verdictFor('process-feedback.yml', 2016, 44).v.shortfall, false);
});

test('unlisted workflow keeps the literal cron expectation', () => {
  const b = judgeBasis({ cronExpected: 168, days: 14, entry: undefined, yml: '', minRatio: 0.75 });
  assert.deepEqual(b, { expected: 168, anyEvent: false, minRatio: 0.75, basis: 'cron' });
});

test('daily and weekly listed crons keep the literal (tighter) expectation', () => {
  const e = { workflow: 'x.yml', maxHours: 36 };
  assert.equal(judgeBasis({ cronExpected: 14, days: 14, entry: e, yml: '', minRatio: 0.75 }).basis, 'cron');
  const weekly = judgeBasis({ cronExpected: 2, days: 14, entry: { workflow: 'w.yml', maxHours: 192 }, yml: '', minRatio: 0.75 });
  assert.deepEqual(weekly, { expected: 2, anyEvent: false, minRatio: 0.75, basis: 'cron' });
});

test('band floor never drops a sub-daily cron below the judge minimum', () => {
  const b = judgeBasis({ cronExpected: 18, days: 14, entry: { workflow: 'x.yml', maxHours: 110 }, yml: '', minRatio: 0.75 });
  assert.equal(b.expected, 4);
  assert.equal(fireRateVerdict({ workflow: 'x.yml', expected: b.expected, actual: 0, cancelled: 0, minRatio: b.minRatio }).shortfall, true);
});

test('redispatch opt-in is unchanged: any-event runs, ratio <= 0.5, band floor', () => {
  const opted = judgeBasis({ cronExpected: 1344, days: 14, entry: { workflow: 'y.yml', maxHours: 12 },
    yml: 'on:\n  workflow_dispatch:\n    inputs:\n      redispatched:\n        type: boolean\n', minRatio: 0.75 });
  assert.deepEqual(opted, { expected: 28, anyEvent: true, minRatio: 0.5, basis: 'redispatch-band:12h' });
});

test('every sub-daily CRITICAL_CRONS workflow is judged on its band, never the literal cron', () => {
  let checked = 0;
  for (const e of criticalEntries()) {
    const f = path.join(WF, e.workflow);
    if (!fs.existsSync(f)) continue;
    const b = judgeBasis({ cronExpected: 100000, days: 14, entry: e, yml: fs.readFileSync(f, 'utf8'), minRatio: 0.75 });
    assert.match(b.basis, /^(critical|redispatch)-band:/, e.workflow);
    checked++;
  }
  assert.ok(checked > 20, `registry parsed (${checked} entries)`);
});

test('CRITICAL_CRONS lists each workflow once (judgeBasis takes the first entry)', () => {
  const seen = new Map();
  for (const e of criticalEntries()) seen.set(e.workflow, (seen.get(e.workflow) || 0) + 1);
  assert.deepEqual([...seen].filter(([, n]) => n > 1), []);
});
