// LIVE-DATA-LANE: holds the live awards file to the list of real Pulitzer results.
/**
 * Every Pulitzer credit in data/awards.json names a play that really won or was a finalist that year
 * (BRO-10430). Stereophonic was called a 2024 finalist, and a check of all 75 credits found eight more wrong.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { wrongPulitzerCredits } = require('../../scripts/lib/pulitzer-credits.js');
const { madeByCurrentRules } = require('../../scripts/lib/award-category-canonical.js');
const read = (f) => JSON.parse(readFileSync(new URL(`../../data/${f}`, import.meta.url), 'utf8'));
const awards = read('awards.json');
const showsFile = read('shows.json');
const titles = new Map((showsFile.shows || showsFile).map((s) => [s.id, s.title]));

test('every Pulitzer credit is a real one', { skip: !madeByCurrentRules(awards) && 'awards.json predates these rules; the next refresh rewrites it' }, () => {
  assert.deepEqual(wrongPulitzerCredits(awards.shows, read('precursors/pulitzer.json').data, (id) => titles.get(id)), []);
});
