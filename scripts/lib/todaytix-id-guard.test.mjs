// LIVE-DATA-LANE: asserts the committed data/todaytix-ids.json against live data/shows.json titles (BRO-9538)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const { titlesMatch, findTitleConflicts, pruneTitleConflicts } = require('./todaytix-id-guard.js');

test('titlesMatch: same show variants match, different shows do not', () => {
  assert.ok(titlesMatch('Les Misérables', 'Les Miserables'));
  assert.ok(titlesMatch('Hairspray the Musical', 'Hairspray'));
  assert.ok(titlesMatch('The Book of Mormon', 'Book of Mormon'));
  assert.ok(!titlesMatch('The Lion King', 'The Caretaker'));
  assert.ok(!titlesMatch('Hamilton', 'Shamilton'));
  assert.ok(!titlesMatch('The Fantasticks', 'The Fanatics'));
  assert.ok(!titlesMatch('Chicago', 'Chicago Fire'));
  assert.ok(titlesMatch('Play', 'play'));
});

test('findTitleConflicts flags id 42 = Lion King + Caretaker, allows same-title siblings', () => {
  const shows = [
    { id: 'lk', title: 'The Lion King' }, { id: 'care', title: 'The Caretaker' },
    { id: 'p1', title: 'Pippin' }, { id: 'p2', title: 'Pippin' },
  ];
  const map = { lk: { id: 42 }, care: { id: 42 }, p1: { id: 7 }, p2: { id: 7 } };
  const c = findTitleConflicts(map, shows);
  assert.equal(c.length, 1);
  assert.equal(c[0].todaytixId, 42);
  const removed = pruneTitleConflicts(map, shows.map((s) => (s.id === 'lk' ? { ...s, todaytixId: 42 } : s)));
  assert.deepEqual(removed, ['care']);
  assert.ok(map.lk && map.p1 && map.p2 && !map.care);
});

test('committed data/todaytix-ids.json has no shared id with different titles (class guard)', (t) => {
  if (!fs.existsSync('data/shows.json')) return t.skip('shows.json not present');
  const raw = JSON.parse(fs.readFileSync('data/shows.json', 'utf8'));
  const shows = Array.isArray(raw) ? raw : raw.shows;
  const map = JSON.parse(fs.readFileSync('data/todaytix-ids.json', 'utf8')).shows;
  assert.deepEqual(findTitleConflicts(map, shows).map((c) => c.todaytixId), []);
});

test('pruneTitleConflicts drops every member when two different titles both claim the id', () => {
  const shows = [{ id: 'a', title: 'Alpha', todaytixId: 9 }, { id: 'b', title: 'Beta', todaytixId: 9 }];
  const map = { a: { id: 9 }, b: { id: 9 } };
  assert.deepEqual(pruneTitleConflicts(map, shows).sort(), ['a', 'b']);
  assert.deepEqual(findTitleConflicts(map, shows), []);
});
