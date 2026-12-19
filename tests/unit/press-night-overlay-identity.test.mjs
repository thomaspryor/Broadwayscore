// RULE21 / BRO-9600: static and overlay copies of one article must not manufacture a drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { mergeReviews } = require('../../scripts/lib/press-night-overlay-sample');
const record = require('../../scripts/lib/press-night-record');

const named = { outlet: 'The Guardian', critic: 'Brian Logan', date: '2026-12-18',
  url: 'https://www.theguardian.com/stage/2026/dec/18/taylor-mac-holiday-sauce-review' };
const unknown = { ...named, critic: null };
const fresh = () => record.emptyRecord({ showId: 'holiday-sauce', night: '2026-12-18', embargoAt: '2026-12-18T21:00:00Z' });

test('same article with a missing static byline is counted once and survives the overlay expiring', () => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T20:30:05.815Z', reviews: mergeReviews([unknown], [named]) });
  record.applySample(r, { at: '2026-12-18T21:00:16.522Z', reviews: mergeReviews([named], []) });
  assert.equal(r.perReview.length, 1);
  assert.equal(r.perReview[0].critic, named.critic);
  assert.equal(r.perReview[0].url, named.url);
  assert.equal(r.perReview[0].firstLiveAt, '2026-12-18T20:30:05.815Z');
  assert.deepEqual(r.dropped, []);
});

test('unknown overlay copy and canonical URL variants do not add another review', () => {
  assert.deepEqual(mergeReviews([named], [{ ...unknown, url: named.url.replace('www.', '') + '/' }]), [named]);
  assert.equal(mergeReviews([{ ...unknown, critic: 'Unknown' }], [named])[0].critic, named.critic);
});

test('distinct articles, missing URLs, different outlets, and named coauthors stay separate', () => {
  for (const extra of [
    { ...unknown, url: named.url + '-another-article' },
    { ...unknown, url: null },
    { ...unknown, outlet: 'Another Outlet' },
    { ...named, critic: 'Another Critic' },
  ]) assert.equal(mergeReviews([named], [extra]).length, 2);
});

test('ambiguous byline matches do not collapse multiple critics sharing an article', () => {
  const other = { ...named, critic: 'Another Critic' };
  assert.equal(mergeReviews([named, other], [unknown]).length, 3);
  assert.equal(mergeReviews([unknown], [named, other]).length, 3);
});

test('genuine removal still fails stability after URL identity is recorded', () => {
  const r = fresh();
  record.applySample(r, { at: '2026-12-18T21:00:00Z', reviews: mergeReviews([named], []) });
  record.applySample(r, { at: '2026-12-18T21:05:00Z', reviews: [] });
  assert.equal(r.dropped.length, 1);
  assert.equal(record.evaluateCheck(r).gates.find(g => g.name === 'stability').status, 'fail');
});
