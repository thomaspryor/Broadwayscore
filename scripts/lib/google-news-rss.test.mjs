import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
// BRO-8597: the opening-window helpers read the show registry; point it at a
// fixture so a bot commit to the live data/shows.json cannot turn this red (BRO-8107).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([
  { id: 'catarina-west-end-2026', title: 'Catarina and the Beauty of Killing Fascists', category: 'west-end', openingDate: '2026-09-21' },
  { id: 'a-kidman-carol-off-broadway-2026', title: 'A Kidman Carol', category: 'off-broadway', openingDate: '2026-11-30' },
  { id: 'wicked-broadway-2003', title: 'Wicked', category: 'broadway', openingDate: '2003-10-30' },
  { id: 'the-cherry-orchard-west-end-2026', title: 'The Cherry Orchard', category: 'west-end', venue: 'Harold Pinter Theatre', openingDate: '2026-10-13' },
]));
const { googleNewsRssUrl, parseGoogleNewsItems, publisherUrlFromPage, discoverGoogleNewsReviews, isReviewHeadline } = require('./google-news-rss');
const show = { id: 'catarina-west-end-2026', title: 'Catarina and the Beauty of Killing Fascists', category: 'west-end', openingDate: '2026-09-21', previewsStartDate: '2026-09-19' };
const now = new Date('2026-09-22T02:00:00Z');
const publisher = 'https://www.telegraph.co.uk/theatre/what-to-see/catarina-review/';
const wrapper = 'https://news.google.com/rss/articles/opaque';
const item = ({ date = 'Mon, 21 Sep 2026 23:35:00 GMT', title = `${show.title} review`, link = wrapper, source = 'https://www.telegraph.co.uk' } = {}) => `<item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${date}</pubDate><source url="${source}">The Telegraph</source></item>`;
const feed = (...items) => `<rss><channel>${items.join('')}</channel></rss>`;
const page = { content: `<link rel="canonical" href="${publisher}"><meta name="author" content="Dominic Cavendish">`, finalUrl: publisher };
const discover = (xml, opts = {}, resolve = async () => page) => {
  const calls = [];
  const fetchPageImpl = async (url, options) => {
    calls.push({ url, options });
    return url.includes('/rss/search?') ? { content: xml } : resolve(url);
  };
  return discoverGoogleNewsReviews(show, { now, fetchPageImpl, feedImpl: async () => null, decodeImpl: async () => null, ...opts }).then(results => ({ results, calls }));
};

