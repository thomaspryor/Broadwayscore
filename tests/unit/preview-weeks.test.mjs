// BRO-5002: preview weeks already in the weekly grosses are not estimated
// again. require()s the real helper and model (§15).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { previewWeeksFromWeekly, completeGrossCalendar } = require('../../scripts/lib/preview-weeks');
const { calculateRecoupment, buildWeeklySchedule } = require('../../scripts/lib/recoupment-model');

// Week-ending Sundays from first preview (2025-03-02 week) through 30 weeks.
function sundays(from, n) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  for (let i = 0; i < n; i++) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 7); }
  return out;
}

describe('BRO-9964: an opening week can include the last previews', () => {
  const show = { slug: 'fixture', category: 'broadway', status: 'closed', title: 'Example', type: 'musical',
    previewsStartDate: '2024-04-01', openingDate: '2024-04-21', closingDate: '2024-05-26' };
  const comm = { capitalization: 10_000_000, weeklyRunningCost: 600_000 };
  const dates = sundays('2024-04-07', 8);
  const weekly = Object.fromEntries(dates.map((d, i) => [d, { gross: 850_000 + i, performances: 8 }]));
  const total = { gross: 6_800_028, performances: 64 };
  const opt = { previewsFromWeekly: true, reconcilePreviews: true };
  const run = (s = show, g = total, w = weekly, opts = {}) => calculateRecoupment(s, comm, g, w, opts);
  const schedule = (s, opts, n = 3, weeks = 8) => buildWeeklySchedule(s, total, weekly, n, weeks, [], opts);

  test('default stays the same. In the trial only the invented week disappears, with no replacement filler', () => {
    const live = run();
    assert.equal(live.totalRunWeeks, 9);
    assert.ok(live.scheduleGross > total.gross);
    assert.deepEqual(run(show, total, weekly, { reconcilePreviews: false }), live);
    const corrected = run(show, total, weekly, opt);
    assert.equal(corrected.totalRunWeeks, 8);
    assert.equal(corrected.scheduleGross, total.gross);
    assert.match(corrected.warnings.join(' '), /preview.*complete/i);
    assert.deepEqual(run(), live);
  });

  test('a Saturday or Sunday opening and a midweek close preserve every actual sale and its classification', () => {
    for (const openingDate of ['2024-04-20', '2024-04-21']) {
      const s = { ...show, openingDate, closingDate: '2024-05-23' };
      const base = schedule(s, { previewsFromWeekly: true });
      const trial = schedule(s, opt);
      assert.equal(base[0]._source, 'preview-estimate');
      assert.deepEqual(trial, base.slice(1));
      assert.deepEqual(trial.map(w => w.date), dates);
      assert.ok(trial.every(w => w._source === 'weekly-history'));
      assert.equal(trial.filter(w => w.isPreview).length, 2);
      assert.equal(trial[2].isPreview, false);
      assert.equal(run(s, total, weekly, opt).totalRunWeeks, 8);
    }
  });

  test('require a past final Sunday, whole UTC days, one market and a closed, ordered run', () => {
    const check = (change, now) => completeGrossCalendar({ ...show, ...change }, total, weekly, now);
    assert.equal(check({}, Date.parse('2024-05-26T23:59:59Z')), false);
    assert.equal(check({}, Date.parse('2024-05-27T00:00:00Z')), true);
    for (const change of [
      { category: 'west-end' }, { status: 'open' }, { status: null }, { closingDate: '2098-10-11' },
      { openingDate: '2024-04-01' }, { openingDate: '2024-05-27' }, { closingDate: null },
      { openingDate: '2024-04-31' }, { previewsStartDate: null }, { previewsStartDate: '2024-04-01Z' },
      { previewsStartDate: '2024-04-09' }, { closingDate: '2024-05-19' }, { closingDate: '2024-06-02' },
    ]) assert.equal(check(change), false, JSON.stringify(change));
  });

  test('matching totals without matching weeks and totals made from the same weekly data cannot qualify', () => {
    const check = (g, w = weekly) => completeGrossCalendar(show, g, w);
    assert.equal(check({ ...total, gross: total.gross + 1 }), true);
    assert.equal(check({ ...total, gross: total.gross - 1.01 }), false);
    for (const g of [null, { ...total, fromWeekly: true }, { gross: '6800028' }, { gross: Infinity }]) {
      assert.equal(check(g), false);
    }
    const missing = { ...weekly };
    delete missing[dates[1]];
    assert.equal(check(total, { ...missing, '2024-04-15': weekly[dates[1]] }), false);
    assert.equal(check(total, { ...missing, '2024-03-31': weekly[dates[1]] }), false);
    assert.equal(check({ gross: total.gross - weekly[dates[1]].gross }, missing), false);
    for (const gross of [0, -1, NaN, null, '850001', Infinity]) {
      assert.equal(check({ gross: total.gross - weekly[dates[1]].gross + Number(gross) },
        { ...missing, [dates[1]]: { gross } }), false);
    }
    assert.equal(check(total, Object.fromEntries(Object.entries(weekly).reverse())), true);
    assert.equal(check(total, Object.assign([], weekly)), false);
    const unsafe = { ...weekly, [dates[0]]: { gross: Number.MAX_SAFE_INTEGER } };
    assert.equal(check({ gross: Object.values(unsafe).reduce((v, w) => v + w.gross, 0) }, unsafe), false);
    const cents = Object.fromEntries(dates.map(d => [d, { gross: 100.05 }]));
    assert.equal(check({ gross: 800.40 }, cents), true);
    for (const gross of [799.40, 801.40]) assert.equal(check({ gross }, cents), true);
    for (const gross of [799.39, 801.41, 800.401]) assert.equal(check({ gross }, cents), false);
    const fractional = { ...cents, [dates[2]]: { gross: 100.051 } };
    assert.equal(check({ gross: 800.40 }, fractional), false);
    assert.equal(check({ gross: 798.99 }, cents), false);
  });

  test('the full trial waits for the last Sunday and remains off in a replay even after closing', t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-05-26T23:59:59Z') });
    const cutoff = { asOf: '2024-05-21' };
    const replay = run(show, total, weekly, cutoff);
    assert.deepEqual(run(show, total, weekly, opt), run());
    t.mock.timers.tick(1000);
    assert.equal(run(show, total, weekly, opt).totalRunWeeks, 8);
    assert.deepEqual(run(show, total, weekly, { ...opt, ...cutoff }), replay);
  });

  test('a very long musical cannot use the sales of weeks beyond the simulation limit', () => {
    const dates = sundays('2024-04-07', 521);
    const weekly = Object.fromEntries(dates.map(d => [d, { gross: 120_000 }]));
    const run = { ...show, closingDate: dates.at(-1) };
    assert.equal(completeGrossCalendar(run, { gross: 521 * 120_000 }, weekly, Date.parse('2040-02-01')), false);
  });

  test('no change to cutoffs, other preview settings, multiple missing weeks or gaps', () => {
    for (const opts of [{ asOf: '2024-04-30' }, { asOf: '2025-03-01' }, { previewsFromWeekly: false }]) {
      assert.deepEqual(run(show, total, weekly, { ...opts, reconcilePreviews: true }), run(show, total, weekly, opts));
    }
    for (const [n, weeks] of [[0, 8], [2, 8], [4, 8], [3, 9]]) {
      assert.deepEqual(schedule(show, opt, n, weeks), schedule(show, { previewsFromWeekly: true }, n, weeks));
    }
    const extra = { ...weekly, '2020-01-05': { gross: 1 } };
    for (const ownRunOnly of [false, true]) {
      assert.deepEqual(run(show, total, extra, { ...opt, ownRunOnly }), run(show, total, extra, { ownRunOnly }));
    }
  });
});

