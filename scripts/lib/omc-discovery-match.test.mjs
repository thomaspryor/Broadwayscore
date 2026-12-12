// BRO-7574: One Minute Critic's RSS <title> is an editorial headline that often omits
// the show. The Heart (opened 2026-10-29) was posted as "The hardest-working performer
// in this new musical never takes a bow"; omc-discovery matched the headline only, so
// neither opening-night-poller Layer 2b nor gather-reviews step 1d could ever find it
// and the hourly aggregator-gap sweep ingested it instead. The post's tags and URL
// tags name the show (the URL slug does too, but identity is never read from URLs). Items below are the real posts (headline, link, tags,
// pubDate as served by https://1minutecritic.com/feed/).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const omc = createRequire(import.meta.url)('./omc-discovery.js');

const item = (title, link, pubDate, tags) => `<item><title>${title}</title><link>${link}</link>
<dc:creator><![CDATA[Matthew Wexler]]></dc:creator><pubDate>${pubDate}</pubDate>
${tags.map((t) => `<category><![CDATA[${t}]]></category>`).join('')}</item>`;
const FEED = `<?xml version="1.0"?><rss><channel>
${item('The hardest-working performer in this new musical never takes a bow', 'https://1minutecritic.com/the-heart-musical-roundabout-review/', 'Fri, 30 Oct 2026 18:00:04 +0000', ['Reviews', 'Heidi Blickenstaff', 'Kait Kerrigan', 'new musical', 'The Heart'])}
${item('&#8216;Slanted Floors&#8217; invites you to pull up a chair in a gay couple&#8217;s living room. Stare if you must.', 'https://1minutecritic.com/slanted-floors-apartment-play-review/', 'Tue, 03 Nov 2026 21:14:45 +0000', ['Reviews', 'Billy McEntee', 'Slanted Floors'])}
${item('A life-or-death request puts family loyalty on trial in &#8216;The Visitors&#8217;', 'https://1minutecritic.com/the-visitors-second-stage-off-broadway-review/', 'Sat, 14 Nov 2026 17:06:40 +0000', ['Reviews', 'Celia Keenan-Bolger', 'Second Stage Theater', 'The Visitors'])}
${item('Director Kenny Leon wants to know if you&#8217;d rather be good or great', 'https://1minutecritic.com/kenny-leon-direction-book-review/', 'Thu, 03 Nov 2026 13:43:00 +0000', ['Books', 'book review', 'Kenny Leon'])}
</channel></rss>`;
const fetchFeed = async () => ({ content: FEED });

// Real shows.json rows (title, previewsStartDate, openingDate).
const SHOWS = {
  'the-heart-off-broadway-2026': { title: 'The Heart', category: 'off-broadway', previewsStartDate: '2026-10-08', openingDate: '2026-10-29' },
  'slanted-floors-off-broadway-2026': { title: 'Slanted Floors', category: 'off-broadway', previewsStartDate: '2026-10-20', openingDate: '2026-11-02' },
  'the-visitors-off-broadway-2026': { title: 'The Visitors', category: 'off-broadway', previewsStartDate: '2026-10-21', openingDate: '2026-11-09' },
};
const EXPECT = {
  'the-heart-off-broadway-2026': 'https://1minutecritic.com/the-heart-musical-roundabout-review/',
  'slanted-floors-off-broadway-2026': 'https://1minutecritic.com/slanted-floors-apartment-play-review/',
  'the-visitors-off-broadway-2026': 'https://1minutecritic.com/the-visitors-second-stage-off-broadway-review/',
};

for (const [id, show] of Object.entries(SHOWS)) {
  test(`first pass finds the OMC review of ${show.title} (and only it)`, async () => {
    const hits = await omc.discoverNewReviews(id, show, undefined, { fetchFeed });
    assert.deepEqual(hits.map((h) => h.url), [EXPECT[id]]);
    assert.equal(hits[0].outletId, 'one-minute-critic');
  });
}

test('tag matcher needs the whole title (2+ words); place/person/short-title tags never match', () => {
  assert.equal(omc.tagMatches(['reviews', 'the heart'], 'The Heart'), true);
  assert.equal(omc.tagMatches(["who's holiday"], "Who's Holiday"), true);
  assert.equal(omc.tagMatches(['reviews', 'heart'], 'The Heart'), false); // partial title
  assert.equal(omc.tagMatches(['reviews', 'heidi blickenstaff'], 'The Heart'), false);
  // Tags hold cities, venues and people: one-word titles never match by tag alone.
  assert.equal(omc.tagMatches(['reviews', 'chicago', 'theater wit'], 'Chicago'), false);
  assert.equal(omc.tagMatches(['six'], 'Six'), false);
  assert.equal(omc.tagMatches(['juliet'], '& Juliet'), false);
});

test('a show named for a city is not matched by a review of another show tagged with that city', async () => {
  const feed = `<rss><channel>${item('The Grinch&#8217;s favorite Who is 40, fresh out of the clink', 'https://1minutecritic.com/whos-holiday-chicago-theater-wit-review/', 'Fri, 05 Dec 2026 14:35:12 +0000', ['Reviews', 'Chicago', 'Theater Wit', "Who's Holiday"])}</channel></rss>`;
  const hits = await omc.discoverNewReviews('chicago-x', { title: 'Chicago', category: 'broadway', openingDate: '2026-11-20' }, undefined, { fetchFeed: async () => ({ content: feed }) });
  assert.deepEqual(hits, []);
});
