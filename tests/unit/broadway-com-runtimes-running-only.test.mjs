// BRO-10182: Broadway.com describes the latest production of a title. Reading it for closed shows gave 47 old productions
// the running time of a later one (Evita 1979 and 2012, both 2h 25m).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { entryForRunningShow } = require('../../scripts/lib/broadway-com-runtimes.js');

test('a closed show never takes the running time of the production on now', () => {
  const page = { 'evita-1979': { runtime: '2h 25m' }, 'hamilton-2015': { runtime: '2h 45m' } };
  assert.equal(entryForRunningShow(page, { id: 'evita-1979', status: 'closed' }), null);
  assert.equal(entryForRunningShow(page, { id: 'hamilton-2015', status: 'open' }).runtime, '2h 45m');
  assert.equal(entryForRunningShow(page, { id: 'six-2021', status: 'open' }), null);
});