describe('previewWeeksFromWeekly', () => {
  test('weekly rows from first preview cover every preview week', () => {
    const r = previewWeeksFromWeekly(sundays('2025-03-02', 20), '2025-03-27', 4);
    assert.equal(r.covered, 4);
    assert.equal(r.toEstimate, 0);
    assert.deepEqual([...r.previewRowDates], ['2025-03-02', '2025-03-09', '2025-03-16', '2025-03-23']);
  });

  test('weekly rows starting at opening leave every preview week to estimate', () => {
    const r = previewWeeksFromWeekly(sundays('2025-03-30', 20), '2025-03-27', 4);
    assert.equal(r.covered, 0);
    assert.equal(r.toEstimate, 4);
  });

  test('partial coverage estimates only the missing early weeks; never more rows than preview weeks', () => {
    assert.equal(previewWeeksFromWeekly(sundays('2025-03-16', 20), '2025-03-27', 4).toEstimate, 2);
    const long = previewWeeksFromWeekly(sundays('2025-01-05', 30), '2025-03-27', 4);
    assert.equal(long.covered, 4);
    assert.ok(long.previewRowDates.has('2025-03-23') && !long.previewRowDates.has('2025-01-05'));
  });

  test('rows before the first preview (an earlier production) are not counted', () => {
    const dates = ['2015-03-29', ...sundays('2025-03-16', 20)];
    const r = previewWeeksFromWeekly(dates, '2025-03-27', 4, '2025-03-11');
    assert.equal(r.covered, 2);
    assert.ok(!r.previewRowDates.has('2015-03-29'));
    assert.equal(previewWeeksFromWeekly(dates, '2025-03-27', 4).covered, 3, 'without a previews date the old row slips in');
  });

  test('Sunday opening and a timestamped opening date: the opening week is regular', () => {
    assert.equal(previewWeeksFromWeekly(sundays('2025-03-02', 8), '2025-03-23', 3, '2025-03-01').covered, 3);
    assert.equal(previewWeeksFromWeekly(sundays('2025-03-02', 8), '2025-03-23T19:00:00Z', 3, '2025-03-01').covered, 3);
  });

  test('COVID-split previews keep the rows on both sides of the shutdown', () => {
    const dates = ['2020-02-16', '2020-02-23', '2020-03-01', '2020-03-08', '2021-09-19', '2021-09-26', '2021-10-10'];
    const r = previewWeeksFromWeekly(dates, '2021-10-03', 6, '2020-02-13');
    assert.deepEqual([...r.previewRowDates], ['2020-02-16', '2020-02-23', '2020-03-01', '2020-03-08', '2021-09-19', '2021-09-26']);
  });

  test('no opening date or no preview weeks: nothing covered', () => {
    assert.equal(previewWeeksFromWeekly(sundays('2025-03-02', 5), null, 4).toEstimate, 4);
    assert.equal(previewWeeksFromWeekly(sundays('2025-03-02', 5), '2025-03-27', 0).toEstimate, 0);
  });
});

