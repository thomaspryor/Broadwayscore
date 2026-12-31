import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { moveReviewFile, dropLinksToOldShow } = require('../../scripts/lib/review-file-move.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const GREASE = 'https://www.broadwayworld.com/article/Review-Roundup-GREASE-2007';

test('a review moved to another show leaves the old show\'s roundup link behind (BRO-10411)', (t) => {
  const dir = makeTmpDir(t, 'move-links-');
  fs.mkdirSync(path.join(dir, 'grease-2007'));
  fs.mkdirSync(path.join(dir, 'grace-2012'));
  fs.writeFileSync(path.join(dir, 'grease-2007', 'metro-us--michelle-murphy.json'), JSON.stringify({
    showId: 'grease-2007', outletId: 'metro-us', outlet: 'Metro US', criticName: 'Michelle Murphy',
    url: 'https://www.metro.us/newyork/comment/article/1153493--theater-review-saving-grace',
    bwwRoundupUrl: GREASE, bwwExcerpt: 'Grace offers an all-around impressive cast.',
  }));
  const r = moveReviewFile(dir, 'grease-2007/metro-us--michelle-murphy.json', 'grace-2012/metro-us--michelle-murphy.json');
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.cleared.includes('bwwRoundupUrl'));
  const moved = JSON.parse(fs.readFileSync(path.join(dir, 'grace-2012', 'metro-us--michelle-murphy.json'), 'utf8'));
  assert.equal(moved.bwwRoundupUrl ?? null, null);
  assert.match(moved.bwwExcerpt, /impressive cast/);
});

test('a move between two runs of one title keeps the link, and so does a link naming neither show', () => {
  const link = 'https://www.broadwayworld.com/article/Review-Roundup-MACBETH-on-Broadway-20130421';
  assert.deepEqual(dropLinksToOldShow({ bwwRoundupUrl: link }, 'macbeth-2013', 'macbeth-ethel-barrymore-2013').cleared, []);
  assert.deepEqual(dropLinksToOldShow({ bwwRoundupUrl: 'https://www.broadwayworld.com/article/Review-Roundup-20130421' }, 'grease-2007', 'grace-2012').cleared, []);
  assert.deepEqual(dropLinksToOldShow({ dtliUrl: null }, 'grease-2007', 'grace-2012').cleared, []);
});

test('a fix plan may clear a roundup link on a row moved before this, and may never write one', () => {
  const { applyReviewFieldEdit } = require('../../scripts/lib/review-field-edit.js');
  const url = 'https://www.broadwayworld.com/article/Review-Roundup-GREASE-2007';
  const stamp = { fixId: 'x', at: '2026-12-31T00:00:00Z' };
  const cleared = applyReviewFieldEdit({ bwwRoundupUrl: url }, { field: 'bwwRoundupUrl', oldValue: url, newValue: null }, stamp);
  assert.equal(cleared.ok, true, cleared.reason);
  assert.equal(cleared.record.bwwRoundupUrl, null);
  assert.equal(applyReviewFieldEdit({ bwwRoundupUrl: null }, { field: 'bwwRoundupUrl', oldValue: null, newValue: url }, stamp).ok, false);
});

test('titles that share a word are still two shows; two runs of one show are not', () => {
  const link = { bwwRoundupUrl: 'https://www.broadwayworld.com/article/Review-Roundup-THE-KING-AND-I-2015' };
  assert.deepEqual(dropLinksToOldShow(link, 'the-king-and-i-2015', 'the-lion-king-1997').cleared, ['bwwRoundupUrl']);
  assert.deepEqual(dropLinksToOldShow(link, 'the-king-and-i-2015', 'the-king-and-i-west-end-2018').cleared, []);
  const we = { dtliUrl: 'https://a.test/GREASE-in-the-West-End' };
  assert.deepEqual(dropLinksToOldShow(we, 'grease-west-end-2022', 'grace-west-end-2012').cleared, ['dtliUrl']);
  const other = { bwwRoundupUrl: 'https://a.test/Review-Roundup-THE-LION-KING' };
  assert.deepEqual(dropLinksToOldShow(other, 'the-king-and-i-2015', 'grace-2012').cleared, [], 'a link that does not name the old show stays');
});
