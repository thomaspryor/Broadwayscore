/**
 * rebuild-row-cache-hot-inputs.test.mjs (BRO-7766).
 *
 * The rebuild row cache (BRO-8503) hashes every repo file the rebuild reads, and one
 * changed hash discards every cached show. data/review-texts/failed-fetches.json and
 * data/nyt-critics-picks.json are rewritten by most CI runs, so on 2026-12-05/06 the
 * cache replayed on only 10 of 60 production rebuild-fast runs (e.g. run 47669349792:
 * "input changed: data/nyt-critics-picks.json, data/review-texts/failed-fetches.json;
 * replayed 0", show loop 369s vs 50s on a replaying run). Both files are now read
 * untracked and each show records the answers it used, like the critic registry
 * (BRO-8543). Real modules only (CLAUDE.md rule 15).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const reads = require('../../scripts/lib/critic-registry-reads.js');
const rowCache = require('../../scripts/lib/rebuild-row-cache.js');
const hot = require('../../scripts/lib/rebuild-hot-input-lookups.js');
const ROOT = path.resolve(import.meta.dirname, '../..');
const REBUILD = fs.readFileSync(path.join(ROOT, 'scripts/rebuild-all-reviews.js'), 'utf8');
// begin() records the registry's presence: stand in a fixture so no test reads data/critic-registry.json.
reads._internal.setRaw({ _meta: {}, critics: {} });

test('a read inside readUntracked stays out of the row-cache manifest; reads outside it are tracked', () => {
  // The manifest only tracks files under the repo: scratch files there, never real data (live-data lane).
  const dir = fs.mkdtempSync(path.join(ROOT, 'tmp-row-cache-'));
  const inside = path.join(dir, 'hot.json');
  const outside = path.join(dir, 'cold.json');
  fs.writeFileSync(inside, '{}');
  fs.writeFileSync(outside, '{}');
  const t = rowCache.startReadTracking({ env: { REBUILD_ROW_CACHE: 'write' } });
  try {
    reads.readUntracked(() => fs.readFileSync(inside));
    assert.equal(reads.readingUntracked(), false, 'the untracked window closes after fn returns');
    assert.throws(() => reads.readUntracked(() => { throw new Error('boom'); }), /boom/);
    assert.equal(reads.readingUntracked(), false, 'the untracked window closes when fn throws');
    fs.readFileSync(outside);
  } finally { t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  assert.ok(!t.readPaths.has(inside), 'a read inside readUntracked was tracked');
  assert.ok(t.readPaths.has(outside), 'tracking itself must still work outside the window');
});

test('the real failed-fetch lookup replays while other entries churn and rebuilds when a used entry changes', () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-ff-'));
  const file = path.join(dir, 'failed-fetches.json');
  const write = (rows) => { fs.writeFileSync(file, JSON.stringify(rows)); hot.loadFailedFetches(file); };
  try {
    const used = { reviewId: 'show-a/nyt--x.json', failureReason: 'paywall', lastFailedAt: '2026-12-05T00:00:00Z' };
    write([used]);
    reads.begin();
    assert.equal(hot.failedFetchFor('show-a/nyt--x.json').failureReason, 'paywall');
    assert.equal(hot.failedFetchFor('show-a/vulture--y.json'), undefined); // a miss is an answer too
    const rec = reads.end();
    assert.ok(rec.some(([k, key]) => k === 'failed-fetch' && key === 'show-a/vulture--y.json'), 'the miss was recorded');
    assert.equal(reads.matches(rec), true);
    write([used, { reviewId: 'show-b/variety--z.json', failureReason: 'garbage_content' }]); // another show's new failure
    assert.equal(reads.matches(rec), true, 'an unrelated entry must not rebuild this show');
    write([used, { reviewId: 'show-a/vulture--y.json', failureReason: 'url_dead_404' }]);
    assert.equal(reads.matches(rec), false, 'a review this show used gaining an entry must rebuild it');
    write([{ ...used, failureReason: 'url_content_mismatch' }]);
    assert.equal(reads.matches(rec), false, 'a changed used entry must rebuild the show');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the real NYT pick lookup records per-URL answers and reads its source untracked', () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'tmp-row-cache-'));
  const picks = path.join(dir, 'nyt-critics-picks.json');
  fs.writeFileSync(picks, '{"urls":[]}');
  let set = new Set(['https://www.nytimes.com/a']);
  hot.setNytPickSource(() => { fs.readFileSync(picks); return set; });
  const t = rowCache.startReadTracking({ env: { REBUILD_ROW_CACHE: 'write' } });
  let rec;
  try {
    reads.begin();
    assert.equal(hot.isNytCriticsPick('https://www.nytimes.com/a'), true);
    assert.equal(hot.isNytCriticsPick('https://www.nytimes.com/b'), false);
    rec = reads.end();
  } finally { t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  assert.ok(!t.readPaths.has(picks), 'the pick source was whole-file tracked');
  assert.equal(reads.matches(rec), true);
  set = new Set(['https://www.nytimes.com/a', 'https://www.nytimes.com/c']);
  hot.setNytPickSource(() => set);
  assert.equal(reads.matches(rec), true, 'a new pick for another review must not rebuild this show');
  set = new Set(['https://www.nytimes.com/b']);
  hot.setNytPickSource(() => set);
  assert.equal(reads.matches(rec), false, 'a pick this show used flipping must rebuild it');
});

// Class guard: the rebuild may only consult these two files through the tracked lookups. A new
// direct read inside the show loop would replay rows built from a stale answer (silently wrong),
// and a read outside readUntracked would put the whole-file hash back (cache discarded every run).
test('the rebuild reads failed-fetches.json and NYT picks only through rebuild-hot-input-lookups', () => {
  const code = REBUILD.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.match(code, /hotInputs\.loadFailedFetches\(failedFetchesPath\)/);
  assert.match(code, /hotInputs\.setNytPickSource\(buildNytCriticsPickUrls\)/);
  assert.equal((code.match(/buildNytCriticsPickUrls\b/g) || []).length, 2, 'buildNytCriticsPickUrls used outside the untracked pick source');
  assert.ok(!/failed-fetches\.json['"`]\)?\s*,\s*['"]utf8/.test(code) && !/readFileSync\(failedFetchesPath/.test(code), 'failed-fetches.json read directly');
  assert.ok((code.match(/hotInputs\.failedFetchFor\(/g) || []).length >= 2, 'the classifier sites must use failedFetchFor()');
  assert.match(code, /hotInputs\.isNytCriticsPick\(canonicalPickUrl\(/);
  assert.ok(!/nytCriticsPickUrls|failedFetchMap/.test(code), 'a private copy of the pick set or failed-fetch map is back in the rebuild');
});

// The lease file: the loop's only dependency is leasedShowIds, carried in every show's signature.
test('the lease file is never in the row-cache manifest, and leased state is in each show signature', () => {
  const leases = path.join(ROOT, 'data', 'opening-night', 'leases.json');
  assert.equal(rowCache._internal.isTrackedPath(leases, null), false);
  const code = REBUILD.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.equal((code.match(/leaseGuard\.\w+\(/g) || []).length, 2, 'a new leaseGuard call in the rebuild: if it runs in the loop, its answer is not in any signature');
  assert.match(code, /leasedShowIds\.has\(id\) \? 'leased' : ''/, "a show's own leased state left its row-cache signature");
  assert.match(code, /leasedShowIds\.has\(l\) \|\| !showDirs\.includes\(l\) \? 'absent'/, "a linked show's leased state left the signature");
});

test('the row-cache format moved past 5, so caches saved with the files in the manifest are not reused', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/lib/rebuild-row-cache.js'), 'utf8');
  const m = src.match(/const FORMAT = (\d+);/);
  assert.ok(m && Number(m[1]) >= 6);
});

test('discardedByData names changed data/ inputs (the advisory annotation), never a code file', () => {
  const { isDataInput } = rowCache._internal;
  assert.equal(isDataInput('data/review-texts/failed-fetches.json'), true);
  assert.equal(isDataInput('data/nyt-critics-picks.json'), true);
  assert.equal(isDataInput('scripts/lib/scraper.js'), false);
  assert.equal(isDataInput('database/x.json'), false);
  // End to end on a code-file change (scratch file in the repo, no data/ writes): an expected miss, no annotation.
  const os = require('node:os');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-inputs-'));
  const codeTmp = fs.mkdtempSync(path.join(ROOT, 'tmp-row-cache-'));
  try {
    const codeFile = path.join(codeTmp, 'code.js');
    fs.writeFileSync(codeFile, 'module.exports = 1;');
    const cachePath = path.join(cacheDir, 'c.json');
    rowCache.createRowCache({ mode: 'write', cachePath, tracker: { readPaths: new Set([codeFile]), writtenShows: new Set() }, log: () => {} }).save('g');
    fs.writeFileSync(codeFile, 'module.exports = 2;');
    const code = rowCache.createRowCache({ mode: 'on', cachePath, log: () => {} });
    code.load('g');
    assert.match(code.summary(), /input changed: .*code\.js/);
    assert.deepEqual(code.discardedByData(), []);
  } finally { fs.rmSync(cacheDir, { recursive: true, force: true }); fs.rmSync(codeTmp, { recursive: true, force: true }); }
});