test('the channel is wired into both existing opening-night callers and the poll summary', () => {
  const poller = fs.readFileSync(new URL('../opening-night-poller.js', import.meta.url), 'utf8');
  const gather = fs.readFileSync(new URL('../gather-reviews.js', import.meta.url), 'utf8');
  for (const caller of [poller, gather]) {
    assert.match(caller, /require\('\.\/lib\/google-news-rss'\)/);
    assert.match(caller, /discoverGoogleNewsReviews\(show, \{ knownUrls/);
  }
  // BRO-5674: layers 1-3 are processed before SERP, via preSerpDiscovered
  assert.match(poller, /preSerpDiscovered = \[.*\.\.\.googleNewsResults\]/);
  assert.match(poller, /allDiscovered = \[\.\.\.preSerpDiscovered/);
  assert.match(poller, /google-news-rss:\$\{googleNewsResults.length\}/);
});

test('queries the exact title and uses the show market locale', () => {
  const uk = new URL(googleNewsRssUrl(show));
  assert.equal(uk.searchParams.get('q'), `"${show.title}" review`);
  assert.equal(uk.searchParams.get('ceid'), 'GB:en');
  const us = new URL(googleNewsRssUrl({ ...show, category: 'broadway' }));
  assert.equal(us.searchParams.get('hl'), 'en-US');
  assert.equal(us.searchParams.get('gl'), 'US');
  assert.equal(us.searchParams.get('ceid'), 'US:en');
});

test('parses source, date, CDATA and XML entities', () => {
  const [parsed] = parseGoogleNewsItems(feed(item({ title: 'Catarina & the Beauty review', link: `${wrapper}?a=1&amp;b=2` })));
  assert.equal(parsed.title, 'Catarina & the Beauty review');
  assert.equal(parsed.link, `${wrapper}?a=1&b=2`);
  assert.equal(parsed.sourceName, 'The Telegraph');
  assert.equal(parsed.pubDate.toISOString(), '2026-09-21T23:35:00.000Z');
});

test('discovers a publisher URL and real byline through the shared fetch seam', async () => {
  const { results, calls } = await discover(feed(item()));
  assert.equal(results.length, 1);
  assert.equal(results[0].outletId, 'telegraph');
  assert.equal(results[0].criticName, 'Dominic Cavendish');
  assert.equal(results[0].source, 'google-news-rss');
  // 23:35 UTC is 00:35 BST on the 22nd at a UK publisher: the reader-visible date is the local one (BRO-5499).
  assert.equal(results[0].publishDate, '2026-09-22');
  assert.equal(results[0].url, publisher);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.options.preferPlaywright === true));
});

test('rejects old, future, invalid-date, different-show and non-review articles before resolution', async () => {
  const { results, calls } = await discover(feed(
    item({ date: '2024-09-21' }), item({ date: '2026-09-23' }), item({ date: 'invalid' }),
    item({ title: 'Hamilton review' }), item({ title: `${show.title} interview and review` }),
    item({ title: `${show.title} tickets` }),
  ));
  assert.deepEqual(results, []);
  assert.equal(calls.length, 1);
});

test('only polls bounded opening windows and requires a valid preview date', async () => {
  for (const opts of [{ now: new Date('2026-10-12') }, { now: new Date('2026-09-01') }, { previewsStartDate: 'invalid' }, { openingDate: null }]) {
    let calls = 0;
    const results = await discoverGoogleNewsReviews({ ...show, ...opts }, { now: opts.now || now, fetchPageImpl: async () => { calls++; } });
    assert.deepEqual(results, []);
    assert.equal(calls, 0);
  }
});

test('normalizes known review URLs and dedupes multiple wrappers to the same article', async () => {
  const xml = feed(item(), item({ link: `${wrapper}2` }));
  const knownUrls = new Set([publisher.replace('https://www.', 'http://') + '?utm_source=rss#review']);
  assert.deepEqual((await discover(xml, { knownUrls })).results, []);
  assert.equal((await discover(xml)).results.length, 1);
});

test('accepts rendered redirects on blocked publisher pages and refuses mismatching hosts', () => {
  assert.equal(publisherUrlFromPage('<h1>Access Denied</h1>', 'https://telegraph.co.uk', publisher), publisher);
  assert.equal(publisherUrlFromPage('<link rel="canonical" href="https://evil.example/review">', 'https://telegraph.co.uk'), null);
  assert.equal(publisherUrlFromPage('', 'https://telegraph.co.uk', wrapper), null);
  assert.equal(publisherUrlFromPage('', 'https://telegraph.co.uk', 'https://telegraph.co.uk/'), null);
});

test('extracts only an unambiguous publisher link from the Google interstitial', async () => {
  const html = `<a href="${publisher}">Read article</a><a href="https://google.com/privacy">Privacy</a>`;
  assert.equal(publisherUrlFromPage(html, 'https://telegraph.co.uk'), publisher);
  assert.equal(publisherUrlFromPage(html + '<a href="https://telegraph.co.uk/other">Other</a>', 'https://telegraph.co.uk'), null);
  const { results, calls } = await discover(feed(item()), {}, async url => url === wrapper ? { content: html } : page);
  assert.equal(results[0].criticName, 'Dominic Cavendish');
  assert.equal(calls.length, 3);
});

test('keeps a resolved URL when the subsequent article fetch fails', async () => {
  const { results } = await discover(feed(item()), {}, async url => {
    if (url === wrapper) return { content: `<a href="${publisher}">Article</a>` };
    throw new Error('publisher unavailable');
  });
  assert.equal(results[0].url, publisher);
  assert.equal(results[0].criticName, 'Unknown');
});

test('reuses registry critic resolution for a first-name-only publisher byline', async () => {
  const url = 'https://newyorktheater.me/current-review/';
  const results = await discoverGoogleNewsReviews({ ...show, category: 'broadway' }, {
    now, feedImpl: async () => null, decodeImpl: async () => null,
    fetchPageImpl: async requested => requested.includes('/rss/search?')
      ? { content: feed(item({ source: 'https://newyorktheater.me' })) }
      : { finalUrl: url, content: `<link rel="canonical" href="${url}"><meta name="author" content="Jonathan">` },
  });
  assert.equal(results[0].criticName, 'Jonathan Mandell');
});

test('isolates redirect failures, rejects unknown outlets and cross-market sources', async () => {
  const { results, calls } = await discover(feed(item({ source: 'https://unknown.example' }), item({ source: 'https://nypost.com' }), item(), item({ link: `${wrapper}2` })), {}, async url => {
    if (url === wrapper) throw new Error('timeout');
    return page;
  });
  assert.equal(results.length, 1);
  assert.equal(calls.length, 3);
});

test('checks shared-domain outlets against the resolved article edition', async () => {
  const xml = feed(item({ source: 'https://www.timeout.com' }));
  const london = await discover(xml, {}, async () => ({ finalUrl: 'https://www.timeout.com/london/theatre/catarina-review', content: '' }));
  assert.equal(london.results[0].outletId, 'timeout-london');
  const ny = await discover(xml, {}, async () => ({ finalUrl: 'https://www.timeout.com/newyork/theater/catarina-review', content: '' }));
  assert.deepEqual(ny.results, []);
});

test('limits redirect work to twelve distinct wrappers per show per cycle', async () => {
  const { calls } = await discover(feed(...Array.from({ length: 36 }, (_, i) => item({ link: `${wrapper}${i}` }))), {}, async () => ({ content: '' }));
  assert.equal(calls.length, 13);
});

test('rotates batches so duplicate nationals do not starve later items on subsequent polls', async () => {
  const xml = feed(...Array.from({ length: 24 }, (_, i) => item({ link: `${wrapper}${i}` })));
  const first = await discover(xml, {}, async () => ({ content: '' }));
  const next = await discover(xml, { now: new Date(now.getTime() + 15 * 60000) }, async () => ({ content: '' }));
  const wrappers = new Set(first.calls.slice(1).map(c => c.url));
  assert.equal(next.calls.slice(1).filter(c => wrappers.has(c.url)).length, 0);
  assert.equal(next.calls.length, 13);
});

// Realistic Google News RSS shape (channel metadata, guid, entity-escaped HTML
// description, "<headline> - <Outlet>" titles). One item per filter branch.
const realisticFeed = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<rss xmlns:media="http://search.yahoo.com/mrss/" version="2.0"><channel>
<generator>NFE/5.0</generator><title>"${show.title}" review - Google News</title>
<link>https://news.google.com/search?q=%22Catarina%22+review&amp;hl=en-GB&amp;gl=GB&amp;ceid=GB:en</link>
<language>en-GB</language><webMaster>news-webmaster@google.com</webMaster>
<copyright>2026 Google LLC. All rights reserved.</copyright><lastBuildDate>Tue, 22 Sep 2026 01:58:00 GMT</lastBuildDate>
<description>Google News</description>
<item><title>${show.title} review – a bracing, furious evening - The Guardian</title><link>https://news.google.com/rss/articles/CBMiGuardian?oc=5</link><guid isPermaLink="false">CBMiGuardian</guid><pubDate>Sun, 20 Sep 2026 21:10:00 GMT</pubDate><description>&lt;a href="https://news.google.com/rss/articles/CBMiGuardian?oc=5" target="_blank"&gt;${show.title} review&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font color="#6f6f6f"&gt;The Guardian&lt;/font&gt;</description><source url="https://www.theguardian.com">The Guardian</source></item>
<item><title>${show.title} review: Chilean dark comedy - The Telegraph</title><link>https://news.google.com/rss/articles/CBMiTelegraphA?oc=5</link><guid isPermaLink="false">CBMiTelegraphA</guid><pubDate>Mon, 21 Sep 2026 23:35:00 GMT</pubDate><description>&lt;a href="https://news.google.com/rss/articles/CBMiTelegraphA?oc=5"&gt;review&lt;/a&gt;</description><source url="https://www.telegraph.co.uk">The Telegraph</source></item>
<item><title>${show.title} review: Chilean dark comedy - The Telegraph</title><link>https://news.google.com/rss/articles/CBMiTelegraphAMP?oc=5</link><guid isPermaLink="false">CBMiTelegraphAMP</guid><pubDate>Mon, 21 Sep 2026 23:40:00 GMT</pubDate><description>dup</description><source url="https://www.telegraph.co.uk">The Telegraph</source></item>
<item><title>${show.title} review – Edinburgh fringe run - The Guardian</title><link>https://news.google.com/rss/articles/CBMiGuardianOld?oc=5</link><guid isPermaLink="false">CBMiGuardianOld</guid><pubDate>Fri, 18 Sep 2026 12:00:00 GMT</pubDate><description>old</description><source url="https://www.theguardian.com">The Guardian</source></item>
<item><title>Hamilton review – still the room where it happens - The Guardian</title><link>https://news.google.com/rss/articles/CBMiHamilton?oc=5</link><guid isPermaLink="false">CBMiHamilton</guid><pubDate>Mon, 21 Sep 2026 22:00:00 GMT</pubDate><description>other</description><source url="https://www.theguardian.com">The Guardian</source></item>
</channel></rss>`;

test('realistic feed: keeps post-preview reviews, drops pre-preview, other-show and duplicate items', async () => {
  const targets = {
    'https://news.google.com/rss/articles/CBMiGuardian?oc=5': 'https://www.theguardian.com/stage/2026/sep/20/catarina-review',
    'https://news.google.com/rss/articles/CBMiTelegraphA?oc=5': publisher,
    'https://news.google.com/rss/articles/CBMiTelegraphAMP?oc=5': `${publisher}?utm_source=googlenews&utm_medium=rss#comments`,
  };
  const resolve = async url => {
    const dest = targets[url] || (url.startsWith('https://news.google.com/') ? null : url);
    if (!dest) throw new Error(`unexpected redirect fetch ${url}`);
    return { finalUrl: dest, content: `<link rel="canonical" href="${dest.split(/[?#]/)[0]}"><meta name="author" content="Arifa Akbar">` };
  };
  const parsed = parseGoogleNewsItems(realisticFeed);
  assert.equal(parsed.length, 5, 'channel-level <title>/<link> must not become items');
  assert.equal(parsed[0].sourceUrl, 'https://www.theguardian.com');

  const { results, calls } = await discover(realisticFeed, {}, resolve);
  const urls = results.map(r => r.url).sort();
  // 2026-09-20 is after previewsStartDate (09-19) but before openingDate (09-21):
  // the bound must be previews, not opening night.
  assert.deepEqual(urls, [publisher, 'https://www.theguardian.com/stage/2026/sep/20/catarina-review'].sort());
  assert.ok(results.every(r => r.source === 'google-news-rss' && r.dateSource === 'google-news-rss'));
  assert.equal(results.find(r => r.outletId === 'guardian').publishDate, '2026-09-20');
  // Pre-preview and other-show items are filtered before any redirect fetch.
  assert.ok(!calls.some(c => /CBMiGuardianOld|CBMiHamilton/.test(c.url)));

  // Dedupe against URLs already on file in review-texts (knownUrls).
  const known = await discover(realisticFeed, { knownUrls: new Set([publisher]) }, resolve);
  assert.deepEqual(known.results.map(r => r.outletId), ['guardian']);
});

