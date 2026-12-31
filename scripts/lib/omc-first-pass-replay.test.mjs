// BRO-7574: every 1 Minute Critic review the first pass missed Off-Broadway, replayed through the poller's real filing
// decision (decideFiling) with the real headline, url and post time. The Heart, Slanted Floors, The Visitors and HOLE!
// run in the opening window at the first hourly tick after the post; Traitorz (day 33 of its run) runs in the daily poll.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const show = (id, title, venue, previewsStartDate, openingDate, extra = {}) => ({ id, title, venue, previewsStartDate, openingDate, status: 'open', category: 'off-broadway', market: 'broadway', ...extra });
const SHOWS = {
  heart: show('the-heart-off-broadway-2026', 'The Heart', 'Roundabout Theatre Company/Laura Pels Theatre', '2026-10-08', '2026-10-29'),
  slanted: show('slanted-floors-off-broadway-2026', 'Slanted Floors', 'Astor Place Theatre', '2026-10-20', '2026-11-02'),
  visitors: show('the-visitors-off-broadway-2026', 'The Visitors', 'Second Stage Theater/Irene Diamond Stage at The Pershing Square Signature Center', '2026-10-21', '2026-11-09'),
  hole: show('hole-off-broadway-2026', 'HOLE!', 'Playwrights Horizons', '2026-11-24', '2026-12-08', { cast: [{ name: 'Nadja Leonhard-Hooper', role: 'Performer' }] }),
  traitorz: show('traitorz-the-unauthorized-musical-parody-off-broadway-2026', 'Traitorz: The Unauthorized Musical Parody', "St. Luke's Theatre", '2026-11-04', '2026-11-13', { closingDate: '2027-01-31', cast: [{ name: 'Dylan Adler', role: 'Alan Cumming' }] }),
};
const all = Object.values(SHOWS);
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(all));
const poller = require('../outlet-listing-poller.js');
const ow = require('./outlet-opening-window');
const { decideFiling } = require('./outlet-item-filing');
const { findPageConfirmCandidates, publishedWhileRunning, publishedInRunWindow } = require('./outlet-listing-helpers');
const { itemMatchesShow } = require('./omc-discovery');

const OMC = 'one-minute-critic';
const cfg = poller.OUTLET_STRATEGY_CONFIG[OMC];

async function file({ headline, url, publishDate, page = '', at, win = true, shows = all }) {
  const now = Date.parse(at);
  const activeShows = win ? ow.selectWindowShows(shows, now) : shows;
  const read = [];
  const out = await decideFiling({ url, headline, publishDate, description: '' }, {
    outletId: OMC, outletCfg: cfg, win, now, activeShows, lateShows: win ? ow.selectLateWindowShows(shows, now) : [],
    feedPool: activeShows, liveShows: shows, allShows: shows, log: () => {},
    // The poller's real page check, on a canned page.
    confirm: (u, candidates, o) => { read.push(u); return poller.confirmOnPage(u, candidates, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => `<article><p>${page}</p></article>` }); },
  });
  return { ids: out.matchedShows.map((s) => s.id), read: read.length };
}

const TRAITORZ = {
  headline: 'Grab your cloak. ‘The Traitors’ gets an unauthorized musical parody',
  url: 'https://1minutecritic.com/traitorz-musical-off-broadway-review/', publishDate: '2026-12-16',
  page: 'Dylan Adler (center) and the cast of "Traitorz: The Unauthorized Musical Parody." At Off-Broadway’s St. Luke’s Theatre, audiences witness an evening of impersonations.',
};

test('Slanted Floors: filed at the first tick after the post', async () => {
  const r = await file({ headline: '‘Slanted Floors’ invites you to pull up a chair in a gay couple’s living room. Stare if you must.', url: 'https://1minutecritic.com/slanted-floors-apartment-play-review/', publishDate: '2026-11-03', at: '2026-11-03T21:47:00Z' });
  assert.deepEqual(r.ids, [SHOWS.slanted.id]);
});

