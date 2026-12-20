/**
 * check-provider-spend.test.mjs — colocated tests for the freshness/
 * continuity guard (BRO-3227) added to check-provider-spend.js.
 *
 * require()s the real functions (CLAUDE.md §15) rather than reimplementing
 * the date math here — a regression to the guard itself fails this test, not
 * just a copy of its logic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  ledgerFreshnessHours, missingLedgerDays, STALE_HOURS_THRESHOLD, CONTINUITY_WINDOW_DAYS,
} = require('./check-provider-spend.js');

test('STALE_HOURS_THRESHOLD is 48h (the acceptance-criteria value)', () => {
  assert.equal(STALE_HOURS_THRESHOLD, 48);
});

test('ledgerFreshnessHours: empty ledger is maximally stale (Infinity)', () => {
  assert.equal(ledgerFreshnessHours([], new Date('2026-09-20T06:45:00Z')), Infinity);
});

test('ledgerFreshnessHours: entry for yesterday is fresh (well under 48h)', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const hours = ledgerFreshnessHours([{ day: '2026-09-19' }], now);
  assert.ok(hours < STALE_HOURS_THRESHOLD, `expected < ${STALE_HOURS_THRESHOLD}h, got ${hours}`);
  assert.ok(hours > 0);
});

test('ledgerFreshnessHours: 9-day-old entry (the reported incident) is far past the threshold', () => {
  const now = new Date('2026-09-13T00:00:00Z');
  const hours = ledgerFreshnessHours([{ day: '2026-09-04' }], now);
  assert.ok(hours > STALE_HOURS_THRESHOLD, `expected > ${STALE_HOURS_THRESHOLD}h, got ${hours}`);
});

test('ledgerFreshnessHours: uses the MOST RECENT day, not array order', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const records = [{ day: '2026-08-01' }, { day: '2026-09-19' }, { day: '2026-09-01' }];
  const hours = ledgerFreshnessHours(records, now);
  assert.ok(hours < STALE_HOURS_THRESHOLD, `expected < ${STALE_HOURS_THRESHOLD}h (from 2026-09-19), got ${hours}`);
});

test('ledgerFreshnessHours: corrupt day values are ignored, not date-parsed into NaN', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const hours = ledgerFreshnessHours([{ day: 'zzz' }, { day: null }, { day: '2026-09-19' }], now);
  assert.ok(Number.isFinite(hours) && hours > 0, `expected a finite positive number from the one valid day, got ${hours}`);
});

test('ledgerFreshnessHours: all-corrupt ledger is maximally stale (Infinity), not NaN', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const hours = ledgerFreshnessHours([{ day: 'zzz' }, { day: null }, { day: undefined }], now);
  assert.equal(hours, Infinity);
});

test('ledgerFreshnessHours: a future day (clock skew) reads as fresher, never masks real staleness', () => {
  // Documents intentional behavior (ship-check finding): a future `day` can
  // only ever make freshness look MORE fresh, never less — the safe
  // direction for a staleness alarm to be wrong in (same principle as
  // provider-spend-core.js's BB_OVERAGE pricing comment).
  const now = new Date('2026-09-20T06:45:00Z');
  const hours = ledgerFreshnessHours([{ day: '2026-09-25' }], now);
  assert.ok(hours < 0, 'a future day computes as negative hours-stale, i.e. "fresher than now"');
});

test('ledgerFreshnessHours: exactly at the 48h boundary is not > threshold', () => {
  // Day ends 2026-09-18T23:59:59.999Z; now = +48h puts us just under the
  // "> 48h" comparator's trip point.
  const now = new Date(new Date('2026-09-18T23:59:59.999Z').getTime() + 48 * 3600000);
  const hours = ledgerFreshnessHours([{ day: '2026-09-18' }], now);
  assert.ok(hours <= STALE_HOURS_THRESHOLD, `expected <= ${STALE_HOURS_THRESHOLD}h, got ${hours}`);
});

test('missingLedgerDays: fully continuous trailing 7 days returns []', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const records = [];
  // i=2..8: the window this function validates (i=1 is DAY, see below).
  for (let i = 2; i <= CONTINUITY_WINDOW_DAYS + 1; i++) {
    records.push({ day: new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10) });
  }
  assert.deepEqual(missingLedgerDays(records, now), []);
});

test('missingLedgerDays: empty ledger is missing all 7 trailing days', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const missing = missingLedgerDays([], now);
  assert.equal(missing.length, CONTINUITY_WINDOW_DAYS);
});

test('missingLedgerDays: reports exactly the gap days (the reported degraded cadence)', () => {
  const now = new Date('2026-08-31T06:45:00Z');
  // Mirrors BRO-3227's observed gaps: 08-18, 08-23, 08-29, 08-30 present.
  // Window (i=2..8, ending 2 days before `now`) is 08-23..08-29.
  const records = [
    { day: '2026-08-18' }, { day: '2026-08-23' }, { day: '2026-08-29' }, { day: '2026-08-30' },
  ];
  const missing = missingLedgerDays(records, now);
  assert.deepEqual(missing, ['2026-08-24', '2026-08-25', '2026-08-26', '2026-08-27', '2026-08-28']);
});

test('missingLedgerDays: never flags "today" or "DAY" (yesterday, the day THIS run is about to write)', () => {
  // Regression test for a confirmed bug (Codex adversarial ship-check review,
  // BRO-3227): the window used to start at i=1 ("yesterday" relative to
  // `now`), which is exactly utcYesterday(now) — the day THIS reconciliation
  // run is about to write. Checked pre-write, that day can never be present
  // yet, so every single healthy run reported a false gap. Verified live via
  // `check-provider-spend.js --dry-run` against the real ledger before the
  // fix. The window must start at i=2.
  const now = new Date('2026-09-20T06:45:00Z'); // "today" = 09-20, DAY = 09-19
  const missing = missingLedgerDays([], now, 1);
  assert.deepEqual(missing, ['2026-09-18']);
  assert.ok(!missing.includes('2026-09-19'), 'must never flag DAY (yesterday) as missing pre-write');
  assert.ok(!missing.includes('2026-09-20'), 'must never flag today (incomplete) as missing');
});

test('missingLedgerDays: corrupt day values (non-YYYY-MM-DD) are ignored, not treated as present', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const records = [{ day: 'zzz' }, { day: null }, { day: '2026-09-18' }];
  const missing = missingLedgerDays(records, now, 1);
  assert.deepEqual(missing, [], '2026-09-18 (the only valid, in-window day) is present');
});

test('missingLedgerDays: duplicate day entries and out-of-order records do not affect the result', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const records = [
    { day: '2026-09-18' }, { day: '2026-09-16' }, { day: '2026-09-18' }, { day: '2026-09-17' },
  ];
  assert.deepEqual(missingLedgerDays(records, now, 3), []);
});

test('missingLedgerDays: a future day (clock skew / bad --day backfill) cannot fill a real gap', () => {
  const now = new Date('2026-09-20T06:45:00Z');
  const missing = missingLedgerDays([{ day: '2026-09-25' }], now, 1);
  assert.deepEqual(missing, ['2026-09-18'], 'a future record must not be mistaken for the in-window day');
});

test('BRO-5526: resolve only after a multi-day clean, fully-measured window', () => {
  const { resolveClearedBudgetConditions } = require('./check-provider-spend.js');
  const th = { brightdataDailyUsd: 6, browserbaseDailyUsd: 4 };
  const ok = (day, bd = 4) => ({ day, providers: {
    browserbase: { status: 'ok', cost: 0.7 }, brightdata: { status: 'ok', cost: bd },
    scrapingbee: { status: 'ok', dayCredits: 1 }, scrapingdog: { status: 'ok', dayCredits: 1 } } });
  const run = (series) => { const calls = []; const out = resolveClearedBudgetConditions(series, th, '2026-10-23', (k) => { calls.push(k); return true; }); return { out, calls }; };
  const clean = [ok('2026-10-21'), ok('2026-10-22'), ok('2026-10-23')];
  assert.deepEqual(run(clean).out, ['provider-spend:overspend', 'provider-spend:unmeasured']);
  // one over-budget day inside the window: nothing overspend-related resolves
  assert.deepEqual(run([ok('2026-10-21', 9), ok('2026-10-22'), ok('2026-10-23')]).out, ['provider-spend:unmeasured']);
  // missing calendar day: unproven
  assert.deepEqual(run([ok('2026-10-21'), ok('2026-10-23')]).out, []);
  // unmeasured provider on the latest day must NOT clear overspend (reviewer blocker)
  const unm = ok('2026-10-23'); unm.providers.brightdata = { status: 'unknown' };
  assert.deepEqual(run([ok('2026-10-21'), ok('2026-10-22'), unm]).out, []);
});

// ---- BRO-8116: reviewer (session LLM) spend alarm + --fold-only ----
import fs from 'node:fs';
import path from 'node:path';

const { llmSessionBreach } = require('./lib/provider-spend-core.js');
const { foldSessionRows } = require('./lib/gemini-usage-ledger.js');
const { mergeRowSets } = require('./lib/llm-usage-summary.js');
const sessRow = (ts, costUsd, extra = {}) => ({ ts, kind: 'session', provider: 'gemini', model: 'gemini-4-carbon', calls: 1, costUsd, ...extra });

test('BRO-8116: $40 of session rows on one day breaches the $25 line', () => {
  const rows = [sessRow('2026-11-23T10:00:00Z', 15), sessRow('2026-11-23T20:00:00Z', 25)];
  const v = llmSessionBreach(rows, '2026-11-23', 25);
  assert.equal(v.breached, true);
  assert.equal(v.worstDay, '2026-11-23');
  assert.equal(v.worstUsd, 40);
});

test('BRO-8116: under the line, and non-session rows, do not breach', () => {
  const rows = [sessRow('2026-11-23T10:00:00Z', 20), { ts: '2026-11-23T10:00:00Z', kind: 'api', costUsd: 500 }];
  assert.equal(llmSessionBreach(rows, '2026-11-23', 25).breached, false);
});

test('BRO-8116: the window covers DAY and the day before, not older or later days', () => {
  const rows = [sessRow('2026-11-22T23:00:00Z', 30), sessRow('2026-11-21T10:00:00Z', 90), sessRow('2026-11-24T01:00:00Z', 90)];
  const v = llmSessionBreach(rows, '2026-11-23', 25);
  assert.deepEqual(v.perDay, { '2026-11-23': 0, '2026-11-22': 30 });
  assert.equal(v.breached, true);
});

test('BRO-8116: oauth rows, null costs and bad timestamps are not summed', () => {
  const rows = [sessRow('2026-11-23T10:00:00Z', 99, { auth: 'oauth' }), sessRow('2026-11-23T10:00:00Z', null), sessRow('garbage', 99)];
  const v = llmSessionBreach(rows, '2026-11-23', 25);
  assert.equal(v.worstUsd, 0);
  assert.equal(v.unpriced, 1);
});

test('BRO-8116: no or invalid threshold returns null (neither alarms nor clears)', () => {
  assert.equal(llmSessionBreach([], '2026-11-23', undefined), null);
  assert.equal(llmSessionBreach([], '2026-11-23', 0), null);
});

test('BRO-8116: the same row in the tracked and home ledgers is counted once via mergeRowSets', () => {
  const r = sessRow('2026-11-23T10:00:00Z', 20);
  const v = llmSessionBreach(mergeRowSets([[r], [r]]), '2026-11-23', 25);
  assert.equal(v.worstUsd, 20);
  assert.equal(v.breached, false);
});

test('BRO-8116: the shipped threshold file defines llmSessionDailyUsd', () => {
  const t = JSON.parse(fs.readFileSync(new URL('./config/provider-spend-thresholds.json', import.meta.url), 'utf8'));
  assert.equal(typeof t.llmSessionDailyUsd, 'number');
});

test('BRO-8116: foldSessionRows twice adds no duplicates', (t) => {
  const dir = require('./lib/tmpdir-for-tests.js').makeTmpDir(t, 'fold8116-');
  const from = path.join(dir, 'home.jsonl');
  const to = path.join(dir, 'tracked.jsonl');
  fs.writeFileSync(from, [JSON.stringify(sessRow('2026-11-23T10:00:00Z', 3)), JSON.stringify({ kind: 'api', costUsd: 1 })].join('\n') + '\n');
  assert.equal(foldSessionRows({ from, to }), 1);
  assert.equal(foldSessionRows({ from, to }), 0);
  assert.equal(fs.readFileSync(to, 'utf8').split('\n').filter(Boolean).length, 1);
});

// BRO-8356: Mac reviewer rows reach main only via push-session-llm-usage.sh; a window with
// none is missing evidence, and must not clear an open over-budget alert as "$0".
test('sessionAlertClears: no session rows in the window never clears; priced rows under the line do', () => {
  const { sessionAlertClears } = require('./lib/provider-spend-core.js');
  const empty = llmSessionBreach([], '2026-11-23', 25);
  assert.equal(empty.seen, 0);
  assert.equal(sessionAlertClears(empty), false);
  const ok = llmSessionBreach([{ ts: '2026-11-23T01:00:00Z', kind: 'session', costUsd: 1 }], '2026-11-23', 25);
  assert.equal(ok.seen, 1);
  assert.equal(sessionAlertClears(ok), true);
  assert.equal(sessionAlertClears(llmSessionBreach([{ ts: '2026-11-23T01:00:00Z', kind: 'session', costUsd: null }], '2026-11-23', 25)), false);
  assert.equal(sessionAlertClears(llmSessionBreach([{ ts: '2026-11-23T01:00:00Z', kind: 'session', costUsd: 99 }], '2026-11-23', 25)), false);
  assert.equal(sessionAlertClears(null), false);
});

// BRO-8511: a Mac row can reach origin twice (local flush + sync recovery push);
// exact duplicate lines must count once in the attribution numerator.
test('readCallLedger counts an exact duplicate ledger line once (BRO-8511)', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { readCallLedger } = req('./check-provider-spend.js');
  const fsm = await import('node:fs'); const osm = await import('node:os'); const pathm = await import('node:path');
  const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'cps-dedupe-'));
  const p = pathm.join(dir, 'ledger.jsonl');
  const a = JSON.stringify({ ts: '2026-12-11T17:37:11.821Z', provider: 'scrapingbee', script: 'gap-recovery-driver.js', credits: 1 });
  const b = JSON.stringify({ ts: '2026-12-11T17:37:12.000Z', provider: 'scrapingbee', script: 'gap-recovery-driver.js', credits: 1 });
  fsm.writeFileSync(p, `${a}\n${b}\n${a}\n`);
  try {
    const rows = readCallLedger(p);
    assert.equal(rows.length, 2);
    assert.equal(rows.reduce((s, r) => s + r.credits, 0), 2);
  } finally { fsm.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
});
