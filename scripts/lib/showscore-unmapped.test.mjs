// BRO-9165 (reader feedback #1239): closed NYC shows with no Show Score URL were invisible.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findUnmappedShows, pickClosedDiscoveryBackfill, CLOSED_RETRY_MS } = require('./showscore-gap-detector.js');
const { extractSearchCandidates, searchTermsForShow } = require('./show-score-search.js');

const NOW = Date.parse('2026-12-11T00:00:00Z');
const atp = { id: 'aint-too-proud-2019', title: "Ain't Too Proud", status: 'closed', category: 'broadway', openingDate: '2019-03-21', closingDate: '2022-01-16' };
const tour = { id: 'aint-too-proud-tour-2024', title: "Ain't Too Proud", status: 'closed', category: 'tour', openingDate: '2024-09-24', closingDate: '2025-07-27' };

test('a closed Broadway show with no URL and no Show Score source is flagged (the #1239 shape)', () => {
  const hits = findUnmappedShows([atp, tour], {}, { [atp.id]: { sources: { theatr: { score: 83 } } } }, {}, NOW);
  assert.deepEqual(hits.map((h) => h.id), [atp.id]);
});

test('mapped, scored, pre-Show-Score-era, tour and West End shows are not flagged', () => {
  const urls = { [atp.id]: 'https://www.show-score.com/broadway-shows/x' };
  assert.equal(findUnmappedShows([atp], urls, {}, {}, NOW).length, 0);
  assert.equal(findUnmappedShows([atp], {}, { [atp.id]: { sources: { showScore: { score: 86, reviewCount: 1046 } } } }, {}, NOW).length, 0);
  assert.equal(findUnmappedShows([{ ...atp, openingDate: '2008-01-01', closingDate: '2010-01-01' }], {}, {}, {}, NOW).length, 0);
  assert.equal(findUnmappedShows([tour, { ...atp, category: 'west-end' }], {}, {}, {}, NOW).length, 0);
});

test('a show that opened before 2015 but ran into the Show Score era is flagged', () => {
  assert.equal(findUnmappedShows([{ ...atp, openingDate: '2013-04-11', closingDate: '2017-01-01' }], {}, {}, {}, NOW).length, 1);
});

test('an older production with a newer same-title Broadway production is left out (shared page)', () => {
  const newer = { ...atp, id: 'aint-too-proud-2030', status: 'open', openingDate: '2026-01-01', closingDate: undefined };
  const ids = findUnmappedShows([atp, newer], {}, {}, {}, NOW).map((h) => h.id);
  assert.deepEqual(ids, ['aint-too-proud-2030']);
});

test('backfill picks closed shows only, Broadway first, and skips ones tried this month', () => {
  const ob = { ...atp, id: 'ob-2024', title: 'Ob Show', category: 'off-broadway', openingDate: '2024-01-01', closingDate: '2024-03-01' };
  const open = { ...atp, id: 'open-2025', title: 'Other Show', status: 'open', openingDate: '2025-01-01', closingDate: undefined };
  const hits = findUnmappedShows([atp, ob, open], {}, {}, {}, NOW);
  assert.deepEqual(pickClosedDiscoveryBackfill(hits, NOW), [atp.id, 'ob-2024']);
  const recent = new Date(NOW - CLOSED_RETRY_MS / 2).toISOString();
  const tried = findUnmappedShows([atp, ob], {}, {}, { [atp.id]: recent }, NOW);
  assert.deepEqual(pickClosedDiscoveryBackfill(tried, NOW), ['ob-2024']);
  assert.equal(pickClosedDiscoveryBackfill(hits, NOW, 1).length, 1);
});

