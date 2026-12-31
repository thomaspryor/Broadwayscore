// BRO-9420: every NYSR review the first pass missed or misfiled, replayed through the real filing decision (window pool +
// decideFiling) with the show rows as shows.json held them at the first window run after the review was posted.
// Page texts are the credit facts only, never the review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const nyc = (o) => ({ category: 'off-broadway', market: 'broadway', status: 'open', ...o });
const TRISTAN = nyc({ id: 'tristan-and-yseult-off-broadway-2026', title: 'Tristan & Yseult', venue: "St. Ann's Warehouse", previewsStartDate: '2026-11-01', openingDate: '2026-11-01', closingDate: '2026-11-22', creativeTeam: [{ name: 'Emma Rice', role: 'Director' }] });
const TRISTAN_BATH = { id: 'tristan-and-yseult-royal-bath-regional-2026', title: 'Tristan & Yseult', venue: 'Theatre Royal Bath, Bath', category: 'regional', market: 'regional', status: 'closed', openingDate: '2026-09-18', closingDate: '2026-09-19' };
const RADIO = nyc({ id: 'its-a-wonderful-life-a-live-radio-play-2026', title: 'It’s A Wonderful Life: A Live Radio Play', venue: 'Broadhurst Theatre', category: 'broadway', previewsStartDate: '2026-11-04', openingDate: '2026-11-23', closingDate: '2027-01-03', creativeTeam: [{ name: 'Jerry Zaks', role: 'Director' }] });
const JERMYN = { id: 'its-a-wonderful-life-off-west-end-2026', title: 'It’s a Wonderful Life', venue: 'Jermyn Street Theatre', category: 'off-west-end', market: 'west-end', status: 'open', previewsStartDate: '2026-11-19', openingDate: '2026-11-24', closingDate: '2027-01-10' };
const PAC = nyc({ id: 'a-christmas-carol-off-broadway-2026', title: 'A Christmas Carol', venue: 'Perelman Performing Arts Center (PAC NYC)', previewsStartDate: '2026-11-20', openingDate: '2026-11-20', closingDate: '2027-01-03' });
const PLAYERS = nyc({ id: 'a-christmas-carol-the-musical-off-broadway-2026', title: 'A Christmas Carol the Musical', venue: 'The Players Theatre', previewsStartDate: '2026-11-29', openingDate: null, closingDate: '2026-12-30' });
const OLD_VIC = { id: 'a-christmas-carol-west-end-2026', title: 'A Christmas Carol', venue: 'The Old Vic', category: 'west-end', market: 'west-end', status: 'open', previewsStartDate: '2026-11-11', openingDate: '2026-11-25', closingDate: '2027-01-09' };
const SPRING = nyc({ id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', venue: 'Studio Seaview', status: 'previews', previewsStartDate: '2026-11-27', openingDate: '2026-12-17', closingDate: '2027-04-04', creativeTeam: [{ name: 'Duncan Sheik', role: 'Composer' }] });
const PUBLIC = nyc({ id: 'triumph-off-broadway-2026', title: 'Triumph', venue: 'The Public Theater', status: 'closed', previewsStartDate: '2026-10-08', openingDate: '2026-10-08', closingDate: '2026-11-03', creativeTeam: [{ name: 'Caryl Churchill', role: 'Playwright' }] });
const ALMEIDA = { id: 'triumph-off-west-end-2026', title: 'Triumph', venue: 'Almeida Theatre', category: 'off-west-end', market: 'west-end', status: 'open', previewsStartDate: '2026-10-16', openingDate: '2026-10-18', closingDate: '2026-10-23' };
const ALL = [TRISTAN, TRISTAN_BATH, RADIO, JERMYN, PAC, PLAYERS, OLD_VIC, SPRING, PUBLIC, ALMEIDA];

process.on('exit', require('./shows-json-fixture.js').useShowsFixture(ALL));
require('./show-names').setPressNameShows(ALL);
const { decideFiling } = require('./outlet-item-filing.js');
const { confirmOnPage, sameTitlePageReader, WP_API_CONFIG } = require('../outlet-listing-poller.js');
const ow = require('./outlet-opening-window.js');
const { settleByHouse } = require('./contested-title.js');

const pad = '<p>x</p>'.repeat(300);
const CASES = [
  { name: 'Tristan & Yseult: opening date was the first preview, reviewed on day 7', want: TRISTAN.id, run: '2026-11-09T00:58:00Z', publishDate: '2026-11-08',
    url: 'https://nystagereview.com/2026/11/08/tristan-yseult-a-hot-look-at-love-running-cold/', headline: 'Tristan & Yseult: A Hot Look at Love Running Cold',
    page: 'Tristan & Yseult, directed by Emma Rice, opened November 4, 2026, at St. Ann’s Warehouse and runs through November 22.' },
  { name: 'It’s A Wonderful Life: a same-titled London show', want: RADIO.id, run: '2026-11-23T17:36:00Z', publishDate: '2026-11-23',
    url: 'https://nystagereview.com/2026/11/23/its-a-wonderful-life-its-a-generally-wonderful-show/', headline: 'It’s a Wonderful Life: It’s A Generally Wonderful Show',
    page: 'It’s a Wonderful Life, directed by Jerry Zaks, opened November 23, 2026, at the Broadhurst Theatre.' },
  { name: 'A Christmas Carol: a same-titled show downtown, and the Old Vic named as the origin', want: PAC.id, run: '2026-12-04T03:48:00Z', publishDate: '2026-12-03',
    url: 'https://nystagereview.com/2026/12/03/a-christmas-carol-not-entirely-faithful-but-festive-entertainment-for-family-audiences/', headline: 'A Christmas Carol: Not Entirely Faithful But Festive Entertainment for Family Audiences',
    page: 'The Old Vic rendition of A Christmas Carol returns to the Perelman Performing Arts Center. A Christmas Carol opened December 3, 2026, at PAC NYC and runs through January 3, 2027.' },
  { name: 'Spring Awakening: stored opening date three days after the real one', want: SPRING.id, run: '2026-12-14T16:12:00Z', publishDate: '2026-12-14',
    url: 'https://nystagereview.com/2026/12/14/spring-awakening-sounds-like-teen-spirit/', headline: 'Spring Awakening: Sounds Like Teen Spirit',
    page: 'Spring Awakening, music by Duncan Sheik, opened December 13, 2026, at Studio Seaview.' },
  { name: 'Triumph: the New York show was past the window, the London one in it', want: PUBLIC.id, run: '2026-10-19T17:17:00Z', publishDate: '2026-10-19',
    url: 'https://nystagereview.com/2026/10/19/triumph-history-repeating-itself/', headline: 'Triumph: History Repeating Itself',
    page: 'The new Caryl Churchill play has a simultaneous production at London’s Almeida Theatre. Triumph opened October 8, 2026, at the Public Theater and runs through November 3.' },
];

async function decide(c, { win = true, page = c.page, ctx = {} } = {}) {
  const now = Date.parse(c.run);
  const live = ALL.filter((s) => s.status === 'open' || s.status === 'previews');
  const active = win ? ow.selectWindowShows(ALL, now) : live;
  const html = page && `<html><body><h1>${c.headline}</h1><p>${page}</p>${pad}</body></html>`;
  let reads = 0;
  const fetcher = async () => { reads++; if (!html) throw new Error('HTTP 403'); return html; };
  const { matchedShows } = await decideFiling({ url: c.url, headline: c.headline, publishDate: c.publishDate, description: '' }, {
    outletId: 'nysr', outletCfg: WP_API_CONFIG.nysr, win, now, log: () => {}, activeShows: active, lateShows: win ? ow.selectLateWindowShows(ALL, now) : [],
    feedPool: win ? active : ow.dailyFeedPool(live, ALL, new Date(now - 7 * 864e5)), liveShows: live, allShows: ALL,
    readPage: sameTitlePageReader({ fetched: 0, overBudget: 0, failed: 0 }, { fetcher }),
    confirm: (u, cand, { lateOnly, ...o }) => confirmOnPage(u, cand, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher }),
    ...ctx,
  });
  return { ids: matchedShows.map((s) => s.id), reads };
}

for (const c of CASES) {
  test(`window run files it on the right show only: ${c.name}`, async () => assert.deepEqual((await decide(c)).ids, [c.want]));
  test(`daily run files it on the right show only: ${c.name}`, async () => assert.deepEqual((await decide(c, { win: false })).ids, [c.want]));
}

const CAROL = CASES[2];
test('unreadable page, or one naming no house: the title matches stand as before', async () => {
  const both = [PAC.id, PLAYERS.id];
  assert.deepEqual((await decide(CAROL, { page: null })).ids.sort(), both);
  assert.deepEqual((await decide(CAROL, { page: 'A Christmas Carol is festive.' })).ids.sort(), both);
});

test('a refused show stays refused, without another page read, once the right show holds the review', async () => {
  const held = [];
  await decide(CAROL, { ctx: { holdShow: (id) => held.push(id) } });
  assert.deepEqual(held, [PLAYERS.id]);
  const isFiled = (id) => id === PAC.id;
  const again = await decide(CAROL, { ctx: { isFiled, skipCandidate: (id) => isFiled(id) || held.includes(id) } });
  assert.deepEqual(again, { ids: [PAC.id], reads: 0 });
  assert.deepEqual((await decide(CAROL, { page: null, ctx: { skipCandidate: (id) => held.includes(id) } })).ids, [PAC.id]);
});

test('a show with no same-titled rival running costs no page read', async () => {
  assert.equal((await decide(CASES[3])).reads, 0);
});

test('a page giving both houses keeps both; one giving its own house loosely is not dropped', () => {
  assert.deepEqual(settleByHouse('A Christmas Carol at the Players Theatre, and another at the Perelman Performing Arts Center.', [PAC, PLAYERS], []).drop, []);
  assert.deepEqual(settleByHouse('A Christmas Carol at PAC NYC, first seen at the Old Vic', [PAC], [OLD_VIC]).drop, []);
});

test('a sentence about an earlier run does not move the review off the show the page names', async () => {
  const { settleByHouse } = (await import('./contested-title.js')).default;
  const pac = { id: 'carol-pac', title: 'A Christmas Carol', venue: 'Perelman Performing Arts Center (PAC NYC)' };
  const vic = { id: 'carol-vic', title: 'A Christmas Carol', venue: 'Old Vic' };
  for (const history of ['This staging, which first opened at the Old Vic in 2017, returns.', 'The production that opened at the Old Vic returns.', 'It opened at the Old Vic last year.']) {
    const out = settleByHouse(`A Christmas Carol at the Perelman Performing Arts Center. ${history}`, [pac], [vic], { publishDate: '2026-12-04' });
    assert.deepEqual([out.drop, out.add], [[], []], history);
  }
});

test('a period in the house name or month does not hide where the page says the show plays; "at the theatre" names no house', async () => {
  const { pageStatesHouse, settleByHouse } = (await import('./contested-title.js')).default;
  const ann = { id: 'a', title: 'Triumph', venue: "St. Ann's Warehouse" };
  assert.equal(pageStatesHouse("Triumph opened Nov. 4, 2026, at St. Ann's Warehouse and runs on.", ann, '2026-11-06'), true);
  const bath = { id: 'b', title: 'Triumph', venue: 'Theatre Royal Bath' };
  const out = settleByHouse('Seen at the theatre. Triumph is at the Almeida Theatre.', [bath], [{ id: 'c', title: 'Triumph', venue: 'Almeida Theatre' }], { publishDate: '2026-11-06' });
  assert.deepEqual(out.drop.map((s) => s.id), ['b']);
});
