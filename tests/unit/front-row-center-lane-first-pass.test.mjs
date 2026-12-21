// BRO-7402: Front Row Center's review of 3 off-Broadway openings (Waiting for Lefty 11-02, Parcel from America 11-04,
// Tristan & Yseult 11-04, review up 11-05) was found by the audit-aggregator-gap sweep, not the first pass.
// tests/unit/front-row-center-first-pass.test.mjs guards the 3-hourly listing poller (outlet-listing-poller.js).
// This guards the press-night lane (opening-night-poller.js -> opening-night-lane/discovery.js), which reads the same
// feed on the night: the real lane feed entry, the real rssAdapter and runDiscoveryPass, the real Front Row Center
// headlines and URLs. Lefty fails here if the author-possessive press name (show-names.js authorPossessiveRest,
// BRO-8125) is reverted: Front Row Center titles it "Waiting For Lefty", without "Clifford Odets’".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../../scripts/lib/opening-night-lane/discovery.js');
const { setPressNameShows } = require('../../scripts/lib/show-names.js');
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');

// Fields copied from the real shows.json records, status as on the night (all three have since closed).
const LEFTY = { id: 'clifford-odets-waiting-for-lefty-off-broadway-2026', title: 'Clifford Odets’ Waiting for Lefty', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-02', venue: 'Classic Stage Company', creativeTeam: [{ name: 'Clifford Odets', role: 'Playwright' }] };
const PARCEL = { id: 'parcel-from-america-off-broadway-2026', title: 'Parcel from America', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-04', venue: 'Theatre Row - Theatre Three', creativeTeam: [] };
const TRISTAN = { id: 'tristan-and-yseult-off-broadway-2026', title: 'Tristan & Yseult', status: 'open', category: 'off-broadway', market: 'broadway', openingDate: '2026-11-04', venue: "St. Ann's Warehouse", creativeTeam: [{ name: 'Emma Rice', role: 'Director' }] };
// The regional namesake running at the same time (real record): a press name must not come from it.
const TRISTAN_BATH = { id: 'tristan-and-yseult-royal-bath-regional-2026', title: 'Tristan & Yseult', status: 'open', category: 'regional', market: 'regional', openingDate: '2026-09-18', venue: 'Theatre Royal Bath, Bath' };
const SHOWS = [LEFTY, PARCEL, TRISTAN, TRISTAN_BATH];
process.on('exit', useShowsFixture([...SHOWS]));

const FRC = 'https://thefrontrowcenter.com';
const ITEMS = {
  lefty: { title: 'Waiting For Lefty', link: `${FRC}/2026/11/waiting-for-lefty/`, pubDate: 'Mon, 02 Nov 2026 23:40:00 +0000' },
  parcel: { title: 'Parcel From America The Irish Musical', link: `${FRC}/2026/11/parcel-from-america-the-irish-musical/`, pubDate: 'Thu, 05 Nov 2026 01:15:00 +0000' },
  tristan: { title: 'Tristan and Yseult', link: `${FRC}/2026/11/tristan-and-yseult/`, pubDate: 'Thu, 05 Nov 2026 02:30:00 +0000' },
};
const feedXml = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>The Front Row Center</title>${items
  .map((i) => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('')}</channel></rss>`;

function frcFeed(show) {
  const f = d.defaultLaneFeeds(show).find((x) => x.outletId === 'front-row-center');
  assert.ok(f, `the lane reads no Front Row Center feed for ${show.category}`);
  return f;
}

async function nightPass(show, { feedItems = Object.values(ITEMS), shows = SHOWS } = {}) {
  const feed = frcFeed(show);
  const body = feedXml(feedItems);
  const fetchText = async (u) => {
    if (u === feed.url) return body;
    if (u.startsWith(FRC)) return '<html><body><article>review</article></body></html>';
    throw new Error(`404 ${u}`);
  };
  setPressNameShows(shows);
  try {
    const night = show.openingDate;
    const T0 = Date.parse(`${night}T23:30:00Z`);
    return await d.runDiscoveryPass({ show, night, now: T0 + 3 * 3600e3, startedAt: T0, timeZone: 'America/New_York', fetchText, adapters: [d.rssAdapter({ feeds: [feed] })] });
  } finally { setPressNameShows(null); }
}
const admittedUrls = (r) => (r.admitted || []).map((a) => d.canonicalUrl(a.url));

test('the lane reads the Front Row Center feed for off-Broadway and Broadway shows', () => {
  for (const show of [LEFTY, { ...LEFTY, category: 'broadway' }]) {
    const f = frcFeed(show);
    assert.equal(f.url, `${FRC}/feed`);
    assert.equal(f.retryBlocked, true, 'its direct read is captcha-walled from CI runners: a blocked read must get the paid retry');
  }
});

test('Waiting for Lefty: the bare "Waiting For Lefty" item is admitted on its night (author-possessive press name)', async () => {
  const r = await nightPass(LEFTY);
  assert.deepEqual(admittedUrls(r), ['https://thefrontrowcenter.com/2026/11/waiting-for-lefty'], JSON.stringify({ rejected: r.rejected, nearMisses: r.nearMisses }));
  assert.equal(r.admitted[0].outletId, 'front-row-center');
});

test('Waiting for Lefty: no press name when the owner is not on the show creativeTeam', async () => {
  const noTeam = { ...LEFTY, creativeTeam: [] };
  const r = await nightPass(noTeam, { shows: [noTeam, PARCEL, TRISTAN, TRISTAN_BATH] });
  assert.deepEqual(admittedUrls(r), [], 'the rule stays narrow ("Joe Turner\'s Come and Gone" is a character)');
  // Positive control: the identical pass with the author on the team admits the item, so the empty result above is the rule, not the window or the fetch.
  const withTeam = await nightPass(LEFTY);
  assert.equal(admittedUrls(withTeam).length, 1);
});

test('Parcel from America: the subtitled headline is admitted on its night, and only for Parcel', async () => {
  const r = await nightPass(PARCEL);
  assert.deepEqual(admittedUrls(r), [d.canonicalUrl(ITEMS.parcel.link)], JSON.stringify(r.rejected));
});

test('Tristan & Yseult: "Tristan and Yseult" is admitted for the St. Ann\'s production on its night', async () => {
  const r = await nightPass(TRISTAN);
  assert.deepEqual(admittedUrls(r), [d.canonicalUrl(ITEMS.tristan.link)], JSON.stringify(r.rejected));
});
