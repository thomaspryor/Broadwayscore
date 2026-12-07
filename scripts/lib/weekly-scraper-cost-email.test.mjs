// BRO-8933 follow-up: the weekly cost email headline must include the flat Scrapingdog plan, not only pay-as-you-go vendors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildWeeklyScraperCostEmail, SCRAPINGDOG_PLAN } = require('./weekly-scraper-cost-email.js');

function days(n, sd) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const day = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10);
    const providers = { brightdata: { status: 'ok', cost: 3 }, browserbase: { status: 'ok', cost: 1 } };
    if (sd) providers.scrapingdog = { status: 'ok', cycleUsed: sd.used(i), cap: 5180673, dayCredits: sd.perDay, renewalDate: '2026-12-03' };
    out.push({ day, providers });
  }
  return out;
}

test('headline total includes the flat Scrapingdog plan when Scrapingdog is in use', () => {
  const e = buildWeeklyScraperCostEmail(days(30, { perDay: 97000, used: (i) => 97000 * (i + 1) }));
  assert.equal(Math.round(e.totalMonthly), 90 + 30 + SCRAPINGDOG_PLAN.usd);
  assert.match(e.text, /across Scrapingdog, Bright Data and Browserbase/);
  assert.match(e.text, /Scrapingdog: \$200 a month flat/);
  assert.doesNotMatch(e.text, /plan \(1,000,000 credits\) would fit/);
});

test('no Scrapingdog data: total is pay-as-you-go only', () => {
  const e = buildWeeklyScraperCostEmail(days(30, null));
  assert.equal(Math.round(e.totalMonthly), 120);
  assert.match(e.text, /across Bright Data and Browserbase\./);
});

test('downgrade hint compares against the next plan down, not the rolled-over cap', () => {
  const low = days(30, { perDay: 20000, used: (i) => 20000 * (i + 1) });
  assert.match(buildWeeklyScraperCostEmail(low).text, /\$90 plan \(1,000,000 credits\) would fit/);
  const mid = days(30, { perDay: 60000, used: (i) => 60000 * (i + 1) }); // ~1.8M: under half the 5.18M cap, still too big for $90
  assert.doesNotMatch(buildWeeklyScraperCostEmail(mid).text, /would fit/);
});
