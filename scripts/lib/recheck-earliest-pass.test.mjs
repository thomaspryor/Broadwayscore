// BRO-8426: the earliest date a recheck command can possibly pass. BRO-7437 and
// BRO-7669 were stamped RECHECK-AFTER days before their quiet windows ended, so
// the nightly recheck failed both and filed a card nobody could act on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { earliestPassFor } = require('./recheck-earliest-pass.js');
const { earliestClassPass } = require('../recurrence-detector.js');
const { earliestPass } = require('../check-alert-condition-absent.js');
const { absenceQuietHoursFor } = require('./owner-alert-router.js');

const H = 36e5;
const NOW = Date.parse('2026-11-28T11:00:00Z');
const iso = (hoursAgo) => new Date(NOW - hoursAgo * H).toISOString();
const noReplay = { replay: () => null };

test('only registered probe scripts are looked up; anything else is "no window known"', () => {
  assert.equal(earliestPassFor('node scripts/check-never-audited-backlog.js --max=100', NOW), null);
  assert.equal(earliestPassFor('npx tsc --noEmit', NOW), null);
  assert.equal(earliestPassFor('', NOW), null);
  assert.equal(earliestPassFor('node scripts/recurrence-detector.js', NOW), null, 'no --check-class');
});

test('recurrence class: QUIET_DAYS after the last case (BRO-7437: case 11-23 -> 12-14)', () => {
  const snap = { lastSeenByKey: { 'shows missing poster synopsis tickets': '2026-11-23T12:41:17.620Z' } };
  const r = earliestClassPass('shows-missing-poster-synopsis-tickets', snap, NOW);
  assert.equal(new Date(r.atMs).toISOString().slice(0, 10), '2026-12-14');
  assert.match(r.why, /21 quiet days/);
  assert.equal(earliestClassPass('shows-missing-poster-synopsis-tickets', snap, Date.parse('2026-12-15T00:00:00Z')), null, 'window over');
  assert.equal(earliestClassPass('never-seen-class', snap, NOW), null, 'unknown class');
});

const ledger = (conditions) => [{ path: 'fixture', conditions: { 'heartbeat:x': { status: 'open', lastSeen: iso(1) }, ...conditions } }];

test('alert row: lastSeen + the router family quiet hours (BRO-7669 shape: opening-night-* 168h)', () => {
  const key = 'opening-night-fulltext-mentions-show:some-show';
  const r = earliestPass(ledger({ [key]: { status: 'open', lastSeen: iso(156) } }), key, NOW, noReplay);
  assert.equal(r.atMs, NOW - 156 * H + 168 * H);
  assert.equal(absenceQuietHoursFor(key), 168);
  const gap = 'gap:show/outlet--a.json';
  assert.equal(earliestPass(ledger({ [gap]: { status: 'open', lastSeen: iso(200) } }), gap, NOW, noReplay).atMs, NOW - 200 * H + 336 * H, 'gap: family waits 336h');
});

test('alert row: no quiet rule -> unknown cadence; resolved, past window or stale ledger -> null', () => {
  const odd = 'some-unknown-family:x';
  assert.match(earliestPass(ledger({ [odd]: { status: 'open', lastSeen: iso(2) } }), odd, NOW, noReplay).why, /cadence is unknown/);
  const key = 'opening-night-fulltext-mentions-show:s';
  assert.equal(earliestPass(ledger({ [key]: { status: 'resolved', lastSeen: iso(5), resolvedAt: iso(4) } }), key, NOW, noReplay), null);
  assert.equal(earliestPass(ledger({ [key]: { status: 'open', lastSeen: iso(170) } }), key, NOW, noReplay), null);
  const stale = [{ path: 'old', conditions: { [key]: { status: 'open', lastSeen: iso(100) } } }];
  assert.equal(earliestPass(stale, key, NOW, noReplay), null, 'a stale ledger proves nothing');
});

test('alert row: the latest row across ledgers wins; a replay that decides means no wait', () => {
  const key = 'opening-night-fulltext-mentions-show:s';
  const two = [...ledger({ [key]: { status: 'open', lastSeen: iso(150) } }), { path: 'b', conditions: { [key]: { status: 'open', lastSeen: iso(10) } } }];
  assert.equal(earliestPass(two, key, NOW, noReplay).atMs, NOW - 10 * H + 168 * H);
  const rk = 'opening-night-revival-unverified-the-ugly-one';
  const l = ledger({ [rk]: { status: 'open', lastSeen: iso(6) } });
  assert.equal(earliestPass(l, rk, NOW, { replay: () => ({ code: 0, message: 'PASS' }) }), null);
  assert.ok(earliestPass(l, rk, NOW, noReplay).atMs > NOW, 'replay undecided -> ledger window');
});

test('BRO-6867: a scraper-cost-report row is resolved by the next weekly report, not "never"', () => {
  // Real shape from 2026-11-30: report fired Mon 11-24 01:35Z, recheck ran Mon 11-30
  // before that day's report, read "firing", and handed both cards back to a worker.
  const now = Date.parse('2026-11-30T12:24:00Z');
  const lastSeen = '2026-11-24T01:35:46.401Z';
  const at = (h) => new Date(now - h * H).toISOString();
  for (const key of require('./cost-report-alerts.js').CARD_KEYS) {
    assert.equal(absenceQuietHoursFor(key), null, 'no absence rule: only the report resolves it');
    const led = [{ path: 'fixture', conditions: { 'heartbeat:x': { status: 'open', lastSeen: at(1) }, [key]: { status: 'open', lastSeen } } }];
    const r = earliestPass(led, key, now, noReplay);
    assert.notEqual(r.never, true, 'waiting for the next report does make it pass');
    assert.equal(r.atMs, Date.parse(lastSeen) + 180 * H, 'next weekly run plus 12h jitter');
    assert.ok(r.atMs > now, 'a Monday recheck is too early');
    assert.match(r.why, /weekly Scraper Cost Report/);
    assert.equal(earliestPass(led, key, Date.parse(lastSeen) + 181 * H, noReplay), null, 'after the next run: no window left');
  }
  const retired = 'scraper-cost-report:retired-key';
  const led = [{ path: 'fixture', conditions: { 'heartbeat:x': { status: 'open', lastSeen: at(1) }, [retired]: { status: 'open', lastSeen } } }];
  assert.match(earliestPass(led, retired, now, noReplay).why, /cadence is unknown/, 'the report does not resolve retired keys, and other producers are unknown');
});

test('BRO-6867: the cost-report resolve cadence matches the workflow cron', async () => {
  const fs = await import('node:fs');
  const yml = fs.readFileSync(new URL('../../.github/workflows/scraper-cost-report.yml', import.meta.url), 'utf8');
  const crons = [...yml.matchAll(/cron:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(crons, ['0 14 * * 1'], 'weekly, once: update RESOLVE_CADENCE_HOURS if this changes');
  assert.equal(require('./cost-report-alerts.js').RESOLVE_CADENCE_HOURS, 168);
});
