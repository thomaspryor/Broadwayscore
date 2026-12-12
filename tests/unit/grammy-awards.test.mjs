// BRO-9260: Grammy Best Musical Theater Album on the Awards Scorecard (web)
// and the app awards card. Requires the real helper (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { buildGrammyByShow, withGrammy, grammyLabel } = require('../../scripts/lib/grammy-awards.js');
const { mobileOtherAwards } = require('../../scripts/lib/mobile-feed-fields.js');

const SOURCE = new URL('../../data/precursors/grammy-musical-theater-album.json', import.meta.url);
const source = JSON.parse(readFileSync(SOURCE, 'utf8'));

test('source file: one entry per ceremony year, every nominee has album + winner flag', () => {
  assert.ok(Array.isArray(source.data) && source.data.length >= 60);
  const years = source.data.map(d => d.year);
  assert.equal(new Set(years).size, years.length, 'duplicate year entry');
  for (const d of source.data) {
    assert.ok(Number.isInteger(d.year) && d.year >= 1959, `bad year ${d.year}`);
    assert.ok(d.nominees.length >= 3, `${d.year}: fewer than 3 nominees`);
    for (const n of d.nominees) {
      assert.equal(typeof n.album, 'string');
      assert.equal(typeof n.winner, 'boolean');
      assert.ok(n.showId === null || /^[a-z0-9-]+$/.test(n.showId), `${d.year} ${n.album}: bad showId`);
    }
    // 1959 held two ceremonies (1st + 2nd, which had a tie): 3 winners.
    const winners = d.nominees.filter(n => n.winner).length;
    const latest = d.year === Math.max(...years);
    if (d.year === 1959) assert.equal(winners, 3);
    else if (!latest) assert.equal(winners, 1, `${d.year}: expected exactly one winner`);
    else assert.ok(winners <= 1);
  }
});

test('source file: no show is credited twice in one year', () => {
  for (const d of source.data) {
    const ids = d.nominees.map(n => n.showId).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length, `${d.year}: duplicate showId`);
  }
});

test('every showId exists in shows.json (when core data is present)', { skip: !existsSync(new URL('../../data/shows.json', import.meta.url)) && 'no data/shows.json' }, () => {
  const shows = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const list = Array.isArray(shows) ? shows : shows.shows;
  const ids = new Set(list.map(s => s.id));
  for (const d of source.data) for (const n of d.nominees) {
    if (n.showId) assert.ok(ids.has(n.showId), `${d.year} ${n.album}: ${n.showId} not in shows.json`);
  }
});

test('buildGrammyByShow: winners and nominees land on the right productions', () => {
  const by = buildGrammyByShow(source.data);
  assert.deepEqual(by['hamilton-2015'].wins, [grammyLabel(2016)]);
  assert.deepEqual(by['the-king-and-i-2015'].wins, []);
  assert.deepEqual(by['the-king-and-i-2015'].nominatedFor, [grammyLabel(2016)]);
  // Revivals go to the revival, not the original (Gypsy 2024 Broadway cast).
  assert.ok(by['gypsy-2024'].nominatedFor.includes(grammyLabel(2026)));
  assert.ok(!by['gypsy-1989'].nominatedFor.includes(grammyLabel(2026)));
  // Repeat nominations stay separate rows; wins are a subset of nominatedFor.
  for (const node of Object.values(by)) {
    assert.equal(node.nominations, node.nominatedFor.length);
    for (const w of node.wins) assert.ok(node.nominatedFor.includes(w));
  }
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

test('app feed: a Grammy shows up as an "Other major awards" row', () => {
  const by = buildGrammyByShow(source.data);
  const rows = mobileOtherAwards(withGrammy({ dramadesk: { wins: [], nominatedFor: ['X'] } }, by['hamilton-2015']));
  assert.deepEqual(rows.find(r => r.n === 'Grammy'), { n: 'Grammy', w: 1, nm: 1 });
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
