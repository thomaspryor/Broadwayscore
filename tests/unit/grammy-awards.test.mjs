// BRO-9260: Grammy Best Musical Theater Album on the Awards Scorecard (web)
// and the app awards card. Requires the real helper (CLAUDE.md rule 15).
// Checks on the real source file live in grammy-awards-data.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { buildGrammyByShow, withGrammy, grammyLabel } = require('../../scripts/lib/grammy-awards.js');
const { findUnlinkedAlbums } = require('../../scripts/lib/grammy-unlinked.js');
const { mobileOtherAwards } = require('../../scripts/lib/mobile-feed-fields.js');

// Fixture in the source file's shape.
const FIXTURE = [
  { year: 2016, nominees: [
    { album: 'Hamilton', winner: true, showId: 'hamilton-2015' },
    { album: 'The King and I', winner: false, showId: 'the-king-and-i-2015' },
    { album: 'Fun Home', winner: false, showId: null },
  ] },
  { year: 2018, nominees: [
    { album: 'Dear Evan Hansen', winner: true, showId: 'deh' },
    { album: 'Hamilton Mixtape', winner: false, showId: 'hamilton-2015' },
  ] },
];

test('buildGrammyByShow: wins, nominations and unmatched albums', () => {
  const by = buildGrammyByShow(FIXTURE);
  assert.deepEqual(by['hamilton-2015'].wins, [grammyLabel(2016)]);
  assert.deepEqual(by['hamilton-2015'].nominatedFor, [grammyLabel(2016), grammyLabel(2018)]);
  assert.equal(by['hamilton-2015'].nominations, 2);
  assert.deepEqual(by['the-king-and-i-2015'].wins, []);
  assert.deepEqual(by['the-king-and-i-2015'].nominatedFor, [grammyLabel(2016)]);
  assert.equal(Object.keys(by).length, 3, 'null showId must not create an entry');
});

test('app feed: a Grammy shows up as an "Other major awards" row', () => {
  const by = buildGrammyByShow(FIXTURE);
  const rows = mobileOtherAwards(withGrammy({ dramadesk: { wins: [], nominatedFor: ['X'] } }, by['the-king-and-i-2015']));
  assert.deepEqual(rows.find(r => r.n === 'Grammy'), { n: 'Grammy', w: 0, nm: 1 });
  const won = mobileOtherAwards(withGrammy(undefined, buildGrammyByShow(FIXTURE.slice(0, 1))['hamilton-2015']));
  assert.deepEqual(won.find(r => r.n === 'Grammy'), { n: 'Grammy', w: 1, nm: 1 });
});

test('findUnlinkedAlbums: catches a null link when the album and show titles differ (BRO-10176)', () => {
  const shows = [
    { id: 'hp', title: 'Harry Potter and the Cursed Child', openingDate: '2018-04-22' },
    { id: 'utopia', title: "David Byrne's American Utopia", openingDate: '2019-10-20' },
    { id: 'sunset', title: 'Sunset Boulevard', openingDate: '1994-11-17' },
    { id: 'carousel', title: 'Carousel', openingDate: '1994-03-24' },
    { id: 'the-act', title: 'The Act', openingDate: '1977-10-29' },
    { id: 'old-cabaret', title: 'Cabaret', openingDate: '1987-10-22' },
    { id: 'undated', title: 'Oklahoma!', openingDate: null },
  ];
  const find = (year, album, extra) => findUnlinkedAlbums([{ year, nominees: [{ album, showId: null, ...extra }] }], shows).flatMap(h => h.candidates);
  const HP = 'The Music of Harry Potter and the Cursed Child in Four Contemporary Suites';
  assert.deepEqual(find(2020, HP), ['hp']);
  assert.deepEqual(find(2021, 'American Utopia on Broadway'), ['utopia']);
  assert.deepEqual(find(1995, 'Sunset Blvd.'), ['sunset']);
  assert.deepEqual(find(1995, "Rodgers and Hammerstein's Carousel"), ['carousel']);
  // Settled ones, other eras, undated shows and one shared word are left alone.
  assert.deepEqual(find(2020, HP, { showId: 'hp' }), []);
  assert.deepEqual(find(2020, HP, { unlinkedReason: 'studio album' }), []);
  assert.deepEqual(find(1999, 'Cabaret'), []);
  assert.deepEqual(find(2020, 'Oklahoma!'), []);
  assert.deepEqual(find(1980, "I'm Getting My Act Together and Taking It on the Road"), []);
});

