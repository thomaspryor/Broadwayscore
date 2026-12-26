// BRO-8125: NYT publishes reviews at any hour (A Kidman Carol, 2026-12-01 16:00 UTC, 13h after press night).
// The 3h window-poller tick lost the race to the hourly sweeps three-plus times, each graded a first-pass miss.
// Rule: the window poller has an hourly tick that reads only free feeds (no paid fetches).
// BRO-7574: that tick reads every in-window outlet (not a fixed list); 1 Minute Critic lost the race on HOLE! (2026-12-11).
// BRO-8348: Time Out London lost the same race (Robin Hood posted between the 16:05 and 18:27 window runs on
// 2026-12-01, sweep found it 18:08; Fly You Fools 2026-11-30), so its plain-fetched listing joins the hourly tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const yaml = fs.readFileSync(path.join(ROOT, '.github/workflows/outlet-listing-poller-window.yml'), 'utf8');
const crons = [...yaml.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);

test('window poller has an hourly cron tick besides the 3h one', () => {
  const hourly = crons.filter((c) => /^\d+ \* \* \* \*$/.test(c));
  assert.equal(hourly.length, 1, `crons: ${crons}`);
  assert.ok(crons.includes('17 */3 * * *'));
});

function hourlyArgs() {
  const hourly = crons.find((c) => /^\d+ \* \* \* \*$/.test(c));
  assert.ok(hourly);
  // BRO-8190: the step asks windowRunMode for the mode; the hourly schedule (not re-dispatched) must be 'free'.
  assert.equal(createRequire(import.meta.url)('../../scripts/lib/outlet-opening-window.js').windowRunMode({ schedule: hourly }), 'free');
  const m = yaml.match(/"\$\{MODE\}" = "free" \]; then\s*ARGS="([^"]+)"/);
  assert.ok(m, 'no free-mode ARGS branch in the poll step');
  return m[1];
}
const hourlyOutlets = () => (hourlyArgs().match(/--outlets ([a-z0-9,_-]+)/) || [, ''])[1].split(',').filter(Boolean);

const require = createRequire(import.meta.url);
const poller = require('../../scripts/outlet-listing-poller.js');

test('the hourly tick reads every in-window outlet with zero paid fetches (no fixed --outlets list)', () => {
  const args = hourlyArgs();
  // BRO-7574: a fixed list (nytimes,timeout-london) left every other free feed on the 3h tick, and
  // 1 Minute Critic's HOLE! review lost the race to the sweep. Window mode picks the outlets itself.
  assert.deepEqual(hourlyOutlets(), [], `hourly tick must not pin --outlets: ${args}`);
  assert.match(args, /--max-paid 0\b/);
  assert.match(args, /--opening-window/);
  assert.ok(/EVENT_SCHEDULE:\s*\$\{\{\s*github\.event\.schedule\s*\}\}/.test(yaml));
});

const ow = require('../../scripts/lib/outlet-opening-window.js');
// Outlets the hourly tick polls: the workflow's real args through the poller's parseArgs, then the same
// selection main() calls (a pinned --outlets list, else windowRunOutlets).
function hourlyPolled({ windowShows, lateShows, allShows, allReviews, now }) {
  const opts = poller.parseArgs(hourlyArgs().split(/\s+/).filter(Boolean));
  assert.equal(opts.openingWindow, true);
  assert.equal(opts.maxPaid, 0);
  if (opts.outlets) return opts.outlets;
  return ow.windowRunOutlets({ windowShows, lateShows, allShows, allReviews, outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG,
    wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, minShowCount: opts.minShowCount, now }).outlets;
}

test('BRO-7574 replay: the hourly tick after HOLE! (2026-12-11 18:47 UTC) polls one-minute-critic, a free rss feed', () => {
  const now = Date.parse('2026-12-11T18:47:00Z');
  const hole = { id: 'hole-off-broadway-2026', title: 'HOLE!', category: 'off-broadway', status: 'open', openingDate: '2026-12-08', previewsStartDate: '2026-11-24' };
  const others = [
    { id: 'the-visitors-off-broadway-2026', category: 'off-broadway', status: 'open', openingDate: '2026-11-10' },
    { id: 'slanted-floors-off-broadway-2026', category: 'off-broadway', status: 'open', openingDate: '2026-11-03' },
  ];
  const allShows = [hole, ...others];
  const allReviews = others.flatMap((s) => [{ showId: s.id, outletId: 'one-minute-critic' }, { showId: s.id, outletId: 'nytimes' }]);
  const windowShows = ow.selectWindowShows(allShows, now);
  assert.ok(windowShows.some((s) => s.id === hole.id), 'HOLE! is in the 0-3 day window on 2026-12-11');
  const polled = hourlyPolled({ windowShows, lateShows: ow.selectLateWindowShows(allShows, now), allShows, allReviews, now });
  assert.ok(polled.includes('one-minute-critic'), `hourly tick polls: ${polled}`);
  assert.ok(polled.includes('nytimes'), 'NYT (BRO-8125) stays on the hourly tick');
  assert.equal(poller.OUTLET_STRATEGY_CONFIG['one-minute-critic'].strategy, 'rss', 'OMC must stay a free feed for the --max-paid 0 tick');
  for (const id of polled) assert.ok(ow.windowStrategyFor(id, poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), `${id} has no window strategy (would need SERP)`);
});

