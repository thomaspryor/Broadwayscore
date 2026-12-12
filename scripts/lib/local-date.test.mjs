import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { localDateString, publishedStampToLocalDate, tzForUrl } = require('./local-date');

const NYSR = 'https://nystagereview.com/2026/10/15/memoirs/';
const UK = 'https://www.whatsonstage.com/reviews/x';

test('a UTC stamp after midnight is the previous evening in New York (opening night)', () => {
  assert.equal(publishedStampToLocalDate('2026-10-16T02:26:00+00:00', NYSR), '2026-10-15');
  assert.equal(publishedStampToLocalDate('2026-10-16T02:26:00Z', NYSR), '2026-10-15');
  assert.equal(publishedStampToLocalDate('2026-10-16T02:26:00.000Z', NYSR), '2026-10-15');
});
test('a UTC stamp in the daytime keeps its date', () => {
  assert.equal(publishedStampToLocalDate('2026-10-16T14:10:00Z', NYSR), '2026-10-16');
});
test('an explicit local offset is taken verbatim', () => {
  assert.equal(publishedStampToLocalDate('2026-10-15T21:30:00-04:00', NYSR), '2026-10-15');
  assert.equal(publishedStampToLocalDate('2026-10-15T23:59:00+01:00', UK), '2026-10-15');
});
test('date-only and zone-less stamps are calendar dates', () => {
  assert.equal(publishedStampToLocalDate('2026-10-15', NYSR), '2026-10-15');
  assert.equal(publishedStampToLocalDate('2026-10-15T21:30:00', NYSR), '2026-10-15');
});
test('UK hosts use London time: 23:30Z in BST is already the next day', () => {
  assert.equal(tzForUrl(UK), 'Europe/London');
  assert.equal(publishedStampToLocalDate('2026-10-15T23:30:00Z', UK), '2026-10-16');
});
test('Date instants and RFC-822 feed dates convert too', () => {
  assert.equal(localDateString(new Date('Fri, 16 Oct 2026 02:26:00 GMT')), '2026-10-15');
  assert.equal(publishedStampToLocalDate('Fri, 16 Oct 2026 02:26:00 +0000', NYSR), '2026-10-15');
});
test('garbage is null', () => {
  assert.equal(publishedStampToLocalDate('not a date', NYSR), null);
  assert.equal(publishedStampToLocalDate(null, NYSR), null);
});

test('localizeIsoStamp: converts zoned UTC stamps, passes everything else through', () => {
  const { localizeIsoStamp } = require('./local-date');
  assert.equal(localizeIsoStamp('2026-10-16T02:26:00+00:00'), '2026-10-15');
  assert.equal(localizeIsoStamp('2026-10-15T21:30:00-04:00'), '2026-10-15');
  assert.equal(localizeIsoStamp('March 15, 2024'), 'March 15, 2024');
  assert.equal(localizeIsoStamp('2026-10-15'), '2026-10-15');
});

test('UK host detection: UK publishers only, not US sites with a similar word', () => {
  for (const u of ['https://www.telegraph.co.uk/x', 'https://www.theguardian.com/stage/x', 'https://www.whatsonstage.com/x', 'https://www.independent.co.uk/x', 'https://www.thestage.co.uk/x']) assert.equal(tzForUrl(u), 'Europe/London', u);
  for (const u of ['https://www.independent.com/x', 'https://www.telegraph-herald.com/x', 'https://www.thestandard.com/x', 'https://nystagereview.com/2026/10/15/x/', 'https://www.nytimes.com/x']) assert.equal(tzForUrl(u), 'America/New_York', u);
});

test('timezone follows the publisher hostname, not substrings of the URL (BRO-5499 review)', () => {
  for (const u of ['https://www.thetimes.com/culture/x', 'https://www.ft.com/content/x', 'https://www.theartsdesk.com/x']) assert.equal(tzForUrl(u), 'Europe/London', u);
  for (const u of ['https://nashuatelegraph.com/x', 'https://theindependent.com/x', 'https://onthestage.tickets/x']) assert.equal(tzForUrl(u), 'America/New_York', u);
  // winter-or-summer 00:30 UTC at a UK publisher is still the same day; at a NY publisher it is the evening before
  assert.equal(publishedStampToLocalDate('2026-12-02T00:30:00Z', 'https://www.thetimes.com/x'), '2026-12-02');
  assert.equal(publishedStampToLocalDate('2026-12-02T00:30:00Z', 'https://nystagereview.com/x'), '2026-12-01');
});

test('midnight UTC is a date-only value, not an evening', () => {
  assert.equal(publishedStampToLocalDate('2026-10-15T00:00:00+00:00', 'https://x.com/a'), '2026-10-15');
  assert.equal(publishedStampToLocalDate('2026-10-15T00:00:00Z', 'https://x.com/a'), '2026-10-15');
  assert.equal(publishedStampToLocalDate(new Date('Thu, 15 Oct 2026 00:00:00 GMT'), 'https://x.com/a'), '2026-10-15');
});

test('an explicit tz (from the show market) overrides the host', () => {
  const { tzForMarket } = require('./local-date');
  assert.equal(tzForMarket('off-west-end'), 'Europe/London');
  assert.equal(tzForMarket('off-broadway'), 'America/New_York');
  assert.equal(tzForMarket('regional'), null);
  assert.equal(publishedStampToLocalDate('2026-10-15T23:30:00Z', 'https://x.com/a', { tz: 'Europe/London' }), '2026-10-16');
});

