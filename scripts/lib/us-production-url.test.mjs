// BRO-9180: on 2026-12-29 the "ZERO critic reviews on site" page fired for the Dirty Dancing UK
// tour (BRO-10251). Its only two "discovered reviews" were New York news items about the 2027
// Broadway run: discovery searched "Broadway review" for a UK tour and kept what came back.
// URLs, dates and flags below are the real files at fire time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture: showsFixture } = require('./shows-json-fixture.js');
process.on('exit', showsFixture([])); // the guards under test must not depend on live shows.json
const { isUsProductionUrlForUkShow } = require('./us-production-url.js');
const { validateSerpCandidate } = require('./serp-candidate-validator.js');
const { reviewSearchKeyword } = require('./opening-night-discovery-policy.js');
const { assessShow } = require('./uncollected-strand.js');

const ukTour = { id: 'dirty-dancing-uk-tour-regional-2026', title: 'Dirty Dancing', status: 'open', openingDate: '2026-08-25',
  market: 'regional', category: 'regional', venue: 'Milton Keynes Theatre, Milton Keynes (UK and Ireland Tour)' };
const NEWS = [
  'https://deadline.com/2026/10/dirty-dancing-musical-broadway-lionsgate-1237147780/',
  'https://www.nydailynews.com/2026/10/06/dirty-dancing-broadway-musical/',
  'https://www.nytimes.com/2026/10/06/theater/dirty-dancing-broadway.html',
  'https://www.timeout.com/newyork/news/dirty-dancing-is-finally-boogying-onto-broadway-next-yearwho-should-play-johnny-and-baby-100726',
];
const candidate = (url) => ({ url, title: '', snippet: '' });
const nowMs = Date.parse('2026-12-29T13:33:06Z');
const flagged = (url) => ({ url, fullText: null, contentTier: 'stub', incompleteReason: 'not_attempted', firstSeenAt: '2026-12-29T13:09:05Z',
  wrongProduction: true, wrongProductionNote: `URL-path cross-market: "${new URL(url).pathname}" contains Broadway/tour indicator on London show` });
const files = (...rs) => rs.map((review, i) => ({ file: `f${i}.json`, review }));

test('discovery does not ask for a "Broadway review" of a UK tour or UK regional show', () => {
  assert.equal(reviewSearchKeyword(ukTour), 'review');
  assert.equal(reviewSearchKeyword({ category: 'regional', venue: 'Royal Shakespeare Theatre' }), 'review');
  assert.equal(reviewSearchKeyword({ category: 'regional', venue: 'Goodman Theatre' }), 'Broadway review');
});

test('discovery refuses all four New York news items about the Broadway run', () => {
  for (const url of NEWS) assert.equal(validateSerpCandidate({ show: ukTour, candidate: candidate(url) }).reason, 'cross-market-url', url);
});

test('discovery keeps the five real reviews of the UK tour', () => {
  for (const url of [
    'https://ayoungishperspective.co.uk/2026/10/14/review-dirty-dancing/',
    'https://www.alledinburghtheatre.com/dirty-dancing-playhouse-october-2026-review/',
    'https://www.britishtheatreguide.info/reviews/dirty-dancing-sunderland-empi-26035',
    'https://northwestend.com/dirty-dancing-the-regent-theatre/',
    'https://www.thereviewshub.com/dirty-dancing-sunderland-empire/',
  ]) assert.equal(validateSerpCandidate({ show: ukTour, candidate: candidate(url) }).ok, true, url);
});

