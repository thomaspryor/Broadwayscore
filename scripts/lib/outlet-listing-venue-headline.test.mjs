// BRO-8743: The Recs headlines every review "<Show> – <Venue> ★★★★". The first pass missed two of them:
// Speculations (status still "announced", no dates, on its press night) and Fly You Fools (headlined
// "Fly, You Fool"). venueHeadlineMatches is the poller's fallback when no title rule matched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { venueHeadlineMatches, findMatchingShows } = require('./outlet-listing-helpers.js');

// shows.json rows as they stood when the poller read the feed (data repo e56379ab / d0e24ee4).
const speculations = { id: 'speculations-off-west-end-2026', title: 'Speculations', venue: 'Marylebone Theatre', status: 'announced', openingDate: null, previewsStartDate: null, category: 'off-west-end', market: 'west-end' };
const flyYouFools = { id: 'fly-you-fools-off-west-end-2026', title: 'Fly You Fools', venue: 'Southwark Playhouse', status: 'open', openingDate: '2026-11-28', previewsStartDate: '2026-11-25', closingDate: '2027-01-16', category: 'off-west-end', market: 'west-end' };
const ids = (h, shows, pub, extra = {}) => venueHeadlineMatches(h, shows, pub, { nowMs: Date.parse(pub || '2026-11-06') + 86400000, ...extra }).map((s) => s.id);

test('the poller calls the fallback, offering announced shows to it', () => {
  const src = fs.readFileSync(new URL('./outlet-item-filing.js', import.meta.url), 'utf8');
  assert.match(src, /venueHeadlineMatches\(headline, \[\.\.\.showPool, \.\.\.ow\.poolForMarkets\(announcedShows, outletCfg\.markets\)\]/);
});

test('The Recs "Fly, You Fool – Southwark Playhouse ★★★★" files under Fly You Fools', () => {
  const h = 'Fly, You Fool – Southwark Playhouse ★★★★';
  // The title rules alone miss it (this was the first-pass miss).
  assert.deepEqual(findMatchingShows(h, '/fly-you-fool-southwark-playhouse/', [flyYouFools], '', { publishDate: '2026-11-29', nowMs: Date.parse('2026-11-30') }), []);
  assert.deepEqual(ids(h, [flyYouFools], '2026-11-29'), [flyYouFools.id]);
});

test('The Recs "Speculations – Marylebone Theatre ★★★★★" files under the still-announced, undated show', () => {
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [speculations], '2026-11-05'), [speculations.id]);
});

test('an announced show needs its exact title (no loose form) and its own house', () => {
  assert.deepEqual(ids('Speculation – Marylebone Theatre ★★★★★', [speculations], '2026-11-05'), []);
  assert.deepEqual(ids('Speculations – Hampstead Theatre ★★★★★', [speculations], '2026-11-05'), []);
});

test('an announced show with future dates does not take a review outside its run window', () => {
  const future = { ...speculations, previewsStartDate: '2027-05-01', openingDate: '2027-05-08' };
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [future], '2026-11-05'), []);
});

test('loose form: outside the run window, at another venue, or with a news tail does not match', () => {
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [flyYouFools], '2027-06-01'), []);
  assert.deepEqual(ids('Fly, You Fool – Hampstead Theatre ★★★★', [flyYouFools], '2026-11-29'), []);
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse extends run', [flyYouFools], '2026-11-29'), []);
  assert.deepEqual(ids('Fly You Fool review', [flyYouFools], '2026-11-29'), []);
});

test('loose form never changes a word, only a plural s, and needs 2+ words', () => {
  assert.deepEqual(ids('Fly, You Fooled – Southwark Playhouse ★★★★', [flyYouFools], '2026-11-29'), []);
  const nero = { ...flyYouFools, id: 'neros', title: 'Neros' };
  assert.deepEqual(ids('Nero – Southwark Playhouse ★★★★', [nero], '2026-11-29'), []);
});

test('two shows at one house that both qualify: nothing is filed', () => {
  const twin = { ...flyYouFools, id: 'fly-you-fool-other', title: 'Fly You Fool' };
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [flyYouFools, twin], '2026-11-29'), []);
});

test('a recently closed show still matches in its run window (the poller page-confirms closed matches); no publish date never matches', () => {
  assert.deepEqual(ids('Fly, You Fool – Southwark Playhouse ★★★★', [{ ...flyYouFools, status: 'closed' }], '2026-11-29'), [flyYouFools.id]);
  assert.deepEqual(ids('Speculations – Marylebone Theatre ★★★★★', [speculations], null), []);
});

