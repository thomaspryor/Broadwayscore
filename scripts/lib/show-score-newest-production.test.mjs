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
