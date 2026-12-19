// BRO-9540: link checker must not swap a broken link for a listing the row rejected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require_ = createRequire(import.meta.url);
const { main } = require_('./todaytix-link-checker.js');

async function run(rejected) {
  let shw;
  const link = { platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/1-old' };
  const show = { id: 's1', title: 'Some Show', status: 'open', category: 'broadway', ticketLinks: [link], todaytixRejectedIds: rejected };
  const res = await main({
    dryRun: false, data: { shows: [show] }, saveShows: () => {}, sleep: async () => {},
    checkUrl: async (u) => (u.includes('/1-old') ? 404 : 200),
    getPageTitle: async () => null,
    searchTodayTixApi: async () => ({ id: 46954, slug: 'other', displayName: 'Other' }),
  });
  return { res, link: show.ticketLinks[0] || { url: '' } };
}

test('rejected search result is not adopted', async () => {
  const { res, link } = await run([46954]);
  assert.ok(!link.url.includes('46954'));
  assert.equal(res.fixed, 0);
  assert.equal(res.removed, 1);
});

test('non-rejected search result is adopted', async () => {
  const { res, link } = await run([]);
  assert.match(link.url, /46954/);
  assert.equal(res.fixed, 1);
});
