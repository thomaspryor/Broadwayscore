import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { raiseStaleAllTime } = require('../../scripts/lib/alltime-attribution.js');
const history = { weeks: { '2001-12-09': {} } };

for (const status of ['partial', 'gaps']) {
  test(`${status} floor uses one coherent weekly row`, () => {
    const entry = { allTime: { gross: 100, performances: 900, attendance: 50000 } };
    const own = { status, gross: 200, performances: 12, attendance: 1200, weeks: 2, gaps: 1, since: '2020-01-05' };
    raiseStaleAllTime(entry, own, history);
    assert.deepEqual(entry.allTime, { gross: 200, performances: 12, attendance: 1200 });
    assert.equal(entry.allTimeFloor, true);
  });
}

test('missing weekly attendance stays unknown rather than borrowing stored count', () => {
  const entry = { allTime: { gross: 100, performances: 900, attendance: 50000 } };
  const own = { status: 'gaps', gross: 200, performances: 12, attendance: null, weeks: 2, gaps: 1, since: '2020-01-05' };
  raiseStaleAllTime(entry, own, history);
  assert.deepEqual(entry.allTime, { gross: 200, performances: 12, attendance: null });
});

test('does not replace an unchanged gross', () => {
  const entry = { allTime: { gross: 200, performances: 900, attendance: 50000 } };
  assert.equal(raiseStaleAllTime(entry, { status: 'partial', gross: 200 }, history), null);
  assert.deepEqual(entry.allTime, { gross: 200, performances: 900, attendance: 50000 });
});