// Headline shapes copied from the live Google News feed for The Cherry Orchard
// (West End, opened 2026-10-13), where the Telegraph and Independent reviews
// carry no "review" in the headline (BRO-3998).
test('accepts review-free same-show headlines only from opening day to +2 days, never feature shapes', () => {
  const orchard = { title: 'The Cherry Orchard', openingDate: '2026-10-13', previewsStartDate: '2026-10-03' };
  const h = (title, date) => isReviewHeadline({ title, pubDate: new Date(date) }, orchard);
  assert.equal(h('Kristin Scott Thomas is hypnotic in a riveting Cherry Orchard - The Telegraph', '2026-10-13T23:01:00Z'), true);
  assert.equal(h('The Cherry Orchard with Kristin Scott Thomas is very, very funny... until it’s not - The Independent', '2026-10-14T09:04:00Z'), true);
  assert.equal(h('Kristin Scott Thomas is hypnotic in a riveting Cherry Orchard - The Telegraph', '2026-10-16T09:00:00Z'), false, 'day +3 needs the word review');
  assert.equal(h('The Cherry Orchard review at the Harold Pinter Theatre, London - The Stage', '2026-10-20T08:11:00Z'), true);
  assert.equal(h('Kristin Scott Thomas rehearses a new Cherry Orchard - The Times', '2026-10-12T09:00:00Z'), false, 'previews need the word review');
  assert.equal(h("First look at Kristin Scott Thomas in 'The Cherry Orchard' in the West End - London Theatre", '2026-10-13T17:52:03Z'), false);
  assert.equal(h('The Cherry Orchard Reviews: critics praise Kristin Scott Thomas, but split on Stephen Mangan - West End Theatre', '2026-10-14T10:22:32Z'), false);
  assert.equal(h('The 12 best shows to book this autumn — from The Cherry Orchard to Rent - The Times', '2026-10-13T07:00:00Z'), false);
  assert.equal(h('Nina at Battersea Arts Centre Council Chamber, London: searing experience - The Stage', '2026-10-14T10:30:00Z'), false);
});

