import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normTitle, matchTourTickets, mergeTickets } = require('./todaytix-tour-tickets.js');

const listing = (o) => ({ id: 1, slug: 'x', displayName: 'Waitress', venue: 'Orpheum Theatre', startDate: '2026-11-13', endDate: '2026-11-15', areRegularTicketsAvailable: true, _locationId: 4, ...o });
const schedules = {
  'waitress-tour-2026': { stops: [
    { city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2026-11-13', end: '2026-11-15' },
    { city: 'Costa Mesa, CA', venue: 'Segerstrom Center', start: '2027-04-27', end: '2027-05-02' },
  ] },
};
const tours = [{ id: 'waitress-tour-2026', title: 'Waitress' }];

test('normTitle drops Disney prefix, musical suffix and punctuation', () => {
  assert.equal(normTitle("Disney's Beauty and the Beast"), 'beauty and the beast');
  assert.equal(normTitle('BOOP! The Musical'), 'boop');
  assert.equal(normTitle('Oh, Mary!'), 'oh mary');
  assert.equal(normTitle('Buena Vista Social Club™'), 'buena vista social club');
  assert.equal(normTitle('Les Misérables'), 'les miserables');
  assert.equal(normTitle('Dead Girl’s Quinceañera'), normTitle("Dead Girl's Quinceañera"));
});

test('matches a listing to the stop it opens with, and builds the metro URL', () => {
  const out = matchTourTickets([listing({ id: 48183, slug: 'waitress' })], tours, schedules);
  assert.deepEqual(out['waitress-tour-2026'], [{
    city: 'San Francisco, CA', start: '2026-11-13', url: 'https://www.todaytix.com/sf-bay-area/shows/48183-waitress',
    onSale: true, todaytixId: 48183, locationId: 4,
  }]);
});

test('a same-title local production opening on another day does not match', () => {
  // Come From Away at the Marriott Theatre (Chicago) opened 2026-08-26, no tour stop then.
  assert.deepEqual(matchTourTickets([listing({ startDate: '2026-08-26' })], tours, schedules), {});
});

test('listings without a real start date, or outside the tour metros, never match', () => {
  assert.deepEqual(matchTourTickets([listing({ startDate: null })], tours, schedules), {});
  assert.deepEqual(matchTourTickets([listing({ startDate: 'null' })], tours, schedules), {});
  assert.deepEqual(matchTourTickets([listing({ _locationId: 1 })], tours, schedules), {});
});

test('two listings for one stop: the on-sale one wins', () => {
  const out = matchTourTickets([
    listing({ id: 1, areRegularTicketsAvailable: false }),
    listing({ id: 2, areRegularTicketsAvailable: true }),
  ], tours, schedules);
  assert.equal(out['waitress-tour-2026'][0].todaytixId, 2);
});

test('mergeTickets keeps a failed location\'s previous links and drops the rest', () => {
  const prev = { 'waitress-tour-2026': [
    { city: 'San Francisco, CA', start: '2026-11-13', url: 'a', onSale: true, locationId: 4 },
    { city: 'Costa Mesa, CA', start: '2027-04-27', url: 'b', onSale: true, locationId: 5 },
  ] };
  // Location 5 failed this run; location 4 answered with no listing for the tour.
  assert.deepEqual(mergeTickets(prev, {}, [5])['waitress-tour-2026'].map(l => l.url), ['b']);
  // Every location answered: stale links go.
  assert.deepEqual(mergeTickets(prev, {}, []), {});
});

test('a stop outside the listing\'s metro never takes its link (Milwaukee one-nighter before Chicago)', () => {
  const sched = { 't': { stops: [
    { city: 'Milwaukee, WI', venue: 'Marcus Center', start: '2026-10-11', end: '2026-10-11' },
    { city: 'Chicago, IL', venue: 'CIBC Theatre', start: '2026-10-13', end: '2026-10-25' },
  ] } };
  const out = matchTourTickets([listing({ id: 9, startDate: '2026-10-13', venue: 'CIBC Theatre', _locationId: 3 })], [{ id: 't', title: 'Waitress' }], sched);
  assert.deepEqual(out.t.map(l => l.city), ['Chicago, IL']);
});

test('same-state stops: the venue name decides (SF Orpheum vs San Jose)', () => {
  const sched = { 't': { stops: [
    { city: 'San Jose, CA', venue: 'Center for the Performing Arts', start: '2026-11-11', end: '2026-11-12' },
    { city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2026-11-13', end: '2026-11-15' },
  ] } };
  const out = matchTourTickets([listing({ venue: 'Orpheum Theatre' })], [{ id: 't', title: 'Waitress' }], sched);
  assert.deepEqual(out.t.map(l => l.city), ['San Francisco, CA']);
  // A listing at a named venue the stop doesn't share is not this stop.
  assert.deepEqual(matchTourTickets([listing({ venue: 'Curran Theatre' })], [{ id: 't', title: 'Waitress' }], sched), {});
});

test('two companies of one title opening the same day: ambiguous, no link', () => {
  const stop = { city: 'San Francisco, CA', venue: 'Orpheum Theatre', start: '2026-11-13', end: '2026-11-15' };
  const sched = { a: { stops: [stop] }, b: { stops: [stop] } };
  assert.deepEqual(matchTourTickets([listing({})], [{ id: 'a', title: 'Waitress' }, { id: 'b', title: 'Waitress' }], sched), {});
});

// ── Local/regional productions (BRO-8535) ──────────────────────────────────
const { matchRegionalTickets, mergeRegional } = require('./todaytix-tour-tickets.js');
const { mergeTodayTixLinks } = require('../../src/lib/ticket-link-merge.js');
const fsReg = require('fs');
const pathReg = require('path');

const regShow = (o) => ({ id: 'cult-of-love-regional-2026', title: 'Cult of Love', venue: 'Round House Theatre, Bethesda, MD', city: 'washington-dc', openingDate: '2026-11-25', closingDate: '2026-12-27', ...o });
const regListing = (o) => listing({ id: 48396, slug: 'cult-of-love', displayName: 'Cult of Love', venue: 'Round House Theatre', startDate: '2026-11-18', endDate: '2026-12-27', _locationId: 6, ...o });

test('regional: the same production (title, metro state, venue, overlapping run) gets its metro URL', () => {
  assert.deepEqual(matchRegionalTickets([regListing({})], [regShow({})]), {
    'cult-of-love-regional-2026': { url: 'https://www.todaytix.com/washington-dc/shows/48396-cult-of-love', onSale: true, todaytixId: 48396, locationId: 6 },
  });
});

test('regional: a same-title production in another state or another venue does not match', () => {
  // Frozen at the Marriott (Chicago) vs Frozen at The Company Theatre, Norwell MA.
  const frozen = regShow({ id: 'frozen', title: 'Frozen', venue: 'The Company Theatre, Norwell, MA', city: 'boston-ma', openingDate: '2026-11-27', closingDate: '2026-12-20' });
  assert.deepEqual(matchRegionalTickets([regListing({ displayName: "Disney's Frozen", venue: 'The Marriott Theatre', _locationId: 3, startDate: '2026-11-04', endDate: '2027-01-03' })], [frozen]), {});
  // Winter's Tale at an Irish bistro vs Chicago Shakespeare's: same city, different venue.
  const bistro = regShow({ id: 'wt', title: "The Winter's Tale", venue: 'Mrs. Murphy and Sons Irish Bistro, Chicago, IL', city: 'chicago-il', openingDate: '2026-11-15', closingDate: '2026-11-29' });
  assert.deepEqual(matchRegionalTickets([regListing({ displayName: "The Winter's Tale", venue: 'Courtyard Theater at Chicago Shakespeare Theater', _locationId: 3, startDate: '2026-10-13', endDate: '2026-12-12' })], [bistro]), {});
});

test('regional: the city/state tail of our venue string never counts as a shared venue word', () => {
  const show = regShow({ venue: 'Olney Theatre Center, Olney, MD' });
  assert.deepEqual(matchRegionalTickets([regListing({ venue: 'Some Other Stage, MD' })], [show]), {});
});

test('regional: a run that does not overlap (last season, next season) does not match', () => {
  assert.deepEqual(matchRegionalTickets([regListing({ startDate: '2027-05-01', endDate: '2027-06-01' })], [regShow({})]), {});
  assert.deepEqual(matchRegionalTickets([regListing({ startDate: '2025-01-01', endDate: '2025-02-01' })], [regShow({})]), {});
});

test('regional: shows outside TodayTix metros, or without a date, never match', () => {
  assert.deepEqual(matchRegionalTickets([regListing({})], [regShow({ city: 'san-diego-ca' })]), {});
  assert.deepEqual(matchRegionalTickets([regListing({})], [regShow({ city: 'glasgow-uk' })]), {});
  assert.deepEqual(matchRegionalTickets([regListing({})], [regShow({ city: undefined })]), {});
  assert.deepEqual(matchRegionalTickets([regListing({})], [regShow({ openingDate: null })]), {});
});

test('regional: an on-sale listing beats a sold-out one; an exact tie drops the show', () => {
  const out = matchRegionalTickets([regListing({ id: 1, areRegularTicketsAvailable: false }), regListing({ id: 2, startDate: '2026-12-01' })], [regShow({})]);
  assert.equal(out['cult-of-love-regional-2026'].todaytixId, 2);
  assert.deepEqual(matchRegionalTickets([regListing({ id: 1 }), regListing({ id: 2 })], [regShow({})]), {});
});

test('mergeRegional keeps a failed location\'s previous link only', () => {
  const prev = { a: { url: 'x', locationId: 6 }, b: { url: 'y', locationId: 3 } };
  assert.deepEqual(Object.keys(mergeRegional(prev, {}, [6])), ['a']);
  assert.deepEqual(mergeRegional(prev, {}, []), {});
});

test('mergeTodayTixLinks: regional on-sale listing is added first; an own TodayTix link or sold-out listing is left alone', () => {
  const box = { platform: 'Venue Box Office', url: 'https://roundhouse.org' };
  const s = { status: 'open', category: 'regional', ticketLinks: [box] };
  assert.deepEqual(mergeTodayTixLinks(s, [], { url: 'https://www.todaytix.com/washington-dc/shows/1-a', onSale: true }).ticketLinks,
    [{ platform: 'TodayTix', url: 'https://www.todaytix.com/washington-dc/shows/1-a' }, box]);
  assert.equal(mergeTodayTixLinks({ status: 'open', category: 'regional' }, [], { url: 'u', onSale: false }).ticketLinks, undefined);
  const own = { ...s, ticketLinks: [{ platform: 'TodayTix', url: 'mine' }] };
  assert.equal(mergeTodayTixLinks(own, [], { url: 'u', onSale: true }), own);
  assert.equal(mergeTodayTixLinks({ ...s, status: 'closed' }, [], { url: 'u', onSale: true }).ticketLinks.length, 1);
});

test('mergeTodayTixLinks: a tour\'s current-stop link replaces its fixed-city TodayTix link', () => {
  // jersey-boys-tour-2026 carried https://www.todaytix.com/nyc/shows/6-jersey-boys.
  const tour = { status: 'open', category: 'tour', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/nyc/shows/6-jersey-boys' }, { platform: 'Official', url: 'o' }] };
  const stop = [{ platform: 'TodayTix', url: 'https://www.todaytix.com/chicago/shows/9-jersey-boys' }];
  assert.deepEqual(mergeTodayTixLinks(tour, stop, undefined).ticketLinks.map(l => l.url), ['https://www.todaytix.com/chicago/shows/9-jersey-boys', 'o']);
  // No stop link: the NYC listing still goes, the official link stays.
  assert.deepEqual(mergeTodayTixLinks(tour, [], undefined).ticketLinks.map(l => l.url), ['o']);
  // A fixed DC link is wrong for every other stop too (the Bodyguard tour).
  const dcOnly = { status: 'open', category: 'tour', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/washington-dc/shows/46646-the-bodyguard' }] };
  assert.deepEqual(mergeTodayTixLinks(dcOnly, [], undefined).ticketLinks, []);
  const noTT = { status: 'open', category: 'tour', ticketLinks: [{ platform: 'Official', url: 'o' }] };
  assert.equal(mergeTodayTixLinks(noTT, [], undefined), noTT);
});

test('mergeTodayTixLinks: a SERP-found TodayTix link gives way to the matched listing; a curated one does not', () => {
  const serp = { status: 'open', category: 'regional', ticketLinks: [{ platform: 'TodayTix', url: 'https://www.todaytix.com/chicago/shows/1-other-production', source: 'serp-fallback' }] };
  assert.deepEqual(mergeTodayTixLinks(serp, [], { url: 'matched', onSale: true }).ticketLinks, [{ platform: 'TodayTix', url: 'matched' }]);
  const curated = { ...serp, ticketLinks: [{ platform: 'TodayTix', url: 'curated' }] };
  assert.equal(mergeTodayTixLinks(curated, [], { url: 'matched', onSale: true }), curated);
});

test('regional: California is two TodayTix metros; an LA show never gets the SF Bay Area listing', () => {
  const la = regShow({ id: 'la', title: 'Waitress', venue: 'Orpheum Theatre, Los Angeles, CA', city: 'los-angeles-ca', openingDate: '2026-11-13', closingDate: '2026-11-20' });
  assert.deepEqual(matchRegionalTickets([listing({ venue: 'Orpheum Theatre', _locationId: 4 })], [la]), {});
  assert.equal(matchRegionalTickets([listing({ venue: 'Orpheum Theatre', _locationId: 5 })], [la]).la.locationId, 5);
  // The Berkshires are not TodayTix's Boston metro.
  assert.deepEqual(matchRegionalTickets([regListing({ _locationId: 7 })], [regShow({ city: 'lenox-ma', venue: 'Round House Theatre, Lenox, MA' })]), {});
});

test('regional: a listing with no end date counts only while on sale', () => {
  const old = regListing({ startDate: '2025-11-01', endDate: null, areRegularTicketsAvailable: false });
  assert.deepEqual(matchRegionalTickets([old], [regShow({})]), {});
  assert.equal(matchRegionalTickets([{ ...old, areRegularTicketsAvailable: true }], [regShow({})])['cult-of-love-regional-2026'].onSale, true);
});

test('the merge is applied where computed shows are made, and no page re-derives tour links inline', () => {
  const root = pathReg.join(pathReg.dirname(new URL(import.meta.url).pathname), '..', '..');
  const read = (p) => fsReg.readFileSync(pathReg.join(root, p), 'utf8');
  assert.match(read('src/lib/data-core.ts'), /\.map\(show => withTodayTixTicketLinks\(show\)\)/);
  assert.match(read('src/lib/show-render.ts'), /withTodayTixTicketLinks\(withOffOffBroadway\(withVerifiedVenueAddress\(computeOneShow\(/);
  // The show page's own fallback predates the compute-time merge and is now a
  // no-op (its show already carries the links); left as is so a logic-only
  // edit doesn't trip the visual design gate. No new page may add another.
  const ALLOWED = new Set([pathReg.join('src', 'lib', 'data-tour-schedule.ts'), pathReg.join('src', 'app', 'show', '[slug]', 'page.tsx')]);
  const offenders = [];
  const walk = (d) => {
    for (const e of fsReg.readdirSync(pathReg.join(root, d), { withFileTypes: true })) {
      const p = pathReg.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|jsx?)$/.test(e.name) && !ALLOWED.has(p) && /getTourTicketLinks\(/.test(read(p))) offenders.push(p);
    }
  };
  walk('src');
  assert.deepEqual(offenders, [], 'call withTodayTixTicketLinks at compute time instead of getTourTicketLinks per page (BRO-8535)');
});

test('every REGIONAL_CITY_LOCATION metro is a TodayTix location fetch-tour-tickets.js reads', () => {
  const { REGIONAL_CITY_LOCATION, TOUR_LOCATIONS } = require('./todaytix-tour-tickets.js');
  for (const [city, loc] of Object.entries(REGIONAL_CITY_LOCATION)) assert.ok(TOUR_LOCATIONS[loc], `${city} -> ${loc}`);
});

test('mergeTodayTixLinks: a tour with a stop link and its own TodayTix + SERP links keeps only the stop TodayTix link', () => {
  const tour = { status: 'open', category: 'tour', ticketLinks: [
    { platform: 'TodayTix', url: 'fixed', source: 'serp-fallback' }, { platform: 'Ticketmaster', url: 'tm' }] };
  assert.deepEqual(mergeTodayTixLinks(tour, [{ platform: 'TodayTix', url: 'stop' }], undefined).ticketLinks.map(l => l.url), ['stop', 'tm']);
});
