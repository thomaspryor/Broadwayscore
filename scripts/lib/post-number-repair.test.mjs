import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findLivePost, canLookUpPost } = require('./post-number-repair.js');
const { isSoft404Body } = require('./soft-404-body.js');

const OLD = 'https://www.theatermania.com/news/review-in-clay-molds-a-forgotten-legacy-into-something-resonant_1760431/';
const NEW = OLD.replace('1760431', '1817329');
const SLUG = 'review-in-clay-molds-a-forgotten-legacy-into-something-resonant';
const GONE = '<p>It seems we can&rsquo;t find what you&rsquo;re looking for. Perhaps searching can help.</p>';
const listing = (posts) => { const f = async (u) => { f.asked.push(u); return posts; }; f.asked = []; return f; };

test('a wrong post number resolves to the live address by headline', async () => {
  const f = listing([{ slug: SLUG, link: NEW }]);
  assert.equal(await findLivePost(OLD, GONE, f), NEW);
  assert.match(f.asked[0], new RegExp(`slug=${SLUG}`));
});

test('a page that is alive is never looked up', async () => {
  const f = listing([{ slug: SLUG, link: NEW }]);
  assert.equal(await findLivePost(OLD, '<p>In Clay is a delight.</p>', f), null);
  assert.equal(f.asked.length, 0);
});

test('no match, two matches, another slug, the same id or another site all give null', async () => {
  for (const posts of [
    [], null, { code: 'rest_error' },
    [{ slug: SLUG, link: NEW }, { slug: SLUG, link: NEW }],
    [{ slug: 'review-other', link: 'https://www.theatermania.com/news/review-other_5/' }],
    [{ slug: SLUG, link: OLD }],
    [{ slug: SLUG, link: `https://example.com/news/${SLUG}_9/` }],
  ]) assert.equal(await findLivePost(OLD, GONE, listing(posts)), null);
});

test('bare show titles, other sites and addresses without a post number are left alone', () => {
  assert.equal(canLookUpPost(OLD), true);
  // Bare show titles: gutenberg-2023 would have taken the 2007 production's review.
  assert.equal(canLookUpPost('https://www.theatermania.com/broadway/reviews/gutenberg-the-musical_96847.html'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/broadway/reviews/nice-work-if-you-can-get-it_52849.html'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/news/review-evita_57088/'), false);
  assert.equal(canLookUpPost('https://www.theatermania.com/tags/fly-goddess'), false);
  assert.equal(canLookUpPost('https://variety.com/2025/legit/reviews/x_1/'), false);
  assert.equal(canLookUpPost('not a url'), false);
});

test('the collector reads the same template as "not found", never as a failed review', () => {
  assert.equal(isSoft404Body('It seems we can’t find what you’re looking for. Perhaps searching can help. ©1999-2026 TheaterMania.com, Inc. All Rights Reserved.'), true);
  assert.equal(isSoft404Body(`It seems we can't find what you're looking for in a revival, but this one comes close. ${'The cast is superb. '.repeat(200)}`), false);
});

test('the weekly link repair uses it when a page answers 200', () => {
  const src = readFileSync(new URL('../rediscover-review-urls.js', import.meta.url), 'utf8');
  assert.match(src, /await relinkWrongPostNumber\(c, body\)/);
  assert.match(src, /findLivePost\(c\.url, body, fetchListingJson\)/);
});

test('a corrected link starts with a clean retry record', () => {
  const { applyUrlChangeInvariant } = require('./url-change-invariant.js');
  const old = { showId: 's', outletId: 'theatermania', url: OLD, fetchDiscoveryAbandoned: true, fetchRetryAfter: '2027-01-01T00:00:00Z', fetchPrePubFailures: 2 };
  const after = { ...old, url: NEW };
  assert.equal(applyUrlChangeInvariant(old, after).changed, true);
  for (const k of ['fetchDiscoveryAbandoned', 'fetchRetryAfter', 'fetchPrePubFailures']) assert.ok(after[k] == null, k);
});
