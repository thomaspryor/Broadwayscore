// BRO-9362: a TodayTix end date written onto the wrong same-title production. The
// Off-Broadway row of The Heart took the Broadway transfer's listing end date
// (2027-09-12) and stayed "open" after its Dec 13 2026 closing. Live data: runs
// in check-corpus-drift.yml, kept out of the unit batches (unit-test-collection.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findTodayTixDateBleed } = require('../../scripts/lib/show-duplicate-detection.js');

test('no TodayTix closing date is shared by two same-title productions with different listings', () => {
  const raw = JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const shows = raw.shows || raw;
  assert.deepEqual(findTodayTixDateBleed(shows), []);
});
