// BRO-9158: a newer tour / West End production must not block an older New York
// production's Show Score page; everything else keeps the conservative rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildNewestProductionIndex, newestSiblingOf } = require('./show-score-newest-production.js');

const TODAY = '2026-12-10';
const atp = (id, category, openingDate, extra = {}) => ({ id, title: "Ain't Too Proud", category, openingDate, ...extra });
// Mirrors the real aint-too-proud-* entries in shows.json (2026-12-10).
const ATP = [
  atp('aint-too-proud-2019', 'broadway', '2019-03-21'),
  atp('aint-too-proud-west-end-2023', 'west-end', '2023-04-21'),
  atp('aint-too-proud-tour-2024', 'tour', '2024-01-01'),
];
const byId = (list, id) => list.find(s => s.id === id);

test("Ain't Too Proud Broadway is not blocked by the newer tour or West End run", () => {
  const idx = buildNewestProductionIndex(ATP, TODAY);
  assert.equal(newestSiblingOf(byId(ATP, 'aint-too-proud-2019'), idx), null);
});

test('tour defers to the newest page-owning production (BRO-4876 duplicate cleanup kept)', () => {
  const idx = buildNewestProductionIndex(ATP, TODAY);
  assert.equal(newestSiblingOf(byId(ATP, 'aint-too-proud-tour-2024'), idx)?.id, 'aint-too-proud-west-end-2023');
});

test('older West End run still waits for a newer Broadway production', () => {
  const list = [
    { id: 'x-west-end-2019', title: 'X', category: 'west-end', openingDate: '2019-01-01' },
    { id: 'x-2024', title: 'X', category: 'broadway', openingDate: '2024-01-01' },
  ];
  assert.equal(newestSiblingOf(list[0], buildNewestProductionIndex(list, TODAY))?.id, 'x-2024');
});

test('regional never counts as newest and defers to a page-owning sibling', () => {
  const list = [
    { id: 'y-2010', title: 'Y', category: 'broadway', openingDate: '2010-01-01' },
    { id: 'y-regional-2026', title: 'Y', category: 'regional', openingDate: '2026-02-01', venue: 'Berkeley Rep' },
  ];
  const idx = buildNewestProductionIndex(list, TODAY);
  assert.equal(newestSiblingOf(list[0], idx), null);
  assert.equal(newestSiblingOf(list[1], idx)?.id, 'y-2010');
});

test('a newer Broadway revival still blocks the older Broadway production; Off-Broadway shares the pool', () => {
  const list = [
    { id: 's-off-broadway-2015', title: 'S', category: 'off-broadway', openingDate: '2015-01-01' },
    { id: 's-2017', title: 'S', category: 'broadway', openingDate: '2017-02-09' },
    { id: 's-2024', title: 'S', category: 'broadway', openingDate: '2024-10-20' },
  ];
  const idx = buildNewestProductionIndex(list, TODAY);
  assert.equal(newestSiblingOf(list[0], idx)?.id, 's-2024');
  assert.equal(newestSiblingOf(list[1], idx)?.id, 's-2024');
  assert.equal(newestSiblingOf(list[2], idx), null);
});

test('future productions are ignored', () => {
  const list = [
    { id: 'z-2020', title: 'Z', category: 'broadway', openingDate: '2020-01-01' },
    { id: 'z-2027', title: 'Z', category: 'broadway', openingDate: '2027-05-01', previewsStartDate: '2027-04-01' },
  ];
  assert.equal(newestSiblingOf(list[0], buildNewestProductionIndex(list, TODAY)), null);
});

test('scraper and shard merger use the shared rule, not their own copy', () => {
  for (const f of ['../scrape-show-score-audience.js', '../merge-show-score-shards.js']) {
    const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /require\('\.\/lib\/show-score-newest-production'\)/, `${f} must use the shared helper`);
    assert.doesNotMatch(src, /mostRecentByTitle/, `${f} re-grew its own newest-production map`);
  }
});

