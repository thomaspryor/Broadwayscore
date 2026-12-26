import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { HEADER, diffShows, processCorrections } = require('./weekly-review-sheet');

test('weekly rows include new and changed shows', () => {
  const base = { id: 'a', title: 'A', category: 'broadway', status: 'open', venue: 'Old' };
  const result = diffShows([base], [{ ...base, venue: 'New' }, { id: 'b', title: 'B', category: 'off-broadway', status: 'open' }]);
  assert.deepEqual(result.rows.map(row => row[2]), ['New show', 'Updated: theater']);
});

test('corrections are queued for review, never marked applied, and existing statuses survive', () => {
  const result = processCorrections([HEADER,
    ['A', '', '', '', '', '', '', false, 'New theater', 'Official site'],
    ['B', '', '', '', '', '', '', false, 'New date', ''],
    ['C', '', '', '', '', '', '', true, '', ''],
    ['D', '', '', '', '', '', '', false, 'Old correction', 'Source', 'Applied', 'Done'],
  ]);
  assert.deepEqual(result.updates, [
    { row: 2, status: 'Needs review', note: 'Correction received; awaiting review.' },
    { row: 3, status: 'Needs source', note: 'Please add a source for this correction.' },
  ]);
  assert.deepEqual(result.corrections.map(c => c.row), [2, 3]);
});

test('rejects a mismatched sheet header', () => {
  assert.throws(() => processCorrections([['Show', 'Wrong']]), /header/i);
});
