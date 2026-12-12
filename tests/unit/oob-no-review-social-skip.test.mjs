// BRO-9256 class guard: an Off-Off-Broadway show with no critic reviews never reaches the social
// accounts and stops opening-night polling after the day-0/1 sweeps. Requires the real functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { oobExpectsNoReviews, skipOobPolling, reviewCountsByShow } = require('../../scripts/lib/oob-no-review.js');
const { socialNotable } = require('../../scripts/social-autopost/notable.js');

const ctx = {
  venues: {},
  rooms: { 'tiny-room': { capacity: 60 }, 'big-room': { capacity: 299 } },
};
const oob = { id: 'oob-show', category: 'off-broadway', venue: 'Tiny Room' };
const ob = { id: 'ob-show', category: 'off-broadway', venue: 'Big Room' };
const bway = { id: 'bw-show', category: 'broadway', venue: 'Tiny Room' };

test('OOB with zero reviews expects none; one review clears it', () => {
  assert.equal(oobExpectsNoReviews(oob, 0, ctx), true);
  assert.equal(oobExpectsNoReviews(oob, 1, ctx), false);
});

test('Off-Broadway over 100 seats and Broadway are never treated as OOB', () => {
  assert.equal(oobExpectsNoReviews(ob, 0, ctx), false);
  assert.equal(oobExpectsNoReviews(bway, 0, ctx), false);
});

test('polling: day 0 and 1 still run, day 2+ stops for a zero-review OOB show', () => {
  assert.equal(skipOobPolling(oob, 0, 0, ctx), false);
  assert.equal(skipOobPolling(oob, 0, 1, ctx), false);
  assert.equal(skipOobPolling(oob, 0, 2, ctx), true);
  assert.equal(skipOobPolling(oob, 0, 14, ctx), true);
  assert.equal(skipOobPolling(oob, 3, 14, ctx), false);
  assert.equal(skipOobPolling(ob, 0, 14, ctx), false);
});

test('reviewCountsByShow tallies reviews per show', () => {
  assert.deepEqual(reviewCountsByShow([{ showId: 'a' }, { showId: 'a' }, { showId: 'b' }, null, {}]), { a: 2, b: 1 });
});

test('social: OOB with no reviews is not notable even with a big audience; Broadway still is', () => {
  const big = { 'oob-show': { rc: 0, au: { sources: { ss: { c: 900 } } } } };
  assert.equal(socialNotable(oob, big, ctx), false);
  // control: the same audience on a 299-seat Off-Broadway show posts
  assert.equal(socialNotable(ob, { 'ob-show': big['oob-show'] }, ctx), true);
  assert.equal(socialNotable({ id: 'bw', category: 'broadway' }, {}, ctx), true);
});

// Poller selection must fail open (BRO-9256 review): a broken reviews.json never stops polling.
import { createRequire as _cr } from 'node:module';
const _req = _cr(import.meta.url);
const { selectPollableShows } = _req('../../scripts/lib/oob-no-review.js');
import test2 from 'node:test';
import assert2 from 'node:assert/strict';

test2('selectPollableShows fails open when reviews cannot be loaded', () => {
  const opened = [{ id: 'a', category: 'broadway', openingDate: '2026-01-01' }];
  const origCwd = process.cwd();
  process.chdir('/tmp');
  try {
    const r = selectPollableShows(opened, Date.now());
    assert2.equal(r.kept.length, 1);
    assert2.equal(r.skipped.length, 0);
    assert2.ok(r.error);
  } finally { process.chdir(origCwd); }
});

test2('selectPollableShows never skips a Broadway show with zero reviews', () => {
  const opened = [{ id: 'b', category: 'broadway', venue: 'Some Theatre', openingDate: '2026-01-01' }];
  const r = selectPollableShows(opened, Date.now(), { reviews: [] });
  assert2.equal(r.kept.length, 1);
});
