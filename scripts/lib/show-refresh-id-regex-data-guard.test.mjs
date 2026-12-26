// BRO-9553: every show id in core data must pass the show-refresh store's ID_RE.
// A 128-char scraper-generated id (theatreinla regional) failed ID_RE ({0,120})
// and made every Publish Show Refresh write fail ("bad show id").
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const store = require('./show-refresh/store.js');

test('longest legal id (128 chars) passes ID_RE and SLICE_PATH_RE', () => {
  const id = 'a' + '-b'.repeat(63) + 'c'; // 128 chars
  assert.equal(id.length, 128);
  assert.ok(store.ID_RE.test(id));
  assert.ok(store.SLICE_PATH_RE.test(`show/${id}/0123456789abcdef.json`));
  assert.ok(!store.ID_RE.test('a'.repeat(129)));
});
