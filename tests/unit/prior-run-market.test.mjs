// BRO-8714: a prior run in another country inherits no reviews by default.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  applyCrossCountryPriorRunPolicy,
  priorRunCountry,
  buildVenueCountryIndex,
} = require('../../scripts/lib/prior-run-market.js');
const { isWithinPriorRun } = require('../../scripts/lib/wrong-production-autoclear.js');
const {
  evaluateReverseLondonCrossMarketGuard,
  evaluateUrlPathCrossMarketGuard,
  evaluateForwardCrossMarketGuard,
} = require('../../scripts/lib/cross-market-guard.js');

// Shapes copied from shows.json on 2026-12-03.
function fixture() {
  return [
    {
      id: 'bigfoot-ripped-my-dog-in-half-i-saw-it-off-broadway-2026',
      market: 'broadway', category: 'off-broadway', venue: 'SoHo Playhouse',
      priorRuns: [{ venue: 'Soho Theatre', openingDate: '2026-09-07', closingDate: '2026-09-26' }],
    },
    { id: 'some-soho-theatre-show-west-end-2026', market: 'west-end', venue: 'Soho Theatre' },
    {
      id: 'othello-bedlam-off-broadway-2026', market: 'broadway', category: 'off-broadway', venue: 'Some NYC House',
      priorRuns: [{ venue: 'West End Theatre', openingDate: '2026-05-03', closingDate: '2026-05-31' }],
    },
    { id: 'west-end-theatre-nyc-show', market: 'broadway', category: 'off-off-broadway', venue: 'West End Theatre' },
    {
      id: 'tkam-west-end-2026', market: 'west-end', venue: "Wyndham's Theatre",
      priorRuns: [{ venue: 'Gielgud Theatre', openingDate: '2022-03-01', closingDate: '2023-05-31' }],
    },
    { id: 'gielgud-show', market: 'west-end', venue: 'Gielgud Theatre' },
    {
      id: 'opt-in-transfer-off-broadway', market: 'broadway', venue: 'SoHo Playhouse',
      priorRuns: [{ venue: 'Edinburgh Festival Fringe (Assembly)', openingDate: '2025-08-01', closingDate: '2025-08-10', inheritReviews: true }],
    },
    {
      id: 'palace-ambiguous', market: 'broadway', venue: 'X',
      priorRuns: [{ venue: 'Palace Theatre', openingDate: '2016-07-30', closingDate: '2017-01-01' }],
    },
    { id: 'palace-bway', market: 'broadway', venue: 'Palace Theatre' },
    { id: 'palace-we', market: 'west-end', venue: 'Palace Theatre' },
  ];
}

test('London prior run on an Off-Broadway show stops inheriting reviews (Bigfoot)', () => {
  const shows = fixture();
  const bigfoot = shows[0];
  // Before the policy the Sep 10 London review sits inside the prior-run window,
  // which is what suppressed the CV wrongProduction verdict.
  assert.equal(isWithinPriorRun('2026-09-10', bigfoot.priorRuns), true);
  const changed = applyCrossCountryPriorRunPolicy(shows);
  assert.deepEqual(changed.map((c) => c.showId), [bigfoot.id]);
  assert.equal(bigfoot.priorRuns[0].inheritReviews, false);
  assert.equal(isWithinPriorRun('2026-09-10', bigfoot.priorRuns), false);
});

test('same-country prior runs, explicit opt-ins and ambiguous venues are left alone', () => {
  const shows = fixture();
  applyCrossCountryPriorRunPolicy(shows);
  const byId = Object.fromEntries(shows.map((s) => [s.id, s]));
  assert.equal(byId['othello-bedlam-off-broadway-2026'].priorRuns[0].inheritReviews, undefined, 'NYC "West End Theatre" is a US venue');
  assert.equal(byId['tkam-west-end-2026'].priorRuns[0].inheritReviews, undefined);
  assert.equal(byId['opt-in-transfer-off-broadway'].priorRuns[0].inheritReviews, true);
  assert.equal(byId['palace-ambiguous'].priorRuns[0].inheritReviews, undefined);
});

test('priorRunCountry: explicit market field wins, keyword fallback works', () => {
  const idx = buildVenueCountryIndex(fixture());
  assert.equal(priorRunCountry({ venue: 'Palace Theatre', market: 'west-end' }, idx), 'UK');
  assert.equal(priorRunCountry({ venue: 'Edinburgh Festival Fringe (Assembly)' }, idx), 'UK');
  assert.equal(priorRunCountry({ venue: 'Palace Theatre' }, idx), null);
});

test('cross-market guards do not let an opted-out run excuse a review', () => {
  const optedOut = [{ venue: 'Edinburgh Festival Fringe (Assembly)', openingDate: '2025-08-01', closingDate: '2025-08-10', inheritReviews: false }];
  const inheriting = [{ venue: 'Edinburgh Festival Fringe (Assembly)', openingDate: '2025-08-01', closingDate: '2025-08-10' }];
  assert.equal(evaluateReverseLondonCrossMarketGuard({ outletIsLondon: true, reviewDate: '2025-08-05', priorRuns: inheriting }).shouldFlag, false);
  assert.equal(evaluateReverseLondonCrossMarketGuard({ outletIsLondon: true, reviewDate: '2025-08-05', priorRuns: optedOut }).shouldFlag, true);
  assert.equal(evaluateUrlPathCrossMarketGuard({ urlPathImpliesOppositeMarket: true, oppositeMarket: 'uk', reviewDate: '2025-08-05', priorRuns: optedOut }).shouldFlag, true);
  const usRun = [{ venue: 'Off-Broadway (New York)', openingDate: '2025-01-01', closingDate: '2025-02-01', inheritReviews: false }];
  const fwd = evaluateForwardCrossMarketGuard({
    outletRegionMap: { nyt: 'us' }, registeredOutletIds: new Set(['nyt']), internationalTradeOutlets: new Set(),
    canonicalOutlet: 'nyt', rawOutlet: 'nyt', url: 'https://www.nytimes.com/x', contentVerification: null,
    reviewDate: '2025-01-15', priorRuns: usRun,
  });
  assert.equal(fwd.exemptedByPriorRun, false);
});
