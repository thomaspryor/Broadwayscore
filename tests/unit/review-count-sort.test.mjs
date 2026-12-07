// BRO-8901: "Most reviews first" sort lives in the advanced filter panel.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  REVIEWS_SORT, REVIEWS_SORT_CHIP_KEY, compareByReviewCount, withReviewsSortChip,
} from '../../src/lib/review-count-sort.ts';

const show = (title, reviewCount, score) => ({ title, criticScore: reviewCount == null ? null : { score, reviewCount } });

describe('compareByReviewCount', () => {
  test('most reviews first, unscored shows last', () => {
    const list = [show('B', 4, 70), show('None', null), show('A', 31, 60), show('C', 12, 90)];
    assert.deepEqual(list.sort(compareByReviewCount).map((s) => s.title), ['A', 'C', 'B', 'None']);
  });
  test('ties break by critic score, then title', () => {
    const list = [show('Zed', 10, 80), show('Amy', 10, 80), show('Low', 10, 50), show('High', 10, 95)];
    assert.deepEqual(list.sort(compareByReviewCount).map((s) => s.title), ['High', 'Amy', 'Zed', 'Low']);
  });
});

describe('withReviewsSortChip', () => {
  test('adds a removable chip only while the sort is on', () => {
    const chips = [{ key: 'genre:comedy', label: 'Comedy' }];
    assert.equal(withReviewsSortChip(chips, false), chips);
    assert.deepEqual(withReviewsSortChip(chips, true).map((c) => c.key), [REVIEWS_SORT_CHIP_KEY, 'genre:comedy']);
  });
});

// Class guard: every list page with the advanced filter panel offers the sort
// and accepts ?sort=reviews, so a new or copied page cannot silently drop it.
describe('every filter-panel page wires the reviews sort', () => {
  const dir = 'src/components';
  const pages = readdirSync(dir).filter((f) => f.endsWith('PageClient.tsx'))
    .map((f) => [f, readFileSync(join(dir, f), 'utf8')])
    .filter(([, src]) => src.includes('<FilterPanel'));
  test('found the panel pages', () => assert.ok(pages.length >= 4, `only ${pages.length}`));
  for (const [file, src] of pages) {
    test(file, () => {
      assert.match(src, /sortByReviews=\{/, 'passes sortByReviews to FilterPanel');
      assert.match(src, /case 'reviews':\s*\n\s*return compareByReviewCount/, 'sorts by review count');
      assert.match(src, new RegExp(`'${REVIEWS_SORT}'\\]`), "accepts 'reviews' as a URL sort value");
      assert.match(src, /withReviewsSortChip\(panel\.chips/, 'shows the sort chip');
    });
  }
});
