// BRO-8898 class guard: a backlog whose measured end-to-end rate cannot empty it must fail loudly, before the owner asks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const F = require('./backlog-forecast.js');

const nightly = (laneMin) => ({ label: 'nightly lane', hoursPerDay: laneMin / 60, days: Infinity });

test('regression (2026-12-07): 5860 queued at 20 cached/hr, a 24h drain then 25 min a night FAILS', () => {
  const r = F.forecast({ name: 'wayback', size: 5860, ratePerHour: 20, rate24h: 480, phases: [{ label: 'sweep drain', hoursPerDay: 24, days: 1 }, nightly(25)] });
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'slow');
  assert.ok(r.daysToEmpty > 600, `24h drain leaves ~5380 for ~8/night: ${r.daysToEmpty}`);
  assert.match(r.line, /^FAIL wayback: slow:/);
});

test('the same numbers with a 336h drain PASS', () => {
  const r = F.forecast({ name: 'wayback', size: 5860, ratePerHour: 20, rate24h: 480, phases: [{ label: 'sweep drain', hoursPerDay: 24, days: 336 / 24 }, nightly(25)] });
  assert.equal(r.ok, true, r.line);
  assert.equal(r.verdict, 'ok');
  assert.ok(r.daysToEmpty > 12 && r.daysToEmpty < 13, String(r.daysToEmpty));
});

test('stalled: 0 drained in the last 24h with a backlog fails even when the schedule looks fine', () => {
  const r = F.forecast({ name: 'q', size: 100, ratePerHour: 50, rate24h: 0, phases: [{ hoursPerDay: 24, days: Infinity }] });
  assert.equal(r.verdict, 'stalled');
  assert.equal(r.ok, false);
  const z = F.forecast({ name: 'q', size: 100, ratePerHour: 0, phases: [{ hoursPerDay: 24, days: Infinity }] });
  assert.equal(z.verdict, 'stalled');
});

test('BRO-9198: no drain over the week but some in the last day is slow, still a FAIL (real nights 2026-12-24 to 12-31)', () => {
  const nights = [['24', 3137, 1824, 887], ['30', 4854, 3788, 1178], ['31', 4712, 3627, 1178]].map(([d, openTotal, openLive, terminal]) => ({ ts: `2026-12-${d}T08:04:00Z`, status: 'ran', openTotal, openLive, terminal }));
  const t = F.trendRate(F.openSeries(nights).rows.map((r) => ({ ts: r.ts, value: r.drainValue })), { nowMs: Date.parse('2026-12-31T08:05:00Z'), windowDays: 7.5 });
  assert.equal(t.ratePerHour, 0);
  assert.equal(t.drained24h, 142);
  const r = F.forecast({ name: 'gap-recovery-open', size: 3627, ratePerHour: t.ratePerHour, rate24h: t.drained24h, phases: [{ hoursPerDay: 24, days: Infinity }] });
  assert.deepEqual([r.verdict, r.ok, r.daysToEmpty], ['slow', false, null]);
  const H = require('../health-check.js');
  const row = F.applyForecast({ ts: '2026-12-31T08:04:00Z', status: 'ran' }, { results: [r] });
  assert.match(H.backlogForecastResults([row], Date.parse('2026-12-31T10:00:00Z'))[0].message, /^FAIL: 3627 left, never empties at the current pace/);
});

test('no-drainer: a backlog with nothing scheduled fails', () => {
  for (const phases of [[], [{ hoursPerDay: 0, days: Infinity }], [{ hoursPerDay: 5, days: 0 }]]) {
    const r = F.forecast({ name: 'q', size: 10, ratePerHour: 20, phases });
    assert.equal(r.verdict, 'no-drainer', JSON.stringify(phases));
    assert.equal(r.ok, false);
  }
});

test('an empty backlog is ok with no drainer and no rate', () => {
  assert.equal(F.forecast({ name: 'q', size: 0, ratePerHour: 0, rate24h: 0, phases: [] }).ok, true);
});

