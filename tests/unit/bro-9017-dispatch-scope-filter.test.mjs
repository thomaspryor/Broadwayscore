// BRO-9017 item 3: deep-research is dispatched only for in-scope (Broadway) shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const { filterCommercialScopeSlugs } = require(path.join(ROOT, 'scripts/lib/commercial-dispatch-filter.js'));

const shows = [
  { id: 'a-2026', slug: 'a', category: 'broadway' },
  { id: 'b-off-2026', slug: 'b-off', category: 'off-broadway' },
  { id: 'c-2026', slug: 'c', category: 'broadway', _devOnly: true },
];

test('keeps Broadway, drops off-Broadway, dev-only and unknown slugs', () => {
  const r = filterCommercialScopeSlugs('a-2026,b-off-2026,c-2026,zzz', shows);
  assert.deepEqual(r.keep, ['a-2026']);
  assert.deepEqual(r.dropped, ['b-off-2026', 'c-2026', 'zzz']);
});

test('accepts slug as well as id, dedups, tolerates empty input', () => {
  assert.deepEqual(filterCommercialScopeSlugs('a,a-2026', shows).keep, ['a', 'a-2026']);
  assert.deepEqual(filterCommercialScopeSlugs('', shows).keep, []);
});

test('update-show-status dispatches deep research only from the scope-filtered output', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/update-show-status.yml'), 'utf8');
  const i = wf.indexOf("workflow_id: 'deep-research-commercial.yml'");
  const block = wf.slice(i - 400, i + 500);
  assert.match(block, /commercial_scope\.outputs\.commercial_shows/);
  assert.doesNotMatch(block, /filter\.outputs\.opened_shows/);
});
