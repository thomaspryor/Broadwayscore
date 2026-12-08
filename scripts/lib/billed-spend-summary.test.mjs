// LIVE-DATA-LANE: asserts against the bot-written provider-spend ledger (real-ledger run-rate check)
import { createRequire } from 'module';
import assert from 'node:assert/strict';
import { test } from 'node:test';
const require = createRequire(import.meta.url);
const { summarize, formatSummary, readDays, DEFAULT_FILE } = require('./billed-spend-summary.js');

const mk = (day, bd, sdCredits) => ({ day, providers: { brightdata: { status: 'ok', cost: bd }, scrapingdog: { status: 'ok', dayCredits: sdCredits }, browserbase: { status: 'baseline' } } });

test('Bright Data is summed from billed cost, not sampled requests', () => {
  const days = Array.from({ length: 30 }, (_, i) => mk(`2026-11-${String(i + 1).padStart(2, '0')}`, 3.5, 100000));
  const s = summarize(days);
  assert.equal(s.providers.brightdata.last7, 24.5);
  assert.equal(s.providers.brightdata.last30, 105);
  assert.equal(Math.round(s.providers.brightdata.monthly), 105);
});
test('baseline rows are not counted as spend and short ledgers are not understated', () => {
  const s = summarize([mk('2026-12-01', 2, 0), { day: '2026-12-02', providers: { brightdata: { status: 'baseline' } } }]);
  assert.equal(s.providers.brightdata.last30Days, 1);
  assert.equal(s.providers.brightdata.monthly, 60);
});
test('format leads with the billed header and lists every provider', () => {
  const out = formatSummary(summarize([mk('2026-12-01', 3, 1000)]));
  assert.match(out, /^Billed spend/);
  for (const p of ['brightdata', 'browserbase', 'scrapingdog', 'scrapingbee']) assert.match(out, new RegExp(p));
});
test('real ledger: Bright Data run-rate is in the real-billing range, not the $1.50 sample figure', () => {
  const days = readDays(DEFAULT_FILE);
  assert.ok(days.length > 30);
  assert.ok(summarize(days).providers.brightdata.monthly > 20);
});
