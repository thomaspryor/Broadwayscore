/**
 * getBroadwayDuration counts whole months elapsed. It used to subtract month
 * numbers, so a tour that launched Sept 19 read "1 month on tour" on Oct 4
 * (BRO-4601). Calls the real exported function (CLAUDE.md rule 15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBroadwayDuration, getRunLength, getTimeRunning } from '../../src/lib/date-utils';

const OWN_MONTH_MATH = /get(?:UTC)?Month\(\)[^;\n]*-[^;\n]*get(?:UTC)?Month\(\)|\b30\.44?\b|\)\s*\*\s*12\s*\+/;

function at(now: string, fn: () => void) {
  test.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
  try { fn(); } finally { test.mock.timers.reset(); }
}

test('15 days in is "Just opened", not "1 month"', () => {
  at('2026-10-04T12:00:00Z', () => assert.equal(getBroadwayDuration('2026-09-19', 'on tour'), 'Just opened'));
});

test('a month is reached on the same day of the next month', () => {
  at('2026-10-19T12:00:00Z', () => assert.equal(getBroadwayDuration('2026-09-19', 'on tour'), '1 month on tour'));
  at('2026-10-18T12:00:00Z', () => assert.equal(getBroadwayDuration('2026-09-19', 'on tour'), 'Just opened'));
});

test('years still roll over on whole months', () => {
  at('2026-10-04T12:00:00Z', () => assert.equal(getBroadwayDuration('2024-09-26'), '2 years on Broadway'));
  at('2026-10-04T12:00:00Z', () => assert.equal(getBroadwayDuration('2025-10-01'), '1 year on Broadway'));
  at('2026-10-04T12:00:00Z', () => assert.equal(getBroadwayDuration('2024-08-01'), '2+ years on Broadway'));
});

// BRO-10434: closed runs and the compare table had their own month arithmetic,
// so fixing the open-run line above left both wrong.
test('a closed run counts whole months, not calendar months touched', () => {
  assert.equal(getRunLength('2026-09-29', '2026-11-08', 'precise'), '1 month'); // Degenerates, 40 days
  assert.equal(getRunLength('2026-06-30', '2026-07-01', 'precise'), 'less than a month');
  assert.equal(getRunLength('2026-09-29', '2026-10-29', 'precise'), '1 month');
  assert.equal(getRunLength('2024-05-20', '2026-05-19', 'precise'), '1 year, 11 months');
  assert.equal(getRunLength('2024-05-20', '2026-05-20', 'precise'), '2 years');
  assert.equal(getRunLength('2026-06-30', '2026-07-01', 'short'), '<1mo');
  assert.equal(getRunLength('2024-05-20', '2026-05-19', 'short'), '1+yr');
  assert.equal(getRunLength('2024-05-20', '2026-05-19', 'compact', 'on Broadway'), '1+ year on Broadway');
  assert.equal(getRunLength('2026-01-31', '2026-02-28', 'precise'), '1 month'); // month end
  assert.equal(getRunLength('2026-01-31', '2026-02-27', 'precise'), 'less than a month');
  assert.equal(getRunLength('2024-02-29', '2025-02-28', 'precise'), '1 year');
  assert.equal(getRunLength('2026-07-01', '2026-06-30', 'precise'), null);
  assert.equal(getRunLength('2026-07-01', 'nope', 'precise'), null);
});

test('the compare table: one month in reads "1 month", an anniversary is a full year', () => {
  assert.equal(getTimeRunning('2026-11-10', '2026-12-31'), '1 month'); // was "< 1 month" until day 61
  assert.equal(getTimeRunning('2026-12-10', '2026-12-31'), '< 1 month');
  assert.equal(getTimeRunning('2025-12-31', '2026-12-31'), '1 year');
  assert.equal(getTimeRunning('2015-08-06', '2026-12-31'), '11 years');
  assert.equal(getTimeRunning('2027-01-01', '2026-12-31'), null);
});

test('run lengths do not depend on the machine time zone', () => {
  const saved = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Europe/London', 'Asia/Tokyo']) {
      process.env.TZ = tz;
      // Local getters read Mar 1 as Feb 29 west of Greenwich, making this a month.
      assert.equal(getRunLength('2020-03-01', '2020-03-30', 'precise'), 'less than a month', tz);
    }
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});

// Class guard: a new "how long" label must use wholeMonthsBetween. Subtracting
// getMonth() values, or dividing days by 30.44, is how each copy went wrong.
test('no display code does its own month arithmetic', () => {
  const root = join(import.meta.dirname, '../../src');
  // Weeks-to-recoup as "about N months": rounds a week count, not a date span.
  // stats/parse counts between "YYYY-MM" keys, which have no day to compare.
  const allowed = new Set(['lib/investment-topics.ts', 'lib/stats/parse.ts', 'lib/date-utils.ts']);
  const bad = (readdirSync(root, { recursive: true }) as string[])
    .filter((f) => /\.[jt]sx?$/.test(f) && !allowed.has(f))
    .filter((f) => OWN_MONTH_MATH.test(readFileSync(join(root, f), 'utf8')));
  assert.deepEqual(bad, [], 'use wholeMonthsBetween from src/lib/date-utils');
});

test('the month-arithmetic guard catches the shapes that shipped', () => {
  assert.match('(close.getFullYear() - open.getFullYear()) * 12 + (close.getMonth() - open.getMonth())', OWN_MONTH_MATH);
  assert.match('Math.floor((now.getTime() - open.getTime()) / (30.44 * 24 * 60 * 60 * 1000))', OWN_MONTH_MATH);
  assert.match('(now.getUTCFullYear() - oy) * 12 + (now.getUTCMonth() + 1 - om)', OWN_MONTH_MATH);
  assert.doesNotMatch('d.setMonth(d.getMonth() - 12)', OWN_MONTH_MATH);
});
