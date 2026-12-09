// BRO-8125: NYT publishes reviews at any hour (A Kidman Carol, 2026-12-01 16:00 UTC, 13h after press night).
// The 3h window-poller tick lost the race to the hourly sweeps three-plus times, each graded a first-pass miss.
// Rule: the window poller has an hourly tick that reads only free feeds (no paid fetches).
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
  const re = new RegExp(`"\\$\\{EVENT_SCHEDULE\\}" = "${hourly.replace(/[*]/g, '\\*')}"[^\\n]*; then\\s*ARGS="([^"]+)"`);
  const m = yaml.match(re);
  assert.ok(m, 'no EVENT_SCHEDULE branch for the hourly cron');
  return m[1];
}
const hourlyOutlets = () => (hourlyArgs().match(/--outlets ([a-z0-9,_-]+)/) || [, ''])[1].split(',').filter(Boolean);

const require = createRequire(import.meta.url);
const poller = require('../../scripts/outlet-listing-poller.js');

test('the hourly tick runs nytimes and timeout-london with zero paid fetches', () => {
  const args = hourlyArgs();
  assert.deepEqual(hourlyOutlets().sort(), ['nytimes', 'timeout-london']);
  assert.match(args, /--max-paid 0\b/);
  assert.match(args, /--opening-window/);
  assert.ok(/EVENT_SCHEDULE:\s*\$\{\{\s*github\.event\.schedule\s*\}\}/.test(yaml));
});

test('every hourly outlet reads a free source (rss, or a plain-fetched listing)', () => {
  for (const id of hourlyOutlets()) {
    const sc = poller.OUTLET_STRATEGY_CONFIG[id];
    assert.ok(sc, `${id} has no strategy config`);
    const free = sc.strategy === 'rss' || (sc.strategy === 'listing-html' && sc.usePlainFetch === true);
    assert.ok(free, `${id} needs a paid fetch (${sc.strategy}, usePlainFetch=${sc.usePlainFetch}); the hourly tick runs --max-paid 0`);
  }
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
  assert.match(m[1], /github\.event\.schedule != '47 \* \* \* \*'/);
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
