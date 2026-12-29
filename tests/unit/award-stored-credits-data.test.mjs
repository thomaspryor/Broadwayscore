// LIVE-DATA-LANE: reads data/awards.json, data/shows.json and data/tony-nominations.json. Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fillTonyGaps, seasonOfDate } = require('../../scripts/lib/tony-gaps.js');
const { canonicalizeAwardCategory, madeByCurrentRules } = require('../../scripts/lib/award-category-canonical.js');
const awardsFile = require('../../data/awards.json');
const awards = awardsFile.shows;
// A landing is tested against the file the old rules made.
const stale = { skip: !madeByCurrentRules(awardsFile) && 'awards.json predates these rules; the next refresh rewrites it' };
const tonyRows = require('../../data/tony-nominations.json');

test('no show is credited twice with one award', stale, () => {
  const twice = [];
  for (const [id, show] of Object.entries(awards)) {
    for (const [key, node] of Object.entries(show)) {
      if (key === 'tony' || !node || !Array.isArray(node.wins)) continue;
      const names = node.wins.map((c) => canonicalizeAwardCategory(key, c));
      if (new Set(names).size < names.length) twice.push(`${id} ${key}`);
    }
  }
  assert.deepEqual(twice, []);
});

test('awards.json holds every Tony win and nomination tony-nominations.json has, under the right season, for settled seasons', stale, () => {
  const settled = tonyRows.nominations.filter((n) => n.season < '2020');
  assert.ok(settled.length > 4000);
  const opened = new Map(require('../../data/shows.json').shows.map((s) => [s.id, s]));
  const added = fillTonyGaps(structuredClone(awards), settled, (id) => seasonOfDate(opened.get(id)?.openingDate || opened.get(id)?.previewsStartDate), (id) => opened.get(id)?.openingDate);
  assert.deepEqual(added, []);
});
