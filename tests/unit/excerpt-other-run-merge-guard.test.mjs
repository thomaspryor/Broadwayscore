// BRO-10328: real write guard with a self-contained review corpus, never live data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findExcerptWriteConflict } = require('../../scripts/lib/excerpt-other-run');
const { EXCERPT_FIELDS } = require('../../scripts/lib/excerpt-fields');
const { safeWriteReview, _setShowsCacheForTest } = require('../../scripts/lib/review-write-guard');
const quote = 'The players bring a remarkable warmth and wit to this memorable production.';
const ownQuote = 'A restless ensemble drives the evening forward with inventive staging and unexpected moments of silence.';
const shows = [
  { id: 'fixture-1976', title: 'Fixture Musical', openingDate: '1976-06-22', category: 'broadway' },
  { id: 'fixture-2011', title: 'Fixture Musical', openingDate: '2011-11-07', category: 'broadway' },
];
function corpus(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'excerpt-merge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  for (const id of ['fixture-1976', 'fixture-2011', '_pending/fixture-1976']) fs.mkdirSync(path.join(root, id), { recursive: true });
  fs.writeFileSync(path.join(root, 'fixture-2011/ap--critic.json'), JSON.stringify({ outletId: 'ap', publishDate: '2011-11-08', fullText: quote }));
  _setShowsCacheForTest(new Map(shows.map(s => [s.id, s])));
  t.after(() => _setShowsCacheForTest(null));
  return root;
}
const stub = { showId: 'fixture-1976', outletId: 'ap', criticName: 'Unknown', fullText: null };

for (const field of EXCERPT_FIELDS) {
  test(`refuses a foreign ${field} merged into an existing textless file`, t => {
    const root = corpus(t);
    const file = path.join(root, 'fixture-1976/ap--unknown.json');
    const before = JSON.stringify({ ...stub, firstSeenAt: '2026-01-01', assignedScore: 80 });
    fs.writeFileSync(file, before);
    const result = safeWriteReview(file, { ...stub, [field]: quote });
    assert.equal(result.skipped, 'excerpt-other-run');
    assert.equal(result.wrote, false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
}
for (const existing of [false, true]) {
  test(`refuses foreign excerpts in ${existing ? 'existing' : 'new'} pending stubs`, t => {
    const root = corpus(t);
    const file = path.join(root, '_pending/fixture-1976/ap--hash.json');
    if (existing) fs.writeFileSync(file, JSON.stringify(stub));
    const incoming = { ...stub, bwwExcerpt: quote };
    // Same decision used by gather's pending intake, before its raw write.
    assert.ok(findExcerptWriteConflict({ filePath: file, review: incoming, shows }));
    assert.equal(safeWriteReview(file, incoming).skipped, 'excerpt-other-run');
    assert.equal(fs.existsSync(file), existing);
    if (existing) assert.deepEqual(JSON.parse(fs.readFileSync(file)), stub);
  });
}

test('keeps own quotes, collected bodies, dated linked reviews and explicit inherited runs', t => {
  const root = corpus(t);
  const file = path.join(root, 'fixture-1976/ap--unknown.json');
  fs.writeFileSync(file, JSON.stringify(stub));
  const check = (review, list = shows) => findExcerptWriteConflict({ filePath: file, review: { ...stub, ...review }, shows: list });
  assert.equal(check({ bwwExcerpt: ownQuote }), null);
  assert.equal(check({ bwwExcerpt: quote, fullText: 'Own body' }), null);
  assert.equal(check({ bwwExcerpt: quote, url: 'https://example.com/review', publishDate: '1976-06-23' }), null);
  assert.equal(check({ bwwExcerpt: quote }, [{ ...shows[0], priorRuns: [{ id: shows[1].id }] }, shows[1]]), null);
  fs.writeFileSync(file, JSON.stringify({ ...stub, fullText: 'Collected body' }));
  assert.equal(check({ bwwExcerpt: quote }), null);
});

test('unchanged foreign quote does not block repairs, but cannot hide another new foreign quote', t => {
  const root = corpus(t);
  const file = path.join(root, 'fixture-1976/ap--unknown.json');
  fs.writeFileSync(file, JSON.stringify({ ...stub, bwwExcerpt: quote }));
  assert.equal(findExcerptWriteConflict({ filePath: file, review: { ...stub, bwwExcerpt: quote, lboRoundupExcerpt: ownQuote }, shows }), null);
  fs.writeFileSync(file, JSON.stringify({ ...stub, bwwExcerpt: ownQuote }));
  assert.ok(findExcerptWriteConflict({ filePath: file, review: { ...stub, bwwExcerpt: ownQuote, lboRoundupExcerpt: quote }, shows }));
});

test('gather routes both roundup merges through safeWriteReview and guards pending intake', () => {
  const src = fs.readFileSync(new URL('../../scripts/gather-reviews.js', import.meta.url), 'utf8');
  for (const [start, end] of [['// [3b/4]', '// [3c/4]'], ['// [3c/4]', '// Per-show health warnings']]) {
    const block = src.slice(src.indexOf(start), src.indexOf(end));
    assert.match(block, /if \(!safeWriteReview\(filePath, data, \{ merge: false \}\)\.wrote\)/);
    assert.doesNotMatch(block, /fs\.writeFileSync/);
  }
  const block = src.slice(src.indexOf('let _record = mergePendingRecord'), src.indexOf("console.log(`    → no byline"));
  assert.match(block, /findExcerptWriteConflict/);
  assert.ok(block.indexOf('findExcerptWriteConflict') < block.indexOf('fs.writeFileSync'));
  const replacement = src.slice(src.indexOf('applyUrlChangeInvariant(existingReview, replacement'), src.indexOf('JSON.stringify(replacement, null, 2)'));
  assert.match(replacement, /findExcerptWriteConflict/);
});

test('a replaced article cannot lend its old body or date to a new foreign quote', t => {
  const root = corpus(t);
  const file = path.join(root, 'fixture-1976/ap--unknown.json');
  const old = { ...stub, url: 'https://example.com/first', publishDate: '1976-06-23', fullText: 'The collected old article.' };
  fs.writeFileSync(file, JSON.stringify(old));
  assert.ok(findExcerptWriteConflict({ filePath: file, review: {
    ...old, url: 'https://example.com/second', fullText: null, bwwExcerpt: quote,
  }, shows }));
  // An unchanged old-article quote is cleared by the existing URL invariant.
  fs.writeFileSync(file, JSON.stringify({ ...old, fullText: null, bwwExcerpt: quote }));
  assert.equal(findExcerptWriteConflict({ filePath: file, review: {
    ...old, url: 'https://example.com/second', fullText: null, bwwExcerpt: quote,
  }, shows }), null);
});

test('a stale active listing does not authorize a new foreign pending stub', t => {
  const root = corpus(t);
  const review = { ...stub, bwwExcerpt: quote };
  fs.writeFileSync(path.join(root, 'fixture-1976/ap--unknown.json'), JSON.stringify(review));
  assert.ok(findExcerptWriteConflict({ filePath: path.join(root, '_pending/fixture-1976/ap--hash.json'), review, shows }));
});
