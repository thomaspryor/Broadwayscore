/**
 * BRO-10020 acceptance probe: the six New York shows added by BRO-9898 keep at least two scored
 * reviews each. Asserts against LIVE data, so it is never run by the CI unit batches.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'reviews.json');
const SHOWS = ['blooming-in-dry-season', 'the-bad-daters', 'the-door-slams-a-glass-trembles', 'the-approach',
  'christmas-eve-in-dikanka', 'i-wanttt-a-unicorn-frappe'].map((s) => `${s}-off-broadway-2026`);

test('each of the six shows has at least two scored reviews', { skip: fs.existsSync(FILE) ? false : 'no local data' }, () => {
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const rows = data.reviews || data;
  for (const id of SHOWS) {
    const n = rows.filter((r) => r.showId === id && r.assignedScore != null).length;
    assert.ok(n >= 2, `${id} has ${n} scored review(s)`);
  }
});
