// BRO-9452: route-limbo lists refetches stuck 14+ days (stuckRows) without counting them as new routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
// Fixture shows.json before route-limbo.js loads: its import graph reads shows.json (BRO-9555).
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));
const { routeLimbo } = require('./route-limbo.js');

test('listing includes only refetches counted as stuck, without treating them as new routes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'limbo-stuck-'));
  try {
    const show = { id: 'example-2026', title: 'Example Show', openingDate: '2026-01-01' };
    const dir = path.join(root, show.id); fs.mkdirSync(dir);
    const data = { showId: show.id, contentTier: 'complete', fullText: 'Example Show. '.repeat(100) + ' now playing at the Booth Theatre. ' + 'Example Show. '.repeat(100) + ' currently running at the Shubert Theatre. ' + 'Example Show. '.repeat(100) + ' playing at the Palace Theatre. ', firstSeenAt: '2026-01-01', limboRoute: 'refetch', limboRule: 'no_scorable_text', paywalled: true };
    for (const [name, date] of [['old.json', '2026-01-01'], ['recent.json', '2026-01-18']]) fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...data, limboRoutedAt: date }));
    const result = routeLimbo({ root, shows: [show], allShows: true, nowMs: Date.parse('2026-01-21') });
    assert.equal(result.counts.stuckRefetch, 1);
    assert.deepEqual(result.stuckRows.map(row => row.file), ['old.json']);
    assert.equal(result.rows.length, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
