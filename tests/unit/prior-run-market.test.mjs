// BRO-8714: a prior run in another country must not carry its reviews onto a show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  crossCountryRunsMissingFlag,
  priorRunCountry,
  buildVenueCountryIndex,
} = require('../../scripts/lib/prior-run-market.js');
const { isWithinPriorRun } = require('../../scripts/lib/wrong-production-autoclear.js');
const {
  evaluateReverseLondonCrossMarketGuard,
  evaluateUrlPathCrossMarketGuard,
  evaluateForwardCrossMarketGuard,
} = require('../../scripts/lib/cross-market-guard.js');
const { applyAddShow } = require('../../scripts/lib/add-show-action.js');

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

test('finds the unflagged London run on the Off-Broadway Bigfoot entry, and only that', () => {
  const hits = crossCountryRunsMissingFlag(fixture());
  assert.deepEqual(hits.map((h) => [h.showId, h.runCountry]), [['bigfoot-ripped-my-dog-in-half-i-saw-it-off-broadway-2026', 'UK']]);
});

test('the inheritReviews:false flag is what keeps the London review out', () => {
  const run = fixture()[0].priorRuns[0];
  // The Sep 10 London review sits inside the window: this suppressed the CV verdict.
  assert.equal(isWithinPriorRun('2026-09-10', [run]), true);
  assert.equal(isWithinPriorRun('2026-09-10', [{ ...run, inheritReviews: false }]), false);
});

test('priorRunCountry: NYC "West End Theatre" is US, explicit market wins, ambiguous is null', () => {
  const idx = buildVenueCountryIndex(fixture());
  assert.equal(priorRunCountry({ venue: 'West End Theatre' }, idx), 'US');
  assert.equal(priorRunCountry({ venue: 'Palace Theatre', market: 'west-end' }, idx), 'UK');
  assert.equal(priorRunCountry({ venue: 'Edinburgh Festival Fringe (Assembly)' }, idx), 'UK');
  assert.equal(priorRunCountry({ venue: 'Palace Theatre' }, idx), null);
});

test('add-show links across countries are written inheritReviews:false unless the plan opts in', () => {
  const noRetired = { isRetired: () => false };
  const london = { id: 'show-west-end-2026', slug: 'show-west-end-2026', market: 'west-end', venue: 'Soho Theatre', openingDate: '2026-09-07', closingDate: '2026-09-26' };
  const nyc = () => ({ id: 'show-off-broadway-2026', title: 'Show', slug: 'show-off-broadway-2026', venue: 'SoHo Playhouse', status: 'open',
    type: 'play', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-20' });
  let shows = [{ ...london }];
  assert.equal(applyAddShow(shows, { show: nyc(), priorRunOf: london.id }, noRetired).ok, true);
  assert.equal(shows[1].priorRuns[0].inheritReviews, false);
  shows = [{ ...london }];
  applyAddShow(shows, { show: nyc(), priorRunOf: london.id, inheritReviews: true }, noRetired);
  assert.equal(shows[1].priorRuns[0].inheritReviews, true);
  assert.deepEqual(crossCountryRunsMissingFlag(shows), []);
  // Same-country link stays inheriting.
  shows = [{ ...london, market: 'broadway', venue: 'Playwrights Horizons' }];
  applyAddShow(shows, { show: nyc(), priorRunOf: london.id }, noRetired);
  assert.equal(shows[1].priorRuns[0].inheritReviews, undefined);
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

test('an opted-out run does not shadow an overlapping inheriting run', () => {
  const runs = [
    { venue: 'Edinburgh Festival Fringe (Assembly)', openingDate: '2025-08-01', closingDate: '2025-08-30', inheritReviews: false },
    { venue: 'Royal Court Theatre, London', openingDate: '2025-08-10', closingDate: '2025-09-10' },
  ];
  const r = evaluateReverseLondonCrossMarketGuard({ outletIsLondon: true, reviewDate: '2025-08-15', priorRuns: runs });
  assert.equal(r.shouldFlag, false);
  assert.equal(r.matchedVenue, 'Royal Court Theatre, London');
});

test('same-country opt-outs keep their old guard result (no London outlet exemption came from them)', () => {
  const sameCountryOptOut = [{ venue: 'Gielgud Theatre', openingDate: '2022-03-01', closingDate: '2023-05-31', inheritReviews: false }];
  // A London outlet on a West End show is not cross-market at all; the forward guard never exempted via a non-US run.
  const fwd = evaluateForwardCrossMarketGuard({
    outletRegionMap: { nyt: 'us' }, registeredOutletIds: new Set(['nyt']), internationalTradeOutlets: new Set(),
    canonicalOutlet: 'nyt', rawOutlet: 'nyt', url: 'https://www.nytimes.com/x', contentVerification: null,
    reviewDate: '2022-06-01', priorRuns: sameCountryOptOut,
  });
  assert.equal(fwd.exemptedByPriorRun, false);
});

test('a Toronto regional show is Canada, so a Broadway prior run counts as cross-country', () => {
  const shows = [
    { id: 'x-toronto-regional-2026', market: 'regional', venue: 'Ed Mirvish Theatre, Toronto',
      priorRuns: [{ venue: 'Palace Theatre (Broadway)', market: 'broadway', openingDate: '2024-01-01', closingDate: '2024-06-01' }] },
  ];
  assert.deepEqual(crossCountryRunsMissingFlag(shows).map((h) => [h.showCountry, h.runCountry]), [['CA', 'US']]);
});

test('validate-data date backstop: a review inside an opted-out run is accounted for, not a leak', () => {
  const { classifyDateGuardBackstop } = require('../../scripts/lib/date-guard-hold.js');
  // Shape of rosie-odonnell-common-knowledge-off-broadway-2026 on 2026-12-03.
  const run = { openingDate: '2025-08-01', closingDate: '2025-08-10', venue: 'Edinburgh Festival Fringe (Assembly)' };
  const show = (runs) => ({ id: 'r-off-broadway-2026', title: 'R', category: 'off-broadway', market: 'broadway',
    previewsStartDate: '2026-07-22', openingDate: '2026-07-25', closingDate: '2026-08-08', priorRuns: runs });
  const review = { publishDate: '2025-08-07', fullText: 'A review of R at the Fringe.' };
  assert.equal(classifyDateGuardBackstop({ review, show: show([{ ...run, inheritReviews: false }]) }).kind, 'opted-out-run');
  assert.equal(classifyDateGuardBackstop({ review, show: show([run]) }).kind, 'ok');
  assert.equal(classifyDateGuardBackstop({ review, show: show([]) }).kind, 'error');
  // The rebuild skips its pre-window guard for these, so they would be scored: stay an error.
  const opted = show([{ ...run, inheritReviews: false }]);
  assert.equal(classifyDateGuardBackstop({ review: { ...review, allowEarlyDate: true }, show: opted }).kind, 'error');
  assert.equal(classifyDateGuardBackstop({ review: { ...review, routedFromShowId: 'other' }, show: opted }).kind, 'error');
});
