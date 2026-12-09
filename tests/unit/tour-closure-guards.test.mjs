import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { tourClosureProblems } = require('../../scripts/lib/tour-closure-guards.js');

const schedules = {
  'a-tour-2026': { stops: [{ start: '2026-10-01', end: '2026-10-06' }, { start: '2027-02-01', end: '2027-02-06' }] },
  'b-tour-2025': { stops: [{ start: '2025-10-01', end: '2025-10-06' }] },
};
test('closed tour with no closingDate is flagged (the Mincemeat shape)', () => {
  const r = tourClosureProblems([{ id: 'a-tour-2026', status: 'closed' }], schedules, '2026-12-09');
  assert.deepEqual(r.noClosingDate, ['a-tour-2026']);
});
test('closed tour with a stop still ahead is flagged', () => {
  const r = tourClosureProblems([{ id: 'a-tour-2026', status: 'closed', closingDate: '2026-10-06' }], schedules, '2026-12-09');
  assert.deepEqual(r.futureStops, [{ id: 'a-tour-2026', lastEnd: '2027-02-06' }]);
  assert.deepEqual(r.noClosingDate, []);
});
test('a properly closed tour, an open tour and a Broadway show are clean', () => {
  const r = tourClosureProblems([
    { id: 'b-tour-2025', status: 'closed', closingDate: '2025-10-06' },
    { id: 'a-tour-2026', status: 'open' },
    { id: 'hamilton', status: 'closed' },
  ], schedules, '2026-12-09');
  assert.deepEqual(r, { noClosingDate: [], futureStops: [] });
});
test('validate-data.js wires the guard in', () => {
  const src = fs.readFileSync(new URL('../../scripts/validate-data.js', import.meta.url), 'utf8');
  assert.match(src, /tourClosureProblems\(/);
});