describe('calculateRecoupment schedule', () => {
  const show = { slug: 'x', title: 'X', type: 'musical', previewsStartDate: '2025-02-27', openingDate: '2025-03-27', closingDate: '2025-09-28' };
  const comm = { capitalization: 20_000_000, weeklyRunningCost: 800_000 };
  const weekly = Object.fromEntries(sundays('2025-03-02', 30).map((d) => [d, { gross: 1_200_000, performances: 8 }]));

  test('option off (the old path) still estimates the previews on top of the weekly rows', () => {
    const old = calculateRecoupment(show, comm, null, weekly, { previewsFromWeekly: false });
    assert.equal(old.previewWeeks, 4);
    assert.equal(old.totalRunWeeks, 30 + 4);
  });

  test('option on: weekly rows from first preview get 0 synthetic preview weeks', () => {
    const fixed = calculateRecoupment(show, comm, null, weekly, { previewsFromWeekly: true });
    assert.equal(fixed.totalRunWeeks, 30);
    assert.notEqual(fixed.recoupmentPctCentral, calculateRecoupment(show, comm, null, weekly, { previewsFromWeekly: false }).recoupmentPctCentral);
  });

  test('live: on by default for musicals (BRO-5598), plays and specials (BRO-6217 M02)', () => {
    for (const type of ['musical', 'play', 'special']) {
      const s = { ...show, type };
      assert.equal(calculateRecoupment(s, comm, null, weekly).totalRunWeeks, 30, type);
      assert.deepEqual(calculateRecoupment(s, comm, null, weekly), calculateRecoupment(s, comm, null, weekly, { previewsFromWeekly: true }), type);
    }
  });

  test('shadow option: covered weekly rows are flagged as previews, later rows are not', () => {
    const sched = buildWeeklySchedule(show, null, weekly, 4, 30, [], { previewsFromWeekly: true });
    assert.equal(sched.length, 30);
    assert.deepEqual(sched.slice(0, 5).map((w) => !!w.isPreview), [true, true, true, true, false]);
    assert.ok(sched.every((w) => w._source === 'weekly-history'));
  });

  test('all-time fallback (little weekly coverage) ignores the option', () => {
    const sparse = Object.fromEntries(sundays('2025-03-02', 5).map((d) => [d, { gross: 1_200_000, performances: 8 }]));
    const allTime = { gross: 1_200_000 * 30, performances: 240, attendance: 240_000 };
    const a = calculateRecoupment(show, comm, allTime, sparse);
    const b = calculateRecoupment(show, comm, allTime, sparse, { previewsFromWeekly: true });
    assert.match(a.grossDataSource, /^alltime/);
    assert.deepEqual(b, a);
  });

  test('shadow option: weekly rows starting at opening keep the estimated previews', () => {
    const fromOpening = Object.fromEntries(sundays('2025-03-30', 27).map((d) => [d, { gross: 1_200_000, performances: 8 }]));
    const a = calculateRecoupment(show, comm, null, fromOpening);
    const b = calculateRecoupment(show, comm, null, fromOpening, { previewsFromWeekly: true });
    assert.equal(b.totalRunWeeks, a.totalRunWeeks);
    assert.equal(b.recoupmentPctCentral, a.recoupmentPctCentral);
  });
});
