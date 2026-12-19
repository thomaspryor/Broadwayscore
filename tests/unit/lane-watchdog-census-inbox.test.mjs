// BRO-8672 (Inter Alia, 2026-12-01): the lane watchdog's census found the BWW roundup at 04:49Z listing 9 outlets the
// site lacked, but nothing handed those URLs to the running lane, and the lane's own BWW adapter never found the roundup
// (the homepage did not link it; the show had no stored URL). A person queued the URLs at 04:50Z. These pin both fixes:
//   A. the watchdog appends the census's missing review URLs to the lane inbox, once per URL per night;
//   B. the lane's BWW roundup adapter falls back to the census's own lookup (discoverBwwRoundupUrl).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inbox = require('../../scripts/lib/opening-night-lane/manual-inbox.js');
const feed = require('../../scripts/lib/census-inbox-feed.js');
const { feedCensusAfterTick } = require('../../scripts/lane-watchdog.js');
const d = require('../../scripts/lib/opening-night-lane/discovery.js');

const SHOW = { id: 'inter-alia-2026', title: 'Inter Alia', openingDate: '2026-12-01', category: 'broadway' };
const ROUNDUP = 'https://www.broadwayworld.com/article/Review-Roundup-INTER-ALIA-Opens-on-Broadway-20261201';

// The 9 roundup reviews the live site lacked at the 04:49Z census tick (outlets as the census resolved them).
const MISSING = [
  ['nytimes', 'https://www.nytimes.com/2026/12/01/theater/inter-alia-review.html', 'Jesse Green'],
  ['vulture', 'https://www.vulture.com/article/inter-alia-review-broadway.html', 'Sara Holdren'],
  ['variety', 'https://variety.com/2026/legit/reviews/inter-alia-review-broadway-1236000000/', 'Frank Rizzo'],
  ['nypost', 'https://nypost.com/2026/12/01/entertainment/inter-alia-review/', 'Johnny Oleksinski'],
  ['theatermania', 'https://www.theatermania.com/news/inter-alia-review_1700000/', 'Zachary Stewart'],
  ['timeout-ny', 'https://www.timeout.com/newyork/theater/inter-alia-review', 'Adam Feldman'],
  ['nysr', 'https://nystagereview.com/2026/12/01/inter-alia-review/', 'Frank Scheck'],
  ['ew', 'https://ew.com/inter-alia-broadway-review-12345', 'Shania Russell'],
  ['thewrap', 'https://www.thewrap.com/inter-alia-broadway-review/', 'Robert Hofler'],
].map(([outletId, url, critic]) => ({ outletId, url, critic }));

/** An in-memory inbox with the real pure transitions (manual-inbox addEntries/markStatus). */
function memoryInbox() {
  let state = { leases: {} };
  const adds = [];
  return {
    adds,
    get state() { return state; },
    set state(s) { state = s; },
    ports: {
      readInbox: (show) => inbox.entriesFor(state, show),
      addInbox: (args) => {
        adds.push(args);
        const r = inbox.addEntries(state, { ...args, now: Date.parse('2026-12-01T04:50:00Z') });
        if (r.ok) state = r.state;
        return r;
      },
    },
  };
}

const LANE_TICK = { action: 'wait', leaseLive: true, done: false };
const obsWith = (rows) => ({ liveCount: 2, census: { count: rows.length + 2, missing: rows.map((r) => r.outletId), missingRows: rows } });
const quiet = () => {};

test('A: a leased show with N missing census URLs gets exactly those N in the inbox once; the next tick adds 0', () => {
  const mem = memoryInbox();
  const first = feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING), fallbackDone: false, dryRun: false, ports: mem.ports, log: quiet });
  assert.equal(first.added, 9);
  const entries = inbox.entriesFor(mem.state, SHOW.id);
  assert.deepEqual(entries.map((e) => e.url).sort(), MISSING.map((m) => m.url).sort());
  assert.ok(entries.every((e) => e.addedBy === feed.ADDED_BY && !e.status));
  assert.equal(entries.find((e) => e.outletId === 'nytimes').critic, 'Jesse Green');

  const second = feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING), fallbackDone: false, dryRun: false, ports: mem.ports, log: quiet });
  assert.equal(second.added, 0);
  assert.equal(mem.adds.length, 1, 'the second tick never writes the inbox');
  assert.equal(inbox.entriesFor(mem.state, SHOW.id).length, 9);
});

