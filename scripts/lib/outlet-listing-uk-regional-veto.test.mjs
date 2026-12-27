// BRO-9743 / RULE21: a regional house in a listing headline must veto other
// productions before the poller files stubs or spends page-confirm fetches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const rows = [
  ['west-end', 'The Old Vic', 'west-end'],
  ['off-broadway', 'Perelman Performing Arts Center (PAC NYC)', 'broadway'],
  ['off-broadway-musical', 'The Players Theatre', 'broadway'],
  ['regional-cygnet', 'Cygnet Theatre, San Diego, CA', 'regional'],
  ['regional-goodman', 'Goodman Theatre, Chicago, IL', 'regional'],
  ['regional-paramount', 'Paramount Theatre, Aurora, IL', 'regional'],
  ['regional-olney', 'Olney Theatre Center, Olney, MD', 'regional'],
  ['regional-south-coast', 'South Coast Repertory, Costa Mesa, CA', 'regional'],
];
const shows = rows.map(([id, venue, market]) => ({
  id: `carol-${id}`, title: id === 'off-broadway-musical' ? 'A Christmas Carol the Musical' : 'A Christmas Carol',
  venue, market, category: id.startsWith('off-broadway') ? 'off-broadway' : market,
  status: 'open', openingDate: '2026-12-01', previewsStartDate: '2026-11-25', closingDate: '2027-01-03',
}));
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(shows));
require('./show-names').setPressNameShows([]);
const { findMatchingShows, preferNamedVenue, headlineNamesOtherHouse } = require('./outlet-listing-helpers.js');
const { decideFiling } = require('./outlet-item-filing.js');
const publishDate = '2026-12-18';
const hub = { outletId: 'thereviewshub' };
const regionalHeadlines = [
  'A Christmas Carol – The Lowry, Salford',
  'A Christmas Carol – Social, 63 Humber Street, Hull',
  'A Christmas Carol – Howard Assembly Room, Leeds',
];

for (const headline of regionalHeadlines) {
  test(`a regional listing matches no other Christmas Carol production: ${headline}`, () => {
    // An opaque URL ensures venue evidence comes from the supplied headline.
    const matched = findMatchingShows(headline, '/article/123', shows, '', { publishDate });
    assert.equal(matched.length, 8, 'exercise all eight title matches, including the musical');
    assert.deepEqual(preferNamedVenue(matched, headline, '/article/123', { allShows: shows, publishDate, ...hub }), []);
  });

  test(`the real filing path cannot restore vetoed candidates: ${headline}`, async () => {
    let pageChecks = 0;
    const result = await decideFiling({ url: 'https://example.test/article/123', headline, publishDate }, {
      outletId: 'thereviewshub', feedPool: shows, activeShows: shows, liveShows: shows, allShows: shows,
      // Force the fallback to run on the old implementation; returning every
      // candidate makes it impossible for a page-check stub to hide the bug.
      outletCfg: { pageConfirmAll: true }, log: () => {},
      confirm: async (_url, candidates) => { pageChecks++; return candidates.map(c => c.show); },
    });
    assert.deepEqual(result.matchedShows, []);
    assert.equal(pageChecks, 0, 'rejected productions must consume no page checks');
  });
}

test('US productions still match their own house, with or without a town suffix', async () => {
  for (const show of shows.filter(s => s.market !== 'west-end')) {
    for (const house of [show.venue, show.venue.split(',')[0]]) {
      const headline = `${show.title} – ${house}`;
      assert.equal(headlineNamesOtherHouse(show, headline, hub), false, headline);
      const result = await decideFiling({ url: 'https://example.test/article/456', headline, publishDate }, {
        outletId: 'thereviewshub', feedPool: [show], liveShows: [show], allShows: [show], log: () => {},
        confirm: async () => assert.fail('an own-house title match needs no page fetch'),
      });
      assert.deepEqual(result.matchedShows.map(s => s.id), [show.id], headline);
    }
  }
});