test('BRO-7574: a budget-refused feed read (hourly --max-paid 0 tick) keeps the last real feed-health reading', () => {
  const refused = Object.assign(new Error('paid fetch budget exhausted'), { code: 'PAID_BUDGET' });
  const health = { 'front-row-center': { strategy: 'rss', directBlocked: true }, slant: { strategy: 'rss' } };
  poller.recordFeedFailure(health, 'front-row-center', refused);
  assert.equal('front-row-center' in health, false, 'refused read must not write an error entry');
  poller.recordFeedFailure(health, 'slant', new Error('HTTP 500'));
  assert.equal(health.slant.error, 'HTTP 500', 'a real failure is still recorded');
  const report = poller.buildFeedHealthReport(health, [], { partial: true, holdStreak: true,
    previous: { outlets: { 'front-row-center': { strategy: 'rss', newestFiltered: '2026-12-10', error: null, failStreak: 0 } } } });
  assert.equal(report.outlets['front-row-center'].newestFiltered, '2026-12-10');
});

test('timeout-london listing is read by plain fetch and yields the Robin Hood review (BRO-8348 replay)', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  assert.equal(sc.usePlainFetch, true, 'timeout-london must plain-fetch, or the --max-paid 0 hourly tick reads nothing');
  const html = `<html><body>${'x'.repeat(600)}<article><a href="https://www.timeout.com/london/theatre/robin-hood-and-the-merry-mandem-review"><h3>Robin Hood and the Merry Mandem</h3></a></article></body></html>`;
  let calls = 0;
  const log = console.log; console.log = () => {};
  let items;
  try {
    items = await poller.fetchViaListingHtml('timeout-london', sc.url, sc.urlFilter, sc.usePlainFetch, { plainFetch: async () => { calls++; return html; } });
  } finally { console.log = log; }
  assert.equal(calls, 1);
  assert.ok(items.some((i) => /robin-hood-and-the-merry-mandem-review$/.test(i.url)), JSON.stringify(items));
});

test('nytimes is a free rss outlet in the poller (hourly tick costs nothing)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/outlet-listing-poller.js'), 'utf8');
  assert.match(src, /nytimes:\s*\{\s*strategy:\s*'rss'/);
});

test('the collect step is gated so the hourly tick only collects when it created a stub', () => {
  const m = yaml.match(/name: Collect and score in-window shows[^\n]*\n(?:\s*#[^\n]*\n)*\s*if: ([^\n]+)/);
  assert.ok(m, 'collect step not found');
  assert.match(m[1], /steps\.poll\.outputs\.mode != 'free'/);
  assert.match(m[1], /steps\.poll\.outputs\.new_stubs != '0'/);
});

// BRO-8348 review: the 3h/daily ticks must keep the paid path they had before plain-first.
const ROBIN = `<html><body>${'x'.repeat(600)}<article><a href="https://www.timeout.com/london/theatre/robin-hood-and-the-merry-mandem-review"><h3>Robin Hood</h3></a></article></body></html>`;
async function quiet(fn) { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } }

test('timeout-london: a blocked plain read falls back to the paid fetch when budget allows (3h tick)', async () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG['timeout-london'];
  assert.equal(sc.paidFallback, true);
  for (const plain of [async () => { throw new Error('HTTP 403'); }, async () => '<html>consent</html>']) {
    let paid = 0;
    const items = await quiet(() => poller.fetchViaListingHtml('timeout-london', sc.url, sc.urlFilter, true,
      { paidFallback: true, plainFetch: plain, paidFetch: async () => { paid++; return { content: ROBIN }; } }));
    assert.equal(paid, 1);
    assert.ok(items.some((i) => /robin-hood/.test(i.url)));
  }
});

test('timeout-london: at --max-paid 0 the fallback is refused and costs nothing (hourly tick)', async () => {
  const refuse = async () => { const e = new Error('paid fetch budget exhausted'); e.code = 'PAID_BUDGET'; throw e; };
  await assert.rejects(quiet(() => poller.fetchViaListingHtml('timeout-london', 'https://www.timeout.com/london/x', null, true,
    { paidFallback: true, plainFetch: async () => { throw new Error('HTTP 403'); }, paidFetch: refuse })), /HTTP 403/);
  const items = await quiet(() => poller.fetchViaListingHtml('timeout-london', 'https://www.timeout.com/london/x', null, true,
    { paidFallback: true, plainFetch: async () => 'short', paidFetch: refuse }));
  assert.deepEqual(items, []);
});
