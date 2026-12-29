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
// sentence (no dash, no "review" word), so titleLedReviews dropped it. Headlines, standfirsts and dates are FT's own;
// openingDate is what shows.json held on the day.
const { decideFiling } = require('./outlet-item-filing.js');
const ftShow = (id, title, venue, openingDate) => ({ id, title, venue, openingDate, previewsStartDate: openingDate, closingDate: '2027-01-17', status: 'open', category: 'west-end', market: 'west-end' });
const cinderella = ftShow('matthew-bournes-cinderella-off-west-end-2026', "Matthew Bourne's Cinderella", "Sadler's Wells", '2026-12-01');
const littleVoice = ftShow('the-rise-and-fall-of-little-voice-west-end-2026', 'The Rise and Fall of Little Voice', 'Dorfman Theatre', '2026-12-10');
const cloud9 = ftShow('cloud-9-west-end-2026', 'Cloud 9', 'Lyttelton Theatre', '2026-11-10');
const adriana = ftShow('adriana-mater-english-national-opera-west-end-2026', 'Adriana Mater - English National Opera', 'London Coliseum', '2026-11-28');
const ftItem = (headline, description, publishDate, extra = {}) => ({ url: 'https://www.ft.com/content/6e873766-ea5f-47e9-ae66-00d0b3b75efd', headline, description, publishDate, ...extra });
const CINDERELLA_ITEM = ftItem("Matthew Bourne's Blitz-era Cinderella finds romance amid the rubble", 'At London’s Sadler’s Wells, this nearly 30-year-old production nods to classic musicals and offers a poignant paean to wartime fortitude', '2026-12-10');
async function ftFiles(item, show) {
  const pool = [show];
  const r = await decideFiling(item, { outletId: 'financialtimes', outletCfg: poller.OUTLET_STRATEGY_CONFIG.financialtimes, activeShows: pool, feedPool: pool, liveShows: pool, allShows: pool,
    now: Date.parse(item.publishDate) + 864e5, log: () => {}, confirm: async () => { throw new Error('FT pages answer 403: nothing may depend on reading one'); } });
  return r.matchedShows.map((s) => s.id);
}

test('BRO-8034: a sentence headline whose standfirst or headline names the show\'s house is filed', async () => {
  assert.deepEqual(await ftFiles(CINDERELLA_ITEM, cinderella), [cinderella.id]);
  assert.deepEqual(await ftFiles(ftItem(CINDERELLA_ITEM.headline, 'After its 1997 premiere elsewhere, this revival at Sadler’s Wells speaks to our times and recalls classic musicals', '2026-12-10'), cinderella), [cinderella.id]);
  // Stored openings run late or early: the day before it, and 11 days after it, still count.
  assert.deepEqual(await ftFiles(CINDERELLA_ITEM, { ...cinderella, openingDate: '2026-12-11', previewsStartDate: '2026-12-01' }), [cinderella.id]);
  assert.deepEqual(await ftFiles({ ...CINDERELLA_ITEM, publishDate: '2026-12-12' }, cinderella), [cinderella.id]);
  assert.deepEqual(await ftFiles(ftItem('The Rise and Fall of Little Voice reveals poignant truths beneath knockabout comedy',
    'Gorgeous revival of Jim Cartwright’s 1992 play at the National Theatre encapsulates loss and thwarted aspirations', '2026-12-11'), littleVoice), [littleVoice.id]);
  assert.deepEqual(await ftFiles(ftItem('Caryl Churchill’s groundbreaking play Cloud 9 given rare revival at National Theatre',
    'The role-playing, time-shifting work offers a troubling prism through which to contemplate the present day', '2026-11-11'), cloud9), [cloud9.id]);
});

test('BRO-8034: features, other houses and out-of-window pieces naming the show are not filed', async () => {
  const at = 'Now on at London’s Sadler’s Wells';
  for (const item of [
    ftItem('Why Matthew Bourne’s Cinderella still fills houses', at, '2026-12-10'),
    ftItem('Matthew Bourne on why Cinderella belongs in the Blitz', at, '2026-12-10'),
    ftItem('Matthew Bourne’s Cinderella star: ‘I was terrified’', at, '2026-12-10'),
    ftItem('Matthew Bourne on staging Cinderella in the Blitz', at, '2026-12-10'),
    ftItem('Matthew Bourne talks about bringing his Cinderella back', at, '2026-12-10'),
    ftItem('5 festive ballets to see: Matthew Bourne’s Cinderella', at, '2026-12-10'),
    ftItem('Matthew Bourne’s Cinderella takes audiences behind its wartime setting', 'The choreographer discusses his production at Sadler’s Wells', '2026-12-10'),
    ftItem('Matthew Bourne’s Cinderella finds a new audience in Paris', 'Following its run at Sadler’s Wells, the production is now at Théâtre du Châtelet', '2026-12-10'),
    ftItem('Matthew Bourne’s Cinderella finds romance in Paris', 'The production, previously staged at Sadler’s Wells, is now at Théâtre du Châtelet', '2026-12-10'),
    ftItem(CINDERELLA_ITEM.headline, 'At the Edinburgh Festival Theatre, this production nods to classic musicals', '2026-12-10'),
    ftItem(CINDERELLA_ITEM.headline, '', '2026-12-10'),
    ftItem(CINDERELLA_ITEM.headline, CINDERELLA_ITEM.description, '2026-11-25'),
    ftItem(CINDERELLA_ITEM.headline, CINDERELLA_ITEM.description, '2026-12-28'),
  ]) assert.deepEqual(await ftFiles(item, cinderella), [], `${item.publishDate} ${item.headline} / ${item.description}`);
});

