// BRO-7568: season tokens are refused as show ids (BRO-6503's VERIFY could never pass).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseArgs, verifyBackfill } = require('./verify-data-backfill.js');

test('outlet IDs are rejected unless they are also real show IDs', () => {
  const outlets = new Set(['broadwayworld', 'theatermania']);
  const options = parseArgs(['--show=one-2026,broadwayworld', '--reviews=3']);
  assert.throws(() => verifyBackfill([{ id: 'one-2026' }], [], options, undefined, outlets), /broadwayworld.*outlet, not a show.*review.*content/i);
  assert.throws(() => verifyBackfill([], [], parseArgs(['--show=theatermania']), undefined, outlets), /theatermania.*outlet, not a show/);
  assert.equal(verifyBackfill([{ id: 'broadwayworld' }], [], parseArgs(['--show=broadwayworld']), undefined, outlets)[0].ok, true);
});

test('a season token is refused with a pointer to the season audit', () => {
  for (const tok of ['we-2011-12', 'we-2010-2011', 'bw-2024-25']) {
    assert.throws(() => parseArgs([`--show=top-hat-west-end-2012,${tok}`]), /is a season, not a show.*audit-we-historical-season/);
  }
});

test('real show ids, including ones ending in a year, still parse', () => {
  const r = parseArgs(['--show=top-hat-west-end-2012,we-will-rock-you-west-end-2002', '--images']);
  assert.deepStrictEqual(r.showIds, ['top-hat-west-end-2012', 'we-will-rock-you-west-end-2002']);
  assert.equal(r.images, true);
});
