// BRO-6250: every video caption carries the TikTok discovery tags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { tagsOf } = createRequire(import.meta.url)('./compare-make.js');

test('compare caption tags include #BroadwayTok and #TheaterTok', () => {
  const t = tagsOf({ title: 'Hamilton', category: 'broadway' }, { category: 'west-end' });
  assert.match(t, /#BroadwayTok/);
  assert.match(t, /#TheaterTok/);
});