test('A: a URL the lane rejected (or the drain handled) is never re-added, so it is not re-queued and re-alerted every tick', () => {
  const mem = memoryInbox();
  feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING.slice(0, 2)), fallbackDone: false, ports: mem.ports, log: quiet });
  const [a, b] = inbox.entriesFor(mem.state, SHOW.id);
  mem.state = inbox.markStatus(mem.state, { updates: [{ id: a.id, status: 'rejected', reason: 'wrong night' }, { id: b.id, status: 'drained' }] }).state;
  const again = feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING.slice(0, 3)), fallbackDone: false, ports: mem.ports, log: quiet });
  assert.equal(again.added, 1);
  assert.deepEqual(mem.adds[1].lines.map((l) => l.url), [MISSING[2].url]);
  const statuses = Object.fromEntries(inbox.entriesFor(mem.state, SHOW.id).map((e) => [e.outletId, e.status || 'waiting']));
  assert.deepEqual(statuses, { nytimes: 'rejected', vulture: 'drained', variety: 'waiting' });
});

test('A: nothing is added without a lane on the lease, after a fallback, in a dry run, or with the kill switch', () => {
  const cases = [
    { r: { action: 'wait', leaseLive: false } },
    { r: { action: 'fallback', leaseLive: true, dispatched: true } },
    { r: LANE_TICK, fallbackDone: true },
    { r: LANE_TICK, dryRun: true },
  ];
  for (const c of cases) {
    const mem = memoryInbox();
    const out = feedCensusAfterTick({ show: SHOW, obs: obsWith(MISSING), fallbackDone: false, ...c, ports: mem.ports, log: quiet });
    assert.equal(out.added, 0, JSON.stringify(c));
    assert.equal(mem.adds.length, 0, JSON.stringify(c));
  }
  const mem = memoryInbox();
  const off = feed.feedCensusToInbox({ show: SHOW, laneHoldsLease: true, missing: MISSING, env: { OPENING_NIGHT_LANE_CENSUS_FEED_DISABLED: 'true' }, ports: mem.ports, log: quiet });
  assert.equal(off.added, 0);
  assert.equal(mem.adds.length, 0);
});

test('A: census rows with no URL, the roundup page itself, and repeats are skipped', () => {
  const lines = feed.censusInboxLines({
    missing: [
      { outletId: 'wsj', url: '', critic: 'Charles Isherwood' },
      { outletId: 'bww', url: ROUNDUP },
      MISSING[0], { ...MISSING[0], url: `${MISSING[0].url}#top` },
      { outletId: 'ew', url: MISSING[7].url, critic: 'Unknown' },
    ],
    inboxEntries: [],
  });
  assert.deepEqual(lines, [
    { url: MISSING[0].url, outletId: 'nytimes', critic: 'Jesse Green' },
    { url: MISSING[7].url, outletId: 'ew' },
  ]);
});

test('A: the lane rejecting a census-fed link alerts nobody; a census link that failed, or a person\'s rejected link, still alerts', () => {
  const inbox = require('../../scripts/lib/opening-night-lane/manual-inbox.js');
  const feed = require('../../scripts/lib/census-inbox-feed.js');
  assert.equal(inbox.CENSUS_ADDED_BY, feed.ADDED_BY);
  const base = { id: 'inter-alia-2026|x', addedAt: '2026-12-02T04:00:00Z', url: 'https://x.example/r', show: 'inter-alia-2026' };
  assert.equal(inbox.inboxAlertFor({ ...base, status: 'rejected', addedBy: feed.ADDED_BY }), null);
  assert.ok(inbox.inboxAlertFor({ ...base, status: 'failed', addedBy: feed.ADDED_BY }));
  assert.ok(inbox.inboxAlertFor({ ...base, status: 'rejected', addedBy: 'cli:someone' }));
});