test('a UK outlet that mentions Broadway, a Broadway show and an inherited US run are not refused', () => {
  const we = { title: 'Waitress', category: 'west-end', venue: 'Adelphi Theatre' };
  assert.equal(isUsProductionUrlForUkShow(we, 'https://theartsdesk.com/theatre/waitress-adelphi-theatre-review-sweet-if-sometimes-silly-musical-arrives-broadway'), false);
  assert.equal(isUsProductionUrlForUkShow({ ...we, title: 'Come From Away' }, 'https://www.thetimes.com/culture/article/come-from-away-review-the-9-11-musical-moves-from-broadway-to-london-fwz6khf7w'), false);
  assert.equal(isUsProductionUrlForUkShow({ ...ukTour, category: 'broadway', venue: 'Lena Horne Theatre' }, NEWS[0]), false);
  const us = 'https://variety.com/2025/legit/reviews/x-broadway-review-1/';
  assert.equal(isUsProductionUrlForUkShow({ ...we, title: 'X' }, us), true);
  assert.equal(isUsProductionUrlForUkShow({ ...we, title: 'X', priorRuns: [{ venue: 'Broadhurst Theatre, New York', openingDate: '2025-01-01' }] }, us), false);
  assert.equal(isUsProductionUrlForUkShow({ ...we, title: 'Chicago' }, 'https://variety.com/2018/legit/reviews/chicago-review-1/'), false);
});

test('UK outlets on a non-.uk host are never refused on a UK show; Time Out is judged by edition', () => {
  const we = { title: 'Oh, Mary!', category: 'west-end', venue: 'Trafalgar Theatre' };
  for (const url of [
    'https://www.dailymail.com/tvshowbiz/article-1/review-oh-mary-not-glitters-broadway-gold.html',
    'https://www.the-independent.com/arts-entertainment/theatre-dance/reviews/oh-mary-broadway-hit-review-b1.html',
    'https://www.britishtheatreguide.info/reviews/oh-mary-broadway-theatre-12345',
    'https://northwestend.com/oh-mary-on-broadway-tour/',
    'https://www.bbc.com/news/oh-mary-on-broadway-to-london',
    'https://broadwaybaby.com/shows/oh-mary-on-broadway-hit/1',
    'https://www.timeout.com/london/theatre/oh-mary-on-broadway-hit-review',
  ]) assert.equal(isUsProductionUrlForUkShow(we, url), false, url);
  assert.equal(isUsProductionUrlForUkShow(we, 'https://www.timeout.com/newyork/theater/oh-mary-on-broadway-review'), true);
});

test('a British Theatre Guide review from the Broadway Theatre, Catford is kept for the UK tour', () => {
  const url = 'https://www.britishtheatreguide.info/reviews/dirty-dancing-broadway-theatre-26099';
  assert.equal(validateSerpCandidate({ show: ukTour, candidate: candidate(url) }).ok, true);
});

test('a US prior run stored as a bare Broadway house exempts the show', () => {
  const show = { title: 'X', category: 'west-end', venue: 'Adelphi Theatre', priorRuns: [{ venue: 'Broadhurst Theatre', openingDate: '2025-01-01' }] };
  assert.equal(isUsProductionUrlForUkShow(show, 'https://variety.com/2025/legit/reviews/x-broadway-review-1/'), false);
});

test('a UK regional show is a UK target: a Guardian review naming the RSC is kept', () => {
  const show = { id: 'x', title: 'The Constant Wife', category: 'regional', venue: 'Royal Shakespeare Theatre' };
  const url = 'https://www.theguardian.com/stage/2025/jul/02/the-constant-wife-review-swan-theatre-stratford-upon-avon-laura-wade-rsc-rose-leslie';
  assert.equal(validateSerpCandidate({ show, candidate: candidate(url) }).ok, true);
});

test('Broadway news already on file for a UK tour does not page as a blackout', () => {
  const r = assessShow(ukTour, files(flagged(NEWS[1]), flagged(NEWS[3])), { nowMs, siteCount: 0 });
  assert.equal(r.discovered, 0);
  assert.equal(r.totalBlackout, false);
});

test('an unflagged "-broadway.html" slug does not count towards a blackout either', () => {
  const unflagged = { url: NEWS[2], fullText: null, contentTier: 'stub', incompleteReason: 'paywall', firstSeenAt: '2026-12-01T00:00:00Z' };
  const other = { ...unflagged, url: 'https://variety.com/2026/legit/news/dirty-dancing-broadway.html' };
  const r = assessShow(ukTour, files(unflagged, other), { nowMs, siteCount: 0 });
  assert.equal(r.discovered, 0);
  assert.equal(r.totalBlackout, false);
});

