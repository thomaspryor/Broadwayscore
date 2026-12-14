// BRO-7116: a New York roundup for a same-titled Broadway/Off-Broadway show must not alert for a regional staging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { siblingRunArticleOwner } = require('../../scripts/lib/sibling-run-article-owner.js');

const nyc = { id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', category: 'off-broadway', openingDate: '2026-12-03' };
const cygnet = { venue: 'Cygnet Theatre, San Diego, CA', id: 'a-christmas-carol-regional-2026', title: 'A Christmas Carol', category: 'regional', previewsStartDate: '2026-11-24' };
const andyKarl = 'https://playbill.com/article/what-are-the-reviews-for-andy-karl-in-a-christmas-carol-off-broadway';

test('the Andy Karl New York roundup belongs to the Off-Broadway show, not Cygnet (the 2026-12-12 case)', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, '2026-12-04', [nyc, cygnet]), nyc.id);
});
test('the New York show itself keeps its article', () => {
  assert.equal(siblingRunArticleOwner(nyc, andyKarl, '2026-12-04', [nyc, cygnet]), null);
});
test('a slug that does not name New York is kept', () => {
  assert.equal(siblingRunArticleOwner(cygnet, 'https://playbill.com/article/reviews-for-a-christmas-carol-at-cygnet', '2026-12-04', [nyc, cygnet]), null);
});
test('an article far from the New York opening is kept', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, '2027-06-01', [nyc, cygnet]), null);
});
test('no same-titled New York show: kept', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, '2026-12-04', [cygnet]), null);
});
test('two same-titled New York shows in the window: ownership unclear, kept', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, '2026-12-04', [nyc, { ...nyc, id: 'other', openingDate: '2026-12-10' }, cygnet]), null);
});
test('a slug naming the regional theatre is its own roundup', () => {
  assert.equal(siblingRunArticleOwner(cygnet, 'https://www.broadwayworld.com/article/Review-Roundup-A-CHRISTMAS-CAROL-at-Cygnet-Theatre-Broadway-San-Diego', '2026-12-04', [nyc, cygnet]), null);
});
test('a tour show is never skipped on a Broadway slug', () => {
  assert.equal(siblingRunArticleOwner({ ...cygnet, category: 'tour' }, andyKarl, '2026-12-04', [nyc]), null);
});
test('a missing publish date keeps the article', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, null, [nyc, cygnet]), null);
});
test('the audit wires the guard in before it adds an article\'s URLs', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../scripts/audit-show-review-gap.js', import.meta.url), 'utf8');
  const call = src.indexOf('siblingRunArticleOwner(show, art');
  const add = src.indexOf("addSourceUrl(u, 'aggregator-article', art)");
  assert.ok(call > 0 && add > call, 'siblingRunArticleOwner must run before addSourceUrl');
});
