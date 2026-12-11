// BRO-9158: a newer tour / regional / other-market production must not block an
// older Broadway production's Show Score discovery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildNewestProductionIndex, newestSiblingOf } = require('./show-score-newest-production.js');

const TODAY = '2026-12-10';
const show = (id, category, openingDate, extra = {}) => ({ id, title: "Ain't Too Proud", category, openingDate, ...extra });

test('newer national tour does not block the Broadway production (Ain\'t Too Proud)', () => {
  const bway = show('aint-too-proud-2019', 'broadway', '2019-03-21');
  const shows = [bway, show('aint-too-proud-tour-2024', 'tour', '2024-01-01'), show('aint-too-proud-west-end-2023', 'west-end', '2023-04-21')];
  assert.equal(newestSiblingOf(bway, buildNewestProductionIndex(shows, TODAY)), null);
});

test('newer West End production does not block Broadway; newer regional does not either', () => {
  const bway = { id: 'oklahoma-2002', title: 'Oklahoma!', category: 'broadway', openingDate: '2002-03-21' };
  const shows = [bway, { id: 'oklahoma-west-end-2023', title: 'Oklahoma!', category: 'west-end', openingDate: '2023-02-01' },
    { id: 'oklahoma-regional-2026', title: 'Oklahoma!', category: 'regional', openingDate: '2026-02-01', venue: 'Some Playhouse' }];
  assert.equal(newestSiblingOf(bway, buildNewestProductionIndex(shows, TODAY)), null);
});

test('a newer Broadway revival still blocks the older Broadway production', () => {
  const old = { id: 'sunset-boulevard-2017', title: 'Sunset Boulevard', category: 'broadway', openingDate: '2017-02-09' };
  const revival = { id: 'sunset-boulevard-2024', title: 'Sunset Boulevard', category: 'broadway', openingDate: '2024-10-20' };
  assert.equal(newestSiblingOf(old, buildNewestProductionIndex([old, revival], TODAY))?.id, 'sunset-boulevard-2024');
  assert.equal(newestSiblingOf(revival, buildNewestProductionIndex([old, revival], TODAY)), null);
});

test('future productions are ignored', () => {
  const cur = { id: 'x-2020', title: 'X', category: 'broadway', openingDate: '2020-01-01' };
  const fut = { id: 'x-2027', title: 'X', category: 'broadway', openingDate: '2027-05-01', previewsStartDate: '2027-04-01' };
  assert.equal(newestSiblingOf(cur, buildNewestProductionIndex([cur, fut], TODAY)), null);
});

test('real shows.json: aint-too-proud-2019 is not blocked', async () => {
  const fs = await import('node:fs');
  if (!fs.existsSync(new URL('../../data/shows.json', import.meta.url))) return;
  const shows = require('../../data/shows.json').shows;
  const bway = shows.find(s => s.id === 'aint-too-proud-2019');
  if (!bway) return;
  assert.equal(newestSiblingOf(bway, buildNewestProductionIndex(shows, TODAY)), null);
});

test('tours and regionals are never treated as an older sibling', () => {
  const bway = show('aint-too-proud-2019', 'broadway', '2019-03-21');
  const tour = show('aint-too-proud-tour-2018', 'tour', '2018-01-01');
  const regional = show('aint-too-proud-regional-2017', 'regional', '2017-01-01', { venue: 'Berkeley Rep' });
  const index = buildNewestProductionIndex([bway, tour, regional], TODAY);
  assert.equal(newestSiblingOf(tour, index), null);
  assert.equal(newestSiblingOf(regional, index), null);
});
