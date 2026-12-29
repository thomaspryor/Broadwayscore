import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { matchUntaggedListing, matchUntaggedBatch, venuesNest } = require('./todaytix-untagged-match.js');

const row = (id, title, venue, category = 'off-broadway', status = 'upcoming') => ({ id, title, venue, category, status });

// Real listings TodayTix left untagged, Dec 2026 (BRO-8682).
const rumors = { id: 48409, displayName: "Neil Simon's Rumors", venue: { name: 'Robert W. Wilson MCC Theater Space' } };
const billy = { id: 48501, displayName: 'We’re Gonna Kill Billy', venue: { name: 'Royal Court' } };
const apple = { id: 48294, displayName: 'The Apple Boys', venue: { name: 'The Duke on 42nd Street' } };

test('exact title + agreeing venue matches (NYC and London)', () => {
  const shows = [row('neil-simons-rumors-off-broadway-2027', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space')];
  assert.equal(matchUntaggedListing(rumors, shows, 1)?.id, 'neil-simons-rumors-off-broadway-2027');
  const we = [row('were-gonna-kill-billy-off-west-end-2027', 'We’re Gonna Kill Billy', 'Royal Court Theatre Upstairs', 'off-west-end')];
  assert.equal(matchUntaggedListing(billy, we, 2)?.id, 'were-gonna-kill-billy-off-west-end-2027');
  const ap = [row('the-apple-boys-off-broadway-2027', 'The Apple Boys', 'Duke on 42nd Street')];
  assert.equal(matchUntaggedListing(apple, ap, 1)?.id, 'the-apple-boys-off-broadway-2027');
});

test('same title at a different venue is refused (venue guard)', () => {
  // TodayTix NYC lists "Little Shop of Horrors" at the Westside Theatre; our
  // Manchester or Chicago productions must never inherit it.
  const lsoh = { id: 24608, displayName: 'Little Shop of Horrors', venue: { name: 'Westside Theatre' } };
  const shows = [row('lsoh-ob-other', 'Little Shop of Horrors', 'Lucille Lortel Theatre')];
  assert.equal(matchUntaggedListing(lsoh, shows, 1), null);
});

test('subtitle or partial title is refused (no contains fallback)', () => {
  const shows = [row('rumors-x', 'Rumors', 'Robert W. Wilson MCC Theater Space')];
  assert.equal(matchUntaggedListing(rumors, shows, 1), null);
});

test('wrong market, closed rows and duplicate pairs are refused', () => {
  const tour = [row('rumors-tour', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space', 'tour')];
  assert.equal(matchUntaggedListing(rumors, tour, 1), null);
  const closed = [row('rumors-old', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space', 'off-broadway', 'closed')];
  assert.equal(matchUntaggedListing(rumors, closed, 1), null);
  const london = [row('rumors-ldn', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space', 'off-west-end')];
  assert.equal(matchUntaggedListing(rumors, london, 1), null);
  const dup = [
    row('rumors-a', "Neil Simon's Rumors", 'MCC Theater Space'),
    row('rumors-b', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space'),
  ];
  assert.equal(matchUntaggedListing(rumors, dup, 1), null);
});

test('missing venue on either side is refused; unknown location is refused', () => {
  const shows = [row('r', "Neil Simon's Rumors", '')];
  assert.equal(matchUntaggedListing(rumors, shows, 1), null);
  const noVenue = { ...rumors, venue: null };
  assert.equal(matchUntaggedListing(noVenue, [row('r', "Neil Simon's Rumors", 'MCC')], 1), null);
  assert.equal(matchUntaggedListing(rumors, [row('r', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space')], 6), null);
});

test('one shared word is not a venue match; nested names are (code review)', () => {
  assert.equal(venuesNest('Royal Court', 'Royal Court Theatre Upstairs'), true);
  assert.equal(venuesNest('The Duke on 42nd Street', 'Duke on 42nd Street'), true);
  assert.equal(venuesNest('Lyric Theatre', 'Lyric Hammersmith Theatre'), true); // {lyric} nests: refused below by title/run, not venue
  assert.equal(venuesNest('Royal Court', 'Royal Exchange'), false);
  assert.equal(venuesNest('Lyric Hammersmith', 'Lyric Shaftesbury'), false);
  // A name with no distinctive word never matches (no substring fallback).
  assert.equal(venuesNest('Playhouse', 'Soho Playhouse'), false);
  assert.equal(venuesNest('', 'Soho Playhouse'), false);
});

test('listing run that cannot overlap ours is refused', () => {
  const later = { ...rumors, startDate: '2027-09-01', endDate: '2027-10-01' };
  const s = { ...row('r', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space'), previewsStartDate: '2027-01-09', closingDate: '2027-04-21' };
  assert.equal(matchUntaggedListing(later, [s], 1), null);
  const inside = { ...rumors, startDate: '2027-01-09', endDate: '2027-04-21' };
  assert.equal(matchUntaggedListing(inside, [s], 1)?.id, 'r');
});

test('row already holding a different TodayTix id is refused; same id is fine', () => {
  const s = row('r', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space');
  assert.equal(matchUntaggedListing(rumors, [{ ...s, todaytixId: 99999 }], 1), null);
  assert.equal(matchUntaggedListing(rumors, [{ ...s, todaytixId: 48409 }], 1)?.id, 'r');
});

test('two listings competing for one row: neither is used', () => {
  const s = row('r', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space');
  const twin = { ...rumors, id: 50000 };
  assert.equal(matchUntaggedBatch([{ listing: rumors, location: 1 }, { listing: twin, location: 1 }], [s]).length, 0);
  const one = matchUntaggedBatch([{ listing: rumors, location: 1 }, { listing: apple, location: 1 }], [s]);
  assert.deepEqual(one.map(p => [p.listing.id, p.show.id]), [[48409, 'r']]);
});

test('malformed or sparse listings and rows are refused, never throw', () => {
  const s = row('r', "Neil Simon's Rumors", 'Robert W. Wilson MCC Theater Space');
  for (const bad of [{}, { id: 1 }, { id: 1, displayName: null, name: null, venue: { name: 'MCC' } },
    { ...rumors, venue: {} }, { ...rumors, venue: { name: null } }, { ...rumors, venue: 'Robert W. Wilson MCC Theater Space, New York' }]) {
    const got = matchUntaggedListing(bad, [s], 1);
    assert.ok(got === null || got.id === 'r');
  }
  assert.equal(matchUntaggedListing({ ...rumors, venue: {} }, [s], 1), null);
  assert.equal(matchUntaggedListing(rumors, [{ ...s, title: null }, { id: 'x' }, { ...s, id: 'v', venue: null }], 1), null);
  assert.equal(matchUntaggedListing(rumors, [s], undefined), null);
  assert.deepEqual(matchUntaggedBatch([], [s]), []);
});

test('accented titles match their unaccented spelling (diacritics folded)', () => {
  const amelie = { id: 7, displayName: 'Amélie', venue: { name: 'The Other Palace' } };
  const shows = [row('amelie-owe', 'Amelie', 'The Other Palace', 'off-west-end')];
  assert.equal(matchUntaggedListing(amelie, shows, 2)?.id, 'amelie-owe');
});

test('trademark signs are dropped, not folded to "tm"', () => {
  const seuss = { id: 8, displayName: 'Seussical™', venue: { name: 'Lucille Lortel Theatre' } };
  const shows = [row('seussical-ob', 'Seussical', 'Lucille Lortel Theatre')];
  assert.equal(matchUntaggedListing(seuss, shows, 1)?.id, 'seussical-ob');
});

// BRO-10240: Peter Pan at the Polka took New Wimbledon's panto listing on title alone.
const { isOtherTheaterListing } = createRequire(import.meta.url)('./todaytix-untagged-match.js');
test('a same-title listing at another theater with another start is refused', () => {
  const polka = { venue: 'Polka Theatre', previewsStartDate: '2026-11-14', openingDate: '2026-11-23' };
  assert.equal(isOtherTheaterListing({ venue: 'New Wimbledon Theatre', startDate: '2026-12-05' }, polka), true);
  assert.equal(isOtherTheaterListing({ venue: { name: 'Polka Theatre' }, startDate: '2026-12-05' }, polka), false);
});
test('a renamed house or studio name with our start date is still our listing', () => {
  assert.equal(isOtherTheaterListing({ venue: 'The Maria Theatre', startDate: '2027-04-02' }, { venue: 'Young Vic', previewsStartDate: '2027-04-02' }), false);
  assert.equal(isOtherTheaterListing({ venue: 'Tom Stoppard Theatre', startDate: '2026-09-26' }, { venue: "Duke of York's Theatre", previewsStartDate: '2026-09-26', openingDate: '2026-10-08' }), false);
});
test('missing venue or dates never refuse a listing', () => {
  assert.equal(isOtherTheaterListing({ venue: '', startDate: '2026-12-05' }, { venue: 'Young Vic', openingDate: '2026-01-01' }), false);
  assert.equal(isOtherTheaterListing({ venue: 'Lyric', startDate: null }, { venue: 'Young Vic', openingDate: '2026-01-01' }), false);
});
test('a filler word does not make two theaters the same', () => {
  const far = (theirs, ours) => isOtherTheaterListing({ venue: theirs, startDate: '2026-12-05' }, { venue: ours, openingDate: '2026-10-01' });
  assert.equal(far("King's Head Theatre", "Regent's Park Open Air Theatre"), true);
  assert.equal(far('New Wimbledon Theatre', 'New Diorama Theatre'), true);
  assert.equal(far('Theatre Royal Bath', 'Royal Court Theatre'), true);
  assert.equal(far('Lyric Hammersmith', 'Lyric Hammersmith Theatre'), false);
});
test('matchShow skips another theater by title but keeps a row that already holds the listing', () => {
  const { matchShow } = require('../enrich-todaytix-data.js');
  const polka = { id: 'peter-pan', title: 'Peter Pan', venue: 'Polka Theatre', category: 'off-west-end', status: 'open', previewsStartDate: '2026-11-14' };
  const wimbledon = { id: 48725, displayName: 'Peter Pan', venue: 'New Wimbledon Theatre', startDate: '2026-12-05' };
  assert.equal(matchShow(wimbledon, [polka], 'off-west-end'), null);
  assert.equal(matchShow({ ...wimbledon, venue: 'Polka Theatre' }, [polka], 'off-west-end')?.id, 'peter-pan');
  assert.equal(matchShow(wimbledon, [{ ...polka, todaytixId: 48725 }], 'off-west-end')?.id, 'peter-pan');
});
test('update-show-status drops a title match the other-theater check refuses', () => {
  const src = readFileSync(new URL('../update-show-status.js', import.meta.url), 'utf8');
  assert.match(src, /else if \(match && isOtherTheaterListing\(ttShow, match\)\) \{\s*console\.log\(.*\);\s*match = null;/);
});