// BRO-9224 (reader feedback #1243): Matilda The Musical (Broadway 2013) never got
// its Show Score page because the newer Theatre Row (Off-Broadway 2026) run had none.
test('older Broadway production may discover before a newer Off-Broadway run has a page', () => {
  const { mayDiscoverBeforeNewest } = require('./show-score-newest-production.js');
  const list = [
    { id: 'matilda-the-musical-2013', title: 'Matilda The Musical', category: 'broadway', openingDate: '2013-04-11' },
    { id: 'matilda-the-musical-theatre-row-off-broadway-2026', title: 'Matilda The Musical', category: 'off-broadway', openingDate: '2026-08-06' },
    { id: 'matilda-the-musical-west-end-2021', title: 'Matilda The Musical', category: 'west-end', openingDate: '2011-11-24' },
  ];
  const idx = buildNewestProductionIndex(list, TODAY);
  const newest = newestSiblingOf(list[0], idx);
  assert.equal(newest?.id, 'matilda-the-musical-theatre-row-off-broadway-2026');
  assert.equal(mayDiscoverBeforeNewest(list[0], newest, list), true);
  assert.equal(mayDiscoverBeforeNewest(list[0], newest), false, 'no shows list: keep waiting');
  // Every other pairing keeps waiting for the newest's page.
  const s = [
    { id: 's-off-broadway-2015', title: 'S', category: 'off-broadway', openingDate: '2015-01-01' },
    { id: 's-2017', title: 'S', category: 'broadway', openingDate: '2017-02-09' },
    { id: 's-2024', title: 'S', category: 'broadway', openingDate: '2024-10-20' },
  ];
  const sIdx = buildNewestProductionIndex(s, TODAY);
  assert.equal(mayDiscoverBeforeNewest(s[1], newestSiblingOf(s[1], sIdx), s), false, 'Broadway behind Broadway');
  assert.equal(mayDiscoverBeforeNewest(s[0], newestSiblingOf(s[0], sIdx), s), false, 'Off-Broadway behind Broadway');
  assert.equal(mayDiscoverBeforeNewest(s[2], newestSiblingOf(s[2], sIdx), s), false, 'newest itself');
  const tour = { id: 'x-tour-2020', title: 'X', category: 'tour', openingDate: '2020-01-01' };
  assert.equal(mayDiscoverBeforeNewest(tour, list[1], [tour, ...list]), false, 'tours never own a page');
});

test('older Broadway rows still wait behind a newer Broadway production when the newest is Off-Broadway (review finding)', () => {
  const { mayDiscoverBeforeNewest } = require('./show-score-newest-production.js');
  const m = [
    { id: 'medea-1982', title: 'Medea', category: 'broadway', openingDate: '1982-05-02' },
    { id: 'medea-1994', title: 'Medea', category: 'broadway', openingDate: '1994-04-07' },
    { id: 'medea-2002', title: 'Medea', category: 'broadway', openingDate: '2002-12-10' },
    { id: 'medea-off-broadway-2025', title: 'Medea', category: 'off-broadway', openingDate: '2025-03-01' },
  ];
  const idx = buildNewestProductionIndex(m, TODAY);
  assert.equal(mayDiscoverBeforeNewest(m[2], newestSiblingOf(m[2], idx), m), true, 'newest Broadway row discovers');
  assert.equal(mayDiscoverBeforeNewest(m[1], newestSiblingOf(m[1], idx), m), false);
  assert.equal(mayDiscoverBeforeNewest(m[0], newestSiblingOf(m[0], idx), m), false);
});

test('scraper discovery consults mayDiscoverBeforeNewest with the shows list', () => {
  const src = fs.readFileSync(new URL('../scrape-show-score-audience.js', import.meta.url), 'utf8');
  assert.match(src, /mayDiscoverBeforeNewest\(show, newest, showsData\.shows\)/);
});

test('an announced Broadway revival (previews not started) does not block the exception (ship-check finding)', () => {
  const { mayDiscoverBeforeNewest } = require('./show-score-newest-production.js');
  const list = [
    { id: 'q-2013', title: 'Q', category: 'broadway', openingDate: '2013-04-11' },
    { id: 'q-off-broadway-2026', title: 'Q', category: 'off-broadway', openingDate: '2026-08-06' },
    { id: 'q-2027', title: 'Q', category: 'broadway', openingDate: '2027-05-01', previewsStartDate: '2027-04-01' },
  ];
  const newest = newestSiblingOf(list[0], buildNewestProductionIndex(list, TODAY));
  assert.equal(newest?.id, 'q-off-broadway-2026');
  assert.equal(mayDiscoverBeforeNewest(list[0], newest, list, TODAY), true);
  assert.equal(mayDiscoverBeforeNewest(list[0], newest, list, '2027-06-01'), false, 'once its previews start it owns the page');
});
