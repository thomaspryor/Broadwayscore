import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { planRoundupGapAlerts } = createRequire(import.meta.url)('./roundup-gap-plan.js');

test('opening-window alerts count and list only actual unresolved citations', () => {
  const urls = [
    'https://bachtrack.com/jenufa-metropolitan-opera-16-november-2026',
    'https://sydneyartsguide.com.au/the-fantasticks-at-hayes-theatre',
    'https://flixrec.tv/movies/details/the-good-thief-6016',
  ];
  const cited = 'https://example.org/current-review';
  const r = { showId: 'example', category: 'off-broadway', openingDate: '2026-11-20',
    missing: [...urls.map(url => ({ url, serpCensus: true })), { url: cited }],
    ingestResults: [...urls.map(url => ({ url, ok: false })), { url: cited, ok: false }],
    flaggedMisses: [{ url: 'https://example.org/held', reverify: true }],
  };
  const [alert] = planRoundupGapAlerts([r], true, Date.parse('2026-11-21')).alert;
  assert.equal(alert.counts.residual, 2);
  assert.deepEqual(alert.missing.map(x => x.url), [cited, 'https://example.org/held']);
});

// BRO-7756: the rollup re-armed on every review another pipeline was still collecting.
const { listedGapSince, OPENING_GAP_GRACE_HOURS, SLOW_MARKET_GAP_GRACE_HOURS } = createRequire(import.meta.url)('./roundup-gap-plan.js');
const NOW = Date.parse('2026-12-25T15:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600000).toISOString();
const GAP = 'https://www.thetimes.com/culture/theatre-dance/article/cirque-alice-review-southbank-fr6j2rz80';
const gapRow = (over = {}) => ({
  showId: 'cirque-alice-west-end-2026', category: 'west-end', openingDate: '2026-12-15',
  missing: [{ url: GAP, weRef: true }], ingestResults: [{ url: GAP, ok: false, reason: 'Fetch failed' }],
  computedAt: hoursAgo(0), ...over,
});

test('a gap first seen this run waits; one a later audit still finds alerts', () => {
  const young = gapRow({ listedGapSince: { [GAP]: hoursAgo(SLOW_MARKET_GAP_GRACE_HOURS - 1) } });
  assert.deepEqual(planRoundupGapAlerts([young], true, NOW), { alert: [], resolve: [] });
  const old = gapRow({ listedGapSince: { [GAP]: hoursAgo(SLOW_MARKET_GAP_GRACE_HOURS + 1) } });
  assert.equal(planRoundupGapAlerts([old], true, NOW).alert[0].counts.residual, 1);
});

test('time alone never alerts: the latest audit itself must still find the gap', () => {
  const stale = gapRow({ computedAt: hoursAgo(30), listedGapSince: { [GAP]: hoursAgo(30) } });
  assert.deepEqual(planRoundupGapAlerts([stale], true, NOW).alert, []);
});

test('a young gap neither hides an old one nor joins its count', () => {
  const flagged = 'https://example.org/held';
  const r = gapRow({
    flaggedMisses: [{ url: flagged, reverify: true, dirFlags: [{ flag: 'wrongProduction' }] }],
    listedGapSince: { [GAP]: hoursAgo(1), [flagged]: hoursAgo(48) },
  });
  const [a] = planRoundupGapAlerts([r], true, NOW).alert;
  assert.deepEqual([a.counts.residual, a.counts.flaggedOut, a.counts.failedIngest], [1, 1, 0]);
  assert.deepEqual(a.missing.map((m) => [m.url, m.why]), [[flagged, 'flagged wrongProduction']]);
});

test('a gap that appears as the alert window closes alerts at once instead of ageing out', () => {
  const late = gapRow({ openingDate: hoursAgo(20.5 * 24), listedGapSince: { [GAP]: hoursAgo(0) } });
  assert.equal(planRoundupGapAlerts([late], true, NOW).alert.length, 1);
  // First seen on day 19, never confirmed: still surfaces before day 21 ends.
  const unconfirmed = gapRow({ openingDate: hoursAgo(20.5 * 24), computedAt: hoursAgo(36), listedGapSince: { [GAP]: hoursAgo(36) } });
  assert.equal(planRoundupGapAlerts([unconfirmed], true, NOW).alert.length, 1);
});

test('off-Broadway late on day 3 still waits: its window runs to day 21', () => {
  const at = (category) => planRoundupGapAlerts([gapRow({ category, openingDate: hoursAgo(70), listedGapSince: { [GAP]: hoursAgo(0) } })], true, NOW).alert.length;
  assert.equal(at('off-broadway'), 0);
  assert.equal(at('broadway'), 1);
});

test('opening nights use the short grace, and a row with no stamps alerts at once', () => {
  const ob = { category: 'broadway', openingDate: '2026-12-24' };
  const at = (h) => planRoundupGapAlerts([gapRow({ ...ob, listedGapSince: { [GAP]: hoursAgo(h) } })], true, NOW).alert.length;
  assert.equal(at(OPENING_GAP_GRACE_HOURS - 1), 0);
  assert.equal(at(OPENING_GAP_GRACE_HOURS), 1);
  assert.equal(planRoundupGapAlerts([gapRow(ob)], true, NOW).alert.length, 1);
});

test('listedGapSince carries the first sighting, dates unstamped gaps from the prior audit, survives a run that missed the citation', () => {
  const now = hoursAgo(0);
  assert.deepEqual(listedGapSince(gapRow(), undefined, now), { [GAP]: now });
  assert.deepEqual(listedGapSince(gapRow(), gapRow({ computedAt: hoursAgo(12) }), now), { [GAP]: hoursAgo(12) });
  assert.deepEqual(listedGapSince(gapRow(), gapRow({ computedAt: hoursAgo(12), listedGapSince: { [GAP]: hoursAgo(40) } }), now), { [GAP]: hoursAgo(40) });
  const missedRun = gapRow({ missing: [], ingestResults: [] });
  missedRun.listedGapSince = listedGapSince(missedRun, gapRow({ listedGapSince: { [GAP]: hoursAgo(40) } }), hoursAgo(12));
  assert.deepEqual(listedGapSince(gapRow(), missedRun, now), { [GAP]: hoursAgo(40) });
  const ancient = gapRow({ missing: [], ingestResults: [], listedGapSince: { [GAP]: hoursAgo(24 * 30) } });
  assert.deepEqual(listedGapSince(gapRow({ missing: [] }), ancient, now), {}, 'old stamps are pruned');
  assert.deepEqual(listedGapSince(gapRow({ ingestResults: [{ url: GAP, ok: true }] }), undefined, now), {});
});

test('a cited review on an unregistered outlet still alerts and says why', () => {
  const url = 'https://thetheatrediaries.substack.com/p/private-jones-review-southwark-playhouse-elephant';
  const r = gapRow({ missing: [{ url, weRef: true }], ingestResults: [], weIngestBlocked: [{ url, reason: 'unregistered-host' }] });
  const [a] = planRoundupGapAlerts([r], true, NOW).alert;
  assert.equal(a.counts.uningested, 1);
  assert.equal(a.missing[0].why, 'unregistered-host');
});

test('a respelled URL keeps its first sighting', () => {
  const now = NOW.toISOString?.() ?? new Date(NOW).toISOString();
  const respelled = GAP.replace('https://', 'http://').replace(/\/$/, '') + '/';
  const prior = gapRow({ listedGapSince: { [respelled]: hoursAgo(40) } });
  assert.equal(listedGapSince(gapRow(), prior, now)[GAP], hoursAgo(40));
});