test('a phase-specific rate of 0 (nightly lane killed every night) leaves the remainder undrained', () => {
  const r = F.forecast({ name: 'q', size: 1000, ratePerHour: 20, phases: [{ hoursPerDay: 24, days: 1 }, { ...nightly(25), ratePerHour: 0 }] });
  assert.equal(r.daysToEmpty, null);
  assert.equal(r.verdict, 'slow');
});

test('projectDays walks phases in order', () => {
  assert.equal(F.projectDays({ size: 240, ratePerHour: 10, phases: [{ hoursPerDay: 24, days: Infinity }] }), 1);
  assert.equal(F.projectDays({ size: 250, ratePerHour: 10, phases: [{ hoursPerDay: 24, days: 1 }, { hoursPerDay: 1, days: Infinity }] }), 2);
});

test('parseLaneEvents + laneRate read the real sweep and nightly log lines', () => {
  const lines = [
    '[url-find-sweep 2026-12-07T21:23:47.269Z] wayback prefix lane (pass gap): 30 min',
    '[url-find-sweep 2026-12-07T21:53:30.273Z] wayback prefix lane: exit 0; wayback-prefix-lane: ran 42, cached 14, host-refused 0, failed 28 (dropped 0), unblocked 13 review(s), 5879 left; stopped: archive_503_run',
    '[url-find-sweep 2026-12-07T22:08:30.265Z] wayback prefix lane (pass gap): 30 min',
    '[url-find-sweep 2026-12-07T22:38:49.834Z] wayback prefix lane: exit 0; wayback-prefix-lane: ran 48, cached 18, host-refused 0, failed 30 (dropped 0), unblocked 10 review(s), 5860 left; stopped: backoff_exceeds_budget',
  ];
  const ev = F.parseLaneEvents(lines);
  assert.equal(ev.length, 2);
  assert.deepEqual([ev[1].cached, ev[1].left, ev[1].why, ev[1].stopped], [18, 5860, 'pass gap', 'backoff_exceeds_budget']);
  const r = F.laneRate(ev, { nowMs: Date.parse('2026-12-07T23:00:00Z') });
  assert.equal(r.cached, 32);
  assert.ok(r.ratePerLaneHour > 30 && r.ratePerLaneHour < 33, String(r.ratePerLaneHour));
  assert.ok(r.duty > 0.75 && r.duty < 0.85, String(r.duty)); // 60 lane-min over 75 wall-min
  const n = F.parseLaneEvents(['[gap-nightly 2026-12-07T07:36:18.585Z] wayback prefix lane: exit killed; wayback-prefix-lane: 8686 queued on 258 host(s); oldest 14.7h'], { source: 'nightly', fallbackMin: 28 });
  assert.deepEqual([n[0].exit, n[0].cached, Math.round(n[0].hours * 60)], ['killed', 0, 28]);
});

test('serpSpend / serpCap / forecastBudget', () => {
  const lines = [
    '[url-find-sweep 2026-12-07T03:11:04.516Z] sweep sweep-x: N=16 caps serp 40000 bd 6000; spent so far serp 23626 bd 1888',
    '[url-find-sweep 2026-12-07T06:34:16.990Z] pass 4: 1 link searches (1 reviews), 0 clean; est. spend serp>=24590 (before this pass 24589) bd>=1926',
    '[url-find-sweep 2026-12-07T18:34:16.990Z] pass 4: 1 link searches (1 reviews), 0 clean; est. spend serp>=25590 (before this pass 25589) bd>=1926',
  ];
  assert.equal(F.serpCap(lines), 40000);
  const s = F.serpSpend(lines, { nowMs: Date.parse('2026-12-07T19:00:00Z') });
  assert.equal(s.spent, 25590);
  assert.equal(Math.round(s.spentPerDay), 1931); // 1000 over 12.43h up to now
  // spending stopped: the rate falls as time passes instead of rising as the window shrinks (BRO-8949)
  const later = F.serpSpend(lines, { nowMs: Date.parse('2026-12-08T07:00:00Z') }); // window now holds only the 18:34 point
  assert.equal(later.spentPerDay, null);
  const two = F.serpSpend(lines, { nowMs: Date.parse('2026-12-08T05:00:00Z') }); // 06:34 + 18:34 in window, 22.4h to now
  assert.ok(two.spentPerDay < 1100, String(two.spentPerDay));
  assert.equal(F.forecastBudget({ name: 'serp', cap: 40000, spent: 25590, spentPerDay: 2000 }).ok, true);
  assert.equal(F.forecastBudget({ name: 'serp', cap: 40000, spent: 40000 }).verdict, 'exhausted');
});

