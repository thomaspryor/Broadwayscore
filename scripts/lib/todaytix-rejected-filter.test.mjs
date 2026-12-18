import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const { dropRejectedTodayTixMatch } = createRequire(import.meta.url)('./todaytix-rejected-filter.js');

test('a listing named in todaytixRejectedIds is dropped, any id type', () => {
  const show = { todaytixRejectedIds: [45788, '46954'] };
  assert.equal(dropRejectedTodayTixMatch({ id: 46954 }, show), null);
  assert.equal(dropRejectedTodayTixMatch({ id: '45788' }, show), null);
});
test('other listings and rows without a reject list pass through', () => {
  assert.deepEqual(dropRejectedTodayTixMatch({ id: 1 }, { todaytixRejectedIds: [2] }), { id: 1 });
  assert.deepEqual(dropRejectedTodayTixMatch({ id: 1 }, {}), { id: 1 });
  assert.equal(dropRejectedTodayTixMatch(null, { todaytixRejectedIds: [1] }), null);
});
test('the fetcher routes every catalogue match through the filter', () => {
  const src = fs.readFileSync(new URL('../fetch-show-images-auto.js', import.meta.url), 'utf8');
  assert.match(src, /function matchTodayTixShow\([^)]*\) \{\s*return dropRejectedTodayTixMatch\(matchTodayTixShowUnfiltered\(/);
  assert.equal((src.match(/matchTodayTixShowUnfiltered\(/g) || []).length, 2); // definition + the one wrapper call
});