test('The Visitors: posted on day 5, filed through the late-publisher window', async () => {
  const r = await file({ headline: 'A life-or-death request puts family loyalty on trial in ‘The Visitors’', url: 'https://1minutecritic.com/the-visitors-second-stage-off-broadway-review/', publishDate: '2026-11-14', at: '2026-11-15T00:47:00Z', page: '“The Visitors” at Second Stage Theater, the Irene Diamond Stage at The Pershing Square Signature Center.' });
  assert.deepEqual(r.ids, [SHOWS.visitors.id]);
});

test('HOLE!: filed at the 18:47 hourly tick', async () => {
  const r = await file({ headline: 'Keep it clenched: ‘Hole!’ has descended at Playwrights Horizons', url: 'https://1minutecritic.com/hole-musical-review-playwrights-horizons/', publishDate: '2026-12-11', at: '2026-12-11T18:47:00Z', page: '‘Hole!’ at Playwrights Horizons, by Jake Brasch and Nadja Leonhard-Hooper.' });
  assert.deepEqual(r.ids, [SHOWS.hole.id]);
});

test('The Heart: headline never names it, its post tag does (omc-discovery)', () => {
  const item = { title: 'The hardest-working performer in this new musical never takes a bow', categories: ['reviews', 'theater', 'heidi blickenstaff', 'new musical', 'the heart', 'off-broadway', 'musical'] };
  assert.equal(itemMatchesShow(item, SHOWS.heart.title), true);
  assert.equal(itemMatchesShow(item, SHOWS.visitors.title), false);
});

test('Traitorz: a review on day 33 of a running show is page-checked and filed', async () => {
  const r = await file({ ...TRAITORZ, at: '2026-12-17T10:00:00Z', win: false });
  assert.deepEqual(r.ids, [SHOWS.traitorz.id]);
});

test('a late item is still filed only when the page proves the show', async () => {
  for (const page of ['Traitorz, a drag brunch in Leeds.', 'Dylan Adler leads the Traitorz tour at the Chicago Theatre.']) {
    const r = await file({ ...TRAITORZ, page, at: '2026-12-17T10:00:00Z', win: false });
    assert.deepEqual(r, { ids: [], read: 1 }, page);
  }
});

test('publishedWhileRunning ends with the run, and never opens an endless one', () => {
  const t = SHOWS.traitorz;
  assert.equal(publishedInRunWindow(t, '2026-12-16'), false);
  assert.equal(publishedWhileRunning(t, '2026-12-16'), true);
  assert.equal(publishedWhileRunning(t, '2027-01-31T20:00:00Z'), true, 'closing day counts');
  assert.equal(publishedWhileRunning(t, '2027-02-01'), false);
  assert.equal(publishedWhileRunning(t, '2026-09-01'), false, 'before the run');
  assert.equal(publishedWhileRunning({ ...t, closingDate: null }, '2026-12-16'), false, 'no closing date: press weeks only');
  assert.equal(publishedWhileRunning({ ...t, openingDate: null }, '2026-12-16'), false, 'no opening date: press weeks only');
  assert.equal(publishedWhileRunning({ ...t, status: 'closed' }, '2026-12-16'), true, 'closed since: still a review of that run');
});

test('a sibling still running makes a late item ambiguous', () => {
  const sibling = { ...SHOWS.traitorz, id: 'traitorz-2', title: 'Traitorz: Second Cast' };
  const item = { ...TRAITORZ, description: '' };
  assert.deepEqual(findPageConfirmCandidates(item, [SHOWS.traitorz]).map((c) => c.show.id), [SHOWS.traitorz.id]);
  assert.deepEqual(findPageConfirmCandidates(item, [SHOWS.traitorz, sibling]), []);
  const open = { ...sibling, openingDate: '2026-09-01', previewsStartDate: '2026-09-01', closingDate: null };
  assert.deepEqual(findPageConfirmCandidates(item, [SHOWS.traitorz, open]), [], 'no closing date: still running');
  assert.equal(findPageConfirmCandidates(item, [SHOWS.traitorz, { ...open, status: 'closed' }]).length, 1);
});