test('a regional production at the named house is retained', () => {
  const local = { ...shows[3], id: 'carol-lowry', venue: 'The Lowry, Salford' };
  const pool = [...shows, local];
  assert.deepEqual(preferNamedVenue(pool, regionalHeadlines[0], '', { allShows: pool, ...hub }), [local]);
});

test('the rule applies to other titles, dash variants and review labels', () => {
  const show = { ...shows[1], title: 'Hamlet' };
  for (const headline of [
    'Hamlet – Tobacco Factory Theatre, Bristol',
    'Hamlet - The Grange Theatre, Northwich',
    'Review: Hamlet – The Lowry, Salford',
    'Hamlet review – The Lowry, Salford',
    'Hamlet – review: The Lowry, Salford',
  ]) assert.equal(headlineNamesOtherHouse(show, headline, hub), true, headline);
});

test('US producing-company mentions and descriptive subtitles remain unchanged', () => {
  const show = { ...shows[1], title: 'Hamlet' };
  for (const headline of [
    'Hamlet at Roundabout Theatre',
    'Hamlet at Porchlight Music Theatre',
    'Hamlet – a haunting, beautifully acted revival',
    'Hamlet review: a towering performance',
    'Hamlet and Macbeth – The Lowry, Salford',
  ]) assert.equal(headlineNamesOtherHouse(show, headline, hub), false, headline);
});

test('other outlets may use title-cased descriptive subtitles, not house listings', async () => {
  const show = { ...shows[1], title: 'Hamlet', venue: 'Public Theater' };
  for (const headline of ['Hamlet – A Haunting, Beautifully Acted Revival', 'Hamlet – Fierce, Funny and Moving']) {
    for (const outletId of [undefined, 'theaterscene']) {
      assert.equal(headlineNamesOtherHouse(show, headline, { outletId }), false);
      const result = await decideFiling({ url: 'https://example.test/article/987', headline, publishDate }, {
        outletId, feedPool: [show], liveShows: [show], allShows: [show], log: () => {},
        confirm: async () => assert.fail('a descriptive subtitle must retain its title match'),
      });
      assert.deepEqual(result.matchedShows.map(s => s.id), [show.id]);
    }
  }
});

test('recorded prior houses, tour stops, renames and parent buildings remain valid', () => {
  for (const [show, headline] of [
    [{ ...shows[1], priorRuns: [{ venue: 'The Lowry, Salford' }] }, regionalHeadlines[0]],
    [{ ...shows[1], tourLegs: [{ venue: 'The Lowry, Salford' }] }, regionalHeadlines[0]],
    [{ ...shows[0], venue: 'Royal Festival Hall' }, 'A Christmas Carol – Southbank Centre, London'],
    [{ ...shows[0], venue: 'His Majesty\'s Theatre' }, 'A Christmas Carol – Her Majesty\'s Theatre, London'],
  ]) assert.equal(headlineNamesOtherHouse(show, headline, hub), false, headline);
});

test('a missing or generic venue does not provide grounds for a veto', () => {
  for (const venue of [undefined, '', 'TBA', 'North American Tour']) {
    assert.equal(headlineNamesOtherHouse({ ...shows[1], venue }, regionalHeadlines[0], hub), false);
  }
});

test('a tour can be reviewed at an unrecorded stop, not just its first house', async () => {
  const tour = { ...shows[3], id: 'mean-girls-uk-tour', title: 'Mean Girls', venue: 'Opera House, Manchester (UK and Ireland Tour)' };
  const headline = 'Mean Girls – The Alexandra, Birmingham';
  assert.equal(headlineNamesOtherHouse(tour, headline, hub), false);
  const result = await decideFiling({ url: 'https://example.test/article/789', headline, publishDate }, {
    outletId: 'thereviewshub', feedPool: [tour], liveShows: [tour], allShows: [tour], log: () => {},
    confirm: async () => assert.fail('the touring title match must survive'),
  });
  assert.deepEqual(result.matchedShows.map(s => s.id), [tour.id]);
  assert.equal(headlineNamesOtherHouse({ ...tour, category: 'tour', market: 'tour', venue: 'First Stop Theatre' }, headline, hub), false);
});
