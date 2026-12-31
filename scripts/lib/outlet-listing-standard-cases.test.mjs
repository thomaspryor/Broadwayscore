// BRO-8952: every Evening Standard review the first pass lost between 2026-11-05 and 2026-12-04, replayed through the poller's
// own sitemap parser and filing decision in the opening-window run, an hour after posting. Urls and post times are the
// site's own; show rows are shows.json's at that moment (data repo). The earlier guard (scripts/tests/standard-first-pass.test.mjs)
// tested only the url filter, so it stayed green while Speculations was read from the sitemap and then dropped: a sitemap item
// has no headline, and the show was still "announced" with no dates.
// Run: node --test scripts/lib/outlet-listing-standard-cases.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const row = (id, title, venue, extra) => ({ id, title, venue, category: 'off-west-end', market: 'west-end', status: 'open', openingDate: null, previewsStartDate: null, ...extra });
const B = 'https://www.standard.co.uk/culture/theatre/';
const CASES = [
  { show: row('speculations-off-west-end-2026', 'Speculations', 'Marylebone Theatre', { status: 'announced', closingDate: '2027-01-17', provisional: true }),
    url: `${B}speculations-at-marylebone-theatre-review-b1303733.html`, posted: '2026-11-05T15:25:57Z', sweptAt: '2026-11-06T16:57:02Z' },
  // Five days after opening: outside the 0-3 day window of the time, inside today's 0-7 (BRO-9201).
  { show: row('nero-off-west-end-2026', 'Nero', 'Southwark Playhouse', { previewsStartDate: '2026-11-02', openingDate: '2026-11-06', closingDate: '2026-12-05' }),
    url: `${B}nero-southwark-playhouse-review-b1304267.html`, posted: '2026-11-11T08:37:03Z', sweptAt: '2026-11-11T10:32:09Z' },
  { show: row('global-majority-off-west-end-2026', 'Global Majority', 'Bush Theatre', { previewsStartDate: '2026-11-25', openingDate: '2026-11-25', closingDate: '2027-01-16' }),
    url: `${B}global-majority-review-b1307654.html`, posted: '2026-12-04T09:13:36Z', sweptAt: '2026-12-04T09:44:02Z' },
];
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(CASES.map((c) => c.show)));
const ow = require('./outlet-opening-window.js');
const helpers = require('./outlet-listing-helpers.js');
const { decideFiling } = require('./outlet-item-filing.js');
const { OUTLET_STRATEGY_CONFIG, confirmOnPage } = require('../outlet-listing-poller.js');
const CFG = OUTLET_STRATEGY_CONFIG.standard;
const HOUR = 3600e3;
const [speculations, nero, globalMajority] = CASES.map((c) => c.show);

const page = ({ title, venue }, published) => `<html><head>${published ? `<meta property="article:published_time" content="${published}">` : ''}</head><body><h1>${title} at ${venue}</h1><p>${'It runs ninety minutes. '.repeat(100)}</p></body></html>`;
const confirmWith = (html) => (u, candidates, { lateOnly, ...o }) => confirmOnPage(u, candidates, { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => html });

async function filedTo({ url, posted, show }, allShows, hoursLater = 1, html = page(show, posted)) {
  const now = Date.parse(posted) + hoursLater * HOUR;
  const [item] = helpers.parseSitemapXml(`<urlset><url><loc>${url}</loc><lastmod>${posted}</lastmod></url></urlset>`, new Date(0), CFG.sitemapUrlFilter);
  assert.ok(item, 'the sitemap filter admits the review');
  assert.equal(item.headline, null, 'a sitemap item has no headline to match on');
  const activeShows = ow.selectWindowShows(allShows, now);
  const { matchedShows } = await decideFiling(item, {
    outletId: 'standard', outletCfg: CFG, win: true, activeShows, feedPool: activeShows, lateShows: ow.selectLateWindowShows(allShows, now),
    liveShows: allShows.filter((s) => s.status === 'open' || s.status === 'previews'), announcedShows: allShows.filter((s) => s.status === 'announced'),
    allShows, now, log: () => {}, confirm: confirmWith(html),
  });
  return matchedShows.map((s) => s.id);
}

for (const c of CASES) {
  test(`${c.show.title}: the next opening-window read files the Standard's review`, async () => {
    assert.deepEqual(await filedTo(c, CASES.map((x) => x.show)), [c.show.id]);
  });
}

test('an undated announced show takes only its own title, own house, a review, and a fresh one', async () => {
  const spec = CASES[0];
  const at = (slug, shows = [speculations], hours = 1) => filedTo({ ...spec, url: `${B}${slug}-b1303733.html` }, shows, hours);
  assert.deepEqual(await at('speculations-at-hampstead-theatre-review'), [], 'another house');
  assert.deepEqual(await at('speculations-review'), [], 'no house');
  assert.deepEqual(await at('new-speculations-at-marylebone-theatre-review'), [], 'the title is not the first word');
  assert.deepEqual(await at('speculations-at-marylebone-theatre-review-round-up'), [], 'a round-up');
  assert.deepEqual(await at('speculations-at-marylebone-theatre-review', [speculations], 24 * 20), [], 'three weeks old');
  const earlier = { ...speculations, id: 'speculations-off-west-end-2019', status: 'closed', openingDate: '2019-03-01', closingDate: '2019-04-01' };
  assert.deepEqual(await at('speculations-at-marylebone-theatre-review', [speculations, earlier]), [], 'an earlier run at the same house');
});

