import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cov = require('../../scripts/lib/award-category-coverage.js');
const { classifyCategory, KNOWN_UNSCORED_CATEGORIES } = require('../../scripts/lib/classify-category.js');

const dramaDesk = cov.BODIES.find((b) => b.name === 'Drama Desk');
const html = ['Outstanding_Musical', 'Unique_Theatrical_Experience', 'Outstanding_Director_of_a_Play']
  .map((c) => `<a href="/wiki/Drama_Desk_Award_for_${c}" title="x">x</a>`).join('');

test('a listed category the scraper lacks is reported', () => {
  const scraper = "const PAGES = { 'Outstanding Musical': 'Drama_Desk_Award_for_Outstanding_Musical',\n  // 'Drama_Desk_Award_for_Unique_Theatrical_Experience'\n};";
  assert.deepEqual(cov.uncoveredCategories(dramaDesk, html, scraper), ['Unique_Theatrical_Experience']);
});

test('the real Drama Desk scraper collects Unique Theatrical Experience', () => {
  const scraper = fs.readFileSync(new URL('../../scripts/scrape-drama-desk.js', import.meta.url), 'utf8');
  assert.deepEqual(cov.uncoveredCategories(dramaDesk, html, scraper), []);
});

test('Unique Theatrical Experience scores, and an unknown category is reported', () => {
  assert.equal(classifyCategory('Unique Theatrical Experience').tier, 'C');
  assert.deepEqual(cov.unscoredCategories(['Unique Theatrical Experience', 'Best Hat', 'Special Citation'], classifyCategory, KNOWN_UNSCORED_CATEGORIES), ['Best Hat']);
});

test('the Tonys are compared too: Best Special Theatrical Event was never collected', () => {
  const tony = cov.BODIES.find((b) => b.name === 'Tony');
  const listed = ['Best_Musical', 'Best_Revival', 'Best_Lighting_Design_in_a_Play', 'Best_Special_Theatrical_Event']
    .map((c) => `<a href="/wiki/Tony_Award_for_${c}" title="x">x</a>`).join('');
  assert.deepEqual(cov.uncoveredCategories(tony, listed, tony.collected()), []);
  assert.deepEqual(cov.uncoveredCategories(tony, listed, tony.collected().replace(/.*Special.*/, '')), ['Best_Special_Theatrical_Event']);
  assert.equal(classifyCategory('Best Special Theatrical Event').tier, 'C');
});

test('every skipped category has a reason', () => {
  for (const b of cov.BODIES) for (const [c, why] of Object.entries(b.notCollected)) assert.ok(why.length > 10, c);
});

test('a source page Wikipedia no longer has is found (20 Lortel pages went unnoticed)', () => {
  const scraper = "const PAGES = {\n  'Outstanding Play': 'Lucille_Lortel_Award_for_Outstanding_Play',\n  // 'Old_Award_for_Hats',\n};\nconst PREFIX = 'Lucille_Lortel_Award_for_';";
  assert.deepEqual(cov.wikipediaPages(scraper), ['Lucille_Lortel_Award_for_Outstanding_Play']);
  const answer = { query: { pages: { '-1': { title: 'Gone', missing: '' }, 12: { title: 'Here', pageid: 12 } } } };
  assert.deepEqual(cov.missingTitles(answer), ['Gone']);
});

test('a body that stopped updating is found even while the others move on', () => {
  const now = new Date('2026-12-28T00:00:00Z');
  assert.deepEqual(cov.staleBodies({ obie: 2019 }, now), ["obie: newest results are 2019, 2025's should be in"]);
  assert.deepEqual(cov.staleBodies({ obie: 2025, lortel: 2026, 'evening-standard': 2025 }, now), []);
  assert.deepEqual(cov.staleBodies({ lortel: 2026 }, new Date('2027-05-01T00:00:00Z')), [], 'not due yet');
  assert.equal(cov.staleBodies({ lortel: 2026 }, new Date('2027-09-01T00:00:00Z')).length, 1);
  assert.match(cov.staleBodies({ 'new-body': 2026 }, now)[0], /no due month/);
});
