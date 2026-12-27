// BRO-8933: weekly scraper cost email. Requires the real builder (CLAUDE.md rule 15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildWeeklyScraperCostEmail } = require('../../scripts/lib/weekly-scraper-cost-email.js');

function day(i, { bd = 3, bb = 1, sdCredits = 100000, sbCredits = 100, cycleUsed = 500000, cap = 5180673, renewal = '2027-01-03' } = {}) {
  const d = new Date(Date.UTC(2026, 11, 1) + i * 86400000).toISOString().slice(0, 10);
  return { day: d, providers: {
    brightdata: { status: 'ok', cost: bd }, browserbase: { status: 'ok', cost: bb },
    scrapingdog: { status: 'ok', cycleUsed, cap, dayCredits: sdCredits, renewalDate: renewal },
    scrapingbee: { status: 'ok', cycleUsed: 1, cap: 2, dayCredits: sbCredits, renewalDate: '2026-12-24' } } };
}
const ledger = (n, f = () => ({})) => Array.from({ length: n }, (_, i) => day(i, f(i)));

test('weekly change appears once in the provider breakdown', () => {
  const days = ledger(14, (i) => (i >= 7 ? { bd: 6 } : { bd: 3 })); // Bright Data doubles in the last week
  const e = buildWeeklyScraperCostEmail(days);
  assert.match(e.text.split('\n\n')[0], /about \$\d+ a month/);
  assert.equal((e.text.match(/up \$21/g) || []).length, 1);
  assert.match(e.text, /Bright Data: \$42 last 7 days \(\$21 the week before, up \$21\)/);
});

test('run-rate divides by days present, not a flat 30', () => {
  const e = buildWeeklyScraperCostEmail(ledger(14, () => ({ bd: 3, bb: 1 })));
  assert.match(e.text, /about \$90 a month/); // 3 * 30
  assert.match(e.text, /about \$30 a month/); // 1 * 30
});

test('no prior week on record is stated, not invented', () => {
  const e = buildWeeklyScraperCostEmail(ledger(5));
  assert.match(e.text, /no full prior week on record/);
});

test('ScrapingBee appears only with real new usage', () => {
  assert.doesNotMatch(buildWeeklyScraperCostEmail(ledger(14)).text, /ScrapingBee/);
  assert.match(buildWeeklyScraperCostEmail(ledger(14, () => ({ sbCredits: 1000 }))).text, /ScrapingBee \(cancelled\) shows new usage/);
});

test('Scrapingdog flags the next plan down only when the projected cycle fits its 1M credits (not half the rolled-over cap)', () => {
  const small = buildWeeklyScraperCostEmail(ledger(14, () => ({ cycleUsed: 300000 })));
  assert.match(small.text, /\$90 plan \(1,000,000 credits\) would fit/); // 300K in 10 days -> ~900K
  const mid = buildWeeklyScraperCostEmail(ledger(14, () => ({ cycleUsed: 800000 }))); // ~2.4M: under half the 5.18M cap, too big for $90
  assert.doesNotMatch(mid.text, /would fit/);
  const full = buildWeeklyScraperCostEmail(ledger(14, () => ({ cycleUsed: 5000000 })));
  assert.doesNotMatch(full.text, /would fit/);
  assert.match(full.text, /renews 2027-01-03/);
});

test('plain English: no em dashes, under 200 words, empty ledger returns null', () => {
  const e = buildWeeklyScraperCostEmail(ledger(30));
  assert.ok(!/—/.test(e.text + e.html + e.subject));
  assert.ok(e.text.split(/\s+/).length < 200);
  assert.equal(buildWeeklyScraperCostEmail([]), null);
});

test('a partial prior week is not compared against a full week', () => {
  const e = buildWeeklyScraperCostEmail(ledger(10)); // only 3 days precede the last 7
  assert.match(e.text, /no full prior week on record/);
  assert.doesNotMatch(e.text, /the week before/);
});

test('sparse and malformed rows do not crash or invent numbers', () => {
  assert.equal(buildWeeklyScraperCostEmail([]), null);
  assert.equal(buildWeeklyScraperCostEmail(null), null);
  const days = [
    { day: '2026-12-01', providers: {} },
    { day: '2026-12-02', providers: { brightdata: { status: 'ok' }, scrapingdog: { status: 'baseline', cycleUsed: 5 } } },
    { day: '2026-12-03', providers: { brightdata: { status: 'ok', cost: 'n/a' }, browserbase: { status: 'ok', cost: 2 }, scrapingdog: { status: 'ok' } } },
  ];
  const e = buildWeeklyScraperCostEmail(days);
  assert.ok(e && !/NaN|undefined|Infinity/.test(e.text));
  assert.match(e.text, /Browserbase: \$2 last 7 days/);
});

test('weekly dedupe finds only this week\'s scraper cost email to the owner', async () => {
  const { findEarlierSend } = require('../../scripts/lib/owner-email-send.js');
  const list = { data: [
    { id: 'a', subject: '[BWSC] Morning digest (2026-W50)', to: ['o@x.com'], last_event: 'delivered' },
    { id: 'b', subject: '[BWSC] Scraper cost (2026-W50): $134 a month', to: ['o@x.com'], last_event: 'delivered' } ] };
  const fetchFn = async () => ({ ok: true, json: async () => list });
  const hit = await findEarlierSend({ subjectNeedle: 'Scraper cost (2026-W50)', to: 'O@x.com', apiKey: 'k', fetchFn });
  assert.equal(hit.id, 'b');
  assert.equal(await findEarlierSend({ subjectNeedle: 'Scraper cost (2026-W51)', to: 'o@x.com', apiKey: 'k', fetchFn }), null);
});
