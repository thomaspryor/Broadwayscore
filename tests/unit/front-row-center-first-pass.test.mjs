// BRO-7402: Front Row Center was found by the audit sweep, not the first pass, on 3 off-Broadway openings.
// Requires the real helpers and the real poller config (no copied logic).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const h = require('../../scripts/lib/outlet-listing-helpers.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');

const lefty = { id: 'clifford-odets-waiting-for-lefty-off-broadway-2026', title: 'Clifford Odets’ Waiting for Lefty', openingDate: '2026-11-03', closingDate: null, status: 'open', category: 'off-broadway', creativeTeam: [{ name: 'Clifford Odets', role: 'Playwright' }] };
const tristan = { id: 'tristan-and-yseult-off-broadway-2026', title: 'Tristan & Yseult', openingDate: '2026-11-02', closingDate: null, status: 'open', category: 'off-broadway', creativeTeam: [] };
const parcel = { id: 'parcel-from-america-off-broadway-2026', title: 'Parcel from America', openingDate: '2026-11-05', closingDate: null, status: 'open', category: 'off-broadway', creativeTeam: [] };
const pool = [lefty, tristan, parcel];
const item = (headline, slug, publishDate) => ({ headline, url: `https://thefrontrowcenter.com/2026/11/${slug}/`, publishDate });
const ids = (xs) => xs.map((c) => (c.show || c).id);

test('Waiting for Lefty: bare headline minus the author possessive is a candidate (was: no match)', () => {
  const it = item('Waiting For Lefty', 'waiting-for-lefty', '2026-11-02');
  assert.deepEqual(ids(h.findPageConfirmCandidates(it, pool, {})), [lefty.id]);
});

test('author possessive adds a form only when the owner is on the show creativeTeam', () => {
  assert.ok(h.titleForms(lefty).includes('waiting for lefty'));
  const turner = { id: 'jt', title: "Joe Turner's Come and Gone", creativeTeam: [{ name: 'August Wilson', role: 'Playwright' }] };
  assert.deepEqual(h.titleForms(turner), ['joe turners come and gone']);
});

test('Tristan and Parcel headlines are filed from the feed item alone', () => {
  assert.deepEqual(ids(h.findMatchingShows('Tristan and Yseult', '/2026/11/tristan-and-yseult/', pool, '', { publishDate: '2026-11-06' })), [tristan.id]);
  assert.deepEqual(ids(h.findMatchingShows('Parcel From America The Irish Musical', '/2026/11/parcel-from-america-the-irish-musical/', pool, '', { publishDate: '2026-11-04' })), [parcel.id]);
});

test('front-row-center stays a plain feed: a non-review post that names a show is not a candidate', () => {
  assert.notEqual(poller.OUTLET_STRATEGY_CONFIG['front-row-center'].reviewsOnly, true);
  const news = item('Parcel From America Extends Through December', 'parcel-from-america-extends', '2026-11-04');
  assert.deepEqual(ids(h.findPageConfirmCandidates({ ...news, headline: 'Irish musical news roundup' }, pool, {})), []);
});

test('generic two-word possessive remainders add no form', () => {
  const bm = { id: 'bm', title: "Gore Vidal's The Best Man", creativeTeam: [{ name: 'Gore Vidal', role: 'Playwright' }] };
  assert.equal(h.titleForms(bm).includes('best man'), false);
});

// --- BRO-8749: three Broadway openings whose Front Row Center review the sweep found first ---
const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');
const ow = require('../../scripts/lib/outlet-opening-window.js');

const credit = (name) => [{ name, role: 'Director' }];
const iawl = { id: 'its-a-wonderful-life-a-live-radio-play-2026', title: 'It’s A Wonderful Life: A Live Radio Play', category: 'broadway', market: 'broadway', status: 'open', previewsStartDate: '2026-11-04', openingDate: '2026-11-23', closingDate: '2027-01-03', venue: 'Broadhurst Theatre', creativeTeam: credit('Broadway Director') };
const iawlLondon = { id: 'its-a-wonderful-life-off-west-end-2026', title: "It's a Wonderful Life", category: 'off-west-end', market: 'west-end', status: 'open', previewsStartDate: '2026-11-19', openingDate: '2026-11-24', closingDate: '2027-01-10', venue: 'Jermyn Street Theatre', creativeTeam: credit('London Director') };
const penelope = { id: 'penelope-an-epic-new-musical-off-broadway-2026', title: 'Penelope: An Epic New Musical', category: 'off-broadway', market: 'broadway', status: 'open', previewsStartDate: '2026-12-10', openingDate: '2026-12-11', closingDate: '2027-01-21', venue: 'Classic Stage Company', creativeTeam: [] };

process.on('exit', useShowsFixture([lefty, tristan, parcel, iawl, iawlLondon, penelope])); // title-form uniqueness reads the show registry

