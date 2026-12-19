// LIVE-DATA-LANE: reads data/shows.json + data/critic-registry.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101); split out of pull-quote-combined-show-section.test.mjs by BRO-8815.
// BRO-7977: a quote on a joint multi-show column must name THIS show (synthetic text; real text is private).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';
const require = createRequire(import.meta.url);
const { combinedColumnQuoteLacksOwnShow } = require('./pull-quote-guards.js');

const sweat = {
  title: 'Sweat',
  cast: [{ name: 'Johanna Day' }, { name: 'Alison Wright' }],
  creativeTeam: [{ name: 'Lynn Nottage', role: 'Playwright' }, { name: 'Kate Whoriskey', role: 'Director' }],
};
const joint = { isCombinedReview: true, combinedWith: ['the-play-that-goes-wrong-2017'], multiShowSplitAnchorKind: 'joint', multiShowSplitParent: true };

test('a lowercase-start (soft-deferred) sibling fragment is rejected too', { skip: skipUnlessData('data/shows.json') }, () => {
  const { selectBestExcerpt } = require('../rebuild-all-reviews.js');
  const q = selectBestExcerpt({ showId: 'sweat-2017', outletId: 'theater-life', ...joint, showScoreExcerpt: '\u201cjones turns the journey into a vivid road trip to hell, creating one amazing encounter.' }, 'Sweat');
  assert.ok(!/road trip to hell/.test(q || ''), q);
});
test('rebuild cascade drops the sibling quote and falls to this show\'s own excerpt', { skip: skipUnlessData('data/shows.json') }, () => {
  const { selectBestExcerpt } = require('../rebuild-all-reviews.js');
  const own = 'Nottage’s slice-of-lifer is moving and impactful even if the plot is somewhat melodramatic, thanks to Whoriskey’s detailed direction.';
  const base = { showId: 'sweat-2017', outletId: 'theater-life', ...joint, llmScore: { score: 76, keyPhrases: [{ quote: 'Jones turns Yank\'s journey into a road trip to hell, creating one amazing encounter after another.' }] } };
  const q = selectBestExcerpt({ ...base, showScoreExcerpt: own }, 'Sweat');
  assert.ok(!/road trip to hell/.test(q || ''), q);
});
