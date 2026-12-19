// BRO-9211: a critic badge and an audience grade box shown side by side must be the same size,
// and exact score ties on the Best of pages share a rank instead of being split by title.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { selectYearBestLists } = require('../../scripts/lib/year-top-ten');

const read = p => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');

test('AudienceGradeTile sizes come from the shared ScoreBadge box sizes', () => {
  const tile = read('src/components/show-cards/AudienceGradeTile.tsx');
  assert.match(tile, /SCORE_BOX_SIZE_CLASSES\[size\]/);
  assert.doesNotMatch(tile, /w-1\d h-1\d/, 'no hardcoded box size in the tile');
  assert.match(read('src/components/show-cards/ScoreBadge.tsx'), /const sizeClass = SCORE_BOX_SIZE_CLASSES\[size\]/);
});

test('Best of: audience tile uses the same size as the critic badge in each list', () => {
  const src = read('src/components/best-of/BestOfYear.tsx');
  assert.match(src, /size=\{mode === 'critics' \? 'md' : 'xs'\}/);
  assert.match(src, /<AudienceGradeTile score=\{entry\.audienceScore\} size=\{mode === 'audiences' \? 'md' : 'xs'\}/);
});

test('Tony predictions trio: audience box matches ScoreBadge sm at every breakpoint', () => {
  const src = read('src/components/show-cards/BlendedTrioDisplay.tsx');
  assert.match(src, /SCORE_BOX_SIZE_CLASSES\.sm/);
  assert.match(src, /<ScoreBadge[\s\S]{0,80}size="sm"/);
});

test('exact ties share a rank; the fine print does not mention title', () => {
  const mk = (id, c) => ({ id, title: id, category: 'broadway', type: 'play', openingDate: '2026-04-01', criticScore: c, reviewCount: 30, audienceScore: 80, audienceCount: 500 });
  const { critics } = selectYearBestLists([mk('b', 90), mk('a', 90), mk('c', 85)], 2026, { today: '2026-12-11' });
  assert.deepStrictEqual(critics.map(r => [r.id, r.rank]), [['a', 1], ['b', 1], ['c', 3]]);
  assert.doesNotMatch(read('src/components/best-of/BestOfYear.tsx'), /then by title/);
});