// The real filing decision with the real outlet config; the page check is pageConfirmsShow on `page`.
async function file(outletId, it, shows, now, page) {
  const asked = [];
  const r = await decideFiling(it, {
    outletId, outletCfg: poller.OUTLET_STRATEGY_CONFIG[outletId], win: true, now: Date.parse(now), log: () => {},
    activeShows: ow.selectWindowShows(shows, Date.parse(now)), lateShows: ow.selectLateWindowShows(shows, Date.parse(now)),
    liveShows: shows, allShows: shows, outletHomeMarkets: h.outletHomeMarketCounts([], shows),
    confirm: async (u, cands, o) => { asked.push(...ids(cands)); return cands.map((c) => c.show).filter((s) => h.pageConfirmsShow(page, s, { nowMs: Date.parse(now), otherShows: o.rivalShows, headline: o.headline })); },
  });
  return { filed: ids(r.matchedShows), asked };
}

const iawlItem = item('It&#8217;s a Wonderful Life &#8211; a Radio Play', 'its-a-wonderful-life-a-radio-play', '2026-11-23');

test('BRO-8749: a shortened subtitle files to the Broadway show, not the London show of the plain title', async () => {
  const r = await file('front-row-center', iawlItem, [iawl, iawlLondon], '2026-11-23T22:02:00Z', 'It’s a Wonderful Life – a Radio Play. Directed by Broadway Director at the Broadhurst Theatre.');
  assert.deepEqual(r.filed, [iawl.id]);
});

test('BRO-8749: the page check still decides, a page naming none of the show credits files nothing', async () => {
  const r = await file('front-row-center', iawlItem, [iawl, iawlLondon], '2026-11-23T22:02:00Z', 'It’s a Wonderful Life – a Radio Play at a school in Ohio.');
  assert.deepEqual(r, { filed: [], asked: [iawl.id] });
});

test('BRO-8749: titleLedCandidates only adds, a title match that does not lead like a review still files', async () => {
  const masticate = { ...penelope, id: 'masticate', title: 'Masticate', previewsStartDate: '2026-08-06', openingDate: '2026-08-08' };
  const r = await file('front-row-center', item('Masticate at The Players Theatre', 'masticate-at-the-players-theatre', '2026-08-10'), [masticate], '2026-08-10T12:00:00Z', '');
  assert.deepEqual(r.filed, ['masticate']);
});

test('BRO-8749: news that names the main title is not a page-check candidate', async () => {
  const r = await file('front-row-center', item('It’s a Wonderful Life: Cast Announced for Broadway', 'its-a-wonderful-life-cast-announced', '2026-11-23'), [iawl], '2026-11-23T22:02:00Z', 'It’s a Wonderful Life Broadway Director');
  assert.deepEqual(r, { filed: [], asked: [] });
});

test('BRO-8749 cousins: The Recs and Theater Pizzazz title-led Penelope reviews are filed', async () => {
  const page = 'Penelope at the Classic Stage Company';
  for (const [outlet, headline, url] of [
    ['the-recs', 'Penelope – Classic Stage Company ★★★★★', 'https://therecs.co.uk/penelope-classic-stage-company/'],
    ['theater-pizzazz', 'Penelope: A Uniquely Dazzling Musical About the Queen Who Waited', 'https://theaterpizzazz.com/penelope-a-uniquely-dazzling-musical-about-the-queen-who-waited/'],
  ]) {
    const r = await file(outlet, { headline, url, publishDate: '2026-12-13' }, [penelope], '2026-12-13T20:00:00Z', page);
    assert.deepEqual(r.filed, [penelope.id], outlet);
  }
});

test('BRO-8749: Now You See Me Live stays in every outlet window while its openingDate is still its first preview', () => {
  const nysm = { id: 'now-you-see-me-live-2026', category: 'broadway', status: 'open', previewsStartDate: '2026-11-11', openingDate: '2026-11-11' }; // stored until 11-19; press night was 11-16
  for (const at of ['2026-11-18T20:35:00Z', '2026-11-19T02:37:00Z']) assert.deepEqual(ids(ow.selectWindowShows([nysm], Date.parse(at))), [nysm.id], at);
  assert.deepEqual(ow.selectWindowShows([{ ...nysm, openingDate: '2026-11-16' }], Date.parse('2026-11-25T12:00:00Z')), [], 'a real press night keeps the normal window');
});

test('BRO-8749: a title-led interview or preview feature is not a page-check candidate, though its page names the director', async () => {
  for (const [headline, slug] of [['Penelope: A Conversation With Director Jane Director', 'penelope-a-conversation'], ['Penelope: Jane Director Talks About Ithaca', 'penelope-jane'], ['Penelope &#8211; Q&#038;A', 'penelope-qa']]) {
    const r = await file('front-row-center', item(headline, slug, '2026-12-11'), [{ ...penelope, creativeTeam: credit('Jane Director') }], '2026-12-11T20:00:00Z', 'Penelope Jane Director');
    assert.deepEqual(r, { filed: [], asked: [] }, headline);
  }
});
