// BRO-9056: the "star pay terms not public" hold needs a named star, not the
// playStar cost class (a guess from run length and house size).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { isStarLed, starHoldApplies, isUnreviewedStarPlay, STAR_LED_SHOWS, REVIEWED_NO_STAR } = require('../../scripts/lib/recoupment-model.js');

test('plays with no star lead are not star-led, even in the playStar class', () => {
  for (const slug of ['life-of-pi-2023', 'peter-pan-goes-wrong-2023', 'the-lehman-trilogy-2021', 'wolf-hall-parts-one-and-two-2015', 'king-charles-iii-2015']) {
    assert.equal(isStarLed(slug), false, slug);
  }
});

test('named-star plays and known star deals stay star-led', () => {
  for (const slug of ['our-town', 'purlie-victorious', 'the-glass-menagerie-2017', 'gypsy-2024', 'hells-kitchen',
    'other-desert-cities', 'much-ado-about-nothing', 'mcneal-2024', 'uncle-vanya', 'art-2025']) {
    assert.equal(isStarLed(slug), true, slug);
  }
});

test('every star-led entry names its star', () => {
  for (const [slug, star] of Object.entries(STAR_LED_SHOWS)) assert.ok(typeof star === 'string' && star.trim().length > 2, slug);
});

test('the hold reads isStarLed, never the playStar class', () => {
  const src = readFileSync(new URL('../../scripts/lib/recoupment-model.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /starDriven:\s*category\s*===\s*'playStar'/);
  assert.equal((src.match(/starDriven: starHoldApplies\(slug, category\)/g) || []).length, 2);
});

test('the model run warns on a star-led slug that is not a show (a typo would drop the hold)', () => {
  const src = readFileSync(new URL('../../scripts/merge-model-recoupment.js', import.meta.url), 'utf8');
  assert.match(src, /STAR_LED_SHOWS names \$\{unknown\.length\} slug\(s\) not in shows\.json/);
});

test('a show is reviewed one way only: star-led or no star', () => {
  for (const slug of REVIEWED_NO_STAR) assert.equal(isStarLed(slug), false, slug);
});

test('the hold: named star always, reviewed no-star never, unreviewed playStar until reviewed', () => {
  assert.equal(starHoldApplies('our-town', 'playStar'), true);
  assert.equal(starHoldApplies('other-desert-cities', 'play'), true);
  assert.equal(starHoldApplies('life-of-pi-2023', 'playStar'), false);
  assert.equal(starHoldApplies('some-new-play-2027', 'playStar'), true);
  assert.equal(isUnreviewedStarPlay('some-new-play-2027', 'playStar'), true);
  assert.equal(starHoldApplies('some-new-play-2027', 'play'), false);
  assert.equal(isUnreviewedStarPlay('our-town', 'playStar'), false);
  assert.equal(isUnreviewedStarPlay('life-of-pi-2023', 'playStar'), false);
});

test('the model run names unreviewed star plays by the slug the model reads', () => {
  const src = readFileSync(new URL('../../scripts/merge-model-recoupment.js', import.meta.url), 'utf8');
  assert.match(src, /isUnreviewedStarPlay\(slug, classifyShow\(showBySlug\[slug\]\)\)/);
  assert.match(src, /REVIEWED_NO_STAR names/);
});