test('BRO-8034: standfirstProvesReview reads a possessive one-word house, never a common word', () => {
  const almeida = ftShow('d', 'Desire Under the Elms', 'Almeida Theatre', '2026-11-18');
  const item = (description) => ({ headline: 'Desire Under the Elms gets an overwrought staging', description, publishDate: '2026-11-18' });
  assert.equal(helpers.standfirstProvesReview(item('Zackary Momoh leads an outstanding cast in the Almeida’s high-pitched production'), almeida), true);
  assert.equal(helpers.standfirstProvesReview(item('A bold question of National identity'), { ...almeida, venue: 'National Theatre' }), false);
});

test('BRO-8034: the music stream files an opera only with its house or company named', async () => {
  const music = { houseProofOnly: true };
  assert.deepEqual(await ftFiles(ftItem('Adriana Mater, English National Opera — a tough-minded portrayal ...', '', '2026-11-30', music), adriana), [adriana.id]);
  // Title-led like a review, but Munich's: no filing and no page check.
  const stuarda = ftShow('maria-stuarda-off-broadway-2026', 'Maria Stuarda', 'Bohemian National Hall', '2026-12-15');
  assert.deepEqual(await ftFiles(ftItem('Maria Stuarda — Donizetti’s tale of feuding queens descends into a shouting match',
    'An impressive cast was left fighting to be heard at Munich’s Bavarian State Opera', '2026-12-21', music), stuarda), []);
});

test('BRO-8034: fetchViaRss tags music-stream items houseProofOnly and keeps them out of feed health', async () => {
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
    assert.deepEqual(items.map((i) => [i.url.split('/').pop(), !!i.houseProofOnly]), [['t', false], ['d', false], ['m', true]]);
    assert.equal(health.newestFiltered, '2026-11-10');
    assert.equal(health.filteredCount, 2);
  } finally { srv.close(); }
});

test('BRO-8034 cousin: London Born & Bred, title inside a sentence at its own house goes to the page check, not the bin', async () => {
  const dickens = { id: 'dickens-christmas-off-west-end-2026', title: 'A Dickens of a Christmas', venue: 'Park Theatre', openingDate: '2026-12-19', closingDate: '2027-01-10', status: 'open', category: 'off-west-end', market: 'west-end' };
  const pool = [dickens];
  const asked = [];
  await decideFiling({ url: 'https://www.londonbornandbred.co.uk/post/a-dickens-of-a-christmas', headline: 'A Dickens of a Christmas at Park Theatre: A Little Too Much Dickens?', description: '', publishDate: '2026-12-26' },
    { outletId: 'londonbornandbred', outletCfg: poller.OUTLET_STRATEGY_CONFIG.londonbornandbred, activeShows: pool, feedPool: pool, liveShows: pool, allShows: pool, now: Date.parse('2026-12-27'), log: () => {},
      confirm: async (_u, c) => { asked.push(...c.map((x) => x.show.id)); return []; } });
  assert.deepEqual(asked, [dickens.id]);
});

test('BRO-8034: an opera the per-show SERP found keeps the SERP rules though the music stream has it too', async () => {
  const OPERA = 'https://www.ft.com/content/0000aaaa-0000-0000-0000-000000000001';
  const serp = async (q) => q.includes('A Masked Ball') ? [{ url: OPERA, title: 'A Masked Ball — Verdi in the dark' }] : [];
  const items = await poller.fetchViaListingConfigWithSerp('financialtimes', poller.OUTLET_STRATEGY_CONFIG.financialtimes, 'ft.com',
    new Date('2026-11-01'), {}, false, shows, serp, NOW, async () => [{ url: OPERA, headline: 'A Masked Ball — Verdi in the dark', publishDate: '2026-12-02', houseProofOnly: true }]);
  assert.equal(items.length, 1);
  assert.equal(items[0].viaSerp, true);
  assert.equal(items[0].houseProofOnly, undefined);
});
