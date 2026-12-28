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

test('every skipped category has a reason', () => {
  for (const b of cov.BODIES) for (const [c, why] of Object.entries(b.notCollected)) assert.ok(why.length > 10, c);
});
