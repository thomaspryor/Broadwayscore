// BRO-10446: a title match on a staging we do not list, and houses our data writes as "House, City, ST".
// Cases are the Jan 1 2027 long re-read (run 53079947040): 60 files, about 18 of them another production's or a booking page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const nutcracker = { id: 'nutcracker-west-end-2026', title: 'Nutcracker', venue: 'London Coliseum', category: 'west-end', status: 'open', openingDate: '2026-12-17', closingDate: '2027-01-10', cast: [], creativeTeam: [] };
process.on('exit', require('./shows-json-fixture').useShowsFixture([nutcracker]));
const { pageIsAnotherProduction, matchesElsewhere } = require('./title-match-elsewhere');
const { pageConfirmsShow, pageNamesHouse } = require('./outlet-listing-helpers');
const { isBookingPageUrl } = require('./non-review-url-patterns');
const { decideFiling } = require('./outlet-item-filing');
const { titlePageCap, sameTitlePageReader } = require('../outlet-listing-poller');

const elsewhere = (show) => ['Lowry Theatre', 'Mayflower Theatre'].map((venue, i) => ({ ...show, id: `${show.id}-${i}`, venue, status: 'closed' }));
const asked = (text, show) => pageIsAnotherProduction(text, show, { allShows: [show, ...elsewhere(show)] });
const puppets = "The Nutcracker at Bob Baker Marionette Theater. Bob Baker's The Nutcracker fills the Highland Park hall with puppets and song.";

test('a title match whose page gives another house and nothing of ours is not filed', () => {
  assert.equal(asked(puppets, nutcracker), true);
  assert.equal(pageIsAnotherProduction(puppets, nutcracker, { allShows: [nutcracker] }), false, 'a title with one staging is never asked');
  const beanstalk = { ...nutcracker, id: 'jack-and-the-beanstalk-off-west-end-2026', title: 'Jack and the Beanstalk', venue: 'Hackney Empire' };
  assert.equal(asked('Review: JACK AND THE BEANSTALK, Richmond Theatre. Jack and the Beanstalk plays at Richmond Theatre until 3 Jan.', beanstalk), true);
});

test('the match stays when the page names our house, our people, no house at all, or the show is a tour', () => {
  assert.equal(asked('Nutcracker at the London Coliseum is better than the one at the Lowry Theatre.', nutcracker), false);
  assert.equal(asked('Nutcracker. Aaron Watkin has made a bright show; it began at the Lowry Theatre.', { ...nutcracker, creativeTeam: [{ name: 'Aaron S. Watkin', role: 'Choreographer' }, { name: 'Aaron Watkin', role: 'Director' }] }), false);
  assert.equal(asked('Nutcracker. A bright, quick evening with a fine score.', nutcracker), false);
  const jungle = { ...nutcracker, title: 'The Jungle Book', venue: 'National Theatre (Olivier)' };
  assert.equal(asked('Review: The Jungle Book [Olivier Theatre at the National || November 13th 2026]', jungle), false);
  const tour = { ...nutcracker, id: 'mean-girls-uk-tour-regional-2026', title: 'Mean Girls', venue: 'Opera House, Manchester (UK and Ireland Tour)', category: 'regional' };
  assert.equal(asked('Mean Girls at the Edinburgh Playhouse is a riot.', tour), false);
});

test('a "House, City, ST" venue is confirmed by a page that gives the house and the city', () => {
  const cinderella = { ...nutcracker, id: 'the-other-cinderella-regional-2026', title: 'The Other Cinderella', venue: 'Black Ensemble Theater, Chicago, IL', category: 'regional' };
  const page = "The Other Cinderella returns in style. Jackie Taylor's The Other Cinderella at Black Ensemble Theater, a Chicago institution.";
  assert.equal(pageNamesHouse(page, cinderella), true);
  assert.equal(pageConfirmsShow(page, cinderella), true);
  const aurora = { ...cinderella, title: 'Cats', venue: 'Paramount Theatre, Aurora, IL' };
  assert.equal(pageConfirmsShow('Cats at the Paramount Theatre in Seattle.', aurora), false, 'another city\'s Paramount');
  const nextSeason = { ...cinderella, id: 'beta-day', title: 'Beta Day' };
  const both = `${page} Next season brings Beta Day.`;
  assert.equal(pageConfirmsShow(both, nextSeason, { otherShows: [cinderella] }), false, 'a page naming two shows of the house proves neither');
  const generic = { ...cinderella, title: 'Cats', venue: 'Chicago Theatre, Chicago, IL' };
  assert.equal(pageConfirmsShow('Cats, and other Chicago theatre news from Chicago.', generic), false, 'generic prose is not a house');
});