test('withGrammy: attaches without mutating, creates an entry when none exists, no-op without a Grammy', () => {
  const entry = { tony: { wins: ['Best Musical'] } };
  const node = { wins: [], nominatedFor: [grammyLabel(2020)], nominations: 1, years: [2020] };
  const merged = withGrammy(entry, node);
  assert.equal(merged.grammy, node);
  assert.equal(merged.tony, entry.tony);
  assert.equal(entry.grammy, undefined);
  assert.deepEqual(withGrammy(undefined, node), { grammy: node });
  assert.equal(withGrammy(entry, undefined), entry);
  assert.equal(withGrammy(undefined, undefined), undefined);
});


test('Award Score: a Grammy win adds Drama-League-sized points through both scorers', () => {
  const { computeSiteAwardScore } = require('../../scripts/snapshot-award-scores.js');
  const { grammyContribution, GRAMMY_POINTS } = require('../../scripts/lib/grammy-awards.js');
  // Real data: Hamilton won (2016), The King and I 2015 was nominated.
  const base = { tony: { season: '2015-16', wins: ['Best Musical'], nominatedFor: ['Best Musical'], nominations: 1 } };
  const withG = computeSiteAwardScore('hamilton-2015', { 'hamilton-2015': base });
  const without = computeSiteAwardScore('no-grammy-show', { 'no-grammy-show': base });
  assert.equal(withG.rawPoints - without.rawPoints, GRAMMY_POINTS.win);
  const nomOnly = computeSiteAwardScore('the-king-and-i-2015', {});
  assert.equal(nomOnly.rawPoints, GRAMMY_POINTS.nom);
  assert.equal(nomOnly.badge, 'nominated');
  // The TS scorer must call the same shared function (no second copy of the points).
  const ts = readFileSync(new URL('../../src/lib/awards-scoring.ts', import.meta.url), 'utf8');
  assert.match(ts, /grammyContribution\(entry\.grammy\)/);
  assert.ok(!/grammy\s*:\s*\{\s*S:/i.test(ts), 'awards-scoring.ts must not hold its own Grammy points');
  const site = readFileSync(new URL('../../src/lib/awards-site-score.ts', import.meta.url), 'utf8');
  assert.match(site, /grammyNodeFor\(showId\)/);
  assert.equal(grammyContribution(undefined), null);
});

test('awards-scoring.ts stays data-free (it ships in client bundles)', () => {
  const ts = readFileSync(new URL('../../src/lib/awards-scoring.ts', import.meta.url), 'utf8');
  assert.ok(!/grammy-source|grammy-musical-theater-album\.json/.test(ts));
  const pure = readFileSync(new URL('../../scripts/lib/grammy-awards.js', import.meta.url), 'utf8');
  assert.ok(!/require\([^)]*\.json/.test(pure), 'grammy-awards.js must not load data');
});

test('app detail hash sees Grammy edits: the generator merges Grammy into its awards map', () => {
  const { mergeGrammyIntoShows } = require('../../scripts/lib/grammy-source.js');
  const merged = mergeGrammyIntoShows({ 'hamilton-2015': { tony: { wins: ['Best Musical'] } }, 'x-show': { tony: {} } });
  assert.deepEqual(merged['hamilton-2015'].tony, { wins: ['Best Musical'] });
  assert.ok(merged['hamilton-2015'].grammy.wins.length >= 1);
  assert.equal(merged['x-show'].grammy, undefined);
  // A show with only a Grammy nomination still gets an entry, so its hash moves.
  assert.ok(mergeGrammyIntoShows({})['the-king-and-i-2015'].grammy);
  const gen = readFileSync(new URL('../../scripts/generate-mobile-show-details.js', import.meta.url), 'utf8');
  assert.match(gen, /awardsShows = mergeGrammyIntoShows\(awardsShows\)/);
  const hash = readFileSync(new URL('../../scripts/lib/mobile-detail-hash.js', import.meta.url), 'utf8');
  assert.match(hash, /ctx\.awardsShows\[show\.id\]/, 'hash must keep reading the merged awards map');
});
