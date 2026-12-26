// BRO-9577: a browse-page search box filters the show list, and the critics and
// publications it names lead that list as result rows. Guard: every market page
// renders the rows once, directly above its show list (a merge once left a second
// copy under the search box), and the rows are real result rows, not a link strip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const PAGES = ['HomePageClient', 'OffBroadwayPageClient', 'OffWestEndPageClient', 'WestEndPageClient'];

for (const page of PAGES) {
  test(`${page} renders the people rows once, right above the show list`, () => {
    const src = read(`src/components/${page}.tsx`);
    const uses = src.match(/<PeopleSearchStrip\b/g) || [];
    assert.equal(uses.length, 1, `${page} should render <PeopleSearchStrip> exactly once, found ${uses.length}`);
    assert.match(src, /<PeopleSearchStrip query=\{searchQuery\} \/>\s*\{\/\* Show List \*\/\}/, `${page}: rows must sit directly above the show list`);
  });
}

test('people matches render as result rows with what-it-is text, publications first', () => {
  const src = read('src/components/PeopleSearchStrip.tsx');
  assert.match(src, /data-testid="people-search-row"/);
  assert.match(src, /Publication · /);
  assert.match(src, /Critic · /);
  assert.ok(src.indexOf('matched.outlets.map') < src.indexOf('matched.critics.map'), 'publications lead critics');
  assert.doesNotMatch(src, /Critics and publications<\/span>/, 'the one-line link strip label is gone');
});