test('A: an inbox that cannot be read or written never throws out of the watchdog tick', () => {
  const logs = [];
  const bad = { readInbox: () => { throw new Error('git fetch failed'); }, addInbox: () => { throw new Error('unreachable'); } };
  assert.equal(feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING), fallbackDone: false, ports: bad, log: (s) => logs.push(s) }).added, 0);
  const noWrite = { readInbox: () => [], addInbox: () => { throw new Error('push rejected'); } };
  assert.equal(feedCensusAfterTick({ show: SHOW, r: LANE_TICK, obs: obsWith(MISSING), fallbackDone: false, ports: noWrite, log: (s) => logs.push(s) }).added, 0);
  assert.ok(logs.some((l) => /inbox read failed/.test(l)) && logs.some((l) => /inbox add failed/.test(l)));
});

// ---- B: the lane's BWW roundup adapter --------------------------------------------------------------------------

const dated = (iso, body = '') => `<script type="application/ld+json">{"@type":"WebPage","datePublished":"${iso}"}</script>${body}`;
const roundupBody = MISSING.slice(0, 3).map((m) => `<p>${m.critic}, <a href="${m.url}">${m.outletId}:</a> A sharp, absorbing evening.</p>`).join('');
const ROUNDUP_HTML = dated('2026-12-01T23:45:00-05:00', `<div class="disnep-area">${roundupBody}</div>`);
const HOME = 'https://www.broadwayworld.com/';
const LISTING = 'https://www.broadwayworld.com/reviews/';
const fetchFrom = (map, asked = []) => async (u) => { asked.push(u); if (!(u in map)) throw new Error(`404 ${u}`); return map[u]; };

