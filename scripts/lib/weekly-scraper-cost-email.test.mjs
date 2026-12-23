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

test('a stale Scrapingdog reading (over 35 days old) stops adding the flat fee', () => {
  const d = days(30, { perDay: 97000, used: (i) => 97000 * (i + 1) });
  for (const x of d.slice(1)) delete x.providers.scrapingdog; // only day 1 has a reading
  const fresh = buildWeeklyScraperCostEmail(d);
  assert.equal(Math.round(fresh.totalMonthly), 120 + SCRAPINGDOG_PLAN.usd); // 29 days old: still counts
  const stale = buildWeeklyScraperCostEmail(d, { today: '2026-12-20' }); // 49 days old
  assert.equal(Math.round(stale.totalMonthly), 120);
  assert.doesNotMatch(stale.text, /Scrapingdog/);
});

test('projection counts days from the real cycle start, not a flat 30-day guess', () => {
  // Cycle starts 2026-11-03 (renewal 2026-12-03). By 11-30 that is 28 days; 900K used -> ~964K, fits the 1M plan.
  // The old 30-minus-days-left math said 27 elapsed days -> 1,000,000, which did not fit.
  const d = days(30, { perDay: 0, used: () => 900000 });
  assert.match(buildWeeklyScraperCostEmail(d).text, /cycle ends near 964,286 credits/);
});

test('BRO-9751: cycle usage and renewal countdown name the actual billing reading', () => {
  // The Dec 20 ledger row was read on Dec 21. The live table later showed
  // 1,924,919 credits; these are separate observations, not conflicting bills.
  const d = [{ day: '2026-12-20', providers: { scrapingdog: {
    status: 'ok', cycleUsed: 1881881, cap: 5180673, dayCredits: 84559,
    readAt: '2026-12-21T09:02:54.317Z', renewalDate: '2027-01-03',
  } } }];
  const before = structuredClone(d);
  for (const opts of [{}, { today: '2026-12-23' }]) {
    const e = buildWeeklyScraperCostEmail(d, opts);
    for (const body of [e.text, e.html]) {
      assert.match(body, /1,881,881 of 5,180,673 credits used this cycle as of 2026-12-21T09:02:54.317Z/);
      assert.match(body, /renews 2027-01-03 \(13 days from that reading\)/);
    }
  }
  assert.deepEqual(d, before);
});

test('a carried-forward reading keeps its own date and projection', () => {
  const d = days(30, { perDay: 0, used: () => 900000 });
  d.at(-1).providers.scrapingdog.readAt = '2026-12-01T08:00:00Z';
  d.push({ day: '2026-12-02', providers: {} });
  const e = buildWeeklyScraperCostEmail(d);
  assert.match(e.text, /as of 2026-12-01T08:00:00.000Z/);
  assert.match(e.text, /renews 2026-12-03 \(2 days from that reading\)/);
  assert.match(e.text, /cycle ends near 931,034 credits/);
});

test('legacy readings without a valid timestamp name the ledger day, never invent a reading time', () => {
  for (const readAt of [undefined, 'invalid']) {
    const d = days(30, { perDay: 0, used: () => 900000 });
    d.at(-1).providers.scrapingdog.readAt = readAt;
    d.push({ day: '2026-12-02', providers: {} });
    const e = buildWeeklyScraperCostEmail(d);
    assert.match(e.text, /this cycle \(ledger day 2026-11-30; reading time unavailable\)/);
    assert.match(e.text, /renews 2026-12-03,/);
    assert.doesNotMatch(e.text, /days from that reading|Invalid Date/);
    assert.match(e.text, /cycle ends near 964,286 credits/);
  }
});
