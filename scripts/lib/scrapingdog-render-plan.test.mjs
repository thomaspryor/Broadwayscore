// BRO-8696: Bachtrack reviews load their body after the page does. Scrapingdog, the only tier that reaches the site from
// GitHub, returned a 1049-char shell every time, and each new review became a "servers cannot fetch" card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.env.SCRAPER_SPEND_LEDGER_PATH = path.join(os.tmpdir(), `scraper-spend-ledger-render-${process.pid}.jsonl`);
process.env.SD_CAPS_DISABLED = '1';
process.env.SCRAPINGDOG_API_KEY = 'test-key';
const { sdRenderPlan } = require('./scrapingdog-render-plan.js');
const { fetchWithScrapingdog } = require('./scraper.js');

const review = 'https://bachtrack.com/review-maria-stuarda-met-opera-oropesa-meade-new-york-december-2026';

async function requestFor(url, options) {
  const original = https.get;
  const calls = [];
  https.get = (apiUrl, _opts, callback) => {
    if (apiUrl.includes('/scrape?')) calls.push(new URL(apiUrl).searchParams);
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.statusCode = 200;
    process.nextTick(() => { callback(res); process.nextTick(() => { res.emit('data', '{}'); res.emit('end'); }); });
    return req;
  };
  try { await fetchWithScrapingdog(url, options); } finally { https.get = original; }
  assert.equal(calls.length, 1);
  return { dynamic: calls[0].get('dynamic'), wait: calls[0].get('wait') };
}

test('every past-case Bachtrack review is requested rendered, with a wait', async () => {
  for (const url of [review,
    'https://bachtrack.com/review-saariaho-adriana-mater-english-national-opera-london-november-2026',
    'https://www.bachtrack.com/de_DE/review-buxton-gilbert-and-sullivan-festival-hms-pinafore']) {
    assert.deepEqual(await requestFor(url), { dynamic: 'true', wait: '8000' }, url);
  }
});

test('listing pages, other hosts and an explicit renderJs:false are unchanged', async () => {
  assert.deepEqual(await requestFor('https://bachtrack.com/find-reviews/category=2'), { dynamic: 'false', wait: null });
  assert.deepEqual(await requestFor('https://notbachtrack.com/review-x'), { dynamic: 'false', wait: null });
  assert.deepEqual(await requestFor(review, { renderJs: false }), { dynamic: 'false', wait: null });
  assert.equal(sdRenderPlan('not a url'), null);
  assert.equal(sdRenderPlan(review, { wait: 12000 }).wait, 12000);
  assert.equal(sdRenderPlan(review, { wait: 40000 }).wait, 8000, "a wait the adapter would drop falls back to the default");
});

// Context/page-wide headers go on every request a page makes. Chromium refuses a sub-request carrying a scripted
// Sec-Fetch-* header (ERR_INVALID_ARGUMENT), so scripts never ran: 386 of 4287 chars on the page above.
test('no script sets Sec-Fetch-* as browser-wide headers', () => {
  const root = path.join(import.meta.dirname, '..');
  const bad = [];
  let blocks = 0;
  for (const f of fs.readdirSync(root, { recursive: true })) {
    if (!/\.(js|ts|cjs|mjs)$/.test(f) || /\.test\.|node_modules/.test(f)) continue;
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of src.matchAll(/(?:extraHTTPHeaders\s*:|setExtraHTTPHeaders\()\s*\{([^}]*)\}/g)) {
      blocks++;
      if (/['"]sec-fetch-\w+['"]\s*:/i.test(m[1])) bad.push(f);
    }
  }
  assert.ok(blocks >= 4, `expected to find the collectors' header blocks, found ${blocks}`);
  assert.deepEqual(bad, []);
});