test('B: a homepage without the show falls back to discoverBwwRoundupUrl and yields the roundup\'s cited links', async () => {
  const calls = [];
  const adapter = d.bwwRoundupAdapter({ discoverUrl: async (show, opts) => { calls.push({ show: show.id, opts }); return { url: ROUNDUP, candidates: [{ url: ROUNDUP, score: 30 }], via: 'reviews.php-cheap' }; } });
  const map = { [HOME]: '<a href="https://www.broadwayworld.com/article/Something-Else-20261201">x</a>', [ROUNDUP]: ROUNDUP_HTML };
  const out = await adapter.discover({ show: SHOW, fetchText: fetchFrom(map), timeZone: 'America/New_York' });
  assert.deepEqual(out.map((c) => c.url).sort(), MISSING.slice(0, 3).map((m) => d.canonicalUrl(m.url)).sort());
  assert.ok(out.every((c) => c.via === ROUNDUP && c.aggregatorCited && c.aggregatorDate === '2026-12-01'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.skipReviewsPhp, true, 'never the paid Browserbase tier');
});

test('B: the real discoverBwwRoundupUrl finds the roundup on the /reviews/ listing through the lane\'s own fetch', async () => {
  const asked = [];
  const map = {
    [HOME]: '<a href="https://www.broadwayworld.com/article/Something-Else-20261201">x</a>',
    [LISTING]: `<a href="/article/Review-Roundup-Another-Show-20261130">a</a><a href="${ROUNDUP}">Inter Alia</a>`,
    [ROUNDUP]: ROUNDUP_HTML,
  };
  const out = await d.bwwRoundupAdapter().discover({ show: SHOW, fetchText: fetchFrom(map, asked), timeZone: 'America/New_York' });
  assert.equal(out.length, 3);
  assert.equal(asked.filter((u) => u === HOME).length, 1, 'the section page for a Broadway show is the homepage already read');
  assert.ok(asked.includes(LISTING));
});

test('B: a roundup dated at another opening is refused, and a miss is not re-asked every pass', async () => {
  let calls = 0;
  const old = 'https://www.broadwayworld.com/article/Review-Roundup-INTER-ALIA-West-End-20250723';
  const adapter = d.bwwRoundupAdapter({ discoverUrl: async () => { calls++; return { url: old, candidates: [] }; } });
  const asked = [];
  const map = { [HOME]: '', [old]: dated('2025-07-23T22:00:00+01:00', `<div class="disnep-area">${roundupBody}</div>`) };
  for (let i = 0; i < 4; i++) assert.deepEqual(await adapter.discover({ show: SHOW, fetchText: fetchFrom(map, asked) }), []);
  assert.equal(calls, 2, `asked on pass 1 and again after ${d.BWW_DISCOVER_RETRY_PASSES} passes`);
  assert.equal(asked.filter((u) => u === old).length, 1, 'a page dated elsewhere is not fetched again');
});

test('B: once found, the live roundup is re-read every pass, so a review BWW adds later is picked up (review fix)', async () => {
  const adapter = d.bwwRoundupAdapter({ discoverUrl: async () => ({ url: ROUNDUP, candidates: [], via: 'reviews.php-cheap' }) });
  const map = { [HOME]: '', [ROUNDUP]: ROUNDUP_HTML };
  assert.equal((await adapter.discover({ show: SHOW, fetchText: fetchFrom(map), timeZone: 'America/New_York' })).length, 3);
  const later = MISSING.slice(0, 4).map((m) => `<p>${m.critic}, <a href="${m.url}">${m.outletId}:</a> Later.</p>`).join('');
  map[ROUNDUP] = dated('2026-12-01T23:45:00-05:00', `<div class="disnep-area">${later}</div>`);
  const asked = [];
  const out = await adapter.discover({ show: SHOW, fetchText: fetchFrom(map, asked), timeZone: 'America/New_York' });
  assert.equal(out.length, 4, 'the fourth review added after the first read is found');
  assert.ok(asked.includes(ROUNDUP), 'the roundup itself is fetched again');
});

test('B: when the section lists only older roundups, the next try goes to the /reviews/ listing (review fix)', async () => {
  const old = 'https://www.broadwayworld.com/article/Review-Roundup-INTER-ALIA-West-End-20250723';
  const sectionSeen = [];
  const adapter = d.bwwRoundupAdapter({ discoverUrl: async (show, opts) => {
    const sec = await opts.fetchSectionAnchors(show); sectionSeen.push(sec.length);
    return sec.length ? { url: old, candidates: [{ url: old, score: 30 }], via: 'section' } : { url: ROUNDUP, candidates: [], via: 'reviews.php-cheap' };
  } });
  const map = { [HOME]: '<a href="https://www.broadwayworld.com/article/Review-Roundup-Some-Other-Show-20250101">x</a>', [old]: dated('2025-07-23T22:00:00+01:00', '<div class="disnep-area"></div>'), [ROUNDUP]: ROUNDUP_HTML };
  const results = [];
  for (let i = 0; i < d.BWW_DISCOVER_RETRY_PASSES + 1; i++) results.push((await adapter.discover({ show: SHOW, fetchText: fetchFrom(map), timeZone: 'America/New_York' })).length);
  assert.equal(results[0], 0);
  assert.equal(results[results.length - 1], 3, 'tonight\'s roundup is found on the retry');
  assert.deepEqual(sectionSeen.map((n) => n > 0), [true, false], 'the retry skips the section that only had the old roundup');
});

test('B: a lookup that throws is a quiet miss, not an adapter error', async () => {
  const adapter = d.bwwRoundupAdapter({ discoverUrl: async () => { throw new Error('boom'); } });
  assert.deepEqual(await adapter.discover({ show: SHOW, fetchText: fetchFrom({ [HOME]: '' }) }), []);
});

// ---- the census and ingestion read BWW's live-blog roundups (the root of "census rows with no URL") -------------

const rc = require('../../scripts/lib/review-census.js');
const { roundupBlogPostings } = require('../../scripts/lib/bww-roundup-jsonld.js');
const { missingRowsOf } = require('../../scripts/lane-watchdog.js');
const fs = require('node:fs');
const path = require('node:path');
const LIVE_BLOG = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../fixtures/bww-roundup-live-blog/inter-alia-2026-jsonld.json'), 'utf8'));
const liveBlogPage = `<html><script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: 'Review Roundup', articleBody: 'Helen Shaw, The New York Times: Blazing.' })}</script>`
  + `<script type="application/ld+json">${JSON.stringify(LIVE_BLOG)}</script></html>`;

test('census: a live-blog roundup gives one row per review with outlet, critic and URL', () => {
  const rows = rc.parseBwwRoundup(liveBlogPage, 'inter-alia-2026');
  assert.deepEqual(rows.map((r) => [r.outlet, r.critic, r.url]), LIVE_BLOG.liveBlogUpdate.map((u) => [u.headline.split(' - ')[0], u.author.name, u.url]));
  const census = rc.unionCensus([{ source: 'bww-roundup-live', reviews: rows }]);
  assert.ok(census.entries.every((e) => e.url), 'every census entry carries its review URL');
});

test('roundupBlogPostings: top-level BlogPostings pass through unchanged; live-blog updates take "Outlet - Critic"', () => {
  const top = { '@type': 'BlogPosting', author: { name: 'The Guardian - Arifa Akbar' }, url: 'https://www.theguardian.com/x' };
  assert.deepEqual(roundupBlogPostings(top), [top]);
  assert.deepEqual(roundupBlogPostings([{ '@type': 'NewsArticle' }]), []);
  const got = roundupBlogPostings(LIVE_BLOG);
  assert.equal(got.length, LIVE_BLOG.liveBlogUpdate.length);
  assert.equal(got[0].author.name, `${LIVE_BLOG.liveBlogUpdate[0].headline.split(' - ')[0]} - ${LIVE_BLOG.liveBlogUpdate[0].author.name}`);
  assert.equal(got[0].url, LIVE_BLOG.liveBlogUpdate[0].url);
  // An update without "Outlet - " in its headline names no outlet: skipped, never guessed.
  assert.deepEqual(roundupBlogPostings({ '@type': 'LiveBlogPosting', liveBlogUpdate: [{ '@type': 'BlogPosting', headline: 'Untitled', author: { name: 'X' } }] }), []);
});

test('watchdog: a missing outlet with no URL of its own takes the roundup\'s cited links for it (two for a two-critic outlet)', () => {
  const nysr1 = 'https://nystagereview.com/2026/12/01/inter-alia-a-great-performance-beyond-a-reasonable-doubt';
  const nysr2 = 'https://nystagereview.com/2026/12/01/inter-alia-rosamund-pike-tour-de-forces-like-a-banshee';
  const rows = missingRowsOf(
    [{ outletId: 'nysr', critic: 'David Finkle', url: '' }, { outletId: 'deadline', critic: 'Greg Evans', url: '' }, { outletId: 'wsj', critic: 'Unknown', url: '' }],
    [{ outletId: 'nysr', url: nysr1 }, { outletId: 'nysr', url: nysr2 }, { outletId: 'deadline', url: 'https://deadline.com/2026/12/inter-alia-review/' }, { outletId: 'nytimes', url: 'https://www.nytimes.com/x' }],
  );
  assert.deepEqual(rows, [
    { outletId: 'nysr', url: nysr1, critic: '' }, { outletId: 'nysr', url: nysr2, critic: '' },
    { outletId: 'deadline', url: 'https://deadline.com/2026/12/inter-alia-review/', critic: 'Greg Evans' },
    { outletId: 'wsj', url: '', critic: '' },
  ]);
});
