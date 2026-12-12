// LIVE-DATA-LANE: drives the real review-file-writer and poller, which read data/critic-registry.json.
// BRO-7471 writer-level checks for whatsonstage-first-pass.test.mjs (pure parsing/window checks live there).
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

const { parseRssFeed, feedItemCritic } = require('../../scripts/lib/outlet-listing-helpers.js');
const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer.js');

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
