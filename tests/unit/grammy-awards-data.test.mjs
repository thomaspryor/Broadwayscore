// BRO-9260: checks on the hand-kept Grammy source file and its show matches.
// LIVE-DATA-LANE: reads data/precursors/grammy-musical-theater-album.json and data/shows.json to catch bad
// show matches when either file changes; logic tests with fixtures are in grammy-awards.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { buildGrammyByShow, grammyLabel } = require('../../scripts/lib/grammy-awards.js');
const { findUnlinkedAlbums } = require('../../scripts/lib/grammy-unlinked.js');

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

test('no nominated album is left off a show we track without saying why', { skip: !existsSync(new URL('../../data/shows.json', import.meta.url)) && 'no data/shows.json' }, () => {
  const shows = JSON.parse(readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  // Fix: set showId to the production that made the album, or say why not in unlinkedReason.
  assert.deepEqual(findUnlinkedAlbums(source.data, Array.isArray(shows) ? shows : shows.shows), []);
});

test('albums whose title differs from the show title are linked (BRO-10176)', () => {
  const by = buildGrammyByShow(source.data);
  for (const [id, year] of [
    ['harry-potter-2021', 2020], ['american-utopia-2019', 2021], ['mamma-mia-west-end-2021', 2002], ['sarafina-1988', 1990],
    ['leader-of-the-pack-1985', 1986], ['beatlemania-1977', 1979], ['my-fair-lady-1976', 1977], ['sunset-boulevard-1994', 1995],
  ]) assert.ok(by[id]?.nominatedFor.includes(grammyLabel(year)), `${id} is missing its ${year} nomination`);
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

