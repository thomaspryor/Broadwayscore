import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const caps = createRequire(import.meta.url)('./brightdata-caps.js');

test('BRO-7285: busy opening weeks keep bulk callers at 2450 per zone (reserve capped at 30%)', () => {
  assert.equal(caps.MAX_RESERVE_SHARE, 0.3);
  assert.equal(caps.effectiveCeilingForOpeningWindow({ ceiling: 3500, openingWindowShows: 23 }), 2450);
  assert.equal(caps.effectiveCeilingForOpeningWindow({ ceiling: 3500, openingWindowShows: 1 }), 3250);
});
