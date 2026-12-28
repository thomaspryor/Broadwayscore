import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { discoverHiddenReviews, hiddenQueryStatus } = require('./census-hidden-discovery.js');
const row = { title: 'Example Show review', displayed_link: 'https://example.com › reviews › example-show-review' };
const show = { title: 'Example Show', openingDate: '2026-01-01' };
const setup = { show, resolveOutlet: () => ({ outletId: 'example' }), endpoints: { example: {} }, accept: sr => sr.link };
test('only searches unheld hidden reviews and accepts matching same-host results', async () => {
  let calls = 0;
  const search = async () => { calls++; return [{ url: 'https://example.com/reviews/example-show-review' }, { url: 'https://other.com/example-show-review' }]; };
  const result = await discoverHiddenReviews([row, row], [], { ...setup, search });
  assert.deepEqual(result.urls, ['https://example.com/reviews/example-show-review']);
  assert.equal(calls, 1);
  await discoverHiddenReviews([row], result.urls, { ...setup, search });
  assert.equal(calls, 1);
});
test('hidden rows remain visible and prevent a complete pass', () => {
  const status = hiddenQueryStatus({ arm: 'primary', ok: true }, [row]);
  assert.equal(status.hidden, 1);
  assert.equal(require('./serp-review-census.js').isCensusPassComplete([status]), false);
});
test('searches are capped and unknown outlets cannot trigger arbitrary fetches', async () => {
  let calls = 0;
  const rows = ['one', 'two', 'three', 'four'].map(x => ({ title: 'Example Show review', displayed_link: `https://${x}.example › reviews` }));
  const result = await discoverHiddenReviews(rows, [], { ...setup, resolveOutlet: url => ({ outletId: new URL(url).hostname.split('.')[0] }), endpoints: { one: {}, two: {}, three: {}, four: {} }, search: async () => { calls++; return []; }, maxSearches: 2 });
  assert.equal(calls, 2);
  assert.deepEqual(result.urls, []);
});
