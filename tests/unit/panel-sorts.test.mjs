// BRO-8901: extra sorts (most reviews, most top-critic reviews, most audience
// reviews) live in the advanced filter panel.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PANEL_SORTS, PANEL_SORT_DEFS, PANEL_SORT_CHIP_KEY, isPanelSort, panelSortChipLabel, comparePanelSort, withPanelSortChip,
} from '../../src/lib/panel-sorts.ts';

const show = (title, reviewCount, score, tier1Count, audienceReviewCount) => ({
  title, audienceReviewCount,
  criticScore: reviewCount == null ? null : { score, reviewCount, tier1Count },
});
const order = (sort, list) => list.sort((a, b) => comparePanelSort(sort, a, b)).map((s) => s.title);

describe('comparePanelSort', () => {
  test('reviews: most first, unscored shows last', () => {
    assert.deepEqual(order('reviews', [show('B', 4, 70), show('None', null), show('A', 31, 60), show('C', 12, 90)]), ['A', 'C', 'B', 'None']);
  });
  test('top_reviews: by tier-1 count, missing counts last', () => {
    assert.deepEqual(order('top_reviews', [show('Many', 40, 70, 2), show('Top', 10, 60, 6), show('None', null), show('Mid', 20, 80, 4)]), ['Top', 'Mid', 'Many', 'None']);
  });
  test('audience_reviews: by audience count, missing last', () => {
    assert.deepEqual(order('audience_reviews', [show('X', 5, 70, 1, 300), show('Y', 30, 60, 5), show('Z', 2, 50, 0, 9000)]), ['Z', 'X', 'Y']);
  });
  test('ties break alphabetically, never by (possibly hidden) score', () => {
    for (const s of PANEL_SORTS) {
      assert.deepEqual(order(s, [show('Zed', 10, 95, 3, 50), show('amy', 10, 40, 3, 50), show('Low', 10, 50, 3, 50)]), ['amy', 'Low', 'Zed'], s);
    }
  });
});

describe('isPanelSort / withPanelSortChip', () => {
  test('recognises exactly the panel sorts', () => {
    for (const s of PANEL_SORTS) assert.ok(isPanelSort(s));
    for (const s of ['score', 'alpha', '', null, undefined, 'reviewsx']) assert.ok(!isPanelSort(s));
  });
  test('every sort has a label and chip label', () => {
    assert.deepEqual(PANEL_SORT_DEFS.map((d) => d.value), [...PANEL_SORTS]);
    for (const d of PANEL_SORT_DEFS) assert.ok(d.label, d.value);
  });
  test('chip reads like the other panel chips: "Group: Option" with the option capitalized as on its pill', () => {
    for (const d of PANEL_SORT_DEFS) {
      const chip = panelSortChipLabel(d.value);
      assert.equal(chip, `Sorted: ${d.label}`);
      assert.match(chip, /^[A-Z][^:]*: [A-Z]/, chip);
    }
  });
  test('adds a removable chip only while a panel sort is on', () => {
    const chips = [{ key: 'genre:comedy', label: 'Comedy' }];
    assert.equal(withPanelSortChip(chips, 'score'), chips);
    const on = withPanelSortChip(chips, 'top_reviews');
    assert.deepEqual(on.map((c) => c.key), [PANEL_SORT_CHIP_KEY, 'genre:comedy']);
    assert.equal(on[0].label, 'Sorted: Most top-critic reviews');
  });
});

// Class guard: every list page with the advanced filter panel offers all panel
// sorts and accepts them in ?sort=, so a new or copied page cannot drop one.
describe('every filter-panel page wires the panel sorts', () => {
  const dir = 'src/components';
  const pages = readdirSync(dir).filter((f) => f.endsWith('PageClient.tsx'))
    .map((f) => [f, readFileSync(join(dir, f), 'utf8')])
    .filter(([, src]) => src.includes('<FilterPanel'));
  test('found the panel pages', () => assert.ok(pages.length >= 4, `only ${pages.length}`));
  for (const [file, src] of pages) {
    test(file, () => {
      assert.match(src, /panelSort=\{\{/, 'passes panelSort to FilterPanel');
      assert.match(src, /withPanelSortChip\(panel\.chips/, 'shows the sort chip');
      for (const s of PANEL_SORTS) {
        assert.match(src, new RegExp(`case '${s}':[\\s\\S]{0,120}?return comparePanelSort\\(`), `sorts by ${s}`);
        const wl = src.match(/\[[^\]]*'score_desc'[^\]]*\]/g) || [];
        assert.ok(wl.some((w) => w.includes(`'${s}'`)), `URL whitelist accepts '${s}'`);
      }
      // A status-specific default order (e.g. Closing soon by date) must yield to it.
      // Only branches that reorder (call .sort within a few lines), not the status filter itself.
      for (const m of src.matchAll(/if \(statusFilter === 'closing_soon'[^)]*\) \{(?:[^\n]*\n){1,4}[^\n]*\.sort\(/g)) {
        assert.match(m[0], /!isPanelSort\(sort\)/, `closing-soon order overrides the panel sorts: ${m[0].split('\n')[0]}`);
      }
    });
  }
});

// Closed-show archives must carry the audience count, or closed shows would all
// sink to the bottom of "Most audience reviews".
test('archive writers emit audienceReviewCount', () => {
  for (const f of ['scripts/generate-homepage-archive.js', 'scripts/lib/generate-market-archive.js']) {
    assert.match(readFileSync(f, 'utf8'), /entry\.audienceReviewCount = audienceReviewCount/, f);
  }
});
