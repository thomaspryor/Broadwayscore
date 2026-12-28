// BRO-7471: the first pass kept missing WhatsOnStage reviews (Off-West End and West End); the
// aggregator-gap sweep filed each one later. Two first-pass causes, one test group each, on the real code:
//   1. every feed stub was filed as critic "Unknown", so it landed on whatsonstage--unknown.json. When that
//      slot already held a flagged WhatsOnStage piece about the show (The Afronauts' "Five reasons you need
//      to see..." promo, rejected not_a_review) the writer refused the real review
//      (flagged-filename-collision, window run 2026-11-24 12:51); the sweep filed it at 13:33.
//      WhatsOnStage's feed names the critic as the first "|" field of the description.
//      (The writer-level halves of these tests read live core data: whatsonstage-first-pass-writer.test.mjs.)
//   2. Nine Night's openingDate was the previews date (2026-11-12) on 2026-11-23, so the opening-window
//      pool left it out when its review went up (14:23); the sweep filed it at 17:19.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseRssFeed, feedItemCritic, FEED_BYLINE_SOURCES } = require('../../scripts/lib/outlet-listing-helpers.js');
const ow = require('../../scripts/lib/outlet-opening-window.js');

// Two items in WhatsOnStage's real feed shape (www.whatsonstage.com/news/feed/, 2026-12-05):
// dc:creator is the uploader, the critic opens the description.
const FEED = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
<item><title>The Afronauts at the Royal Court &#8211; review</title>
<link>https://www.whatsonstage.com/news/the-afronauts-at-the-royal-court-review_1738037/</link>
<dc:creator><![CDATA[tomm]]></dc:creator><pubDate>Tue, 24 Nov 2026 09:57:14 +0000</pubDate>
<description><![CDATA[<p>Sonny Waheed&#124; Mohammed Barrie&#8217;s play runs until 19 December &#124;&#124;London&#124;Royal Court,The Afronauts [...]</p>]]></description></item>
<item><title>Kiln Theatre to stage world premiere of political thriller Damage Control</title>
<link>https://www.whatsonstage.com/news/kiln-theatre-to-stage-world-premiere-of-political-thriller-damage-control_1739125/</link>
<dc:creator><![CDATA[awood]]></dc:creator><pubDate>Fri, 04 Dec 2026 22:09:27 +0000</pubDate>
<description><![CDATA[<p>Alex Wood&#124; Sophie Ellerby&#8217;s play opens in May &#124;&#124;London&#124;Sophie Ellerby [...]</p>]]></description></item>
</channel></rss>`;

test('WhatsOnStage feed items name the critic from the description, never the uploader', () => {
  assert.equal(FEED_BYLINE_SOURCES.whatsonstage, 'description-pipe');
  const [review, news] = parseRssFeed(FEED, new Date('2026-11-01'));
  assert.equal(review.author, 'tomm', 'dc:creator is parsed (and is the uploader, not the critic)');
  assert.equal(feedItemCritic('whatsonstage', review), 'Sonny Waheed');
  assert.equal(feedItemCritic('whatsonstage', news), 'Alex Wood');
  assert.equal(feedItemCritic('whatsonstage', { description: 'Guest Contributor| A promo ||London|x' }), null, 'not a person');
  assert.equal(feedItemCritic('whatsonstage', { description: 'No byline here at all' }), null);
  // Ship-check: only WhatsOnStage's own "<Name>| ... ||<Region>|" shape counts.
  assert.equal(feedItemCritic('whatsonstage', { description: 'Nine Night | Kiln review' }), null);
  assert.equal(feedItemCritic('whatsonstage', { description: 'Edinburgh Fringe| news without the region field' }), null);
});

test('dc:creator is read only for outlets whose feed author is the critic', () => {
  // theater-life's feed credits the editor who posts every critic's review ("Barry Gordin" on Paulanne Simmons' reviews).
  assert.equal(FEED_BYLINE_SOURCES['theater-life'], undefined);
  assert.equal(feedItemCritic('theater-life', { author: 'Barry Gordin', description: '' }), null);
  assert.equal(feedItemCritic('nypost', { author: 'Johnny Oleksinski' }), 'Johnny Oleksinski');
  assert.equal(feedItemCritic('nypost', { author: 'nypost staff' }), null, 'handles are not names');
  assert.equal(feedItemCritic('nypost', {}), null);
});


test('the poller passes the feed byline to its stub writer', () => {
  const src = fs.readFileSync(new URL('../../scripts/outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /feedItemCritic\(outletId, \{ description, author \}\)/);
  assert.match(src, /stubCriticName\(show\.id, outletId, feedCritic, url\)/);
  assert.match(src, /criticName: criticName \|\| 'Unknown'/);
});


test('Nine Night: an openingDate equal to previewsStartDate stays in the opening window as undated', () => {
  const at = Date.parse('2026-11-23T15:11:00Z'); // window run after its WhatsOnStage review (14:23)
  const nineNight = { id: 'nine-night-off-west-end-2026', category: 'off-west-end', status: 'open', openingDate: '2026-11-12', previewsStartDate: '2026-11-12' };
  assert.deepEqual(ow.selectWindowShows([nineNight], at).map((s) => s.id), [nineNight.id]);
  // A real, distinct press night keeps the normal 7-day Off-West End window.
  const dated = { ...nineNight, id: 'dated', openingDate: '2026-11-12', previewsStartDate: '2026-11-04' };
  assert.deepEqual(ow.selectWindowShows([dated], at), []);
  // West End equal dates are a real press night: 11 days past opening is outside its 7-day window.
  // Broadway's are a placeholder too (BRO-8749, front-row-center-first-pass.test.mjs).
  assert.deepEqual(ow.selectWindowShows([{ ...nineNight, category: 'west-end' }], at), []);
  // Closed or announced shows with the same dates gain nothing.
  assert.deepEqual(ow.selectWindowShows([{ ...nineNight, status: 'closed' }], at), []);
});
