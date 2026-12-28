// BRO-9840: a site that blocks GitHub's servers must not fail a weekly scraper on every run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fetchWpList } = require('./wp-json-fetch.js');
const { fetchRoundupHtml } = require('./thestage-fetch.js');

const ROOT = path.join(import.meta.dirname, '..', '..');
const url = (page, per = 2) => `https://blog.example/wp-json/wp/v2/posts?per_page=${per}&page=${page}`;
const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i }));
const quiet = () => {};
const captcha = async () => ({ status: 202, headers: {}, body: '<html>captcha</html>' });

test('a direct answer is used as is, with the site\'s own page count', async () => {
  const r = await fetchWpList(url(1), {
    direct: async () => ({ status: 200, headers: { 'x-wp-totalpages': '9' }, body: JSON.stringify(rows(2)) }),
    fallback: () => { throw new Error('must not be called'); }, blocked: new Set(), log: quiet,
  });
  assert.deepEqual([r.via, r.totalPages, r.data.length], ['direct', 9, 2]);
});

test('past the last page is an empty list, not an error or a paid call', async () => {
  const r = await fetchWpList(url(10), {
    direct: async () => ({ status: 400, headers: {}, body: '{"code":"rest_post_invalid_page_number"}' }),
    fallback: () => { throw new Error('must not be called'); }, blocked: new Set(), log: quiet,
  });
  assert.deepEqual(r.data, []);
});

test('captcha page or timeout goes to the fallback, and later pages skip the direct try', async () => {
  for (const direct of [captcha, async () => { throw new Error('Request timeout'); }]) {
    let directCalls = 0;
    const opts = { direct: (u) => { directCalls++; return direct(u); }, fallback: async () => rows(2), blocked: new Set(), log: quiet };
    const first = await fetchWpList(url(1), opts);
    const second = await fetchWpList(url(2), opts);
    assert.deepEqual([first.via, first.totalPages, second.totalPages, directCalls], ['fallback', 2, 3, 1]);
  }
});

test('the fallback stops on a short page and at the page cap', async () => {
  const opts = (n) => ({ direct: captcha, fallback: async () => rows(n), blocked: new Set(), log: quiet });
  assert.equal((await fetchWpList(url(3), opts(1))).totalPages, 3);
  assert.equal((await fetchWpList(url(6), opts(2))).totalPages, 6);
});

test('past the last page over the paid route is the end, not a failed site', async () => {
  const over = { code: 'rest_post_invalid_page_number' };
  for (const fallback of [async () => over, async () => { throw new Error('HTTP 400: ' + JSON.stringify(over)); }]) {
    const r = await fetchWpList(url(3), { direct: captcha, fallback, blocked: new Set(), log: quiet });
    assert.deepEqual([r.data.length, r.totalPages], [0, 2]);
  }
});

test('a closed author list or a passing server error does not send later pages to the paid route', async () => {
  const blocked = new Set();
  const users = 'https://blog.example/wp-json/wp/v2/users?per_page=2&page=1';
  await fetchWpList(users, { direct: async () => ({ status: 403, headers: {}, body: '' }), fallback: async () => [], blocked, log: quiet });
  await fetchWpList(url(1), { direct: async () => ({ status: 502, headers: {}, body: '' }), fallback: async () => rows(2), blocked, log: quiet });
  const r = await fetchWpList(url(2), { direct: async () => ({ status: 200, headers: {}, body: '[]' }), fallback: () => assert.fail('paid'), blocked, log: quiet });
  assert.equal(r.via, 'direct');
});

test('both routes failing, or an error object instead of a list, still throws', async () => {
  const base = { direct: captcha, blocked: new Set(), log: quiet };
  await assert.rejects(fetchWpList(url(1), { ...base, fallback: async () => { throw new Error('no key'); } }), /HTTP 202.*no key/s);
  await assert.rejects(fetchWpList(url(1), { ...base, blocked: new Set(), fallback: async () => ({ code: 'rest_forbidden' }) }), /not a list/);
});

test('The Stage: a blocked plain fetch uses the paid route; a gate there is a failed fetch', async () => {
  const page = '<html><title>Round-up</title><p>body</p></html>';
  const gate = '<html><p>create a free account</p></html>';
  assert.equal(await fetchRoundupHtml('u', { plain: async () => ({ content: gate }), paid: () => assert.fail('paid') }), gate);
  assert.equal(await fetchRoundupHtml('u', { plain: async () => null, paid: async () => ({ format: 'html', content: page }) }), page);
  const err = await fetchRoundupHtml('u', { plain: async () => null, paid: async () => ({ format: 'html', content: gate }) }).catch(e => e);
  assert.match(err.message, /gated page/);
  assert.equal(err.loginExpired, undefined);
  assert.equal(err.paidGated, true);
});

test('the weekly jobs that use a paid route are given its keys', () => {
  for (const wf of ['scrape-wp-blogs', 'scrape-nysr', 'scrape-thestage-roundups']) {
    const yml = fs.readFileSync(path.join(ROOT, '.github/workflows', `${wf}.yml`), 'utf8');
    for (const key of ['SCRAPINGDOG_API_KEY', 'BRIGHTDATA_TOKEN']) {
      assert.ok(yml.includes(`${key}: \${{ secrets.${key} }}`), `${wf}.yml does not pass ${key}`);
    }
  }
});