test('the slug only nominates: the page must name the house and carry its own fresh date', async () => {
  const c = CASES[0];
  const read = (html) => filedTo(c, [speculations], 1, html);
  assert.deepEqual(await read(page(speculations, '2026-11-05T15:25:57Z')), [speculations.id]);
  assert.deepEqual(await read(page(speculations, '2019-03-02T10:00:00Z')), [], 'an old review saved again: lastmod is new, the page date is not');
  assert.deepEqual(await read(page(speculations, null)), [], 'no date on the page');
  assert.deepEqual(await read(page({ title: 'Speculations', venue: 'Hampstead Theatre' }, c.posted)), [], 'another house on the page');
  assert.deepEqual(await read(''), [], 'unreadable page');
});

test('cousin: WhatsOnStage\'s Speculations review (feed headline "<Show> at <House> – review") was lost the same way', async () => {
  const now = Date.parse('2026-11-05T10:20:00Z');
  const { matchedShows } = await decideFiling({ url: 'https://www.whatsonstage.com/news/speculations-at-marylebone-theatre-review_1736394/', headline: 'Speculations at Marylebone Theatre – review', publishDate: '2026-11-05' }, {
    outletId: 'whatsonstage', outletCfg: OUTLET_STRATEGY_CONFIG.whatsonstage, win: true, announcedShows: [speculations], allShows: [speculations], now, log: () => {}, confirm: confirmWith(page(speculations, '2026-11-05T09:18:57+00:00')),
  });
  assert.deepEqual(matchedShows.map((s) => s.id), [speculations.id]);
});

test('the slug forms outlets use, and those that are not this show\'s review', () => {
  const yes = (url, show) => assert.ok(helpers.slugIsTitleAtVenueReview(url, show), url);
  const no = (url, show) => assert.ok(!helpers.slugIsTitleAtVenueReview(url, show), url);
  const kings = row('k', "The King's Ransom", 'The Yard Theatre');
  yes(`${B}global-majority-review-bush-theatre-b1307654.html`, globalMajority);
  yes(`${B}nero-southwark-playhouse-elephant-review-b1304267.html`, nero);
  yes('https://www.whatsonstage.com/news/global-majority-at-bush-theatre-review_1725693/', globalMajority);
  yes(`${B}the-king-s-ransom-at-the-yard-theatre-review-b1307654.html`, kings);
  yes(`${B}the-kings-ransom-at-the-yard-theatre-review-b1307654.html`, kings);
  no(`${B}global-majority-at-bush-theatre-preview-b1307654.html`, globalMajority);
  no(`${B}global-majority-at-bush-theatre-extends-review-b1307654.html`, globalMajority);
  no(`${B}nerola-southwark-playhouse-review-b1304267.html`, nero);
  for (const tail of ['review-2019-b1307654', 'review-2019', 'film-review-b1307654', 'book-review-b1307654', 'review-revisited-b1307654', 'review-west-end-b1307654', '2019-review-b1307654']) no(`${B}global-majority-at-bush-theatre-${tail}.html`, globalMajority);
  no(`${B}global-majority-review-bush-theatre-2019-b1.html`, globalMajority);
  no('not a url', nero);
});

test('Nero and Global Majority were posted 2h and 31 min before the sweep: with the page\'s post time on file, not misses', () => {
  const og = require('./opening-grade.js');
  // Press nights as the grader has them now (Global Majority's row still carried its first preview when the review ran).
  const opened = { [speculations.id]: '2026-11-04', [nero.id]: '2026-11-06', [globalMajority.id]: '2026-12-03' };
  for (const { show, posted, sweptAt, url } of CASES) {
    const file = `${show.id}/standard--nick-curtis.json`;
    const g = og.gradeOpening({
      show: { ...show, status: 'open', openingDate: opened[show.id] }, nowMs: Date.parse(sweptAt) + 48 * HOUR,
      files: [{ _file: file, outletId: 'standard', url, publishDate: posted.slice(0, 10), pagePublishedAt: posted, firstSeenAt: sweptAt, contentTier: 'complete', fullText: 'A thoughtful and well acted evening at the theatre. '.repeat(30) }],
      commits: [{ sha: 'abcdef1234', author: 'github-actions[bot]', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', at: sweptAt, files: [file], added: [file], deleted: [] }],
      firstPassOutlets: new Set(['standard']),
    });
    const find = (g.sweepFinds || []).find((s) => s.outletId === 'standard');
    assert.ok(find, `${show.id}: the sweep find was not graded`);
    assert.equal(og.firstPassMisses([g]).length, show === speculations ? 1 : 0, show.id);
  }
});
