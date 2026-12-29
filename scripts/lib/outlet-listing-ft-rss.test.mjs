// BRO-9519: FT reviews were missed at opening (Jumpers, 2026-12-08) though the per-show SERP (BRO-8034)
// ran. FT publishes free theatre and dance RSS feeds whose headlines name the show, so the poller reads
// them, and keeps the per-show SERP beside the feed for pieces the feed lacks (opera has no feed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Point data/shows.json at a temp fixture so this test never reads live data (blocking batch).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const helpers = require('./outlet-listing-helpers.js');
const poller = require('../outlet-listing-poller.js');

const shows = [
  { id: 'jumpers-off-west-end-2026', title: 'Jumpers', openingDate: '2026-11-25', category: 'off-west-end', market: 'west-end', venue: 'Hampstead Theatre' },
  { id: 'a-masked-ball-english-national-opera-west-end-2026', title: 'A Masked Ball - English National Opera', openingDate: '2026-11-30', category: 'west-end', market: 'west-end' },
];
const NOW = Date.parse('2026-12-09');
const JUMPERS = 'https://www.ft.com/content/21fc9297-ce8e-4b2a-8f09-b12bd422db62?syn-25a6b1a6=1';
// Shape of the live feed (2026-12-17): CDATA titles, opaque /content/<uuid> links, a non-review stream item.
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title><![CDATA[Theatre]]></title>
<item><title><![CDATA[Jumpers — moral philosophy meets a troupe of acrobats in Tom Stoppard revival]]></title>
<link>${JUMPERS}</link><pubDate>Tue, 08 Dec 2026 11:00:00 GMT</pubDate></item>
<item><title><![CDATA[James Graham on why we need Writers’ Block]]></title>
<link>https://www.ft.com/content/f27d8e29-11fb-40b7-937c-4ed893c36cd1</link><pubDate>Sat, 05 Dec 2026 11:00:00 GMT</pubDate></item>
</channel></rss>`;

test('financialtimes reads the free theatre and dance feeds and keeps the per-show SERP', () => {
  const sc = poller.OUTLET_STRATEGY_CONFIG.financialtimes;
  assert.equal(sc.strategy, 'rss');
  assert.match(sc.url, /ft\.com\/theatre\?format=rss/);
  assert.ok(sc.extraUrls.some(u => /ft\.com\/dance\?format=rss/.test(String(u.url || u))));
  assert.equal(sc.perShowSerp, true);
});

test('the feed item for Jumpers matches the Jumpers show by headline', () => {
  const items = poller.applyRssFilters(helpers.parseRssFeed(FEED, new Date('2026-11-01')), poller.OUTLET_STRATEGY_CONFIG.financialtimes);
  const jumpers = items.find(i => i.url.includes('21fc9297'));
  assert.ok(jumpers, 'Jumpers item kept by the filters');
  const m = helpers.findMatchingShows(jumpers.headline || jumpers.title, new URL(jumpers.url).pathname, shows, '', { publishDate: '2026-12-08', nowMs: NOW });
  assert.deepEqual(m.map(x => x.id), ['jumpers-off-west-end-2026']);
});

test('feed plus per-show SERP: SERP-only items are merged, feed items kept', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball, English National Opera — review' }] : [];
  const feed = [{ url: JUMPERS, headline: 'Jumpers — moral philosophy meets a troupe of acrobats' }];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => feed.map(x => ({ ...x })));
  assert.deepEqual(items.map(i => i.url).sort(), [OPERA, JUMPERS].sort());
});

test('opening-window mode reads the feed only: no paid SERP', async () => {
  let calls = 0;
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, true, shows, async () => { calls++; return []; }, NOW, async () => [{ url: JUMPERS, headline: 'Jumpers' }]);
  assert.equal(calls, 0);
  assert.equal(items.length, 1);
});

test('a dead feed still yields per-show SERP results', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball, English National Opera — review' }] : [];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => { throw new Error('feed down'); });
  assert.deepEqual(items.map(i => i.url), [OPERA]);
});

test('FT feed mixes features in: a match must read as a review (titleLedReviews)', () => {
  assert.equal(poller.OUTLET_STRATEGY_CONFIG.financialtimes.titleLedReviews, true);
  const jumpers = shows[0];
  // FT's review headline leads with the title and an em dash.
  assert.equal(helpers.itemReadsAsReview({ headline: 'Jumpers — moral philosophy meets a troupe of acrobats in Tom Stoppard revival', url: JUMPERS }, jumpers), true);
  // A feature or interview that names the show is not a review.
  assert.equal(helpers.itemReadsAsReview({ headline: 'Why Tom Stoppard’s Jumpers still matters, by its director', url: 'https://www.ft.com/content/0000bbbb-0000-0000-0000-000000000002' }, jumpers), false);
  assert.equal(helpers.itemReadsAsReview({ headline: 'Michael Caine, actor, 1933-2026', url: 'https://www.ft.com/content/0000cccc-0000-0000-0000-000000000003' }, jumpers), false);
});

// BRO-8034, third miss: Matthew Bourne's Cinderella (FT 2026-12-10) sat in the dance feed, but its headline is a
// sentence (no dash, no "review" word), so titleLedReviews dropped it. No headline rule tells such a review from a
// feature, so the article page decides: FT closes a review with stars and the run. Headlines, dates and rating lines are
// FT's own; openingDate is what shows.json held on the day.
const { decideFiling } = require('./outlet-item-filing.js');
const ftShow = (id, title, venue, openingDate, closingDate, extra = {}) => ({ id, title, venue, openingDate, previewsStartDate: openingDate, closingDate, status: 'open', category: 'west-end', market: 'west-end', ...extra });
const cinderella = ftShow('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", "Sadler's Wells", '2026-12-01', '2027-01-17', { cast: [{ name: 'Hannah Kremer' }] });
const littleVoice = ftShow('the-rise-and-fall-of-little-voice-west-end-2026', 'The Rise and Fall of Little Voice', 'Dorfman Theatre', '2026-12-10', '2027-01-23', { cast: [{ name: 'Lesley Sharp' }] });
const cloud9 = ftShow('cloud-9-west-end-2026', 'Cloud 9', 'Lyttelton Theatre', '2026-11-10', '2027-01-13', { cast: [{ name: 'Rosa Vale' }] });
const adriana = ftShow('adriana-mater-english-national-opera-west-end-2026', 'Adriana Mater - English National Opera', 'London Coliseum', '2026-11-28', '2026-12-12', { cast: [{ name: 'Mira Holt' }] });
const FT_URL = 'https://www.ft.com/content/6e873766-ea5f-47e9-ae66-00d0b3b75efd';
const ftItem = (headline, description, publishDate, extra = {}) => ({ url: FT_URL, headline, description, publishDate, ...extra });
const page = (headline, body, tail = '') => `<html><head><title>${headline}</title></head><body><h1>${headline}</h1><p>${body}</p><p>${tail}</p></body></html>`;
const C9_STARS = '★★★★☆ To January 13, nationaltheatre.org.uk';
/** Real decision and real page check; only the page download is faked. Returns what is filed and how many pages were read. */
async function ftRun(item, pool, html) {
  const stats = { fetched: 0, failed: 0, confirmed: 0, unconfirmed: 0, overBudget: 0 };
  const r = await decideFiling(item, { outletId: 'financialtimes', outletCfg: poller.OUTLET_STRATEGY_CONFIG.financialtimes, activeShows: pool, feedPool: pool, liveShows: pool, allShows: pool,
    now: Date.parse(item.publishDate || '2026-12-11') + 864e5, log: () => {}, confirm: (u, c, o) => poller.confirmOnPage(u, c, stats, { ...o, fetcher: async () => html }) });
  return { filed: r.matchedShows.map((s) => s.id), pages: stats.fetched };
}

test('BRO-8034: a sentence headline is filed when its page carries the star rating', async () => {
  const cinHead = "Matthew Bourne's Blitz-era Cinderella finds romance amid the rubble";
  // The page never prints the title as one phrase and names no cast on file: the rating line proves the run.
  assert.deepEqual(await ftRun(ftItem(cinHead, 'At London’s Sadler’s Wells, this production nods to classic musicals', '2026-12-10'), [cinderella],
    page(cinHead, 'Choreographers have been exploiting Perrault’s fairy tale for centuries.', '★★★★☆ Sadler’s Wells to January 17 then touring to May 8, new-adventures.net')), { filed: [cinderella.id], pages: 1 });
  const lvHead = 'The Rise and Fall of Little Voice reveals poignant truths beneath knockabout comedy';
  assert.deepEqual(await ftRun(ftItem(lvHead, '', '2026-12-11'), [littleVoice], page(lvHead, 'Jim Cartwright’s play stars Lesley Sharp', '★★★★☆ To January 23, then touring UK to March 20, nationaltheatre.org.uk')), { filed: [littleVoice.id], pages: 1 });
  // Standfirst wording never decides (round 1 to 3 regexes refused these).
  for (const [h, d] of [
    ['Caryl Churchill’s groundbreaking play Cloud 9 given rare revival at National Theatre', 'The role-playing, time-shifting work offers a troubling prism'],
    ['Cloud 9 still has plenty to say at the National Theatre', 'The staging reflects on empire'],
    ['Cloud 9 is a tour de force of role-playing', ''],
    ['Churchill’s Cloud 9 dazzles again', 'The action moves from colonial Africa to London in this National Theatre staging'],
  ]) assert.deepEqual(await ftRun(ftItem(h, d, '2026-11-11'), [cloud9], page(h, 'Cloud 9 by Caryl Churchill, with Rosa Vale', C9_STARS)), { filed: [cloud9.id], pages: 1 }, h);
});

test('BRO-8034: features and announcements naming the show and its house are never filed', async () => {
  const c9 = { ...cloud9, openingDate: '2026-12-10', previewsStartDate: '2026-12-10' };
  const gypsy = ftShow('gypsy-west-end-2026', 'Gypsy', 'Savoy Theatre', '2026-12-10', '2027-03-01', { cast: [{ name: 'Imelda Staunton' }] });
  for (const [h, d, show] of [
    ['National Theatre to stage Cloud 9', 'The revival opens next year at the National Theatre', c9],
    ['Cloud 9 and the politics of gender', 'Caryl Churchill’s play returns to the National Theatre', c9],
    ['The radical legacy of Cloud 9', 'As the National Theatre revives it, a look back at Churchill', c9],
    ['Cloud 9 — the inside story of its troubled rehearsals', 'At the National Theatre', c9],
    ['Gypsy star Imelda Staunton has nothing left to prove', 'She is back at the Savoy Theatre', gypsy],
    ['Matthew Bourne on staging his Cinderella in the Blitz', 'Now on at Sadler’s Wells', { ...cinderella, openingDate: '2026-12-10' }],
  ]) {
    const { filed } = await ftRun(ftItem(h, d, '2026-12-11'), [show], page(h, `${d}. ${show.title}, with Imelda Staunton. To January 13, nationaltheatre.org.uk`));
    assert.deepEqual(filed, [], h);
  }
  // A related story's stars are not this article's rating.
  assert.deepEqual((await ftRun(ftItem('Cloud 9 and the politics of gender', '', '2026-12-11'), [c9], page('Cloud 9 and the politics of gender', 'In the room with Rosa Vale', 'Related: Hamlet ★★★★☆ Sign up to our newsletter'))).filed, []);
  // An unreadable page files nothing.
  assert.deepEqual((await ftRun(ftItem('Cloud 9 and the politics of gender', '', '2026-12-11'), [c9], '')).filed, []);
  // Dated outside the run: not even read.
  assert.deepEqual(await ftRun(ftItem('Cloud 9 and the politics of gender', '', '2026-06-01'), [c9], page('Cloud 9', '', C9_STARS)), { filed: [], pages: 0 });
});

test('BRO-8034: the rating line proves a run only by its last night and its house together', () => {
  assert.equal(helpers.starLineNamesRun('Now in Paris ★★★★☆ To January 17, chatelet.com', cinderella), false);
  assert.equal(helpers.starLineNamesRun('After Cinderella ... ★★★★☆ Sadler’s Wells to February 20', cinderella), false);
  assert.equal(helpers.starLineNamesRun('★★★★☆ Sadler’s Wells to January 17', cinderella), true);
  assert.equal(helpers.starLineNamesRun('★★★★☆ Sadler’s Wells to January 17', { ...cinderella, closingDate: null }), false);
  // The house in the paragraph after the booking site is not in the rating line.
  assert.equal(helpers.starLineNamesRun('★★★★☆ To January 17, publictheater.org Earlier at Sadler’s Wells to January 17', cinderella), false);
  // One common word that is also half a theatre's name is not its house.
  for (const [venue, line] of [['Phoenix Theatre', 'A phoenix rises'], ['Trafalgar Theatre', 'after Trafalgar'], ['Sondheim Theatre', 'Sondheim at his best'], ['Olivier Theatre', 'an Olivier winner']]) {
    assert.equal(helpers.starLineNamesRun(`${line} ★★★★☆ To January 13`, { ...cloud9, venue }), false, venue);
  }
});

test('BRO-8034: every match in the music stream needs a star-rated page of this run', async () => {
  const music = { starsOnly: true };
  const aHead = 'Adriana Mater, English National Opera — a tough-minded portrayal of war and sexual violence';
  assert.deepEqual(await ftRun(ftItem(aHead, '', '2026-11-30', music), [adriana], page(aHead, 'Adriana Mater by Saariaho, with Mira Holt', '★★★★☆ To December 12, eno.org')), { filed: [adriana.id], pages: 1 });
  // An explicit review label with a talkative standfirst is judged by its page, not refused by its words.
  const rHead = 'Adriana Mater review — Saariaho has plenty to say';
  assert.deepEqual((await ftRun(ftItem(rHead, 'The staging reflects on empire', '2026-11-30', music), [adriana], page(rHead, 'Adriana Mater, with Mira Holt', '★★★★☆ To December 12, eno.org'))).filed, [adriana.id]);
  // Royal Opera: FT says "Royal Opera", the row says Royal Opera House. The cast settles it.
  const parsifal = ftShow('parsifal-off-west-end-2026', 'Parsifal', 'Royal Opera House', '2026-10-01', '2026-10-17', { cast: [{ name: 'Otto Brandt' }] });
  const pHead = 'Parsifal, Royal Opera — a slow-burning triumph';
  assert.deepEqual((await ftRun(ftItem(pHead, '', '2026-10-02', music), [parsifal], page(pHead, 'Parsifal, with Otto Brandt', '★★★★☆ To October 17, rbo.org.uk'))).filed, [parsifal.id]);
  // Another city's staging that ends the same day and mentions ours.
  const nHead = 'Cloud 9 finds new life in New York';
  assert.deepEqual((await ftRun(ftItem(nHead, '', '2026-11-20'), [cloud9], page(nHead, 'Cloud 9 was last seen at the Lyttelton Theatre, part of the National Theatre', '★★★★☆ To January 13, publictheater.org'))).filed, []);
  // Another country's staging, star-rated: not ours.
  const stuarda = ftShow('maria-stuarda-off-broadway-2026', 'Maria Stuarda', 'Bohemian National Hall', '2026-12-15', '2026-12-30');
  const mHead = 'Maria Stuarda — Donizetti’s tale of feuding queens descends into a shouting match';
  assert.deepEqual((await ftRun(ftItem(mHead, 'At Munich’s Bavarian State Opera', '2026-12-21', music), [stuarda], page(mHead, 'Maria Stuarda in Munich', '★★☆☆☆ To December 30, staatsoper.de'))).filed, []);
});

test('BRO-8034: a SERP hit that does not read as a review needs the star rating too', async () => {
  const late = 'Cloud 9 still has plenty to say at the National Theatre'; // weeks after opening, still running
  assert.deepEqual((await ftRun(ftItem(late, '', '2026-12-05', { viaSerp: true }), [cloud9], page(late, 'Cloud 9, with Rosa Vale', C9_STARS))).filed, [cloud9.id]);
  const carol = ftShow('a-christmas-carol-west-end-2026', 'A Christmas Carol', 'The Old Vic', '2026-12-12', '2027-01-09');
  const h = 'Tidings from ‘A Christmas Carol’ for the IPO market - Financial Times';
  assert.deepEqual((await ftRun(ftItem(h, '', '2026-12-19', { viaSerp: true }), [carol], page(h, 'A Christmas Carol frames the market'))).filed, []);
});

test('BRO-8034: fetchViaRss tags music-stream items starsOnly and keeps them out of feed health', async () => {
  const http = await import('node:http');
  const xml = (id, date) => `<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><item><title>T ${id}</title><link>https://www.ft.com/content/${id}</link><pubDate>${date}</pubDate></item></channel></rss>`;
  const feeds = { '/theatre': xml('t', 'Sun, 08 Nov 2026 11:00:00 GMT'), '/dance': xml('d', 'Tue, 10 Nov 2026 11:00:00 GMT'), '/music': xml('m', 'Mon, 30 Nov 2026 11:00:00 GMT') };
  const srv = http.createServer((q, r) => { r.setHeader('content-type', 'application/rss+xml'); r.end(feeds[q.url] || ''); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const local = (u) => u.replace(/^https:\/\/www\.ft\.com(\/\w+)\?format=rss$/, `http://127.0.0.1:${srv.address().port}$1`);
    const real = poller.OUTLET_STRATEGY_CONFIG.financialtimes;
    const cfg = { ...real, url: local(real.url), extraUrls: real.extraUrls.map((e) => (typeof e === 'string' ? local(e) : { ...e, url: local(e.url) })) };
    const health = {};
    const items = await poller.fetchViaRss('financialtimes', cfg, new Date(0), { proxyRetry: false, health });
    assert.deepEqual(items.map((i) => [i.url.split('/').pop(), !!i.starsOnly]), [['t', false], ['d', false], ['m', true]]);
    assert.equal(health.newestFiltered, '2026-11-10');
    assert.equal(health.filteredCount, 2);
  } finally { srv.close(); }
});

test('BRO-8034: an opera the per-show SERP found keeps the SERP rules though the music stream has it too', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball — Verdi in the dark' }] : [];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => [{ url: OPERA, headline: 'A Masked Ball — Verdi in the dark', publishDate: '2026-12-02', starsOnly: true }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].viaSerp, true);
  assert.equal(items[0].starsOnly, undefined);
});