test('trendRate: net decline per hour and the last-24h decline of a nightly series', () => {
  const rows = [{ ts: '2026-12-05T07:30:00Z', value: 4682 }, { ts: '2026-12-06T08:00:00Z', value: 4627 }, { ts: '2026-12-07T07:30:00Z', value: 4602 }];
  const t = F.trendRate(rows, { nowMs: Date.parse('2026-12-07T12:00:00Z') });
  assert.equal(t.drained24h, 25);
  assert.ok(Math.abs(t.ratePerHour * 48 - 80) < 1, String(t.ratePerHour));
});

test('sourceDefault reads the real schedule defaults from the scripts', () => {
  const sweep = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const nightlySrc = fs.readFileSync(path.join(here, '..', 'gap-recovery-nightly.js'), 'utf8');
  assert.ok(F.sourceDefault(sweep, 'SWEEP_DRAIN_H') > 0, 'SWEEP_DRAIN_H default not found: the forecast would see no drain');
  assert.ok(F.sourceDefault(nightlySrc, 'WAYBACK_LANE_MIN') > 0, 'WAYBACK_LANE_MIN default not found');
  assert.equal(F.sourceDefault("Number(process.env.SWEEP_DRAIN_H === undefined || process.env.SWEEP_DRAIN_H === '' ? 336 : process.env.SWEEP_DRAIN_H)", 'SWEEP_DRAIN_H'), 336);
});

test('BRO-9462: the nightly Wayback lane default can drain a few-hundred-call queue inside the 14-day limit', () => {
  const nightlySrc = fs.readFileSync(path.join(here, '..', 'gap-recovery-nightly.js'), 'utf8');
  const laneMin = F.sourceDefault(nightlySrc, 'WAYBACK_LANE_MIN');
  // measured 2026-12-16: 31 calls per lane-hour, 658 calls queued; 25 min/night forecast 50 days
  const days = F.projectDays({ size: 658, ratePerHour: 31, phases: [nightly(laneMin)] });
  assert.ok(days !== null && days <= 14, `lane ${laneMin} min/night empties 658 calls in ${days} days`);
});

test('BRO-9462: the nightly logs a lane start line, so a changed WAYBACK_LANE_MIN does not rewrite past run durations', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-recovery-nightly.js'), 'utf8');
  assert.match(src, /wayback prefix lane \(nightly\): \$\{laneMin\} min/);
  const ev = F.parseLaneEvents(['[gap-nightly 2026-12-17T08:00:00.000Z] wayback prefix lane (nightly): 120 min', '[gap-nightly 2026-12-17T10:00:00.000Z] wayback prefix lane: exit 0; ran 80, cached 70, 5 left'], { source: 'nightly', fallbackMin: 28 });
  assert.equal(ev[0].hours, 2);
});

