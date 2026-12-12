// LIVE-DATA-LANE: reads the real data/shows.json (the Lefty and Grinch collisions only exist in production data); runs in check-corpus-drift.yml, not the blocking batch.
// BRO-8125 class guard: the fixture tests pass on fixtures that differ from production data, so this one loads the real file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rss = require('../../scripts/lib/rss-discovery.js');
const names = require('../../scripts/lib/show-names.js');

// BRO-9066: the Lefty half used to hard-code "matches", which only holds while the possessive-titled show is open
// (show-names.js gives the bare-title form to open shows only, BRO-8125); it went red the day the run closed (2026-12-06).
// Expectation is now derived from the live row's lifecycle: open -> bare title matches, closed -> it must not.
const shows = JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8')).shows;
const lefty = shows.filter((x) => /^Clifford Odets\S* Waiting for Lefty$/.test(x.title || ''));
const isOpen = (x) => x.status !== 'closed';

test('real data/shows.json: Lefty bare-title match follows the show lifecycle', { skip: lefty.length ? false : 'no possessive-titled Lefty row in live data' }, () => {
  names.setPressNameShows(null);
  const title = lefty[0].title;
  assert.equal(rss.titleMatchesShow('‘Waiting for Lefty’ Review: A Labor Play Rouses Again', title, {}), lefty.some(isOpen));
});

test('real data/shows.json: Grinch sequel news does not match', () => {
  names.setPressNameShows(null);
  const grinch = 'Dr. Seuss\u2019 How the Grinch Stole Christmas!';
  assert.equal(rss.titleMatchesShow('Jim Carrey Returns for How the Grinch Stole Christmas! Sequel', grinch, {}), false);
});
