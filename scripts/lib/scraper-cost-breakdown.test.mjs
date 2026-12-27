// BRO-9733: plain-English cost breakdown for the Monday scraper email. Parts must add up to the billed total,
// use plain job names, and never mention ScrapingBee once it is off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildCostBreakdown, jobName } = require('./scraper-cost-breakdown.js');

const rows = [
  { day: '2026-12-20', provider: 'brightdata', script: 'opening-night-poller.js', calls: 600 },
  { day: '2026-12-19', provider: 'brightdata', script: 'audit-show-review-gap.js', calls: 300 },
  { day: '2026-12-18', provider: 'brightdata', script: 'ingest-review-from-url.js', calls: 100 },
  { day: '2026-12-01', provider: 'brightdata', script: 'gather-reviews.js', calls: 99999 }, // outside the week
  { day: '2026-12-20', provider: 'scrapingdog', script: 'gather-reviews.js', calls: 100, credits: 500 },
  { day: '2026-12-20', provider: 'scrapingdog', script: 'collect-review-texts.js', calls: 100, credits: 500 },
  { day: '2026-12-20', provider: 'scrapingbee', script: 'x.js', calls: 5, credits: 25 },
];

test('Bright Data share splits the billed total by calls in the 7-day window', () => {
  const b = buildCostBreakdown(rows, { endDay: '2026-12-20', bdBilled7: 20 });
  assert.match(b.text, /Bright Data \(\$20 this week\)/);
  assert.match(b.text, /the opening-night checker \(about \$12\)/);
  assert.match(b.text, /the missing-review check \(about \$6\)/);
  assert.match(b.text, /single-review imports \(about \$2\)/);
  assert.doesNotMatch(b.text, /main review search \(about/, 'rows outside the week are ignored');
});

test('plain words only: no file names, no ScrapingBee, no raw floats', () => {
  const b = buildCostBreakdown(rows, { endDay: '2026-12-20', bdBilled7: 20.123456, runs: { total: 1024, failed: 8, cancelled: 61 } });
  assert.doesNotMatch(b.text, /\.js|ScrapingBee|\d\.\d{3,}/);
  assert.match(b.text, /ran 1,024 times\. 8 failed/);
  assert.match(b.text, /61 were cancelled \(usually replaced by a newer run/);
});

test('no rows: nothing to say', () => {
  assert.equal(buildCostBreakdown([], { endDay: '2026-12-20' }), null);
  assert.equal(buildCostBreakdown(rows, {}), null);
});

test('unknown job falls back to words', () => {
  assert.equal(jobName('scrape-playbill-verdict.js'), 'scrape playbill verdict');
});

test('small shares never read "about under $1"; undated or null rows are skipped', () => {
  const b = buildCostBreakdown([...rows, null, { provider: 'brightdata', script: 'x.js', calls: 99999 }],
    { endDay: '2026-12-20', bdBilled7: 1.5, runs: { total: 1, failed: 0, cancelled: 0 } });
  assert.doesNotMatch(b.text, /about under/);
});
