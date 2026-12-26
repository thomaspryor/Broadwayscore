// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';
const require = createRequire(import.meta.url);
const { matchSlugToShow } = require('./show-matching.js');

const heart = { id: 'the-heart-off-broadway-2026', title: 'The Heart', slug: 'the-heart-off-broadway-2026', category: 'off-broadway', openingDate: '2026-10-20' };

// The sibling lookup consults the real catalog (findContainingTitleSibling), so this needs data/shows.json.
test('BRO-6682: slug naming the longer sibling does not match the short title (per-show fan-out)', { skip: skipUnlessData('data/shows.json') }, () => {
  assert.equal(matchSlugToShow('read-the-reviews-for-the-heart-of-rock-and-roll', [heart]), null);
});

test('slug naming the short title itself still matches', () => {
  const m = matchSlugToShow('read-the-reviews-for-the-heart', [heart]);
  assert.ok(m && m.show.id === heart.id);
});
