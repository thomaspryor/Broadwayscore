import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { labelRepeatsVenue, whereQuestionLabel, comparisonMarket } = require('../../scripts/lib/reader-wording');
const { isGenreTag } = require('../../scripts/lib/comparison-ticket-facts');

test('BRO-10399: a "where" question never names the place, and a venue is not said twice', () => {
  assert.equal(whereQuestionLabel('at the Royal Opera House'), '');
  assert.equal(whereQuestionLabel('in London'), ' in London');
  assert.equal(labelRepeatsVenue('at the Royal Opera House', 'Royal Opera House'), true);
  assert.equal(labelRepeatsVenue('at BAM Harvey Theater', 'BAM Harvey Theater'), true);
  assert.equal(labelRepeatsVenue('at the Royal Opera House', 'Linbury Theatre'), false);
  assert.equal(labelRepeatsVenue('in London', 'London Palladium'), false);
  assert.equal(labelRepeatsVenue('at the Met', 'Metropolitan Opera House'), false);
});

test('market and catalogue markers are not genres', () => {
  for (const tag of ['west-end', 'off-west-end', 'regional', 'uk-tour', 'historical', 'tony-nominated']) assert.equal(isGenreTag(tag), false, tag);
  for (const tag of ['comedy', 'drama', 'jukebox', 'family']) assert.equal(isGenreTag(tag), true, tag);
});

test('a comparison of two shows in one city wears that city', () => {
  assert.equal(comparisonMarket('west-end', 'west-end'), 'west-end');
  assert.equal(comparisonMarket('west-end', 'off-west-end'), 'west-end');
  assert.equal(comparisonMarket('off-broadway', 'off-broadway'), 'off-broadway');
  assert.equal(comparisonMarket('west-end', 'nyc'), 'nyc');
  const hook = readFileSync(new URL('../../src/hooks/useCurrentMarket.ts', import.meta.url), 'utf8');
  assert.match(hook, /comparisonMarket\(getMarketFromPath/);
  assert.match(hook, /!isOperaShowPath/);
});
