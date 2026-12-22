// BRO-9652: every title in the 2026-W51 catalogue-gap list is held in shows.json or has a disposition.
// LIVE-DATA-LANE: asserts the live catalogue holds or dispositions the W51 gap titles (BRO-9652)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { heldNow } = require('./catalog-gap-weekly.js');

const W51 = [
  { phrase: 'moby dick', title: 'Moby Dick', firstReview: '2026-04-30' },
  { phrase: 'high spirits', title: 'High Spirits', firstReview: '2026-02-05' },
  { phrase: 'can see', title: 'Can See', firstReview: '2026-09-08' },
];
const raw = JSON.parse(fs.readFileSync(new URL('../data/shows.json', import.meta.url), 'utf8'));
const shows = Array.isArray(raw) ? raw : raw.shows;
const disp = JSON.parse(fs.readFileSync(new URL('../data/audit/catalog-gap-dispositions.json', import.meta.url), 'utf8')).titles || {};

for (const c of W51) {
  test(`W51 gap "${c.title}" is added or decided`, () => {
    const decided = disp[c.phrase];
    if (decided) return assert.ok(['not-a-show', 'unvalidated', 'other-market', 'other'].includes(decided.decision) && decided.reason);
    assert.ok(heldNow(c, shows), `${c.title} neither in shows.json nor in dispositions`);
  });
}