test('discovers a Telegraph review whose headline omits the word review', async () => {
  const headline = 'Lorca-tinged black comedy grips in Catarina and the Beauty of Killing Fascists - The Telegraph';
  const { results } = await discover(feed(item({ title: headline })));
  assert.equal(results.length, 1);
  assert.equal(results[0].outletId, 'telegraph');
  assert.equal(results[0].url, publisher);
});

test('akaTitles: the press title is searched and matched (Billy Crystal 860 is reviewed as "860")', () => {
  const { searchTitles, googleNewsRssUrl, isReviewHeadline } = createRequire(import.meta.url)('./google-news-rss.js');
  const show = { id: 'billy-crystal-860-2026', title: 'Billy Crystal 860', akaTitles: ['860', 'billy crystal 860', ''], category: 'broadway', openingDate: '2026-10-21' };
  assert.deepEqual(searchTitles(show), ['Billy Crystal 860', '860']);
  assert.equal(new URL(googleNewsRssUrl(show)).searchParams.get('q'), '"Billy Crystal 860" OR "860" review');
  assert.ok(isReviewHeadline({ title: "'860' Broadway Review: Billy Crystal Remembers The Good Stuff And The Bad - Deadline", pubDate: 'Thu, 22 Oct 2026 02:00:00 GMT' }, show));
  assert.ok(!isReviewHeadline({ title: 'New Balance Fresh Foam X 860 v15 Review (2026) - Doctors of Running', pubDate: 'Thu, 22 Oct 2026 02:00:00 GMT' }, show));
  assert.ok(isReviewHeadline({ title: '860: Billy Crystal Brings Down the House - New York Stage Review', pubDate: 'Thu, 22 Oct 2026 02:00:00 GMT' }, show));
  assert.equal(new URL(googleNewsRssUrl({ title: 'Hamlet', category: 'broadway' })).searchParams.get('q'), '"Hamlet" review');
});

// BRO-6589: HTTP decode first, Playwright wrapper wait only as the fallback.
const { decodeGoogleNewsLink, fetchGoogleNewsFeed, wrapperId, parseDecodeParams, parseBatchResponse } = require('./google-news-decode');

test('a decoded wrapper skips the Playwright wait and still fetches the article for the byline', async () => {
  const { results, calls } = await discover(feed(item()), { decodeImpl: async () => publisher });
  assert.equal(results[0].url, publisher);
  assert.equal(results[0].criticName, 'Dominic Cavendish');
  assert.ok(!calls.some(c => c.url === wrapper), 'wrapper must not be opened in Playwright');
  assert.ok(calls.some(c => c.url === publisher && c.options.fast));
});

test('a decoded URL on the wrong domain falls back to the Playwright wrapper path', async () => {
  const { results, calls } = await discover(feed(item()), { decodeImpl: async () => 'https://evil.example/review' });
  assert.equal(results[0].url, publisher);
  assert.ok(calls.some(c => c.url === wrapper && c.options.playwrightWaitForSelector));
});

test('decode stops for the batch after two straight misses', async () => {
  let decodes = 0;
  const links = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(x => item({ link: `${wrapper}${x}` }));
  await discover(feed(...links), { decodeImpl: async () => { decodes++; return null; } });
  // Three workers can each start one decode before the second miss lands.
  assert.ok(decodes >= 2 && decodes <= 3, `decodes=${decodes}`);
});

