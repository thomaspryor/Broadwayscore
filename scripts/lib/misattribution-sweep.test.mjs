import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { selectMisattributionClears } = require('./misattribution-sweep');

test('a surge drains no more than 25 and reports the deferred files', () => {
  const files = Array.from({ length: 58 }, (_, i) => ({ rel: `show/${i}.json` }));
  const result = selectMisattributionClears(files, false);
  assert.equal(result.apply.length, 25);
  assert.equal(result.deferred.length, 33);
  assert.deepEqual([...result.apply, ...result.deferred], files);
  assert.equal(selectMisattributionClears(files, true).apply.length, 58);
  assert.equal(selectMisattributionClears(files.slice(0, 3), false).deferred.length, 0);
});
