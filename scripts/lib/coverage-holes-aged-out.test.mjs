// BRO-8250: coverage-holes alerts for shows that aged out of the recent window must resolve once clean.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { agedOutResolvable } = require('../audit-coverage-holes.js');

const out = { recentShows: ['new-show'], scannedShows: ['old-clean', 'old-dirty', 'old-queued'], B: [{ show: 'old-dirty', file: 'x' }], F: [{ show: 'old-queued', queued: true }], G: [] };

test('aged-out show with no rows needing a person is resolvable', () => {
  assert.deepEqual(agedOutResolvable(['coverage-holes:old-clean'], out), ['coverage-holes:old-clean']);
});
test('aged-out show that still has a B row stays open', () => {
  assert.deepEqual(agedOutResolvable(['coverage-holes:old-dirty'], out), []);
});
test('recent shows and other condition families are left to the main loop', () => {
  assert.deepEqual(agedOutResolvable(['coverage-holes:new-show', 'red-first-skip:BRO-1'], out), []);
});
test('a show the sweep did not fully read is never called clean (outside --days, removed, unreadable file)', () => {
  assert.deepEqual(agedOutResolvable(['coverage-holes:never-scanned'], out), []);
});
test('a queued or decided row is a temporary state: the key stays open', () => {
  assert.deepEqual(agedOutResolvable(['coverage-holes:old-queued'], out), []);
});