test('a booking page is not filed; a review under /tickets/ is', () => {
  assert.equal(isBookingPageUrl('https://www.telegraph.co.uk/theatre/tickets/london/cherry-orchard-play'), true);
  assert.equal(isBookingPageUrl('https://www.radiotimes.com/going-out/tickets/hercules-musical-review/'), false);
  assert.equal(isBookingPageUrl('https://www.theatermania.com/news/ticket-to-heaven-off-broadway_1/'), false);
  assert.equal(isBookingPageUrl('https://www.wbur.org/news/2026/11/06/the-wash'), false);
});

test('decideFiling reads a search result\'s page before filing it on the title alone', async () => {
  const held = [];
  const ctx = { outletId: 'stage-raw', viaSerp: true, feedPool: [nutcracker], liveShows: [nutcracker], allShows: [nutcracker, ...elsewhere(nutcracker)], log: () => {}, confirm: async () => [], holdElsewhere: (id) => held.push(id) };
  const item = { url: 'https://stageraw.com/bob-baker-marionette-theater-the-nutcracker', headline: 'The Nutcracker', publishDate: null, viaSerp: true };
  assert.deepEqual((await decideFiling(item, { ...ctx, readPage: async () => puppets })).matchedShows, []);
  assert.deepEqual(held, [nutcracker.id]);
  assert.deepEqual((await decideFiling(item, { ...ctx, readPage: async () => null })).matchedShows.map((s) => s.id), [nutcracker.id], 'an unreadable page keeps the match');
  assert.deepEqual((await decideFiling(item, { ...ctx, skipCandidate: () => true, readPage: async () => null })).matchedShows.map((s) => s.id), [nutcracker.id], 'so does a page that could not be read earlier');
  assert.deepEqual((await decideFiling({ ...item, url: 'https://www.telegraph.co.uk/theatre/tickets/london/nutcracker' }, { ...ctx, readPage: async () => null })).matchedShows, []);
});

test('a refused match stays refused without another read; a filed one is left alone', async () => {
  let reads = 0;
  const readPage = async () => { reads++; return puppets; };
  assert.equal((await matchesElsewhere({ url: 'https://x.com/a' }, [nutcracker], { readPage, allShows: [nutcracker, ...elsewhere(nutcracker)], isElsewhere: () => true })).length, 1);
  assert.equal((await matchesElsewhere({ url: 'https://x.com/a' }, [nutcracker], { readPage, allShows: [nutcracker, ...elsewhere(nutcracker)], isElsewhere: () => true, isFiled: () => true })).length, 0);
  assert.equal((await matchesElsewhere({ url: 'https://x.com/a', urlSlug: '/nutcracker-coliseum-review/' }, [nutcracker], { readPage, allShows: [nutcracker, ...elsewhere(nutcracker)] })).length, 0, 'the address names our house');
  assert.equal(reads, 0);
});

test('the page cap grows with the lookback and one item never pays for a page twice', async () => {
  assert.equal(titlePageCap(7), 60);
  assert.equal(titlePageCap(45), 420);
  const stats = { fetched: 0, overBudget: 0, failed: 0 };
  const read = sameTitlePageReader(stats, { fetcher: async () => '<p>x</p>'.repeat(500) });
  await read('https://x.com/a'); await read('https://x.com/a');
  assert.equal(stats.fetched, 1);
});
