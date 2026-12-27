// LIVE-DATA-LANE: reads data/reviews.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101); split out of census-other-place.test.mjs by BRO-8815.
// BRO-7129: the SERP census must not count other cities' stagings of a classic title
// as "known" reviews of a New York show (King Lear Off-Broadway, 2026-11-05).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { skipUnlessData } from './core-data-present.mjs';

const require = createRequire(import.meta.url);
const { censusOtherPlaceSignal } = require('./census-other-place');
const { acceptSerpCensusResult } = require('../audit-show-review-gap');

const lear = { id: 'king-lear-off-broadway-2026', title: 'King Lear', category: 'off-broadway', venue: 'The Secret Theatre', openingDate: '2026-11-05' };

const LEAR_OTHER_PRODUCTIONS = [
  'https://www.outalldaynola.com/new-orleans-weekly-news/first-night-review-king-lear-the-lupin-theater',
  'https://www.theatretradge.com/post/review-king-lear-royal-exchange-theatre-08-10-26',
  'https://www.londontheatre.co.uk/reviews/review-king-lear-starring-ian-mckellen-at-the-duke-of-yorks-theatre',
  'https://familyaffairsandothermatters.com/king-lear-review-richmond-theatre/',
  'https://jadar.uk/2026/10/11/review-king-lear-royal-exchange-theatre/',
  'https://www.theguardian.com/stage/2026/oct/10/king-lear-review-david-threlfall-royal-exchange-theatre-manchester',
];

// Moved from census-other-place.test.mjs (BRO-8815): acceptSerpCensusResult reads the
// live corpus (NY review counts); without it the gate fails open, so this passes either way.
test('a New York review of the same show is still accepted by the real census gate', () => {
  const url = 'https://www.nystagereview.com/2026/11/06/king-lear-at-the-secret-theatre-review/';
  assert.ok(acceptSerpCensusResult({ url, title: 'King Lear review', snippet: 'review' }, { show: lear, showInfo: {} }));
});

test('King Lear OB: every other-city staging the census counted is refused by the real census gate', { skip: skipUnlessData('data/reviews.json') }, () => {
  for (const url of LEAR_OTHER_PRODUCTIONS) {
    // the new guard fires on each one by itself (not only the older .uk-host guard)
    assert.ok(censusOtherPlaceSignal(url, 'King Lear review', lear, null), url);
    assert.equal(acceptSerpCensusResult({ url, title: 'King Lear review', snippet: 'review' }, { show: lear, showInfo: {} }), null, url);
  }
  // Chicago Reader (Babes with Blades) through the registry path: a Chicago outlet with no
  // live New York review. (Third Coast Review has 2 live New York reviews, so it keeps its rows.)
  const reader = 'https://chicagoreader.com/performing-arts/theater/theater-review/king-lear-babes-with-blades/';
  assert.equal(acceptSerpCensusResult({ url: reader, title: 'King Lear review', snippet: 'review' }, { show: lear, showInfo: {} }), null);
  process.env.CENSUS_OTHER_PLACE_DISABLED = '1';
  try {
    assert.ok(acceptSerpCensusResult({ url: reader, title: 'King Lear review', snippet: 'review' }, { show: lear, showInfo: {} }), 'without the guard the Chicago row was counted');
  } finally { delete process.env.CENSUS_OTHER_PLACE_DISABLED; }
});

test('a URL already live as a review of the show is never rejected', { skip: skipUnlessData('data/reviews.json') }, () => {
  // Live rows (reviews.json) whose slug names only another place: the Donmar's Henry IV at
  // St. Ann's (NYT), the New Yorker's Shark Is Broken notice. The guard alone would drop them.
  const live = [
    ['https://www.nytimes.com/2015/11/12/theater/review-henry-iv-donmar-warehouses-all-female-version.html',
      { id: 'henry-iv-off-broadway-2015', title: 'Henry IV', venue: "St. Ann's Warehouse", category: 'off-broadway' }],
    ['https://www.newyorker.com/magazine/2023/08/21/the-shark-is-broken-theatre-review-west-end',
      { id: 'the-shark-is-broken-2023', title: 'The Shark Is Broken', venue: 'John Golden Theatre', category: 'broadway' }],
  ];
  for (const [url, show] of live) {
    assert.ok(censusOtherPlaceSignal(url, '', show, null), `guard alone fires: ${url}`);
    assert.ok(acceptSerpCensusResult({ url, title: `${show.title} review`, snippet: 'review' }, { show, showInfo: {} }), `live row kept: ${url}`);
  }
});