test('the sweep logs the forecast after each pass and at the final drain, advisory (try/catch)', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-url-find-sweep.js'), 'utf8');
  const calls = src.match(/logForecast\([`'][^`']+[`']/g) || [];
  assert.ok(calls.length >= 2, `expected forecast logging at pass end and drain start, got ${calls}`);
  assert.match(src, /function logForecast\([^)]*\) \{\s*try \{/);
});

// ---- BRO-8949: the paid route's nightly budget follows its queue ----
const N = require('./gap-recovery-nightly.js');

test('paidFetchQueue counts planned PAID_FETCH plus budget-capped rows parked for a night', () => {
  const cands = [
    { strategy: 'PAID_FETCH' },
    { strategy: null, skipped: [{ strategy: 'PAID_FETCH', reason: 'non_evidence_cooldown' }] },
    { strategy: null, skipped: [{ strategy: 'PAID_FETCH', reason: 'cooldown' }] },
    { strategy: null, skipped: [{ strategy: 'PAID_FETCH', reason: 'no_paid_tier' }] },
    { strategy: 'ARCHIVE', skipped: [{ strategy: 'PAID_FETCH', reason: 'non_evidence_cooldown' }] },
    { strategy: 'URL_FIND' },
  ];
  assert.equal(N.paidFetchQueue(cands), 3);
  assert.equal(N.paidFetchQueue(null), 0);
});

test('regression (2026-12-07): 744 queued paid reviews at the fixed 25/night FAIL the forecast; the sized budget passes', () => {
  const run = (env) => {
    const pb = N.paidFetchBudget({ queue: 744, env });
    return F.forecast({ name: 'paid', size: 744 * N.PAID_FETCH_K, ratePerHour: pb.budget / 24, phases: [{ hoursPerDay: 24, days: Infinity }] });
  };
  const fixed = run({ BD_REQ_BUDGET: '25', GAP_PAID_ADAPTIVE: '0' });
  assert.equal(fixed.ok, false, fixed.line);
  assert.ok(fixed.daysToEmpty > 50, String(fixed.daysToEmpty));
  const sized = run({ BD_REQ_BUDGET: '25' });
  assert.equal(sized.ok, true, sized.line);
  assert.ok(sized.daysToEmpty <= 7, String(sized.daysToEmpty));
});

test('paidFetchBudget: BD_REQ_BUDGET is the floor, GAP_PAID_BUDGET_MAX the cap, empty queue keeps the floor', () => {
  assert.equal(N.paidFetchBudget({ queue: 0, env: { BD_REQ_BUDGET: '25' } }).budget, 25);
  assert.equal(N.paidFetchBudget({ queue: 70, env: { BD_REQ_BUDGET: '25' } }).budget, 45);
  const big = N.paidFetchBudget({ queue: 5000, env: { BD_REQ_BUDGET: '25' } });
  assert.equal(big.budget, N.DEFAULT_PAID_BUDGET_MAX);
  assert.match(big.why, /capped/);
  assert.equal(N.paidFetchBudget({ queue: 5000, env: { BD_REQ_BUDGET: '25', GAP_PAID_BUDGET_MAX: '100' } }).budget, 100);
  assert.equal(N.paidFetchBudget({ queue: 5000, env: { BD_REQ_BUDGET: '400', GAP_PAID_BUDGET_MAX: '100' } }).budget, 400, 'floor wins over a lower max');
  assert.equal(N.paidFetchBudget({ queue: 10, env: {} }).floor, 25, 'unset BD_REQ_BUDGET = driver default 25');
});

test('PAID_FETCH_K matches route exhaustion, and the nightly plist env parses', () => {
  const RE = require('./gap-route-exhaustion.js');
  const src = fs.readFileSync(path.join(here, 'gap-route-exhaustion.js'), 'utf8');
  const k = RE.ROUTES ? RE.ROUTES.PAID_FETCH.k : Number((/PAID_FETCH: Object\.freeze\(\{ k: (\d+)/.exec(src) || [])[1]);
  assert.equal(N.PAID_FETCH_K, k);
  const env = F.plistEnv(fs.readFileSync(path.join(here, '..', 'launchd', 'com.broadwayscore.gap-recovery-nightly.plist'), 'utf8'));
  assert.match(String(env.BD_REQ_BUDGET), /^\d+$/);
  assert.equal(env.GAP_PAID_ADAPTIVE, undefined, 'the nightly plist must not switch the sized paid budget off');
});

test('BRO-8949: the nightly publishes the forecast on its row (wired, not only defined)', () => {
  const src = fs.readFileSync(path.join(here, '..', 'gap-recovery-nightly.js'), 'utf8');
  const finish = /function finishRow\([^)]*\) \{\n([^\n]*)\n/.exec(src);
  assert.ok(finish && /addForecast\(row\)/.test(finish[1]), 'finishRow must add the forecast before the row is recorded');
  assert.match(src, /require\('\.\/lib\/backlog-forecast'\)\.applyForecast\(row, require\('\.\/backlog-forecast'\)\.build\(\{ extraRows: \[row\] \}\)\)/);
  const row = F.applyForecast({ ts: 't', status: 'ran', alerts: [] }, { results: [F.forecast({ name: 'gap-recovery-open', size: 4602, ratePerHour: 3, phases: [{ label: 'n', hoursPerDay: 24, days: Infinity }] })] });
  assert.deepEqual(row.alerts, [], 'reported once, by the health check: no duplicate digest alert');
  assert.deepEqual(row.backlogForecast.map((f) => [f.name, f.ok, f.size]), [['gap-recovery-open', false, 4602]]);
});

test('BRO-8949: the daily health check FAILs a backlog the nightly row forecasts past 14 days, passes one that finishes', () => {
  const H = require('../health-check.js');
  const slow = F.forecast({ name: 'gap-recovery-open', size: 4602, ratePerHour: 3, phases: [{ label: 'n', hoursPerDay: 24, days: Infinity }] });
  const ok = F.forecast({ name: 'paid-fetch-queue', size: 100, ratePerHour: 10, phases: [{ label: 'n', hoursPerDay: 24, days: Infinity }] });
  const row = F.applyForecast({ ts: '2026-12-08T06:40:00Z', status: 'ran', alerts: [] }, { thresholdDays: 14, results: [slow, ok] });
  const now = Date.parse('2026-12-08T08:00:00Z');
  const res = H.backlogForecastResults([{ ts: '2026-12-07T06:40:00Z', status: 'ran' }, row], now);
  const open = res.find((r) => r.name === 'Backlog forecast: missing review texts');
  assert.equal(open.status, 'error');
  assert.match(open.message, /^FAIL: 4602 left, about 64 days/);
  // BRO-10359: the row names the part only the archive can release.
  assert.doesNotMatch(open.message, /Internet Archive/);
  const refused = (n) => H.backlogForecastResults([{ ...row, openArchive: n, alerts: [{ key: 'archive_blocked', text: 'x' }] }], now).find((r) => /missing review texts/.test(r.name)).message;
  assert.match(refused(917), /; 917 of them need a saved copy from the Internet Archive, which is refusing our computer\)/);
  assert.match(refused(undefined), /; those that need a saved copy from the Internet Archive wait: it is refusing our computer\)/);
  assert.equal(res.find((r) => r.name === 'Backlog forecast: paid-fetch queue').status, 'pass');
  // Rows from before the wiring (no forecast) add no row; later dry runs and busy nights are ignored.
  assert.deepEqual(H.backlogForecastResults([{ ts: 'x', status: 'ran' }], now), []);
  assert.equal(H.backlogForecastResults([row, { ...row, status: 'dry_run', backlogForecast: [] }, { ts: '2026-12-08T07:00:00Z', status: 'busy' }], now).length, 2);
  // The forecast broke on a newer row, or the only forecast is old: one warn row, never a stale FAIL.
  const broke = H.backlogForecastResults([row, { ts: '2026-12-08T07:30:00Z', status: 'ran' }], now);
  assert.deepEqual(broke.map((r) => [r.name, r.status]), [['Backlog forecast: not measured', 'warn']]);
  const old = H.backlogForecastResults([row], Date.parse('2026-12-10T08:00:00Z'));
  assert.deepEqual(old.map((r) => r.status), ['warn']);
  // A backlog the forecast could not measure warns (its notes ride the row).
  const noted = F.applyForecast({ ts: '2026-12-08T06:40:00Z', status: 'ran' }, { results: [ok], notes: ['wayback prefix queue dir unreadable'] });
  assert.deepEqual(H.backlogForecastResults([noted], now).map((r) => [r.name, r.status]), [['Backlog forecast: not measured', 'warn'], ['Backlog forecast: paid-fetch queue', 'pass']]);
  // The drain-progress note is information, not a gap.
  assert.equal(F.applyForecast({ ts: 't', status: 'ran' }, { results: [ok], notes: ['final drain in progress (300h left)'] }).backlogForecastNotes, undefined);
  // After the wiring landed, a nightly with no forecast at all warns instead of saying nothing.
  assert.deepEqual(H.backlogForecastResults([{ ts: '2026-12-09T06:40:00Z', status: 'ran' }], Date.parse('2026-12-09T08:00:00Z')).map((r) => r.status), ['warn']);
  // A forecast that measured nothing is not "all clear".
  assert.deepEqual(H.backlogForecastResults([{ ...row, backlogForecast: [] }], now).map((r) => r.status), ['warn']);
  // Internal (agent work), not a visitor-facing row.
  assert.equal(require('./digest-audience.js').classifyHealthCheck({ name: 'Backlog forecast: missing review texts' }), 'internal');
});

test('BRO-9198: the open-review forecast projects rows that still have a route, and reports the rest beside it', () => {
  const night = (d, openTotal, openLive) => ({ ts: `2026-12-${d}T08:00:00Z`, status: 'ran', openTotal, ...(openLive === undefined ? {} : { openLive }) });
  const s = F.openSeries([night('26', 3631, 2296), night('27', 4265, 2901), night('28', 4861, 3484)]);
  assert.equal(s.field, 'openLive');
  assert.deepEqual(s.rows.at(-1), { ts: '2026-12-28T08:00:00Z', value: 3484, drainValue: 3484 + (1364 - 1335) + (1377 - 1364), parked: 1377 });
  // never one series mixing the two measures: older rows without openLive drop out
  assert.deepEqual(F.openSeries([night('03', 4878), night('04', 4807, 4801)]).rows.map((r) => r.value), [4801]);
  assert.deepEqual(F.openSeries([night('03', 4878), null, night('04', 4830)]), { field: 'openTotal', rows: [{ ts: '2026-12-03T08:00:00Z', value: 4878, drainValue: 4878, parked: null }, { ts: '2026-12-04T08:00:00Z', value: 4830, drainValue: 4830, parked: null }] });
  assert.deepEqual(F.openSeries(null).rows, []);
  assert.equal(F.openSeries([night('21', 9, 5), night('20', 8, 4), { ts: 'x', openTotal: 1 }]).rows.at(-1).value, 5, 'newest by date, not position');
  // not a looser limit: the same nights still fail
  const t = F.trendRate(s.rows, { nowMs: Date.parse('2026-12-28T10:00:00Z') });
  const r = F.forecast({ name: 'gap-recovery-open', size: 3484, ratePerHour: t.ratePerHour, rate24h: t.drained24h, phases: [{ hoursPerDay: 24, days: Infinity }] });
  assert.equal(r.verdict, 'stalled');
  // a backlog with only parked rows left finishes; counted in openTotal it could never reach 0
  const done = F.openSeries([night('27', 1400, 20), night('28', 1380, 0)]);
  assert.equal(F.forecast({ name: 'gap-recovery-open', size: done.rows.at(-1).value, ratePerHour: 1, phases: [{ hoursPerDay: 24, days: Infinity }] }).ok, true);
  const src = fs.readFileSync(path.join(here, '..', 'backlog-forecast.js'), 'utf8');
  assert.match(src, /F\.openSeries\(/);
  assert.doesNotMatch(src, /value: j\.openTotal/);
});

test('BRO-9198: a write-off step failing night after night is an error row, one bad night is not', () => {
  const H = require('../health-check.js');
  const f = [{ name: 'gap-recovery-open', ok: false, verdict: 'stalled', size: 3484, daysToEmpty: null, parked: 1377 }];
  const night = (d, exit, extra = {}) => ({ ts: `2026-12-${d}T08:00:00Z`, status: 'ran', recovered: 200, standingWriteOff: { exit, written: 0, ...extra }, backlogForecast: f });
  const now = Date.parse('2026-12-28T10:00:00Z');
  const row = (rows) => H.backlogForecastResults(rows, now).find((r) => /unfindable/.test(r.name));
  const bad = row([night('23', 0), night('24', 1), night('25', 1), night('28', 1, { refused: [{ group: 'C', count: 317, cap: 300 }] })]);
  assert.equal(bad.status, 'error');
  assert.match(bad.message, /failed 3 nights in a row \(exit 1; group C: 317 qualify, cap 300\)/);
  assert.equal(row([night('27', 0), night('28', 1)]).status, 'pass');
  assert.equal(row([night('27', 1), night('28', 'killed')]).status, 'error');
  assert.equal(row([night('26', 1), night('27', 1), night('28', 0)]).status, 'pass');
  // a night whose forecast broke still reports the write-off step
  assert.equal(row([night('27', 1), { ...night('28', 1), backlogForecast: undefined }]).status, 'error');
  // switched off after failures (null), or an old row: nothing to report, never an error that cannot clear
  assert.equal(row([night('26', 1), night('27', 1), { ...night('28', 1), standingWriteOff: null }]), undefined);
  assert.equal(row([night('24', 1), night('25', 1)]), undefined);
  // the same night recorded twice is one night
  assert.equal(row([night('28', 1), night('28', 1)]).status, 'pass');
  const open = H.backlogForecastResults([night('27', 0), night('28', 0)], now).find((r) => /missing review texts/.test(r.name));
  assert.match(open.message, /^FAIL: 3484 left, no net progress in the last day, over the 14-day limit \(400 recovered in 7 days; 1377 more are parked with nothing to try now\)/);
  // BRO-10359: a growing list says what arrived (real nights 2026-12-23 and 12-30).
  const real = [{ ...night('21', 0), openTotal: 3169, terminal: 819, recovered: 1 }, { ...night('28', 0), openTotal: 4854, terminal: 1178, recovered: 1169 }];
  assert.match(H.backlogForecastResults(real, now).find((r) => /missing review texts/.test(r.name)).message, /recovered in 7 days, 3213 new ones arrived; /);
  const twice = H.backlogForecastResults([{ ...night('27', 0), runId: 'a' }, { ...night('27', 0), runId: 'a' }, { ...night('28', 0), runId: 'b' }], now).find((r) => /missing review texts/.test(r.name));
  assert.match(twice.message, /\(400 recovered in 7 days/, 'a night recorded twice counts once');
});

test('BRO-9198: parking is not draining (real nights 2026-12-22 to 12-24: 942 fewer live, 40 recovered)', () => {
  const os = require('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-'));
  try {
    const dir = path.join(home, '.broadwayscore-state', 'gap-recovery');
    fs.mkdirSync(dir, { recursive: true });
    const rows = [['22T07:55', 3188, 2797, 816], ['23T07:55', 3169, 2766, 819], ['24T07:38', 3137, 1824, 887]].map(([d, openTotal, openLive, terminal]) => ({ ts: `2026-12-${d}:00Z`, status: 'ran', openTotal, openLive, terminal }));
    assert.deepEqual(F.openSeries(rows).rows.map((r) => r.drainValue), [2797, 2766 + 12 + 3, 1824 + 12 + 3 + 910 + 68]);
    // 300 written off while 300 more park: net parked is flat, and neither is drain
    assert.deepEqual(F.openSeries([{ ts: '2026-12-01', openTotal: 1500, openLive: 1000, terminal: 10 }, { ts: '2026-12-02', openTotal: 1200, openLive: 700, terminal: 310 }]).rows.map((r) => r.drainValue), [1000, 1000]);
    fs.writeFileSync(path.join(dir, 'nightly.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
    const r = require('../backlog-forecast.js').build({ home, env: {}, now: Date.parse('2026-12-24T10:00:00Z') }).results.find((x) => x.name === 'gap-recovery-open');
    assert.equal(r.size, 1824);
    assert.equal(r.measured.drained24h, 942 - 910 - 68);
    assert.equal(r.ok, false, r.line);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
