// BRO-8126: the opening-window runs never read BroadwayWorld's London reviews, so the hourly gap sweep found nine of
// them first (Oct-Dec 2026). Headlines, dates, show rows and sweep times below are the real ones, replayed through the
// real feed settings, link resolver and filing decision. Only the Google link decode is faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: showsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', showsFixture([])); // BRO-8107: never the live show list; each test passes its own shows
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');
const { headlineIsTitleAtVenue } = require('../../scripts/lib/outlet-listing-helpers.js');
const { firstPassCoverageLine } = require('../../scripts/recurrence-detector.js');

const CFG = poller.OUTLET_STRATEGY_CONFIG.broadwayworld;
const TAIL = ' - BroadwayWorld';
const URL = 'https://www.broadwayworld.com/westend/article/Review-X-20261110';
const row = (id, title, venue, previewsStartDate, openingDate, closingDate, extra = {}) => ({ id, title, venue, previewsStartDate, openingDate, closingDate, status: 'open', category: id.includes('off-west-end') ? 'off-west-end' : 'west-end', ...extra });

// [show row as it stood, headline, item date, first run that could read it]
const CASES = [
  [row('ceilidh-the-musical-off-west-end-2026', 'Ceilidh The Musical', 'Shoreditch Town Hall', '2026-10-22', '2026-10-22', '2026-11-13'), 'Review: CEILIDH, Shoreditch Town Hall', '2026-10-30', '2026-10-31T16:00:00Z'],
  [row('the-lives-of-others-west-end-2026', 'The Lives of Others', 'Adelphi Theatre', '2026-10-14', '2026-10-29', '2027-01-09', { cast: [{ name: 'Keira Knightley' }, { name: 'Stephen Dillane' }, { name: 'Luke Thompson' }] }), 'Review: THE LIVES OF OTHERS, Starring Keira Knightley, Stephen Dillane & Luke Thompson', '2026-11-01', '2026-11-02T11:30:00Z'],
  [row('speculations-off-west-end-2026', 'Speculations', 'Marylebone Theatre', null, '2026-11-05', '2027-01-17'), 'Review: SPECULATIONS, Marylebone Theatre', '2026-11-04', '2026-11-06T16:30:00Z'],
  [row('goblin-off-west-end-2026', 'Goblin', 'Park Theatre', '2026-11-17', null, '2026-12-05', { status: 'previews' }), 'Review: GOBLIN, Park Theatre', '2026-11-19', '2026-11-20T03:30:00Z'],
  [row('nine-night-off-west-end-2026', 'Nine Night', 'Kiln Theatre', '2026-11-12', '2026-11-12', '2027-01-09'), 'Review: NINE NIGHT, Kiln Theatre', '2026-11-22', '2026-11-23T14:00:00Z'],
  [row('one-day-the-musical-west-end-2026', 'One Day – The Musical', 'Garrick Theatre', '2026-11-17', null, '2027-03-14'), 'Review: ONE DAY, Garrick Theatre', '2026-12-10', '2026-12-11T10:30:00Z'],
  [row('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", "Sadler's Wells", '2026-12-01', '2026-12-01', '2027-01-17'), "Review: MATTHEW BOURNE'S CINDERELLA, Sadler's Wells Theatre", '2026-12-10', '2026-12-11T10:30:00Z'],
  [row('cirque-alice-west-end-2026', 'Cirque Alice', 'Royal Festival Hall', '2026-12-12', '2026-12-15', '2027-01-03', { category: 'off-west-end' }), 'Review: CIRQUE ALICE, Royal Festival Hall', '2026-12-15', '2026-12-18T00:00:00Z'],
  [row('the-choir-of-man-marble-arch-off-west-end-2026', 'The Choir of Man', 'The Arts at Marble Arch', '2026-12-10', '2026-12-10', '2027-02-14'), 'Review: THE CHOIR OF MAN, The Arts At Marble Arch', '2026-12-18', '2026-12-19T16:00:00Z'],
  // Dec 29, after the fix: a five-letter house name plus "London" was cut to "excel" and refused.
  [row('scrooge-cirque-extravaganza-off-west-end-2026', 'Scrooge: Cirque Extravaganza', 'Excel London', '2026-12-23', '2026-12-23', '2027-01-10'), 'Review: SCROOGE! CIRQUE EXTRAVAGANZA, ExCel London at info@example.com, UK / West End', '2026-12-29', '2026-12-29T18:17:00Z'],
];

async function run(show, headline, publishDate, at, { shows = [show], cfg = CFG, confirm = async () => [] } = {}) {
  const now = Date.parse(at); const realNow = Date.now; Date.now = () => now;
  try {
    const activeShows = ow.selectWindowShows(shows, now); const lateShows = ow.selectLateWindowShows(shows, now);
    const items = poller.applyRssFilters([{ url: 'https://news.google.com/rss/articles/CBMiabc', headline: headline + TAIL, publishDate }], cfg);
    const arts = await poller.resolveGoogleNewsArticles(items, CFG, ow.poolForMarkets([...activeShows, ...lateShows], cfg.markets), { decodeImpl: async () => URL });
    const filed = [];
    for (const a of arts) filed.push(...(await decideFiling(a, { outletId: 'broadwayworld', outletCfg: cfg, win: true, activeShows, lateShows, feedPool: activeShows, liveShows: shows, allShows: shows, now, log() {}, confirm })).matchedShows.map((s) => s.id));
    return filed;
  } finally { Date.now = realNow; }
}

for (const [show, headline, date, at] of CASES) {
  test(`files ${show.id} from its headline`, async () => assert.deepEqual(await run(show, headline, date, at), [show.id]));
}

test('a short house name counts only when the headline gives it whole', () => {
  const show = { id: 'x-off-west-end-2026', title: 'Scrooge: Cirque Extravaganza', category: 'off-west-end' };
  const proves = (venue, house) => headlineIsTitleAtVenue(`Review: SCROOGE! CIRQUE EXTRAVAGANZA, ${house}`, { ...show, venue }, { labelled: true });
  assert.equal(proves('Excel London', 'ExCel London'), true);
  assert.equal(proves('Excel London', 'ExCel'), false);
  assert.equal(proves('Excel London', 'Olympia London'), false);
  assert.equal(proves('Theatre London', 'Theatre London'), false);
});

test('a window run with a London show reads BroadwayWorld; a Broadway-only window and the daily run do not', () => {
  const london = CASES[8][0]; const bway = { id: 'x-2026', category: 'broadway', openingDate: '2026-12-17', status: 'open' };
  const past = [['a', 'off-west-end'], ['b', 'off-west-end'], ['c', 'broadway'], ['d', 'broadway']].map(([id, category]) => ({ id, category, openingDate: '2026-11-20', status: 'open' }));
  const pick = (windowShows, skipOutlets) => ow.selectWindowOutlets({ windowShows, allShows: [...windowShows, ...past], allReviews: past.map((s) => ({ outletId: 'broadwayworld', showId: s.id })), outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets, now: Date.parse('2026-12-19T16:00:00Z') }).outlets.includes('broadwayworld');
  assert.equal(pick([london], poller.WINDOW_SKIP_OUTLETS), true);
  assert.equal(pick([bway], poller.WINDOW_SKIP_OUTLETS), false);
  assert.equal(poller.SKIP_OUTLETS.has('broadwayworld'), true);
  assert.doesNotMatch(firstPassCoverageLine('broadwayworld', poller), /on purpose/);
});

test('an unproven headline is never sent to the paid page check', async () => {
  const [mb, , , at] = CASES[6]; let asked = 0;
  assert.deepEqual(await run(mb, "Review: MATTHEW BOURNE'S CINDERELLA, Theatre Royal Plymouth", '2026-12-10', at, { confirm: async () => { asked++; return []; } }), []);
  assert.equal(asked, 0);
});

test('refuses: another house, another date, another market, a roundup, a two-show tie, an outlet without the setting', async () => {
  const [mb, , , at] = CASES[6];
  assert.deepEqual(await run(mb, 'Review: CINDERELLA, Lyric Hammersmith', '2026-12-10', at), [], 'other Cinderella');
  assert.deepEqual(await run(mb, "Review: MATTHEW BOURNE'S CINDERELLA, Theatre Royal Plymouth", '2026-12-10', at), [], 'tour date');
  const [nine, h, date, nineAt] = CASES[4];
  assert.deepEqual(await run(nine, h, '2026-10-20', nineAt), [], 'dated before the run');
  assert.deepEqual(await run({ ...nine, category: 'broadway' }, h, date, nineAt), [], 'Broadway show');
  assert.deepEqual(await run(nine, 'Review Roundup: NINE NIGHT, Kiln Theatre', date, nineAt), [], 'roundup');
  assert.deepEqual(await run(nine, h, date, nineAt, { shows: [nine, { ...nine, id: 'nine-night-2-off-west-end-2026' }] }), [], 'two shows fit');
  const { headlineProof, ...plain } = CFG; assert.equal(headlineProof, 'file');
  assert.deepEqual(await run(nine, h, date, nineAt, { cfg: plain }), [], 'setting off: the page decides');
});

test('the house must be the whole house', () => {
  const at = (venue, headline, extra = {}) => headlineIsTitleAtVenue(headline, { title: 'Hamlet', venue, category: 'west-end', ...extra }, { labelled: true });
  assert.equal(at('Old Vic Theatre', 'Review: HAMLET, Bristol Old Vic'), false);
  assert.equal(at('Lyceum Theatre', 'Review: HAMLET, Lyceum Theatre Sheffield'), false);
  assert.equal(at('Theatre Royal Drury Lane', 'Review: HAMLET, Theatre Royal Brighton'), false);
  assert.equal(at('Theatre Royal Haymarket', 'Review: HAMLET at Theatre Royal Haymarket'), true);
  assert.equal(at('Garrick Theatre', 'HAMLET, Garrick Theatre'), false, 'no Review label');
  assert.equal(at('Garrick Theatre', 'Review: HAMLET, Starring Rory Kinnear on tour', { cast: [{ name: 'Rory Kinnear' }] }), false);
  assert.equal(at('Garrick Theatre', 'Review: HAMLET, Starring Rory Kinnear', { cast: [{ name: 'Rory Kinnear' }] }), false, 'one star may also tour');
  assert.equal(at('Garrick Theatre', 'Review: HAMLET, Starring Rory Kinnear & Anna Chancellor', { cast: [{ name: 'Rory Kinnear' }, { name: 'Anna Chancellor' }] }), true);
  assert.equal(at('Garrick Theatre', 'Review: HAMLET, Starring &'), false);
  assert.equal(at('Barbican', 'Review: HAMLET, Barbican'), true);
  assert.equal(at('Barbican Centre', 'Review: HAMLET, Barbican Theatre'), true);
  // A building names its stages (all five were real BroadwayWorld headlines, Oct-Dec 2026); another building does not.
  assert.equal(at('Dorfman Theatre', 'Review: HAMLET, National Theatre'), true);
  assert.equal(at('Sam Wanamaker Playhouse', "Review: HAMLET, Shakespeare's Globe"), true);
  assert.equal(at('Southwark Playhouse', 'Review: HAMLET, Southwark Playhouse Elephant'), true);
  assert.equal(at('Southwark Playhouse', 'Review: HAMLET, Southwark Playhouse, Borough'), true);
  assert.equal(at('Southwark Playhouse', 'Review: HAMLET, National Theatre'), false);
  assert.equal(at('Hackney Empire', 'Review: HAMLET, Starring Bonnie Langford, Richmond Theatre'), false);
  assert.equal(at('Garrick Theatre', 'Review: HAMLET, Starring Somebody Else', { cast: [{ name: 'Rory Kinnear' }] }), false);
});

test('only real London review URLs pass, and BWW template tails are stripped', () => {
  const ok = (p) => poller.BWW_WESTEND_REVIEW_URL_FILTER.test(`https://www.broadwayworld.com/${p}`);
  assert.equal(ok('westend/article/Review-GOBLIN-Park-Theatre-20261119'), true);
  assert.equal(ok('westend/article/Review-Roundup-GOBLIN-20261119'), false);
  assert.equal(ok('article/Review-GOBLIN-Park-Theatre-20261119'), false);
});

test('a filed show costs no link decode, and a run where no link decodes marks the feed broken', async () => {
  const [show, h, publishDate] = CASES[4]; const item = { url: 'u', headline: h + TAIL, publishDate };
  let calls = 0; const health = {}; const decodeImpl = async () => { calls++; return null; };
  assert.deepEqual(await poller.resolveGoogleNewsArticles([item], CFG, [show], { decodeImpl, health, reviewed: () => true }), []);
  assert.equal(calls, 0); assert.equal(health.error, undefined);
  await poller.resolveGoogleNewsArticles([item, item, item, item], CFG, [show], { decodeImpl, health });
  assert.equal(calls, 2, 'stops after two failures in a row'); assert.match(health.error, /0 of 4/);
  // one dead link among good ones is skipped, not a wall for the items after it
  const mixed = await poller.resolveGoogleNewsArticles(['a', 'dead', 'dead', 'dead', 'e'].map((url) => ({ ...item, url })), CFG, [show], { decodeImpl: async (u) => (u === 'dead' ? null : URL) });
  assert.equal(mixed.length, 2);
  let report = null; const reviews = [{ outletId: 'broadwayworld', showId: 'x', publishDate: '2026-11-22' }];
  for (let i = 0; i < 3; i++) report = poller.buildFeedHealthReport({ broadwayworld: health, guardian: { error: 'x' } }, reviews, { now: Date.parse('2026-11-23T14:00:00Z') + i * 3600000, previous: report, partial: true, holdStreak: true });
  assert.deepEqual(report.failing, ['broadwayworld'], 'window runs count for an outlet only they read');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bww-')); fs.mkdirSync(path.join(dir, show.id));
  const file = path.join(dir, show.id, 'broadwayworld--a.json');
  const filed = (d, date = publishDate) => { fs.writeFileSync(file, JSON.stringify({ url: 'https://www.broadwayworld.com/westend/article/Review-NINE-NIGHT-Kiln-Theatre-20261122', publishDate: '2026-11-22', ...d })); return poller.hasFiledArticle(show.id, 'broadwayworld', CFG.googleNews.urlFilter, date, dir); };
  assert.equal(filed({}), true);
  assert.equal(filed({ url: 'https://www.broadwayworld.com/westend/article/Review-Roundup-NINE-NIGHT-20261112' }), false);
  assert.equal(filed({ wrongProduction: true }), false, 'another production\'s review must not hide this one (Nutcracker, A Christmas Carol)');
  assert.equal(filed({}, '2026-12-20'), false, 'a later review of a new cast is a new article');
  fs.rmSync(dir, { recursive: true });
});
