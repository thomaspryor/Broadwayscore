// BRO-7471: the first pass kept missing WhatsOnStage reviews (Off-West End and West End); the
// aggregator-gap sweep filed each one later. Two first-pass causes, one test group each, on the real code:
//   1. every feed stub was filed as critic "Unknown", so it landed on whatsonstage--unknown.json. When that
//      slot already held a flagged WhatsOnStage piece about the show (The Afronauts' "Five reasons you need
//      to see..." promo, rejected not_a_review) the writer refused the real review
//      (flagged-filename-collision, window run 2026-11-24 12:51); the sweep filed it at 13:33.
//      WhatsOnStage's feed names the critic as the first "|" field of the description.
//   2. Nine Night's openingDate was the previews date (2026-11-12) on 2026-11-23, so the opening-window
//      pool left it out when its review went up (14:23); the sweep filed it at 17:19.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');

const AFRONAUTS = { id: 'the-afronauts-west-end-2026', title: 'The Afronauts', category: 'west-end', market: 'west-end', status: 'open', openingDate: '2026-11-23', previewsStartDate: '2026-11-14', venue: 'Royal Court Theatre' };
process.on('exit', useShowsFixture([AFRONAUTS]));

const { parseRssFeed, feedItemCritic, FEED_BYLINE_SOURCES } = require('../../scripts/lib/outlet-listing-helpers.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');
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

test('Afronauts: a flagged whatsonstage--unknown.json slot no longer blocks the first-pass stub', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7471-'));
  try {
    fs.mkdirSync(path.join(dir, AFRONAUTS.id));
    const promo = {
      showId: AFRONAUTS.id, outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName: 'Guest Contributor',
      url: 'https://www.whatsonstage.com/news/five-reasons-you-need-to-see-the-afronauts-at-the-royal-court_1737279/',
      publishDate: '2026-11-18', source: 'submit-review-form',
      rejectedAt: '2026-11-23T00:42:38.517Z', rejectedBy: 'ensemble-scoreability-check', rejectionReason: 'not_a_review',
    };
    fs.writeFileSync(path.join(dir, AFRONAUTS.id, 'whatsonstage--unknown.json'), JSON.stringify(promo, null, 2));
    const [item] = parseRssFeed(FEED, new Date('2026-11-01'));
    const stub = (criticName) => createOrMergeReviewFile(AFRONAUTS.id, {
      outletId: 'whatsonstage', outlet: 'WhatsOnStage', criticName, url: item.url,
      source: 'outlet-listing-poller', publishDate: item.publishDate, fields: { publishDate: item.publishDate },
    }, { reviewTextsDir: dir, knownShowIds: new Set([AFRONAUTS.id]) });

    // What the poller filed before: refused.
    assert.equal(stub('Unknown').reason, 'flagged-filename-collision');
    // What it files now: the feed's critic, under that critic's own slot.
    const res = stub(feedItemCritic('whatsonstage', item) || 'Unknown');
    assert.equal(res.action, 'new', `writer said ${res.action} ${res.reason || ''}`);
    assert.equal(path.basename(res.filepath), 'whatsonstage--sonny-waheed.json');
    const written = JSON.parse(fs.readFileSync(res.filepath, 'utf8'));
    assert.equal(written.url, item.url);
    assert.equal(written.criticName, 'Sonny Waheed');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, AFRONAUTS.id, 'whatsonstage--unknown.json'), 'utf8')).rejectionReason, 'not_a_review', 'the promo record is untouched');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the poller passes the feed byline to its stub writer', () => {
  const src = fs.readFileSync(new URL('../../scripts/outlet-listing-poller.js', import.meta.url), 'utf8');
  assert.match(src, /feedItemCritic\(outletId, \{ description, author \}\)/);
  assert.match(src, /stubCriticName\(show\.id, outletId, feedCritic, url\)/);
  assert.match(src, /criticName: criticName \|\| 'Unknown'/);
});

test('a feed byline whose slot holds another url files as Unknown; a url under any critic counts as filed', () => {
  const poller = require('../../scripts/outlet-listing-poller.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7471b-'));
  try {
    const show = 'nine-night-off-west-end-2026';
    fs.mkdirSync(path.join(dir, show));
    const news = 'https://www.whatsonstage.com/news/nine-night-revival-cast-announced_1734000/';
    const review = 'https://www.whatsonstage.com/news/nine-night-revival-at-the-kiln-theatre-review_1737927/';
    fs.writeFileSync(path.join(dir, show, 'whatsonstage--alex-wood.json'), JSON.stringify({ url: news, criticName: 'Alex Wood', wrongProduction: true }));
    fs.writeFileSync(path.join(dir, show, 'whatsonstage--sophia-a-jackson.json'), JSON.stringify({ url: review, criticName: 'Sophia A Jackson' }));
    // Alex Wood's slot holds a flagged news piece: merging the review into it would lose it.
    assert.equal(poller.stubCriticName(show, 'whatsonstage', 'Alex Wood', 'https://www.whatsonstage.com/news/x-review_1/', dir), 'Unknown');
    assert.equal(poller.stubCriticName(show, 'whatsonstage', 'Alex Wood', news, dir), 'Alex Wood', 'same url: its own slot');
    assert.equal(poller.stubCriticName(show, 'whatsonstage', 'Sarah Crompton', review, dir), 'Sarah Crompton', 'free slot');
    assert.equal(poller.stubCriticName(show, 'whatsonstage', null, review, dir), 'Unknown');
    // The sweep filed the review under the critic's name: the poller must see it as already filed.
    assert.equal(poller.alreadyFiled(show, 'whatsonstage', review, dir), true);
    assert.equal(poller.alreadyFiled(show, 'whatsonstage', 'https://www.whatsonstage.com/news/other-review_2/', dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Nine Night: an openingDate equal to previewsStartDate stays in the opening window as undated', () => {
  const at = Date.parse('2026-11-23T15:11:00Z'); // window run after its WhatsOnStage review (14:23)
  const nineNight = { id: 'nine-night-off-west-end-2026', category: 'off-west-end', status: 'open', openingDate: '2026-11-12', previewsStartDate: '2026-11-12' };
  assert.deepEqual(ow.selectWindowShows([nineNight], at).map((s) => s.id), [nineNight.id]);
  // A real, distinct press night keeps the normal 7-day Off-West End window.
  const dated = { ...nineNight, id: 'dated', openingDate: '2026-11-12', previewsStartDate: '2026-11-04' };
  assert.deepEqual(ow.selectWindowShows([dated], at), []);
  // Broadway / West End equal dates are a real press night (the placeholder pattern is an Off-market one).
  assert.deepEqual(ow.selectWindowShows([{ ...nineNight, category: 'broadway' }], at), []);
  // Closed or announced shows with the same dates gain nothing.
  assert.deepEqual(ow.selectWindowShows([{ ...nineNight, status: 'closed' }], at), []);
});
