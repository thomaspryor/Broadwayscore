// BRO-7116: a New York roundup for a same-titled Broadway/Off-Broadway show must not alert for a regional staging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { siblingRunArticleOwner } = require('../../scripts/lib/sibling-run-article-owner.js');

const nyc = { id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', category: 'off-broadway', openingDate: '2026-12-03' };
const cygnet = { venue: 'Cygnet Theatre, San Diego, CA', id: 'a-christmas-carol-regional-2026', title: 'A Christmas Carol', category: 'regional', previewsStartDate: '2026-11-24' };
const andyKarl = 'What Are the Reviews for Andy Karl in A Christmas Carol Off-Broadway?';

test('the Andy Karl New York roundup belongs to the Off-Broadway show, not Cygnet (the 2026-12-12 case)', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, '2026-12-04', [nyc, cygnet]), nyc.id);
});
test('the New York show itself keeps its article', () => {
  assert.equal(siblingRunArticleOwner(nyc, andyKarl, '2026-12-04', [nyc, cygnet]), null);
});
test('a headline that does not name New York is kept', () => {
  assert.equal(siblingRunArticleOwner(cygnet, 'Reviews for A Christmas Carol in the round', '2026-12-04', [nyc, cygnet]), null);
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
test('a headline naming the regional theatre or city is its own roundup', () => {
  assert.equal(siblingRunArticleOwner(cygnet, 'Review Roundup: A Christmas Carol at Cygnet, Broadway-bound', '2026-12-04', [nyc, cygnet]), null);
  assert.equal(siblingRunArticleOwner(cygnet, 'A Christmas Carol Off-Broadway stars in San Diego', '2026-12-04', [nyc, cygnet]), null);
});
test('a show with no venue on file is kept', () => {
  assert.equal(siblingRunArticleOwner({ ...cygnet, venue: '' }, andyKarl, '2026-12-04', [nyc]), null);
});
test('a tour show is never skipped on a Broadway headline', () => {
  assert.equal(siblingRunArticleOwner({ ...cygnet, category: 'tour' }, andyKarl, '2026-12-04', [nyc]), null);
});
test('a missing publish date keeps the article', () => {
  assert.equal(siblingRunArticleOwner(cygnet, andyKarl, null, [nyc, cygnet]), null);
});
test('the audit wires the guard in before it adds an article\'s URLs', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../../scripts/audit-show-review-gap.js', import.meta.url), 'utf8');
  const call = src.indexOf('siblingRunArticleOwner(show, extracted.title');
  const add = src.indexOf("addSourceUrl(u, 'aggregator-article', art)");
  assert.ok(call > 0 && add > call, 'siblingRunArticleOwner must run before addSourceUrl');
});
