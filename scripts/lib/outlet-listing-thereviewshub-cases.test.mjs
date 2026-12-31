// BRO-7821: every Reviews Hub review the first pass lost between 2026-10-29 and 2026-12-20, replayed through the
// poller's whole filing decision (decideFiling), in the opening-window run and the daily run. Each fix so far had a test
// of its own rule only, and the class came back twice through a different rule (venue-only match, opening window, house
// veto, filename slot). A change to any of them that loses one of these reviews again fails here.
// Headlines, post times and show rows are the real ones: the site's own, and shows.json as it stood when the review went
// up (Cirque Alice: when its row was added, 2026-12-20). The seventh case, Global Majority, was posted 08:51 UTC and swept
// 09:43 while the window run was still reading: a race, so the last test holds the grader to not counting it.
// The Jack and the Beanstalk filename collision after this decision: outlet-listing-collision-byline.test.mjs.
// Run: node --test scripts/lib/outlet-listing-thereviewshub-cases.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const row = (id, title, venue, status, previewsStartDate, openingDate, closingDate, category = 'off-west-end') =>
  ({ id, title, venue, status, previewsStartDate, openingDate, closingDate, category, market: 'west-end', cast: [], creativeTeam: [] });
const CASES = [
  { show: row('ceilidh-the-musical-off-west-end-2026', 'Ceilidh The Musical', 'Shoreditch Town Hall', 'open', '2026-10-22', '2026-10-22', '2026-11-13'),
    headline: 'Ceilidh – Shoreditch Town Hall, London', slug: 'ceilidh-shoreditch-town-hall-london', posted: '2026-11-01T19:58:45Z' },
  { show: row('the-lives-of-others-west-end-2026', 'The Lives of Others', 'Adelphi Theatre', 'open', '2026-10-14', '2026-10-29', '2027-01-09', 'west-end'),
    headline: 'The Lives of Others – Adelphi Theatre, London', slug: 'the-lives-of-others-adelphi-theatre-london', posted: '2026-11-02T21:11:57Z' },
  { show: row('nero-off-west-end-2026', 'Nero', 'Southwark Playhouse', 'open', '2026-11-02', '2026-11-06', '2026-12-05'),
    headline: 'Nero- Southwark Playhouse Elephant, London', slug: 'nero-southwark-playhouse-elephant-london', posted: '2026-11-08T09:59:05Z' },
  { show: row('top-gunchained-off-west-end-2026', 'Top Gunchained', "Wilton's Music Hall", 'previews', '2026-11-16', null, '2026-11-21'),
    headline: 'Top Gunchained – Wilton’s Music Hall, London', slug: 'top-gunchained-wiltons-music-hall-london', posted: '2026-11-17T22:00:11Z' },
  { show: row('jack-and-the-beanstalk-off-west-end-2026', 'Jack and The Beanstalk', 'Hackney Empire', 'open', '2026-11-21', '2026-12-03', '2027-01-10'),
    headline: 'Jack and the Beanstalk – Hackney Empire, London', slug: '26-jack-and-the-beanstalk-hackney-empire-london-2', posted: '2026-12-04T17:12:48Z' },
  { show: row('global-majority-off-west-end-2026', 'Global Majority', 'Bush Theatre', 'open', '2026-11-25', '2026-11-25', '2027-01-16'),
    headline: 'Global Majority – Bush Theatre, London', slug: 'global-majority-bush-theatre-london', posted: '2026-12-04T08:51:07Z' },
  { show: row('cirque-alice-west-end-2026', 'Cirque Alice', 'Royal Festival Hall', 'open', '2026-12-12', '2026-12-15', '2027-01-03', 'west-end'),
    headline: 'Cirque Alice – Southbank Centre London.', slug: 'cirque-alice-southbank-centre-london', posted: '2026-12-16T18:27:39Z', readAt: '2026-12-20T17:00:00Z' },
];

// Fixture registry, not live core data (BRO-8107 live-data lane).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture(CASES.map((c) => c.show)));
require('./show-names').setPressNameShows([]);
const ow = require('./outlet-opening-window.js');
const og = require('./opening-grade.js');
const { decideFiling } = require('./outlet-item-filing.js');
const { confirmOnPage, OUTLET_STRATEGY_CONFIG } = require('../outlet-listing-poller.js');

// The thinnest page: headline and body. Cirque Alice's real one also names the Royal Festival Hall; this one does not.
const page = (c) => `<html><head><title>${c.headline} - The Reviews Hub</title></head><body><h1>${c.headline}</h1><div class="entry-content"><p>${c.show.title} is reviewed here. ${'The company plays it with real conviction. '.repeat(30)}</p></div></body></html>`;

async function filedTo(c, { win, headline = c.headline, slug = c.slug, html = page(c) }) {
  const now = Date.parse(c.readAt || c.posted) + 3600e3;
  const allShows = [c.show];
  const activeShows = win ? ow.selectWindowShows(allShows, now) : allShows;
  const { matchedShows } = await decideFiling(
    { url: `https://www.thereviewshub.com/${slug}/`, headline, publishDate: c.posted.slice(0, 10), description: '' },
    {
      outletId: 'thereviewshub', outletCfg: OUTLET_STRATEGY_CONFIG.thereviewshub, win, activeShows, feedPool: activeShows,
      lateShows: win ? ow.selectLateWindowShows(allShows, now) : [], liveShows: allShows, allShows, now, log: () => {},
      confirm: (url, candidates, { lateOnly, ...o }) => confirmOnPage(url, candidates,
        { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }, { ...o, fetcher: async () => html }),
    });
  return matchedShows.map((s) => s.id);
}

