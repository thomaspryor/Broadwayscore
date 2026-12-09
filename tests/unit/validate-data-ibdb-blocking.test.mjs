/**
 * BRO-7302: the wrong-production IBDB nets in validate-data.js are blocking errors,
 * not advisory warnings. The decision lives in scripts/lib/wrong-production-show-check.js
 * and is require()d here (CLAUDE.md §15); a wiring test reads validate-data.js to prove the
 * findings are reported through error().
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findWrongProductionShows } = require('../../scripts/lib/wrong-production-show-check.js');
const ROOT = path.join(import.meta.dirname, '..', '..');

const OLD_IBDB = 'https://www.ibdb.com/broadway-production/wanted-1928-1234';
const GOOD_IBDB = 'https://www.ibdb.com/broadway-production/wanted-2022-999999';

test('a 2022 show carrying an old-production ibdbUrl is flagged', () => {
  const { badIbdb } = findWrongProductionShows([
    { id: 'wanted-2022', openingDate: '2022-03-01', ibdbUrl: OLD_IBDB },
    { id: 'fine-2022', openingDate: '2022-03-01', ibdbUrl: GOOD_IBDB },
  ]);
  assert.deepEqual(badIbdb.map((x) => x.show.id), ['wanted-2022']);
  assert.equal(badIbdb[0].why, 'predates-show');
});

test('a cast with zero overlap with Playbill castBilling is flagged; an overlapping one is not', () => {
  const { disjointCast } = findWrongProductionShows([
    { id: 'wrong-cast', cast: ['A One', 'B Two', 'C Three'], castBilling: ['D Four', 'E Five', 'F Six'] },
    { id: 'ok-cast', cast: ['A One', 'B Two', 'C Three'], castBilling: ['A One', 'E Five', 'F Six'] },
  ]);
  assert.deepEqual(disjointCast.map((s) => s.id), ['wrong-cast']);
});

test('clean data yields no findings', () => {
  const r = findWrongProductionShows([{ id: 'x-2026', openingDate: '2026-10-29' }]);
  assert.equal(r.badIbdb.length, 0);
  assert.equal(r.disjointCast.length, 0);
});

test('validate-data.js reports both findings as errors, not warnings', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/validate-data.js'), 'utf8');
  assert.match(src, /findWrongProductionShows\(shows\)/);
  assert.match(src, /if \(badIbdb\.length > 0\) error\(/);
  assert.match(src, /if \(disjointCast\.length > 0\) error\(/);
  assert.doesNotMatch(src, /if \((badIbdb|disjointCast)\.length > 0\) warn\(/);
});
