// BRO-9802: the Balusters shadow replay scored one Variety review twice because the article was reached under two
// sections (/legit/news/ and /legit/reviews/). Variety 301s every section to the real one by the trailing id, so the
// lane's one-key-per-article function must fold the section.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { canonicalUrl } = require('../../scripts/lib/opening-night-lane/discovery.js');

const SLUG = 'balusters-broadway-review-anika-noni-rose-richard-thomas-brilliant-comedy-1236726809';

test('Variety section variants of one article share one key', () => {
  const reviews = canonicalUrl(`https://variety.com/2026/legit/reviews/${SLUG}/`);
  assert.equal(reviews, `https://variety.com/2026/legit/reviews/${SLUG}`);
  assert.equal(canonicalUrl(`https://variety.com/2026/legit/news/${SLUG}`), reviews);
  assert.equal(canonicalUrl(`http://www.variety.com/2026/legit/features/${SLUG}/?utm_source=x`), reviews);
});

test('different Variety articles, verticals and non-article paths stay distinct', () => {
  const a = canonicalUrl(`https://variety.com/2026/legit/reviews/${SLUG}`);
  assert.notEqual(canonicalUrl('https://variety.com/2026/legit/reviews/other-show-review-1236726810'), a);
  assert.notEqual(canonicalUrl(`https://variety.com/2026/film/reviews/${SLUG}`), a);
  // No trailing article id: left alone (a section index, not an article).
  assert.equal(canonicalUrl('https://variety.com/2026/legit/news/'), 'https://variety.com/2026/legit/news');
  assert.equal(canonicalUrl('https://variety.com/v/legit/'), 'https://variety.com/v/legit');
});

test('other hosts with a section segment are untouched', () => {
  assert.equal(canonicalUrl('https://deadline.com/2026/04/news/some-review-1236726809/'), 'https://deadline.com/2026/04/news/some-review-1236726809');
});

// The /second-opinion review of the first cut: the folded key must never be what the path classifiers read, or a Variety
// /news/ story would look like /reviews/ and slip past nonReviewReason.
const d = require('../../scripts/lib/opening-night-lane/discovery.js');
const SHOW = { id: 'the-balusters-2026', title: 'The Balusters', openingDate: '2026-04-21' };
const PAGE = '<meta property="article:published_time" content="2026-04-21T23:00:00Z"><p>The Balusters review</p>';
const NEWS = `https://variety.com/2026/legit/news/${SLUG}/`;
const REVIEWS = `https://variety.com/2026/legit/reviews/${SLUG}/`;
const KEY = `https://variety.com/2026/legit/reviews/${SLUG}`;
const pass = (urls, memo = { rejected: {} }) => d.runDiscoveryPass({
  show: SHOW, night: SHOW.openingDate, timeZone: 'America/New_York', memo, fetchText: async () => PAGE,
  adapters: urls.map((url, i) => ({ name: `idx${i}`, discover: async () => [{ url, title: 'The Balusters review', source: 'outlet-index', outletId: 'variety', needsDate: true }] })),
});

test('an uncited Variety /news/ story alone is still rejected as a non-review path', async () => {
  const r = await pass([NEWS]);
  assert.equal(r.admitted.length, 0);
  assert.ok(r.rejected.some((x) => x.reason === 'non-review-path'), JSON.stringify(r.rejected));
});

test('/news/ seen first then /reviews/ in one pass: one admitted review, judged by its review path', async () => {
  const r = await pass([NEWS, REVIEWS]);
  assert.equal(r.admitted.length, 1, JSON.stringify(r.rejected));
  assert.equal(r.admitted[0].key, KEY);
});

test('a /news/ rejection on an earlier pass does not refuse the /reviews/ spelling later', async () => {
  const memo = { rejected: {} };
  await pass([NEWS], memo);
  assert.equal(memo.rejected[KEY] && memo.rejected[KEY].reason, 'non-review-path');
  const r = await pass([REVIEWS], memo);
  assert.equal(r.admitted.length, 1, JSON.stringify(r.rejected));
});