for (const c of CASES) {
  for (const win of [true, false]) {
    test(`${c.show.title}: the ${win ? 'opening-window' : 'daily'} run files The Reviews Hub's review`, async () => {
      assert.deepEqual(await filedTo(c, { win }), [c.show.id]);
    });
  }
}

test('the same titles at another house are still not filed', async () => {
  const at = (id) => CASES.find((c) => c.show.id.startsWith(id));
  for (const [c, headline, slug] of [
    [at('jack'), 'Jack and the Beanstalk – Emerald Theatre, London', 'jack-and-the-beanstalk-emerald-theatre-london'],
    [at('jack'), 'Jack and the Beanstalk – Kings Theatre, Portsmouth', 'jack-and-the-beanstalk-kings-theatre-portsmouth'],
    [at('cirque'), 'Cirque Alice – Leeds Grand Theatre', 'cirque-alice-leeds-grand-theatre'],
  ]) for (const win of [true, false]) assert.deepEqual(await filedTo(c, { win, headline, slug, html: page({ ...c, headline }) }), [], `${headline} (win=${win})`);
});

test('a dash headline may name the building a stage is in, and nothing looser', () => {
  const { headlineIsTitleAtVenue, pageConfirmsShow, findMatchingShows } = require('./outlet-listing-helpers.js');
  const kin = row('kin-off-west-end-2026', 'Kin', 'Dorfman Theatre', 'open', '2026-12-01', '2026-12-08', '2027-01-20');
  assert.equal(headlineIsTitleAtVenue('Kin – National Theatre, London', kin), true);
  assert.equal(headlineIsTitleAtVenue('Kin – National Theatre', kin), true);
  // Nero's cousin: a short title with no credits on file, at a stage.
  assert.deepEqual(findMatchingShows('Kin – National Theatre, London', '/kin-national-theatre-london/', [kin], '', { publishDate: '2026-12-09', nowMs: Date.parse('2026-12-09T12:00:00Z') }).map((s) => s.id), [kin.id]);
  for (const h of ['Kin – National Theatre of Scotland', 'Kin – National Theatre, Washington', 'Kin – National Theatre, New York', 'Kin – National Theatre extends run', 'Next of Kin – National Theatre, London', 'Kin – Young Vic, London'])
    assert.equal(headlineIsTitleAtVenue(h, kin), false, h);
  // The page check: the building in the headline counts, a building only mentioned on the page does not.
  const text = 'Kin is a tense evening. The writer was last seen at the National Theatre.';
  assert.equal(pageConfirmsShow(text, kin, { headline: 'Kin – National Theatre, London' }), true);
  assert.equal(pageConfirmsShow(text, kin, { headline: 'Kin – Leeds Playhouse' }), false);
  assert.equal(pageConfirmsShow('Another evening entirely.', kin, { headline: 'Kin – National Theatre, London' }), false);
  // Two stages of one building running the same title: the building cannot say which.
  const lyttelton = { ...kin, id: 'kin-lyttelton-off-west-end-2026', venue: 'Lyttelton Theatre' };
  assert.equal(pageConfirmsShow(text, kin, { headline: 'Kin – National Theatre, London', otherShows: [kin, lyttelton] }), false);
  // Credits on file still decide: a page naming none of them is not confirmed by the building.
  assert.equal(pageConfirmsShow(text, { ...kin, creativeTeam: [{ name: 'Rosalind Quartermaine', role: 'Director' }] }, { headline: 'Kin – National Theatre, London' }), false);
});

test('the grader counts a review the sweep found hours later, not one it found while the first pass was reading', () => {
  // [case, when the sweep found it, its commit, counted as a miss]
  const finds = [
    ['global-majority', '2026-12-04T09:43:54Z', '2026-12-04T09:46:11Z', 0],
    ['top-gunchained', '2026-11-18T12:56:18Z', '2026-11-18T13:12:15Z', 1],
    ['jack-and', '2026-12-05T12:43:59Z', '2026-12-05T12:50:40Z', 1],
    ['the-lives', '2026-11-03T03:54:21Z', '2026-11-03T04:04:36Z', 1],
  ];
  const openings = { 'top-gunchained': '2026-11-17', 'global-majority': '2026-12-03' }; // as corrected after press night
  for (const [prefix, firstSeenAt, at, want] of finds) {
    const c = CASES.find((x) => x.show.id.startsWith(prefix));
    const path = `${c.show.id}/thereviewshub--x.json`;
    const g = og.gradeOpening({
      show: { ...c.show, openingDate: openings[prefix] || c.show.openingDate },
      files: [{ _file: path, outletId: 'thereviewshub', publishDate: c.posted.slice(0, 10), pagePublishedAt: c.posted, firstSeenAt, contentTier: 'complete', fullText: 'A thoughtful and well acted evening at the theatre. '.repeat(30) }],
      commits: [{ sha: '76557237aa', at, author: 'github-actions[bot]', email: 'github-actions[bot]@users.noreply.github.com', subject: 'ingest: audit-aggregator-gap auto-ingested review-texts', files: [path], added: [path], deleted: [] }],
      firstPassOutlets: new Set(['thereviewshub']), nowMs: Date.parse(at) + 14 * 86400000,
    });
    assert.equal(og.firstPassMisses([g]).length, want, c.show.id);
  }
});