test('lenient offsets and hours still convert (+00, single-digit hour); garbage time keeps the date part upstream', () => {
  assert.equal(publishedStampToLocalDate('2026-05-27T02:00:00+00', 'https://x.com/a'), '2026-05-26');
  assert.equal(publishedStampToLocalDate('2026-05-27T2:00:00Z', 'https://x.com/a'), '2026-05-26');
  assert.equal(publishedStampToLocalDate('2026-05-27T21:00:00-04', 'https://x.com/a'), '2026-05-27');
});

test('BRO-7565: Stage and Cinema (Los Angeles) posts convert to Pacific, not Eastern', () => {
  const u = 'https://stageandcinema.com/2026/11/17/radio-galaxy-the-wallis-review/';
  assert.equal(tzForUrl(u), 'America/Los_Angeles');
  // 9:30pm PT Nov 17 = 05:30Z Nov 18: Eastern would give Nov 18 (one day late).
  assert.equal(publishedStampToLocalDate('2026-11-18T05:30:00Z', u), '2026-11-17');
  assert.equal(tzForUrl('https://www.nystagereview.com/x'), 'America/New_York');
});

test('BRO-7565: lookalike and other publisher hosts stay Eastern; Stage and Cinema subdomains go Pacific', () => {
  for (const u of ['https://notstageandcinema.com/x', 'https://stageandcinema.com.evil.example/x', 'https://www.nytimes.com/2026/11/18/theater/x.html']) assert.equal(tzForUrl(u), 'America/New_York', u);
  assert.equal(tzForUrl('https://m.stageandcinema.com/x'), 'America/Los_Angeles');
  assert.equal(tzForUrl('https://www.thestage.co.uk/x'), 'Europe/London');
});

test('BRO-7565: a market tz does not override the Stage and Cinema host zone, but still applies to other hosts', () => {
  const sc = 'https://stageandcinema.com/2022/04/21/bway-review-birthday-candles/';
  assert.equal(publishedStampToLocalDate('2022-04-22T04:30:00Z', sc, { tz: 'America/New_York' }), '2022-04-21');
  assert.equal(publishedStampToLocalDate('2022-04-22T04:30:00Z', 'https://www.nytimes.com/x', { tz: 'America/New_York' }), '2022-04-22');
  assert.equal(publishedStampToLocalDate('2022-04-22T04:30:00Z', 'https://www.nytimes.com/x', { tz: 'Europe/London' }), '2022-04-22');
});

// BRO-7565 (recurrence 2026-12-08): a Minnesota WordPress post at 23:52 Central was stored a day late because
// its UTC article:published_time was converted to Eastern. The page prints the same instant with -05:00.
const { pageOffsetStamps, localTwinDate } = require('./local-date');
const { extractPublishDate } = require('./article-extractor');
const { extractPublishDateDetailed } = require('./html-publish-date');
const MN = 'https://thestagesofmn.com/2025/07/09/kimberly-akimbo-a-musical/';
const MN_HTML = `<html><head><meta property="article:published_time" content="2025-07-10T04:52:10+00:00" />
<script type="application/ld+json">{"@graph":[{"@type":"Article","datePublished":"2025-07-10T04:52:10+00:00"}]}</script></head>
<body><article><time class="entry-date published updated" datetime="2025-07-09T23:52:10-05:00">July 9, 2025</time>
<p>${'Review body. '.repeat(20)}</p></article></body></html>`;

test('BRO-7565: the page own local-offset stamp for the same instant beats the Eastern guess', () => {
  const twins = pageOffsetStamps(MN_HTML);
  assert.deepEqual(twins.map((t) => t.date), ['2025-07-09']);
  assert.equal(publishedStampToLocalDate('2025-07-10T04:52:10+00:00', MN, { twins }), '2025-07-09');
  assert.equal(publishedStampToLocalDate('2025-07-10T04:52:10+00:00', MN), '2025-07-10'); // no page evidence: Eastern, as before
  assert.equal(extractPublishDate(MN_HTML, MN), '2025-07-09');
  assert.equal(extractPublishDateDetailed(MN_HTML, MN).date, '2025-07-09');
});

test('BRO-7565: a local stamp for a different instant (an updated time) is not a twin', () => {
  const html = MN_HTML.replace('2025-07-09T23:52:10-05:00', '2025-07-10T12:19:48-05:00');
  assert.equal(extractPublishDate(html, MN), '2025-07-10');
  assert.equal(localTwinDate(Date.parse('2025-07-10T04:52:10Z'), pageOffsetStamps('x 2025-07-09T23:52:10-05:00 y 2025-07-10T00:52:10-04:00')), null); // twins disagree: abstain
  assert.deepEqual(pageOffsetStamps('2025-07-10T04:52:10+00:00 2025-07-10T04:52:10+0000'), []); // UTC is not a local print
});

test('BRO-7565: a midnight-UTC stamp with a page twin takes the twin day (8pm EDT post)', () => {
  const twins = pageOffsetStamps('<time datetime="2025-07-09T20:00:00-04:00">');
  assert.equal(publishedStampToLocalDate('2025-07-10T00:00:00+00:00', 'https://example.com/x', { twins }), '2025-07-09');
  assert.equal(publishedStampToLocalDate('2025-07-10T00:00:00+00:00', 'https://example.com/x', {}), '2025-07-10');
});

test('BRO-7565 cousin: readaboutstuff.com (a London reviewer) reads UTC stamps on London time', () => {
  assert.equal(publishedStampToLocalDate('2026-08-22T03:08:59+00:00', 'https://readaboutstuff.com/2026/08/22/review-as-you-like-it/'), '2026-08-22');
});
