// BRO-8835: colocated unit test for show-id-rename.js so the landed-change proof audit has a run to point at.
// Pure functions only: no data/, no private repos, no writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { yearlessSlug, detectJsonFormat, rewriteText, countEdits } = require('./show-id-rename.js');

test('yearlessSlug drops the trailing -YYYY and leaves a yearless id alone', () => {
  assert.equal(yearlessSlug('foo-bar-2026'), 'foo-bar');
  assert.equal(yearlessSlug('foo'), 'foo');
});

test('detectJsonFormat keeps the indent and trailing newline convention', () => {
  assert.deepEqual(detectJsonFormat('{\n  "a": 1\n}\n'), { indent: '  ', trailingNewline: true });
  assert.deepEqual(detectJsonFormat('{"a":1}'), { indent: 0, trailingNewline: false });
});

test('rewriteText replaces a showId value, leaves other values, and reports no residual', () => {
  const ctx = { oldId: 'foo-2026', newId: 'bar-2026', oldSlug: 'foo', newSlug: 'bar', slugChanged: true };
  const r = rewriteText(JSON.stringify({ showId: 'foo-2026', x: 'keep' }), [], ctx);
  assert.deepEqual(r.doc, { showId: 'bar-2026', x: 'keep' });
  assert.equal(r.residual.total, 0);
  assert.equal(countEdits(r.edits).refs, 1);
});
