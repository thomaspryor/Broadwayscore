import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const shows = [{ id: 'oscar', title: 'Good Night, Oscar' }, { id: 'maria', title: 'Maria Stuarda' }, { id: 'emma', title: 'Emma' }, { id: 'oliver', title: 'Oliver Twist' }];
process.on('exit', require('../../scripts/lib/shows-json-fixture').useShowsFixture(shows));
const guard = require('../../scripts/lib/review-write-guard');
const { readReviewForUpdate, persistReviewSnapshot } = require('../../scripts/lib/persist-review-snapshot');
const { findTitleBylines } = require('../../scripts/lib/critic-name-title');
const { applyPageByline, createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer');

test('audit identifies whole titles and multiword prefixes only', () => {
  const rows = [
    { showId: 'oscar', criticName: 'Good Night' }, { showId: 'maria', criticName: 'Maria Stuarda' },
    { showId: 'emma', criticName: 'Emma' }, { showId: 'oliver', criticName: 'Oliver' },
    { showId: 'oliver', criticName: 'Oliver Jones' }, { showId: 'oscar', criticName: 'Good Nightingale' },
  ];
  assert.deepEqual(findTitleBylines(rows, shows).map(r => r.criticName), ['Good Night', 'Maria Stuarda', 'Emma']);
});

test('page bylines refuse titles before renaming and accept a real critic', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-page-'));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  guard._setShowsCacheForTest(new Map(shows.map(s => [s.id, s])));
  const showDir = path.join(dir, 'maria'); fs.mkdirSync(showDir);
  const file = path.join(showDir, 'guardian--unknown.json');
  const data = { showId: 'maria', outletId: 'guardian', criticName: 'Unknown', url: 'https://www.theguardian.com/stage/review' };
  fs.writeFileSync(file, JSON.stringify(data));
  const bad = applyPageByline(file, data, { showId: 'maria', criticName: 'Maria Stuarda' });
  assert.equal(bad.reason, 'show-title');
  assert.equal(fs.existsSync(file), true);
  const good = applyPageByline(file, data, { showId: 'maria', criticName: 'Arifa Akbar' });
  assert.equal(good.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(good.newPath)).criticName, 'Arifa Akbar');
});

test('rename writer does not persist a title byline', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-rename-'));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  guard._setShowsCacheForTest(new Map(shows.map(s => [s.id, s])));
  const showDir = path.join(dir, 'maria'); fs.mkdirSync(showDir);
  const src = path.join(showDir, 'guardian--unknown.json');
  const dst = path.join(showDir, 'guardian--maria-stuarda.json');
  fs.writeFileSync(src, JSON.stringify({ showId: 'maria', criticName: 'Unknown' }));
  assert.equal(guard.safeRenameReview(src, dst, { newData: { showId: 'maria', criticName: 'Maria Stuarda' } }).wrote, true);
  assert.equal(JSON.parse(fs.readFileSync(dst)).criticName, 'Unknown');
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

test('a new review with a title byline is filed as unknown and can be named later', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-create-'));
  t.after(() => { guard._setShowsCacheForTest(null); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  guard._setShowsCacheForTest(new Map(shows.map(s => [s.id, s])));
  const result = createOrMergeReviewFile('maria', {
    outlet: 'The Guardian', outletId: 'guardian', criticName: 'Maria Stuarda', url: 'https://www.theguardian.com/stage/2026/jan/01/maria-stuarda-review',
    source: 'test',
  }, { reviewTextsDir: dir, knownShowIds: ['maria'] });
  assert.equal(result.action, 'new', JSON.stringify(result));
  assert.equal(path.basename(result.filepath), 'guardian--unknown.json');
  const record = JSON.parse(fs.readFileSync(result.filepath, 'utf8'));
  assert.equal(record.criticName, 'Unknown');
  const named = applyPageByline(result.filepath, record, { showId: 'maria', criticName: 'Arifa Akbar' });
  assert.equal(named.applied, true, named.reason);
});
