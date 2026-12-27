// LIVE-DATA-LANE: reads data/reviews.json and data/shows.json (untracked core data) to check the BRO-8268 never-covered-market answers on real coverage. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const mh = require('../../scripts/lib/site-search-market-history.js');

mh._resetCacheForTests();
const REAL_COUNTS = mh.loadDomainCategoryCounts();
test('real data loads and gives the expected answers for the four JS outlets',
  { skip: !REAL_COUNTS && 'no data/reviews.json + shows.json in this checkout (CI checks out core data)' }, () => {
  const counts = REAL_COUNTS;
  const d = (domain, category) => mh.neverCoveredMarketDecision({ domain, category, counts, env: {} }).reason;
  assert.equal(d('deadline.com', 'broadway'), 'covered');
  assert.equal(d('ew.com', 'broadway'), 'covered');
  assert.equal(d('timeout.com', 'broadway'), 'covered');
  assert.equal(d('timeout.com', 'off-broadway'), 'covered');
  assert.equal(d('hollywoodreporter.com', 'west-end'), 'covered');
  assert.equal(d('deadline.com', 'west-end'), 'covered');
});

// Which outlets have never covered a market changes whenever a review arrives:
// deadline.com (2026-11-29) and ew.com (2026-12-27, Dreamgirls in London) each
// turned a hard-coded 'never-covered' red by gaining a real West End review.
// So the never-covered cases are read from the review list itself.
test('never-covered matches an independent count of the reviews, whichever outlets those are today',
  { skip: !REAL_COUNTS && 'no data/reviews.json + shows.json in this checkout (CI checks out core data)' }, () => {
  const reviews = JSON.parse(readFileSync('data/reviews.json', 'utf8')).reviews;
  const shows = JSON.parse(readFileSync('data/shows.json', 'utf8')).shows;
  const westEnd = new Set(shows.filter((s) => s.category === 'west-end').map((s) => s.id));
  const totals = new Map();
  for (const r of reviews) {
    let host;
    try { host = new URL(r.url).hostname.replace(/^www\./, ''); } catch { continue; }
    const t = totals.get(host) || { all: 0, westEnd: 0 };
    t.all++;
    if (westEnd.has(r.showId)) t.westEnd++;
    totals.set(host, t);
  }
  const reason = (domain) => mh.neverCoveredMarketDecision({ domain, category: 'west-end', counts: REAL_COUNTS, env: {} }).reason;
  const busy = [...totals].filter(([, t]) => t.all >= 100);
  // A review on a subdomain counts for its parent domain, as it does in the gate.
  const westEndHosts = [...totals].filter(([, t]) => t.westEnd > 0).map(([h]) => h);
  const isCovered = (h) => westEndHosts.some((w) => w === h || w.endsWith(`.${h}`));
  const never = busy.map(([h]) => h).filter((h) => !isCovered(h));
  const covered = busy.map(([h]) => h).filter(isCovered);
  assert.ok(never.length > 0 && covered.length > 0, `need both kinds to compare (never ${never.length}, covered ${covered.length})`);
  assert.deepEqual(never.filter((h) => reason(h) !== 'never-covered'), [], 'outlets with no West End review must be never-covered');
  assert.deepEqual(covered.filter((h) => reason(h) !== 'covered'), [], 'outlets with a West End review must be covered');
});