test('resolves items three at a time and keeps feed order in the results', async () => {
  let inFlight = 0, peak = 0;
  const pubs = ['a', 'b', 'c', 'd', 'e'].map(x => publisher.replace('catarina-review', `review-${x}`));
  const xml = feed(...pubs.map((_, i) => item({ link: `${wrapper}${i}` })));
  const { results } = await discover(xml, { decodeImpl: async link => pubs[Number(link.slice(-1))] }, async url => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 20));
    inFlight--;
    return { content: `<link rel="canonical" href="${url}">`, finalUrl: url };
  });
  assert.equal(peak, 3);
  assert.deepEqual(results.map(r => r.url), pubs);
});

test('google-news-decode parses Google article params and batchexecute replies', async () => {
  assert.equal(wrapperId('https://news.google.com/rss/articles/CBMiAU_yqL-x?oc=5'), 'CBMiAU_yqL-x');
  assert.equal(wrapperId('https://evil.example/rss/articles/CBMi'), null);
  assert.deepEqual(parseDecodeParams('<c-wiz data-n-a-sg="SIG" data-n-a-ts="1761800000">'), { sg: 'SIG', ts: 1761800000 });
  assert.equal(parseDecodeParams('<html></html>'), null);
  const reply = `)]}'\n\n[["wrb.fr","Fbv4je","[\\"garturlres\\",\\"${publisher}\\",1]",null,null,null,"generic"]]`;
  assert.equal(parseBatchResponse(reply), publisher);
  assert.equal(parseBatchResponse(')]}\'\n[["er",null]]'), null);
  assert.equal(parseBatchResponse('not json'), null);

  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (!init.method) return { ok: true, text: async () => '<div data-n-a-sg="SIG" data-n-a-ts="17"></div>' };
    return { ok: true, text: async () => reply };
  };
  assert.equal(await decodeGoogleNewsLink('https://news.google.com/rss/articles/CBMiabc?oc=5', { fetchImpl }), publisher);
  assert.ok(seen.every(c => c.init.signal), 'every request carries a timeout signal');
  assert.match(decodeURIComponent(seen[1].init.body), /Fbv4je/);
  assert.equal(await decodeGoogleNewsLink('https://news.google.com/rss/articles/CBMiabc', { fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await decodeGoogleNewsLink('https://news.google.com/rss/articles/CBMiabc', { fetchImpl: async () => { throw new Error('reset'); } }), null);
});

test('the feed is read over plain HTTP first and through fetchPage only when that fails', async () => {
  const xml = feed(item());
  const viaHttp = await discover('', { feedImpl: async () => xml });
  assert.equal(viaHttp.results.length, 1);
  assert.ok(!viaHttp.calls.some(c => c.url.includes('/rss/search?')), 'no Playwright feed fetch when HTTP worked');
  const viaPage = await discover(xml, { feedImpl: async () => null });
  assert.equal(viaPage.results.length, 1);
  assert.ok(viaPage.calls.some(c => c.url.includes('/rss/search?')));

  const ok = { ok: true, text: async () => xml };
  assert.equal(await fetchGoogleNewsFeed('https://news.google.com/rss/search?q=x', { fetchImpl: async () => ok }), xml);
  assert.equal(await fetchGoogleNewsFeed('https://evil.example/rss', { fetchImpl: async () => ok }), null);
  assert.equal(await fetchGoogleNewsFeed('http://news.google.com/rss/search?q=x', { fetchImpl: async () => ok }), null);
  assert.equal(await fetchGoogleNewsFeed('https://news.google.com/rss/search?q=x', { fetchImpl: async () => ({ ok: true, text: async () => '<html>consent</html>' }) }), null);
  assert.equal(await fetchGoogleNewsFeed('https://news.google.com/rss/search?q=x', { fetchImpl: async () => ({ ok: false }) }), null);
  // An empty feed is still a feed: no fallback to the slow Playwright fetch.
  const empty = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>';
  assert.equal(await fetchGoogleNewsFeed('https://news.google.com/rss/search?q=x', { fetchImpl: async () => ({ ok: true, text: async () => empty }) }), empty);
});

test('BRO-6589: an empty feed over HTTP returns no candidates and never opens the browser', async () => {
  let pageCalls = 0;
  const empty = '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title></channel></rss>';
  const results = await discoverGoogleNewsReviews(show, {
    now, feedImpl: async () => empty, decodeImpl: async () => null,
    fetchPageImpl: async () => { pageCalls++; return null; },
  });
  assert.deepEqual(results, []);
  assert.equal(pageCalls, 0);
});

// 2026-11-17: The New York Sun headlined its Blue Man Group review "A Blue Streak
// of Staleness". The title-quoted query never returned it and the headline test
// would have dropped it; only a recency feed on the base title surfaced it.
test('headline-free review: recency feed on the base title, kept only when the article names the show', async () => {
  const { baseSearchTitle, googleNewsRecencyUrl } = require('./google-news-rss');
  const bmg = { id: 'blue-man-group-a-new-holiday-surprise-2026', title: 'Blue Man Group “A New Holiday Surprise”', category: 'broadway', openingDate: '2026-11-17', previewsStartDate: '2026-11-12' };
  assert.equal(baseSearchTitle(bmg), 'Blue Man Group');
  assert.equal(baseSearchTitle({ title: 'The Good Thief' }), 'The Good Thief');
  // Generic one-word or short bases are never searched ("August: Osage County", "Art", "CATS: The Jellicle Ball").
  for (const title of ['August: Osage County', 'Art', 'CATS: The Jellicle Ball', '\u201CMASTER HAROLD\u201D\u2026and the boys']) {
    assert.equal(googleNewsRecencyUrl({ ...bmg, title }), null, title);
  }
  assert.equal(new URL(googleNewsRecencyUrl(bmg)).searchParams.get('q'), '"Blue Man Group" when:2d');
  const sunUrl = 'https://www.nysun.com/article/a-blue-streak-of-staleness';
  const pun = (source, title = 'A Blue Streak of Staleness') => `<item><title>${title}</title><link>https://news.google.com/rss/articles/${encodeURIComponent(title + source)}</link><pubDate>Wed, 18 Nov 2026 03:00:00 GMT</pubDate><source url="${source}">Pub</source></item>`;
  const run = (recencyXml, body, decoded = sunUrl) => {
    const resolved = [];
    return discoverGoogleNewsReviews(bmg, {
      now: new Date('2026-11-18T05:00:00Z'),
      feedImpl: async (url) => (/when%3A2d/.test(url) ? recencyXml : feed()),
      decodeImpl: async () => decoded,
      fetchPageImpl: async (url) => { resolved.push(url); return { content: `<link rel="canonical" href="${url}"><p>${body}</p>`, finalUrl: url }; },
    }).then(results => ({ results, resolved }));
  };
  const named = await run(feed(pun('https://www.nysun.com')), 'Blue Man Group: A New Holiday Surprise opened this week.');
  assert.equal(named.results.length, 1);
  assert.equal(named.results[0].outletId, 'new-york-sun');
  assert.equal(named.results[0].url, sunUrl);
  // Same pun headline, a readable article about something else: dropped after resolution.
  assert.equal((await run(feed(pun('https://www.nysun.com')), 'A column about the markets. '.repeat(80))).results.length, 0);
  // Bot checkpoint (unreadable page): dropped, ingest has no strong wrong-show check.
  assert.equal((await run(feed(pun('https://www.nysun.com')), 'Vercel Security Checkpoint')).results.length, 0);
  // Franchise base title only (another Blue Man Group production): dropped.
  assert.equal((await run(feed(pun('https://www.nysun.com')), 'Blue Man Group at Astor Place, reviewed.')).results.length, 0);
  // og:title naming the show counts when the body is a paywall stub.
  const og = await discoverGoogleNewsReviews(bmg, { now: new Date('2026-11-18T05:00:00Z'), feedImpl: async (url) => (/when%3A2d/.test(url) ? feed(pun('https://www.nysun.com')) : feed()), decodeImpl: async () => sunUrl,
    fetchPageImpl: async (url) => ({ content: `<link rel="canonical" href="${url}"><meta property="og:title" content="Blue Man Group: A New Holiday Surprise review"><p>Subscribe to read.</p>`, finalUrl: url }) });
  assert.equal(og.length, 1);
  // A show named only in a related-articles link card does not count (TheaterMania casting news, 2026-11-18).
  assert.equal((await run(feed(pun('https://www.nysun.com')), '<a href="/x">Blue Man Group: A New Holiday Surprise</a> Other news.')).results.length, 0);
  // Casting, tour and opening-night feature headlines are never taken as headline-free reviews.
  for (const headline of ['Zach Grenier Will Star in a New Play', 'Lea Michele and Aaron Tveit Are Hitting The Road With a Concert Tour', 'An Exclusive Look at the Opening-Night Ensemble']) {
    assert.equal((await run(feed(pun('https://www.nysun.com', headline)), 'Blue Man Group: A New Holiday Surprise')).resolved.length, 0, headline);
  }
  // Headlines that name the show are left to the main review query.
  assert.equal((await run(feed(pun('https://www.nysun.com', 'Blue Man Group: A New Holiday Surprise opens tonight')), 'Blue Man Group: A New Holiday Surprise')).resolved.length, 0);
  // At most three headline-free items are resolved per cycle.
  let decodes = 0;
  await discoverGoogleNewsReviews(bmg, { now: new Date('2026-11-18T05:00:00Z'),
    feedImpl: async (url) => (/when%3A2d/.test(url) ? feed(...[1, 2, 3, 4, 5].map(n => pun('https://www.nysun.com', `Pun headline ${n}`))) : feed()),
    decodeImpl: async () => `https://www.nysun.com/article/pun-${++decodes}`,
    fetchPageImpl: async (url) => ({ content: `<link rel="canonical" href="${url}">`, finalUrl: url }) });
  assert.equal(decodes, 3);
  // Tier-3 outlet with a pun headline: never resolved.
  const t3 = await run(feed(pun('https://1minutecritic.com')), 'Blue Man Group', 'https://1minutecritic.com/x/');
  assert.equal(t3.results.length, 0);
  assert.equal(t3.resolved.length, 0);
  // Outside opening day to +2 the recency feed is not read at all.
  let recencyReads = 0;
  await discoverGoogleNewsReviews({ ...bmg, openingDate: '2026-11-10' }, { now: new Date('2026-11-18T05:00:00Z'), feedImpl: async (url) => { if (/when%3A2d/.test(url)) recencyReads++; return feed(); }, decodeImpl: async () => null, fetchPageImpl: async () => ({ content: '' }) });
  assert.equal(recencyReads, 0);
});

test('BRO-8597: culture-guide listicles are never taken as reviews, headline-free or not', () => {
  const { isHeadlineFreeCandidate } = require('./google-news-rss');
  const { isListicleHeadline } = require('./listicle-headline');
  const kidman = { title: 'A Kidman Carol', openingDate: '2026-11-30', previewsStartDate: '2026-11-16' };
  const onOpening = (title) => ({ title, pubDate: new Date('2026-11-30T20:00:00Z') });
  // The real Vulture headline (and its og:title) that was ingested and scored 74.
  for (const t of ['25 Best New TV Shows, Movies, Music, Books (December 2–16) - Vulture',
    '25 Notable New Releases Over the Next Two Weeks - Vulture',
    'Things to do in NYC this week - Time Out', 'What to Watch, Read and See This Weekend',
    'A Kidman Carol and 11 other holiday shows: our picks - New York Post']) {
    assert.equal(isListicleHeadline(t), true, t);
  }
  assert.equal(isHeadlineFreeCandidate(onOpening('25 Best New TV Shows, Movies, Music, Books (December 2–16) - Vulture'), kidman), false);
  assert.equal(isReviewHeadline(onOpening('A Kidman Carol and 11 other holiday shows: our picks - New York Post'), kidman), false);
  // Real reviews stay in, including screen-to-stage headlines naming TV and film.
  for (const t of ['A Kidman Carol review: a Scrooge for awards season - 1 Minute Critic',
    "'A Kidman Carol' Off Broadway Review: Nicole and Cate Blanchett Conjure Up 3 Christmas Nightmares in an AMC Theater - TheWrap",
    'Stranger Things review: TV magic and movie thrills on Broadway',
    'Kristin Scott Thomas is hypnotic in a riveting Cherry Orchard - The Telegraph',
    'A Blue Streak of Staleness - The New York Sun']) {
    assert.equal(isListicleHeadline(t), false, t);
  }
});

test('BRO-8597: the RSS feed collector shares the listicle guard, and praise wording stays a review', () => {
  const { isListicleHeadline } = require('./listicle-headline');
  const { openingWindowFeedAccepts } = require('./rss-discovery');
  const item = (title) => ({ title, link: 'https://example.com/x', pubDate: new Date('2026-11-30T20:00:00Z') });
  assert.equal(openingWindowFeedAccepts(item('25 Best New TV Shows, Movies, Music, Books, including A Kidman Carol'), 'A Kidman Carol', '2026-11-30'), false);
  assert.equal(openingWindowFeedAccepts(item('A Kidman Carol review: a Scrooge for awards season'), 'A Kidman Carol', '2026-11-30'), true);
  assert.equal(isListicleHeadline('Review: Maybe Happy Ending is the best new musical of the season'), false);
});

test('BRO-8597: a show whose own title looks like a list is still judged on the rest of the headline', () => {
  const { isListicleHeadline } = require('./listicle-headline');
  assert.equal(isListicleHeadline('10 Things I Hate About You review: a sweet teen musical', ['10 Things I Hate About You']), false);
  assert.equal(isListicleHeadline('Review: Krapp’s Last Tape/Godot’s To-Do List', ['Krapp’s Last Tape/Godot’s To-Do List']), false);
  assert.equal(isListicleHeadline('A Kidman Carol and 11 other holiday shows: our picks', ['A Kidman Carol']), true);
});

test('BRO-8597 review follow-up: guide wording and two media words never drop a review headline', () => {
  const { isListicleHeadline } = require('./listicle-headline');
  assert.equal(isListicleHeadline('Our Town review: recommendations welcome'), false);
  assert.equal(isListicleHeadline('Back to the Future: the movie and its music, reborn on stage', ['Back to the Future']), false);
  assert.equal(isListicleHeadline('Television and film stars light up a new Cherry Orchard'), false);
  assert.equal(isListicleHeadline('Holiday guide: books, movies, TV and theater to enjoy'), true);
});

test('BRO-8597: show titles with regex characters or under 3 letters are handled safely', () => {
  const { isListicleHeadline } = require('./listicle-headline.js');
  // Metacharacters in a show title are escaped, not treated as a pattern.
  assert.equal(isListicleHeadline('Kimberly Akimbo? review: a sweet return', ['Kimberly Akimbo?']), false);
  assert.equal(isListicleHeadline('Hadestown (Original) and 9 other holiday shows: our picks', ['Hadestown (Original)']), true);
  // A one- or two-letter title is never stripped, so it cannot hide the media words.
  assert.equal(isListicleHeadline('Oh: the week in TV, movies, music and books', ['Oh']), true);
});

test('BRO-8597: a show listed among others, or a weekly digest, is a round-up even with "review" in it', () => {
  const { isListicleHeadline } = require('./listicle-headline.js');
  const t = ['A Kidman Carol'];
  assert.equal(isListicleHeadline('A Kidman Carol and 11 other holiday shows to see', t), true);
  assert.equal(isListicleHeadline('Weekend review: new releases in movies, music and books', t), true);
  assert.equal(isListicleHeadline('The week in review: A Kidman Carol, Wicked and more', t), true);
  // Real reviews stay accepted.
  assert.equal(isListicleHeadline('A Kidman Carol review: Nicole Kidman haunts Dickens', t), false);
  assert.equal(isListicleHeadline('A Kidman Carol is a gift that keeps on giving', t), false);
});

test('BRO-8597: spelled-out counts, kicker prefixes and seasonal lists are round-ups', () => {
  const { isListicleHeadline } = require('./listicle-headline.js');
  for (const h of ['Ten Best Plays to See in New York This Fall', 'Theater Guide: 10 Best Shows to See Right Now',
    '10 Fall Shows to See in New York', 'Holiday shows to see in New York this December']) {
    assert.equal(isListicleHeadline(h, ['A Kidman Carol']), true, h);
  }
  for (const h of ['Review: Two Strangers (Carry a Cake Across New York) is a delight', 'Review: Ten Best Friends sings',
    'Theater review: a fall season opener worth seeing']) {
    assert.equal(isListicleHeadline(h, []), false, h);
  }
});

test('BRO-8597: outlet names, years and play titles from the 15k-headline sweep stay accepted', () => {
  const { isListicleHeadline } = require('./listicle-headline.js');
  for (const h of ['New York Theatre Guide - A Kidman Carol', 'Vegas Theatre Guide - The Notebook: Three Allies, Three Noahs, One Good Cry',
    "Miss Julie 1925 New Year's! - The Front Row Center", "Krapp's Last Tape / Godot's To-Do List"]) {
    assert.equal(isListicleHeadline(h, []), false, h);
  }
});

// BRO-8034: "Adriana Mater - English National Opera" was searched with the " - English National Opera" qualifier,
// which no outlet prints: Google News returned none of the Telegraph/Times/Guardian/FT reviews that `"Adriana Mater"`
// returns (live, 2026-12-08). FT's headline "Adriana Mater, English National Opera — ..." was also refused as
// "another staging" because it names the company the listing title itself bills.
test('BRO-8034: listing-title qualifier: recency base drops the suffix; own company is not another staging', () => {
  const { googleNewsRssUrl, baseSearchTitle, headlineNamesShow } = createRequire(import.meta.url)('./google-news-rss.js');
  const { listingSuffixBase } = createRequire(import.meta.url)('./title-normalization.js');
  const show = { id: 'adriana-mater-english-national-opera-west-end-2026', title: 'Adriana Mater - English National Opera', category: 'west-end', akaTitles: [] };
  // Not widened to "Adriana Mater": the headline check would refuse every result (dash mains need akaTitles,
  // show-names.js mainTitleSplit), live-checked 2026-12-08: discoverGoogleNewsReviews found 0 either way.
  assert.equal(new URL(googleNewsRssUrl(show)).searchParams.get('q'), '"Adriana Mater - English National Opera" review');
  assert.equal(baseSearchTitle(show), 'Adriana Mater');
  assert.equal(headlineNamesShow('Adriana Mater, English National Opera — a tough-minded portrayal of war and sexual violence', show), true);
  // The dash main alone is NOT the show's identity here (show-names.js mainTitleSplit: dash/colon mains need an
  // explicit akaTitles entry), so the query widening does not widen what the headline check accepts.
  assert.equal(headlineNamesShow('Adriana Mater review — a UK first for a powerful opera about rape and war', show), false);
  const { searchTitles } = createRequire(import.meta.url)('./google-news-rss.js');
  assert.deepEqual(searchTitles(show), ['Adriana Mater - English National Opera']);
  assert.equal(headlineNamesShow('Adriana Mater, Opera North review — a different staging', show), false, 'another company is still another staging');
  assert.equal(listingSuffixBase('Buddy - The Buddy Holly Story'), null, 'a one-word base is too generic to search alone');
  assert.equal(listingSuffixBase('2:22 - A Ghost Story'), null);
  assert.equal(listingSuffixBase('Spider-Man'), null, 'an unspaced hyphen is part of the title');
  assert.equal(listingSuffixBase('Dog Man - The Musical'), 'Dog Man');
});

test('the publisher suffix on a Google News title never counts as the show name (BRO-8871)', () => {
  const { isHeadlineFreeCandidate } = require('./google-news-rss');
  const show = { id: 'the-conversation-off-broadway-2026', title: 'The Conversation', openingDate: '2026-12-07', category: 'off-broadway' };
  const conv = (title) => ({ title: `${title} - The Conversation`, sourceName: 'The Conversation', pubDate: new Date('2026-12-07T12:00:00Z') });
  for (const t of [
    'Soon the tax office will have to tell businesses more about how it uses AI – but there’s a catch',
    'Turmeric supplements have little to no effect on knee pain or function, a major new review has found',
    'Murray-Darling review finds reforms are making a difference but climate change is a threat',
  ]) {
    assert.equal(isReviewHeadline(conv(t), show), false, t);
    assert.equal(isHeadlineFreeCandidate(conv(t), show), false, t);
  }
  // A real review of the show, from any publisher, still passes.
  const real = { title: 'Review: The Conversation Is a Taut Two-Hander - TheaterMania', sourceName: 'TheaterMania', pubDate: new Date('2026-12-08T02:00:00Z') };
  assert.equal(isReviewHeadline(real, show), true);
  assert.equal(isReviewHeadline(conv('Review: The Conversation at the Cherry Lane'), show), true);
});

test('the opening-night lane also ignores the " - <Publisher>" suffix (BRO-9604 cousin)', () => {
  const src = fs.readFileSync(new URL('./opening-night-lane/discovery.js', import.meta.url), 'utf8');
  assert.match(src, /headlineNamesShow\(headlineWithoutPublisher\(/);
  assert.doesNotMatch(src, /headlineNamesShow\(title, show\)/);
});