// Real result-tile markup from show-score.com/search?term=tina (2026-12-11), trimmed.
const TINA_SEARCH = [
  '<a class="show__poster-wrapper" title="Destination Undefined" href="/off-off-broadway-shows/destination-undefined">',
  '<a class="show__poster-wrapper" title="Tina \u2014 The Tina Turner Musical (Broadway)" href="/broadway-shows/tina-the-tina-turner-musical">',
  '<a class="show-tile-v2__info" href="/broadway-shows/tina-the-tina-turner-musical">',
  '<a class="show__poster-wrapper" title="Casa Valentina" href="/theatre-shows/casa-valentina">',
  '<a class="show__poster-wrapper" title="The Latina Christmas Special" href="/off-broadway-shows/the-latina-christmas-special">',
].join('\n');

test('search candidates: the tile title must match the show and the section must be its own', () => {
  assert.deepEqual(extractSearchCandidates(TINA_SEARCH, { title: 'Tina', category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/tina-the-tina-turner-musical']);
  assert.deepEqual(extractSearchCandidates(TINA_SEARCH, { title: 'Tina', category: 'tour' }), []);
  // Off-Broadway search never returns a Broadway page.
  assert.deepEqual(extractSearchCandidates(TINA_SEARCH, { title: 'Tina', category: 'off-broadway' }), []);
});

test('search candidates: exact title first, entities decoded, trailing slash and query tolerated', () => {
  const html = [
    '<a class="show__poster-wrapper" title="Charles &amp; Diana: The Musical" href="/broadway-shows/charles-diana-the-musical/?ref=s">',
    '<a class="show__poster-wrapper" title="Diana: A True Musical Story (Broadway)" href="https://www.show-score.com/broadway-shows/diana-a-new-musical">',
    '<a class="show__poster-wrapper" title="An Act of God (Sean Hayes)" href="/broadway-shows/an-act-of-god-sean-hayes">',
  ].join('');
  assert.deepEqual(extractSearchCandidates(html, { title: 'Charles & Diana: The Musical', category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/charles-diana-the-musical']);
  assert.deepEqual(extractSearchCandidates(html, { title: 'An Act of God', category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/an-act-of-god-sean-hayes']);
});

test('a mapped closed show that never got a score is queued for a rescrape (stranded-discovery guard)', () => {
  const { findScorelessClosedShows } = require('./showscore-gap-detector.js');
  const urls = { [atp.id]: 'https://www.show-score.com/broadway-shows/x' };
  assert.deepEqual(findScorelessClosedShows([atp], urls, {}, NOW).map((h) => h.id), [atp.id]);
  assert.equal(findScorelessClosedShows([atp], urls, { [atp.id]: { sources: { showScore: { score: 86 } } } }, NOW).length, 0);
  assert.equal(findScorelessClosedShows([atp], {}, {}, NOW).length, 0);
  const t = '2026-12-01T00:00:00Z';
  assert.equal(findScorelessClosedShows([atp], urls, { [atp.id]: { showScoreLastAttempted: t } }, NOW)[0].lastAttempt, t);
});

test('search terms fall back to the title before a dash or colon', () => {
  assert.deepEqual(searchTermsForShow({ title: 'School of Rock – The Musical' }), ['School of Rock – The Musical', 'School of Rock']);
  assert.deepEqual(searchTermsForShow({ title: 'Tina' }), ['Tina']);
  // Show Score lists "A Bronx Tale" and "Amelie": no trailing "The Musical", no accents.
  assert.deepEqual(searchTermsForShow({ title: 'A Bronx Tale The Musical' }), ['A Bronx Tale The Musical', 'A Bronx Tale']);
  assert.deepEqual(searchTermsForShow({ title: 'Am\u00e9lie, A New Musical' }), ['Am\u00e9lie, A New Musical', 'Amelie, A New Musical', 'Amelie']);
  assert.deepEqual(searchTermsForShow({ title: 'Diana, The Musical' }), ['Diana, The Musical', 'Diana']);
});

test('open uncached shows cannot crowd the closed backfill out of discovery (review finding)', () => {
  const { discoveryTargetsWithBackfill } = require('./showscore-gap-detector.js');
  const open = Array.from({ length: 18 }, (_, i) => ({ id: `open-${i}` }));
  const cooled = [...open, { id: 'tina-2019' }, { id: 'jagged-little-pill-2019' }];
  const ids = discoveryTargetsWithBackfill(cooled, new Set(['tina-2019', 'jagged-little-pill-2019']), 10).map((s) => s.id);
  assert.equal(ids.length, 12);
  assert.ok(ids.includes('tina-2019') && ids.includes('jagged-little-pill-2019'));
  assert.equal(ids.filter((id) => id.startsWith('open-')).length, 10);
});

test('backfill tries never-tried and least recently tried shows first, so misses cannot hog the slots', () => {
  const now = NOW;
  const old = new Date(now - 90 * 864e5).toISOString();
  const older = new Date(now - 200 * 864e5).toISOString();
  const hits = [
    { id: 'new-miss', category: 'broadway', status: 'closed', openingDate: '2025-01-01', lastAttempt: old },
    { id: 'old-never', category: 'off-broadway', status: 'closed', openingDate: '2016-01-01', lastAttempt: null },
    { id: 'mid-miss', category: 'broadway', status: 'closed', openingDate: '2020-01-01', lastAttempt: older },
  ];
  assert.deepEqual(pickClosedDiscoveryBackfill(hits, now), ['old-never', 'mid-miss', 'new-miss']);
});

test('search candidates also match the short title, accents ignored', () => {
  const html = [
    '<a class="show__poster-wrapper" title="Diana: A True Musical Story (Broadway)" href="/broadway-shows/diana-a-new-musical">',
    '<a class="show__poster-wrapper" title="Amelie (Broadway)" href="/broadway-shows/amelie-broadway">',
  ].join('');
  assert.deepEqual(extractSearchCandidates(html, { title: 'Diana, The Musical', category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/diana-a-new-musical']);
  assert.deepEqual(extractSearchCandidates(html, { title: 'Am\u00e9lie, A New Musical', category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/amelie-broadway']);
});

test('a title attribute with an apostrophe is read whole (Ain\'t Too Proud)', () => {
  const html = '<a class="show__poster-wrapper" title="Ain\'t Too Proud (Broadway)" href="/broadway-shows/ain-t-too-proud-the-life-and-times-of-the-temptations">';
  assert.deepEqual(extractSearchCandidates(html, { title: "Ain't Too Proud", category: 'broadway' }),
    ['https://www.show-score.com/broadway-shows/ain-t-too-proud-the-life-and-times-of-the-temptations']);
  // "It" alone must not match an unrelated show when the attribute is cut at the apostrophe.
  assert.deepEqual(extractSearchCandidates('<a title="It\'s Only a Play" href="/broadway-shows/its-only-a-play">', { title: 'It', category: 'broadway' }), []);
});

test('titlesMatch folds accents (Show Score lists Amélie as "Amelie")', () => {
  const { titlesMatch } = require('./show-score-title-match.js');
  assert.equal(titlesMatch('Amelie', 'Amélie, A New Musical'), true);
  assert.equal(titlesMatch('Hamilton', 'Amélie'), false);
});

test('clean scoreless closed backfills are stamped even in the weekly run', () => {
  const { shouldStampScorelessAttempt } = require('./showscore-gap-detector.js');
  const base = { skipFreshHours: 0, dryRun: false, shardOutput: false, fetchFailed: false, score: null, closedBackfill: true };
  assert.equal(shouldStampScorelessAttempt(base), true);
  assert.equal(shouldStampScorelessAttempt({ ...base, closedBackfill: false }), false);
  assert.equal(shouldStampScorelessAttempt({ ...base, skipFreshHours: 24, closedBackfill: false }), true);
  for (const change of [{ fetchFailed: true }, { dryRun: true }, { shardOutput: true }, { score: 80 }]) {
    assert.equal(shouldStampScorelessAttempt({ ...base, ...change }), false);
  }
});