test('RSS and Atom headlines arrive entity-decoded (The Recs writes the dash as &#8211;)', () => {
  const { parseRssFeed } = require('./outlet-listing-helpers.js');
  const rss = `<rss><channel><item><title>Fly, You Fool &#8211; Southwark Playhouse ★★★★</title><link>https://therecs.co.uk/fly-you-fool-southwark-playhouse/</link><pubDate>Sun, 29 Nov 2026 16:24:32 +0000</pubDate></item>
<item><title>We&#8217;ll See &amp; Hear</title><link>https://therecs.co.uk/x/</link><pubDate>Sun, 29 Nov 2026 16:24:32 +0000</pubDate></item></channel></rss>`;
  const items = parseRssFeed(rss, '2026-11-01');
  assert.equal(items[0].headline, 'Fly, You Fool – Southwark Playhouse ★★★★');
  assert.equal(items[1].headline, 'We’ll See & Hear');
  assert.deepEqual(ids(items[0].headline, [flyYouFools], items[0].publishDate), [flyYouFools.id]);
  const atom = `<feed><entry><title>Dogstar &#8211; Hampstead Theatre</title><link rel="alternate" href="https://x.example/d/"/><published>2026-11-10T08:16:59Z</published></entry></feed>`;
  assert.equal(parseRssFeed(atom, '2026-11-01')[0].headline, 'Dogstar – Hampstead Theatre');
});

test('one title, several productions: a market word in the item keeps only that market (radio play, culturesauce 2026-11-23)', () => {
  const { preferNamedMarket } = require('./outlet-listing-helpers.js');
  const bway = { id: 'iawl-2026', title: 'It’s A Wonderful Life: A Live Radio Play', category: 'broadway', market: 'broadway' };
  const il = { id: 'iawl-regional-2025', title: "It's a Wonderful Life - A Live Radio Play", category: 'regional', market: 'regional' };
  const ma = { id: 'iawl-regional-2026', title: 'It’s a Wonderful Life: A Live Radio Play', category: 'regional', market: 'regional' };
  const ob = { id: 'x-ob', title: 'It’s a Wonderful Life: A Live Radio Play', category: 'off-broadway', market: 'broadway' };
  const h = '‘It’s a Wonderful Life: A Live Radio Play’ is a carb-free holiday treat (Broadway review)';
  const ids2 = (shows, hl, slug) => preferNamedMarket(shows, hl, slug).map((s) => s.id);
  assert.deepEqual(ids2([bway, il, ma], h, '/its-a-wonderful-life-radio-play-broadway-review/'), ['iawl-2026']);
  assert.deepEqual(ids2([bway, ob], 'A Live Radio Play', '/its-a-wonderful-life-off-broadway-review/'), ['x-ob']);
  // No market word, two different titles, or no production in the named market: unchanged.
  assert.deepEqual(ids2([bway, il, ma], 'It’s a Wonderful Life: A Live Radio Play review', '/iawl/'), ['iawl-2026', 'iawl-regional-2025', 'iawl-regional-2026']);
  const other = { id: 'other', title: 'Other Show', category: 'regional' };
  assert.deepEqual(ids2([bway, other], h, '/x-broadway-review/'), ['iawl-2026', 'other']);
  assert.deepEqual(ids2([il, ma], h, '/x-broadway-review/'), ['iawl-regional-2025', 'iawl-regional-2026']);
  // A market word in the title, or a regional review mentioning Broadway, is not a "<market> review" phrase.
  const bb = { id: 'bb-bway', title: 'Broadway Bound', category: 'broadway' };
  const bbr = { id: 'bb-reg', title: 'Broadway Bound', category: 'regional' };
  assert.deepEqual(ids2([bb, bbr], 'Broadway Bound – Walnut Street Theatre review', '/broadway-bound-walnut-street/'), ['bb-bway', 'bb-reg']);
  assert.deepEqual(ids2([bway, il], 'It’s a Wonderful Life: A Live Radio Play, heading to Broadway, charms Glenview', '/iawl-glenview-review/'), ['iawl-2026', 'iawl-regional-2025']);
  // A non-ASCII hyphen in "Off‑Broadway review" is still off-Broadway, not Broadway.
  assert.deepEqual(ids2([bway, ob], 'A Live Radio Play (Off\u2011Broadway review)', '/x/'), ['x-ob']);
});

test('undated announced show: needs a review signal, a recent item, and no other row of the title at that house', () => {
  const h = 'Speculations – Marylebone Theatre ★★★★★';
  assert.deepEqual(ids('Speculations – Marylebone Theatre press release', [speculations], '2026-11-05'), []);
  assert.deepEqual(ids('Speculations – Marylebone Theatre', [speculations], '2026-11-05'), []);
  assert.deepEqual(ids(h, [speculations], '2026-11-05', { nowMs: Date.parse('2026-12-20') }), []);
  const earlierRun = { ...speculations, id: 'speculations-off-west-end-2024', status: 'closed', openingDate: '2024-03-01', closingDate: '2024-04-01' };
  assert.deepEqual(ids(h, [speculations], '2026-11-05', { allShows: [speculations, earlierRun] }), []);
  assert.deepEqual(ids('Speculations review – Marylebone Theatre', [speculations], '2026-11-05'), []); // not the <Show> – <Venue> shape
});
