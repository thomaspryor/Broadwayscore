// BRO-9553: every show id in core data must pass the show-refresh store's ID_RE.
// A 128-char scraper-generated id (theatreinla regional) failed ID_RE ({0,120})
// and made every Publish Show Refresh write fail ("bad show id").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const store = require('./show-refresh/store.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const f = path.join(root, 'data', 'shows.json');

test('longest legal id (128 chars) passes ID_RE and SLICE_PATH_RE', () => {
  const id = 'a' + '-b'.repeat(63) + 'c'; // 128 chars
  assert.equal(id.length, 128);
  assert.ok(store.ID_RE.test(id));
  assert.ok(store.SLICE_PATH_RE.test(`show/${id}/0123456789abcdef.json`));
  assert.ok(!store.ID_RE.test('a'.repeat(129)));
});

test('all shows.json ids are accepted by the show-refresh store', { skip: !fs.existsSync(f) }, () => {
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  const bad = (Array.isArray(j) ? j : j.shows).map((s) => s.id).filter((id) => !store.ID_RE.test(id));
  assert.deepEqual(bad, []);
});
