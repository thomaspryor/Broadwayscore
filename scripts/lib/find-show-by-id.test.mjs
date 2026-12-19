import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findShowByIdOrAlias } = require('./find-show-by-id.js');

const shows = [
  { id: 'the-snowman-off-west-end-2026', aliases: ['the-snowman-west-end-2026'] },
  { id: 'hangmen-2022' },
];

test('exact id wins', () => {
  assert.equal(findShowByIdOrAlias(shows, 'hangmen-2022').id, 'hangmen-2022');
});

test('a renamed id resolves through aliases', () => {
  assert.equal(findShowByIdOrAlias(shows, 'the-snowman-west-end-2026').id, 'the-snowman-off-west-end-2026');
});

test('an id an exact row owns is not shadowed by another row alias', () => {
  const rows = [{ id: 'b', aliases: ['a'] }, { id: 'a' }];
  assert.equal(findShowByIdOrAlias(rows, 'a').id, 'a');
});

test('unknown id returns null; accepts the { shows } wrapper', () => {
  assert.equal(findShowByIdOrAlias({ shows }, 'nope-2026'), null);
  assert.equal(findShowByIdOrAlias({ shows }, 'hangmen-2022').id, 'hangmen-2022');
});

test('empty id returns null instead of matching anything', () => {
  assert.equal(findShowByIdOrAlias(shows, ''), null);
  assert.equal(findShowByIdOrAlias(shows, undefined), null);
});

// BRO-8968: gather-reviews got dispatched with former ids and went red (exit 2).
const { resolveShowIdAliases } = require('./find-show-by-id.js');

test('resolveShowIdAliases maps former ids to live ids, keeps unknowns, dedupes', () => {
  const r = resolveShowIdAliases({ shows }, ['the-snowman-west-end-2026', 'nope-2026', 'the-snowman-off-west-end-2026', 'hangmen-2022']);
  assert.deepEqual(r.ids, ['the-snowman-off-west-end-2026', 'nope-2026', 'hangmen-2022']);
  assert.deepEqual(r.renamed, [{ from: 'the-snowman-west-end-2026', to: 'the-snowman-off-west-end-2026' }]);
});

test('gather-reviews resolves aliases at both entry points (CLI ids and gatherReviewsForShow)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../gather-reviews.js', import.meta.url), 'utf8');
  assert.match(src, /resolveShowIdAliases\(.*flags\.showIds\)/, 'main() must resolve --shows ids through aliases');
  const load = src.slice(src.indexOf('function loadShowData('), src.indexOf('function loadShowData(') + 600);
  assert.match(load, /findShowByIdOrAlias\(/, 'loadShowData must fall back to aliases');
});

test('collect-review-texts resolves SHOW_FILTER aliases too (gather dispatches collect with the requested ids)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  assert.match(src, /showFilterSet: resolveFilterAliases\(parseShowFilter\(/);
});
