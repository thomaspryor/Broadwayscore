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
const ROOT = path.resolve(import.meta.dirname, '../..');
const REBUILD = fs.readFileSync(path.join(ROOT, 'scripts/rebuild-all-reviews.js'), 'utf8');

test('a read inside readUntracked stays out of the row-cache manifest; reads outside it are tracked', () => {
  const picks = path.join(ROOT, 'data', 'nyt-critics-picks.json');
  const designations = path.join(ROOT, 'data', 'designations.json');
  const t = rowCache.startReadTracking({ env: { REBUILD_ROW_CACHE: 'write' } });
  try {
    reads.readUntracked(() => { try { fs.readFileSync(picks); } catch { /* missing locally is fine */ } });
    assert.equal(reads.readingUntracked(), false, 'the untracked window closes after fn returns');
    assert.throws(() => reads.readUntracked(() => { throw new Error('boom'); }), /boom/);
    assert.equal(reads.readingUntracked(), false, 'the untracked window closes when fn throws');
    try { fs.readFileSync(designations); } catch { /* ignore */ }
  } finally { t.stop(); }
  assert.ok(!t.readPaths.has(picks), 'nyt-critics-picks.json was whole-file tracked');
  assert.ok(t.readPaths.has(designations), 'tracking itself must still work outside the window');
});

test('a keyed lookup replays while unrelated entries churn and rebuilds when the used entry changes', () => {
  const map = new Map([['show-a/nyt--x.json', { failureReason: 'paywall', lastFailedAt: '2026-12-05T00:00:00Z' }]]);
  const lookup = reads.defineLookup('test-hot-input', (id) => map.get(id));
  reads.begin();
  lookup('show-a/nyt--x.json');
  lookup('show-a/vulture--y.json'); // a miss is an answer too
  const rec = reads.end();
  assert.equal(reads.matches(rec), true);
  map.set('show-b/variety--z.json', { failureReason: 'garbage_content' }); // another show's new failure
  assert.equal(reads.matches(rec), true, 'an unrelated entry must not rebuild this show');
  map.set('show-a/vulture--y.json', { failureReason: 'url_dead_404' }); // a review this show used now has an entry
  assert.equal(reads.matches(rec), false);
  map.delete('show-a/vulture--y.json');
  assert.equal(reads.matches(rec), true);
  map.get('show-a/nyt--x.json').failureReason = 'url_content_mismatch';
  assert.equal(reads.matches(rec), false, 'a changed used entry must rebuild the show');
});

// Class guard: the rebuild may only consult these two files through their tracked lookups. A new
// direct read inside the show loop would replay rows built from a stale answer (silently wrong),
// and a read outside readUntracked would put the whole-file hash back (cache discarded every run).
test('the rebuild reads failed-fetches.json and nyt-critics-picks.json untracked and only through tracked lookups', () => {
  const code = REBUILD.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.match(code, /readUntracked\(\(\) => fs\.readFileSync\(failedFetchesPath/);
  assert.match(code, /readUntracked\(buildNytCriticsPickUrls\)/);
  assert.match(code, /defineLookup\('failed-fetch', \(id\) => failedFetchMap\.get\(id\)\)/);
  assert.match(code, /defineLookup\('nyt-critics-pick', \(canonicalUrl\) => getNytCriticsPickUrls\(\)\.has\(canonicalUrl\)\)/);
  // Every other use of the map or the set is a load-time one (size log, set build), never a per-show read.
  const mapReads = code.match(/failedFetchMap\.(get|has|forEach|entries|values|keys)\b/g) || [];
  assert.equal(mapReads.length, 1, `failedFetchMap read outside failedFetchFor(): ${mapReads.join(', ')}`);
  assert.equal((code.match(/(?<!function )getNytCriticsPickUrls\(\)/g) || []).length, 1, 'getNytCriticsPickUrls() called outside isNytCriticsPick()');
  assert.equal((code.match(/buildNytCriticsPickUrls\b/g) || []).length, 2, 'buildNytCriticsPickUrls used outside the untracked getter');
  assert.ok((code.match(/failedFetchFor\(/g) || []).length >= 2, 'the classifier sites must use failedFetchFor()');
  assert.ok(/isNytCriticsPick\(canonicalPickUrl\(/.test(code), 'the designation site must use isNytCriticsPick()');
});

// The lease file: the loop's only dependency is leasedShowIds, carried in every show's signature.
test('the rebuild reads the opening-night lease file untracked, and leased state is in each show signature', () => {
  const code = REBUILD.split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  assert.match(code, /readUntracked\(\(\) => leaseGuard\.syncIfMissing\(\)\)/);
  assert.match(code, /new Set\(criticRegistryReads\.readUntracked\(\(\) => leaseGuard\.leasedShowIds\(\)\)\)/);
  assert.equal((code.match(/leaseGuard\.\w+\(/g) || []).length, 2, 'a new leaseGuard call in the rebuild: it would be tracked (or, in the loop, untracked and unsigned)');
  assert.match(code, /leasedShowIds\.has\(id\) \? 'leased' : ''/, "a show's own leased state left its row-cache signature");
  assert.match(code, /leasedShowIds\.has\(l\) \|\| !showDirs\.includes\(l\) \? 'absent'/, "a linked show's leased state left the signature");
});

test('the row-cache format moved past 5, so caches saved with the files in the manifest are not reused', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/lib/rebuild-row-cache.js'), 'utf8');
  const m = src.match(/const FORMAT = (\d+);/);
  assert.ok(m && Number(m[1]) >= 6);
});

test('discardedByData names a changed data/ input (the advisory annotation), never a code file', () => {
  const os = require('node:os');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-inputs-'));
  const dataTmp = fs.mkdtempSync(path.join(ROOT, 'data', 'tmp-row-cache-'));
  const codeTmp = fs.mkdtempSync(path.join(ROOT, 'tmp-row-cache-'));
  const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
  try {
    const dataFile = path.join(dataTmp, 'hot.json');
    const codeFile = path.join(codeTmp, 'code.js');
    fs.writeFileSync(dataFile, '{"a":1}');
    fs.writeFileSync(codeFile, 'module.exports = 1;');
    const cachePath = path.join(cacheDir, 'c.json');
    const tracker = { readPaths: new Set([dataFile, codeFile]), writtenShows: new Set() };
    rowCache.createRowCache({ mode: 'write', cachePath, tracker, log: () => {} }).save('g');
    const same = rowCache.createRowCache({ mode: 'on', cachePath, log: () => {} });
    same.load('g');
    assert.deepEqual(same.discardedByData(), []);
    fs.writeFileSync(codeFile, 'module.exports = 2;');
    const code = rowCache.createRowCache({ mode: 'on', cachePath, log: () => {} });
    code.load('g');
    assert.deepEqual(code.discardedByData(), [], 'a code edit is an expected miss');
    fs.writeFileSync(dataFile, '{"a":2}');
    const data = rowCache.createRowCache({ mode: 'on', cachePath, log: () => {} });
    data.load('g');
    assert.deepEqual(data.discardedByData(), [path.relative(ROOT, dataFile)]);
  } finally { fs.rmSync(cacheDir, RM); fs.rmSync(dataTmp, RM); fs.rmSync(codeTmp, RM); }
});
