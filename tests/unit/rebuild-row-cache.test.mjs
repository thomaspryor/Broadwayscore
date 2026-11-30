/**
 * rebuild-row-cache.test.mjs — BRO-8503 (press night under 15 min).
 *
 * The per-show row cache replays a show's recorded effect on the rebuild's shared
 * state instead of re-processing it. These tests use the REAL module
 * (CLAUDE.md rule 15) and pin the properties replay depends on:
 *  - diff()+apply() reproduce exactly what one show's run added to shared state;
 *  - in-place changes the cache cannot replay make the show uncacheable, never silently lost;
 *  - a cross-show fingerprint owned by another show is checked before replay;
 *  - any changed input file, env value or global key discards the cache;
 *  - off mode runs the real body and writes nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/rebuild-row-cache.js');
const { snapshot, diff, apply, Uncacheable } = lib._internal;

const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'row-cache-'));

function sharedState() {
  return {
    stats: { totalReviews: 3, scoreSources: { a: 1 }, byShow: { x: { files: 2, reviews: 2, skipped: 0, exclusions: [{ file: 'f', reason: 'r' }] } }, details: ['one'] },
    queue: [{ id: 1 }],
    market: { nyt: new Set(['x']) },
  };
}

// One show's run, written as the loop body does it: counters, pushes, new keys, Set adds.
function showRun(st, id) {
  st.stats.totalReviews += 2;
  st.stats.scoreSources.a += 1;
  st.stats.scoreSources.b = (st.stats.scoreSources.b || 0) + 1;
  st.stats.byShow[id] = { files: 1, reviews: 1, skipped: 0, exclusions: [] };
  st.stats.byShow[id].exclusions.push({ file: `${id}.json`, reason: 'skippedNoScore' });
  st.stats.details.push(`${id} two`);
  st.queue.push({ id });
  st.market.nyt.add(id);
  if (!st.market.vulture) st.market.vulture = new Set();
  st.market.vulture.add(id);
}

test('diff + apply replays a show run onto fresh state exactly', () => {
  const recorded = sharedState();
  const snaps = Object.fromEntries(Object.entries(recorded).map(([k, v]) => [k, snapshot(v)]));
  showRun(recorded, 'y');
  const deltas = Object.fromEntries(Object.entries(recorded).map(([k, v]) => [k, diff(snaps[k], v)]));
  const roundTripped = JSON.parse(JSON.stringify(deltas)); // the cache file is JSON

  const replayed = sharedState();
  for (const [k, d] of Object.entries(roundTripped)) {
    const next = apply(replayed[k], d);
    assert.equal(next, replayed[k], `${k} is mutated in place, never replaced`);
  }
  const real = sharedState();
  showRun(real, 'y');
  assert.deepEqual(replayed, real);
});

test('a Map changed in place makes the show uncacheable instead of being dropped', () => {
  const st = { m: new Map([['a', 1]]) };
  const snap = snapshot(st);
  st.m.set('b', 2);
  assert.throws(() => diff(snap, st), Uncacheable);
});

test('an array that shrinks makes the show uncacheable', () => {
  const st = { a: [1, 2, 3] };
  const snap = snapshot(st);
  st.a.length = 1;
  assert.throws(() => diff(snap, st), Uncacheable);
});

test('fingerprint recorder: replay is refused when an earlier show now owns the fingerprint', () => {
  const map = new Map();
  const fp = lib.createFingerprintRecorder(map);
  fp.begin();
  assert.equal(fp.get('h1'), undefined);
  fp.set('h1', { showId: 'b', file: 'b1.json' });
  assert.equal(fp.get('h1').showId, 'b'); // second lookup of the same fp is not re-recorded
  const rec = fp.end();
  assert.deepEqual(rec.lookups, [['h1', null]]);

  const fresh = new Map();
  const fp2 = lib.createFingerprintRecorder(fresh);
  assert.equal(fp2.matches(rec.lookups), true);
  fp2.replay(rec.ops);
  assert.deepEqual(fresh.get('h1'), { showId: 'b', file: 'b1.json' });

  const taken = new Map([['h1', { showId: 'a', file: 'a1.json' }]]);
  assert.equal(lib.createFingerprintRecorder(taken).matches(rec.lookups), false);
});

test('fingerprint recorder: a joint-copy push replays onto the other show entry', () => {
  const map = new Map([['h', { showId: 'a', file: 'a.json' }]]);
  const fp = lib.createFingerprintRecorder(map);
  fp.begin();
  fp.pushCopy('h', fp.get('h'), { showId: 'b', file: 'b.json', isCombinedReview: true });
  const rec = fp.end();
  const fresh = new Map([['h', { showId: 'a', file: 'a.json' }]]);
  const fp2 = lib.createFingerprintRecorder(fresh);
  assert.equal(fp2.matches(rec.lookups), true);
  fp2.replay(rec.ops);
  assert.deepEqual(fresh.get('h'), map.get('h'));
});

function runOnce(cachePath, mode, shows, { globalKey = 'g', sigs = {}, env } = {}) {
  const cache = lib.createRowCache({ mode, cachePath, log: () => {} });
  cache.load(globalKey);
  const state = { stats: { n: 0 }, rows: [] };
  const ran = [];
  const fp = lib.createFingerprintRecorder(new Map());
  for (const id of shows) {
    cache.processShow(id, sigs[id] || `sig-${id}`, {
      run: () => { ran.push(id); state.stats.n += 1; state.rows.push({ showId: id, n: state.stats.n }); },
      shared: { stats: () => state.stats },
      setShared: () => { throw new Error('not reassigned'); },
      allReviews: state.rows,
      onRow: () => {},
      fp,
    });
  }
  cache.save(globalKey);
  return { ran, state, cache };
}

test('on mode replays unchanged shows and rebuilds only the changed one, with the same output', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    const seed = runOnce(cachePath, 'write', ['a', 'b', 'c']);
    assert.deepEqual(seed.ran, ['a', 'b', 'c']);
    const inc = runOnce(cachePath, 'on', ['a', 'b', 'c'], { sigs: { b: 'sig-b-new' } });
    assert.deepEqual(inc.ran, ['b']);
    assert.match(inc.cache.summary(), /replayed 2, rebuilt 1 \(1 inputs changed\)/);
    const full = runOnce(path.join(dir, 'unused.json'), 'off', ['a', 'b', 'c']);
    assert.deepEqual(inc.state, full.state);
  } finally { fs.rmSync(dir, RM); }
});

test('a changed global key or a cache older than the max age discards every entry', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    runOnce(cachePath, 'write', ['a']);
    assert.deepEqual(runOnce(cachePath, 'on', ['a'], { globalKey: 'other' }).ran, ['a']);
    runOnce(cachePath, 'write', ['a']);
    const old = lib.createRowCache({ mode: 'on', cachePath, maxAgeMs: 1000, now: () => Date.now() + 5000, log: () => {} });
    old.load('g');
    assert.match(old.summary(), /older than/);
  } finally { fs.rmSync(dir, RM); }
});

test('a changed input file in the manifest discards the cache', () => {
  const dir = tmp();
  // The manifest only tracks files under the repo, so put the input there (in .tmp-tests, gitignored scratch).
  const repoTmp = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..'), 'tmp-row-cache-'));
  try {
    const input = path.join(repoTmp, 'input.json');
    fs.writeFileSync(input, '{"a":1}');
    const cachePath = path.join(dir, 'c.json');
    const tracker = { readPaths: new Set([input]), writtenShows: new Set() };
    const w = lib.createRowCache({ mode: 'write', cachePath, tracker, log: () => {} });
    w.save('g');
    const same = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    same.load('g');
    assert.match(same.summary(), /loaded 0 show/);
    fs.writeFileSync(input, '{"a":2}');
    const changed = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    changed.load('g');
    assert.match(changed.summary(), /input changed: .*input\.json/);
  } finally { fs.rmSync(dir, RM); fs.rmSync(repoTmp, RM); }
});

test('off mode runs the real body and never writes a cache file', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    const r = runOnce(cachePath, 'off', ['a', 'b']);
    assert.deepEqual(r.ran, ['a', 'b']);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(lib.modeFromEnv({}), 'off');
    assert.equal(lib.modeFromEnv({ REBUILD_ROW_CACHE: 'yes' }), 'off');
    assert.equal(lib.modeFromEnv({ REBUILD_ROW_CACHE: 'ON' }), 'on');
  } finally { fs.rmSync(dir, RM); }
});

test('dropped shows are not saved, so a show rewritten mid-run is rebuilt next time', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    const cache = lib.createRowCache({ mode: 'write', cachePath, log: () => {} });
    const fp = lib.createFingerprintRecorder(new Map());
    const rows = [];
    for (const id of ['a', 'b']) cache.processShow(id, `sig-${id}`, { run: () => rows.push({ id }), shared: {}, setShared: () => {}, allReviews: rows, onRow: () => {}, fp });
    assert.equal(cache.drop(['b']), 1);
    cache.save('g');
    assert.deepEqual(runOnce(cachePath, 'on', ['a', 'b']).ran, ['b']);
  } finally { fs.rmSync(dir, RM); }
});

test('linkedShows covers same-title, prior-run and shared-URL shows, never the show itself', () => {
  const titleKeyOf = new Map([['a', 't'], ['b', 't'], ['c', 'u']]);
  const titleGroups = new Map([['t', ['a', 'b']], ['u', ['c']]]);
  const out = lib.linkedShows('a', { titleKeyOf, titleGroups, priorLinks: new Map([['a', new Set(['d'])]]), urlPartners: new Map([['a', new Set(['c'])]]) });
  assert.deepEqual(out, ['b', 'c', 'd']);
});

test('digestShowDir changes when one file changes and is stable otherwise', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'x.json'), '{}');
    const a = lib.digestShowDir(dir);
    assert.equal(lib.digestShowDir(dir), a);
    fs.writeFileSync(path.join(dir, 'x.json'), '{"a":1}');
    assert.notEqual(lib.digestShowDir(dir), a);
    assert.equal(lib.digestShowDir(path.join(dir, 'missing')), 'none');
  } finally { fs.rmSync(dir, RM); }
});
