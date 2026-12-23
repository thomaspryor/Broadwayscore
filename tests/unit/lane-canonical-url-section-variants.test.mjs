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