test('a slug naming London as well as Broadway is not refused on a London show', () => {
  const we = { title: 'Oh, Mary!', category: 'west-end', venue: 'Trafalgar Theatre' };
  assert.equal(isUsProductionUrlForUkShow(we, 'https://www.nytimes.com/2026/01/06/theater/oh-mary-london-broadway.html'), false);
  assert.equal(isUsProductionUrlForUkShow(we, 'https://variety.com/2026/legit/reviews/oh-mary-review-west-end-on-broadway-hit-1/'), false);
  assert.equal(isUsProductionUrlForUkShow(we, 'https://www.nytimes.com/2026/01/06/theater/oh-mary-broadway.html'), true);
});

test('a UK regional sibling is a London-pool show, so it does not excuse a US cross-market hit', () => {
  const validator = require('./serp-candidate-validator.js');
  const hit = candidate('https://variety.com/2026/legit/reviews/the-gate-review-1/');
  hit.snippet = 'At the Roundabout Theatre.';
  const target = { id: 'gate-we', title: 'The Gate Keeper', category: 'west-end', venue: 'Trafalgar Theatre' };
  const verdict = (sibling) => {
    const restore = showsFixture([target, sibling]);
    validator._resetCachesForTest();
    try { return validator.validateSerpCandidate({ show: target, candidate: hit }).ok; } finally { restore(); validator._resetCachesForTest(); }
  };
  assert.equal(verdict({ id: 'gate-rsc', title: 'The Gate Keeper', category: 'regional', venue: 'Royal Shakespeare Theatre' }), false);
  assert.equal(verdict({ id: 'gate-bway', title: 'The Gate Keeper', category: 'broadway', venue: 'Booth Theatre' }), true);
});

test('all three searches in discover-opening-night-reviews.js refuse these URLs before writing', () => {
  const src = fs.readFileSync(new URL('../discover-opening-night-reviews.js', import.meta.url), 'utf8');
  const loops = src.split('createOrMergeReviewFile(showId').slice(0, -1);
  assert.equal(loops.length, 3);
  for (const before of loops) assert.match(before, /if \(isUsProductionUrlForUkShow\(show, url\)\) \{[^}]*\}[^}]*continue;/);
});

test('a blackout of UK reviews still pages, even when the URL-path flag is on them', () => {
  const uk = ['https://www.dailymail.co.uk/a/dirty-dancing-straight-from-broadway-review.html', 'https://www.thestage.co.uk/reviews/dirty-dancing-on-broadway-review'];
  assert.equal(assessShow(ukTour, files(...uk.map(flagged)), { nowMs, siteCount: 0 }).totalBlackout, true);
  const llm = ['https://variety.com/2026/legit/reviews/dirty-dancing-review-1/', 'https://deadline.com/2026/10/dirty-dancing-review-2/']
    .map((u) => ({ ...flagged(u), wrongProductionNote: 'Collector LLM: wrong production (high)' }));
  assert.equal(assessShow(ukTour, files(...llm), { nowMs, siteCount: 0 }).totalBlackout, true);
  const cleared = NEWS.slice(0, 2).map((u) => ({ ...flagged(u), wrongProduction: false, allowCrossMarket: true, incompleteReason: 'paywall' }));
  assert.equal(assessShow(ukTour, files(...cleared), { nowMs, siteCount: 0 }).totalBlackout, true);
});

test('BRO-10446: BroadwayWorld city editions outside the UK never review a UK tour', () => {
  const bww = (p) => `https://www.broadwayworld.com/${p}/article/Review-DIRTY-DANCING-20260912`;
  for (const p of ['chicago', 'sydney', 'washington-dc']) {
    assert.equal(isUsProductionUrlForUkShow(ukTour, bww(p)), true, p);
    assert.equal(validateSerpCandidate({ show: ukTour, candidate: candidate(bww(p)) }).ok, false, p);
  }
  for (const p of ['westend', 'uk-regional', 'scotland', 'ireland']) assert.equal(isUsProductionUrlForUkShow(ukTour, bww(p)), false, p);
  assert.equal(isUsProductionUrlForUkShow(ukTour, 'https://www.broadwayworld.com/article/Review-DIRTY-DANCING-20260912'), false);
});
