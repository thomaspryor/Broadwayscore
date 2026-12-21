// BRO-8250 (skeptic gaps): the real sweep() output drives aged-out resolution, against a fixture data tree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sweep, agedOutResolvable } = require('../audit-coverage-holes.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
process.on('exit', require('./shows-json-fixture.js').useShowsFixture([]));

const NOW = Date.parse('2026-12-03T00:00:00Z');
// Scored, so the fixture show has no C (never scored) row: BRO-5825 made an undecided C row hold the condition open.
const review = (extra = {}) => ({ outletId: 'x', url: 'https://example.com/a', fullText: 'text', isFullReview: true, humanReviewScore: 70, ...extra });

function tree(t, { badFile = false, badReviewsJson = false } = {}) {
  const root = makeTmpDir(t, 'cov-holes-');
  fs.mkdirSync(path.join(root, 'data', 'review-texts', 'old-clean'), { recursive: true });
  fs.mkdirSync(path.join(root, 'data', 'review-texts', 'old-bad'), { recursive: true });
  const show = (id) => ({ id, title: id, status: 'open', openingDate: '2026-09-01', category: 'broadway' });
  fs.writeFileSync(path.join(root, 'data', 'shows.json'), JSON.stringify([show('old-clean'), show('old-bad')]));
  fs.writeFileSync(path.join(root, 'data', 'reviews.json'), badReviewsJson ? '{not json' : JSON.stringify({ reviews: [] }));
  fs.writeFileSync(path.join(root, 'data', 'review-texts', 'old-clean', 'x--a.json'), JSON.stringify(review()));
  fs.writeFileSync(path.join(root, 'data', 'review-texts', 'old-bad', 'x--a.json'), badFile ? '{broken' : JSON.stringify(review()));
  return root;
}

const keys = ['coverage-holes:old-clean', 'coverage-holes:old-bad'];

test('real sweep: fully read aged-out shows with no rows resolve', (t) => {
  const out = sweep({ root: tree(t), now: NOW, recentDays: 14 });
  assert.deepEqual(out.recentShows, []);
  assert.deepEqual(agedOutResolvable(keys, out).sort(), ['coverage-holes:old-bad', 'coverage-holes:old-clean']);
});

test('real sweep: a show with an unreadable review file stays open, its sibling still resolves', (t) => {
  const out = sweep({ root: tree(t, { badFile: true }), now: NOW, recentDays: 14 });
  assert.ok(out.unreadable >= 1);
  assert.deepEqual(agedOutResolvable(keys, out), ['coverage-holes:old-clean']);
});

test('real sweep: an aged-out show with an undecided never-scored (C) row stays open (BRO-5825)', (t) => {
  const root = tree(t);
  fs.writeFileSync(path.join(root, 'data', 'review-texts', 'old-bad', 'x--a.json'), JSON.stringify(review({ humanReviewScore: undefined })));
  const out = sweep({ root, now: NOW, recentDays: 14 });
  assert.ok(out.C.some((r) => r.show === 'old-bad' && !r.decision));
  assert.deepEqual(agedOutResolvable(keys, out), ['coverage-holes:old-clean']);
});

test('real sweep: an unreadable reviews.json resolves nothing', (t) => {
  const out = sweep({ root: tree(t, { badReviewsJson: true }), now: NOW, recentDays: 14 });
  assert.deepEqual(agedOutResolvable(keys, out), []);
});
