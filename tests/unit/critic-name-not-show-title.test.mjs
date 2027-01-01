import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const guard = require('../../scripts/lib/review-write-guard');
const { readReviewForUpdate, persistReviewSnapshot } = require('../../scripts/lib/persist-review-snapshot');
const { findTitleBylines } = require('../../scripts/lib/critic-name-title');

const shows = [{ id: 'oscar', title: 'Good Night, Oscar' }, { id: 'maria', title: 'Maria Stuarda' }, { id: 'emma', title: 'Emma' }, { id: 'oliver', title: 'Oliver Twist' }];

test('audit identifies whole titles and multiword prefixes only', () => {
  const rows = [
    { showId: 'oscar', criticName: 'Good Night' }, { showId: 'maria', criticName: 'Maria Stuarda' },
    { showId: 'emma', criticName: 'Emma' }, { showId: 'oliver', criticName: 'Oliver' },
    { showId: 'oliver', criticName: 'Oliver Jones' }, { showId: 'oscar', criticName: 'Good Nightingale' },
  ];
  assert.deepEqual(findTitleBylines(rows, shows).map(r => r.criticName), ['Good Night', 'Maria Stuarda', 'Emma']);
});

test('both writers reject bad bylines and preserve real names', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-byline-'));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  guard._setShowsCacheForTest(new Map(shows.map(s => [s.id, s])));
  for (const [id, name, expected] of [['oscar', 'Good Night', 'Unknown'], ['maria', 'Maria Stuarda', 'Unknown'], ['oliver', 'Oliver', 'Oliver'], ['oliver', 'Oliver Jones', 'Oliver Jones']]) {
    const showDir = path.join(dir, id); fs.mkdirSync(showDir, { recursive: true });
    const file = path.join(showDir, 'example--critic.json');
    guard.safeWriteReview(file, { showId: id, criticName: name }, { merge: false });
    assert.equal(JSON.parse(fs.readFileSync(file)).criticName, expected);
    fs.writeFileSync(file, JSON.stringify({ showId: id, criticName: 'Previous Critic' }));
    const data = readReviewForUpdate(file); data.criticName = name;
    persistReviewSnapshot({ filePath: file, data }, () => {});
    assert.equal(JSON.parse(fs.readFileSync(file)).criticName, expected);
  }
});
