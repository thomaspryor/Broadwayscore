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
// processShow records registry availability even for synthetic rows. Pin that
// answer here as in rebuild-row-cache-hot-inputs, independent of local data.
const reads = require('../../scripts/lib/critic-registry-reads.js');
reads._internal.setRaw({ _meta: {}, critics: {} });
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

test('a broken cache rebuilds without quoting input in the log or job summary', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'rows.json');
    // Node can include only the first ten characters in a parse error.
    // Use a short marker so this check also catches truncated diagnostics.
    fs.writeFileSync(cachePath, 'Q57CAN8 incomplete');
    const retry = runOnce(cachePath, 'on', ['a', 'b']);
    assert.deepEqual(retry.ran, ['a', 'b']);
    assert.doesNotMatch(retry.cache.summary(), /Q57CAN8|rows\.json/);
    assert.match(retry.cache.summary(), /no cache \(invalid JSON\)/);
    const next = runOnce(cachePath, 'on', ['a', 'b']);
    assert.deepEqual(next.ran, []);
    assert.deepEqual(next.state, retry.state);
  } finally { fs.rmSync(dir, RM); }
});

test('cache diagnostics distinguish a missing file from another read error without printing a path', () => {
  const dir = tmp();
  try {
    for (const [cachePath, reason] of [
      [path.join(dir, 'missing.json'), 'ENOENT'],
      [path.join(dir, 'bad\0path.json'), 'read failed'],
    ]) {
      const cache = lib.createRowCache({ mode: 'on', cachePath });
      cache.load('g');
      assert.ok(cache.summary().includes(`no cache (${reason})`));
      assert.ok(!cache.summary().includes(dir));
    }
  } finally { fs.rmSync(dir, RM); }
});

test('a temp name collision never overwrites another writer and gets a fresh name', (t) => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'rows.json');
    const collision = `${cachePath}.${process.pid}.00000000.tmp`;
    fs.writeFileSync(collision, 'other writer');
    let calls = 0;
    t.mock.method(require('node:crypto'), 'randomBytes', (n) => Buffer.alloc(n, calls++));
    runOnce(cachePath, 'write', ['a']);
    assert.equal(fs.readFileSync(collision, 'utf8'), 'other writer');
    assert.ok(JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries.a);
    assert.equal(calls, 2);
    const before = fs.readFileSync(cachePath);
    calls = 0;
    t.mock.method(require('node:crypto'), 'randomBytes', (n) => { calls++; return Buffer.alloc(n); });
    assert.throws(() => runOnce(cachePath, 'write', ['b']), /Row cache write failed \(EEXIST\)/);
    assert.equal(calls, 3);
    assert.deepEqual(fs.readFileSync(cachePath), before);
    assert.equal(fs.readFileSync(collision, 'utf8'), 'other writer');
  } finally { fs.rmSync(dir, RM); }
});

test('cache write failures stay fatal but hide paths and remove only our temporary file', () => {
  const dir = tmp();
  try {
    const target = path.join(dir, 'confidential');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep'), 'original');
    for (const file of [target, path.join(target, 'keep', 'cache.json')]) {
      assert.throws(() => runOnce(file, 'write', ['a']), (e) => {
        assert.match(e.message, /^Row cache write failed/);
        assert.ok(!e.stack.includes(dir) && !e.stack.includes('confidential'));
        return true;
      });
    }
    assert.deepEqual(fs.readdirSync(dir), ['confidential']);
    assert.equal(fs.readFileSync(path.join(target, 'keep'), 'utf8'), 'original');
  } finally { fs.rmSync(dir, RM); }
});

test('an interrupted write preserves the last complete cache and cleans up its own partial file', (t) => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'rows.json');
    runOnce(cachePath, 'write', ['a']);
    const before = fs.readFileSync(cachePath);
    const write = fs.writeFileSync;
    let failed = false;
    t.mock.method(fs, 'writeFileSync', (file, bytes, ...rest) => {
      if (typeof file !== 'number') return write(file, bytes, ...rest);
      write(file, bytes.slice(0, 5));
      failed = true;
      throw Object.assign(new Error('private-canary'), { code: 'ENOSPC' });
    });
    assert.throws(() => runOnce(cachePath, 'write', ['b']), (e) => {
      assert.match(e.message, /^Row cache write failed \(ENOSPC\)/);
      assert.ok(!e.stack.includes('private-canary'));
      return true;
    });
    assert.ok(failed);
    assert.deepEqual(fs.readdirSync(dir), ['rows.json']);
    assert.deepEqual(fs.readFileSync(cachePath), before);
  } finally { fs.rmSync(dir, RM); }
});

test('a replaced temporary file is neither published nor removed by the original writer', (t) => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'rows.json');
    runOnce(cachePath, 'write', ['a']);
    const before = fs.readFileSync(cachePath);
    const close = fs.closeSync;
    const open = fs.openSync;
    let pending, tmp;
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
      const fd = open(file, flags, ...rest);
      if (flags === 'wx') { pending = fd; tmp = file; }
      return fd;
    });
    t.mock.method(fs, 'closeSync', (fd) => {
      close(fd);
      if (fd === pending) {
        pending = undefined;
        fs.renameSync(tmp, tmp + '.saved');
        fs.writeFileSync(tmp, 'other writer');
      }
    });
    assert.throws(() => runOnce(cachePath, 'write', ['b']), /^Error: Row cache write failed/);
    assert.deepEqual(fs.readFileSync(cachePath), before);
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'other writer');
  } finally { fs.rmSync(dir, RM); }
});

test('a new or replaced row file is private even with a permissive umask', (t) => {
  const dir = tmp();
  const prior = process.umask(0o022);
  try {
    const cachePath = path.join(dir, 'rows.json');
    const open = t.mock.method(fs, 'openSync');
    runOnce(cachePath, 'on', ['a']);
    // Windows does not expose POSIX mode bits. Verify both creation requests
    // on every platform and the resulting permissions wherever supported.
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
      fs.chmodSync(cachePath, 0o644);
    }
    runOnce(cachePath, 'on', ['b']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
    const modes = open.mock.calls.filter(c => c.arguments[1] === 'wx').map(c => c.arguments[2]);
    assert.deepEqual(modes, [0o600, 0o600]);
    assert.ok(JSON.parse(fs.readFileSync(cachePath, 'utf8')).entries.b);
  } finally {
    process.umask(prior);
    fs.rmSync(dir, RM);
  }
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

test('a key the replayed show created merges with what an earlier rebuilt show put there', () => {
  // Recorded: show B ran when nobody had made stats.skipped / list / outlets.nyt yet.
  const rec = { stats: {} };
  const snap = snapshot(rec);
  rec.stats.skipped = 1; rec.stats.list = ['b']; rec.stats.outlets = { nyt: new Set(['b']) };
  const delta = JSON.parse(JSON.stringify(diff(snap, rec)));
  // This run: show A (earlier, rebuilt) made the same keys first.
  const now = { stats: { skipped: 2, list: ['a'], outlets: { nyt: new Set(['a']) } } };
  apply(now, delta);
  assert.equal(now.stats.skipped, 3);
  assert.deepEqual(now.stats.list, ['a', 'b']);
  assert.deepEqual([...now.stats.outlets.nyt], ['a', 'b']);
});

test('a replaying run keeps the loaded manifest files and the original age', () => {
  const dir = tmp();
  const repoTmp = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..'), 'tmp-row-cache-'));
  try {
    const lazy = path.join(repoTmp, 'lazy.json');
    fs.writeFileSync(lazy, '1');
    const cachePath = path.join(dir, 'c.json');
    let t = 1000;
    const mk = (mode, reads) => lib.createRowCache({ mode, cachePath, now: () => t, maxAgeMs: 5000, tracker: { readPaths: new Set(reads), writtenShows: new Set() }, log: () => {} });
    const fp = lib.createFingerprintRecorder(new Map());
    const run1 = mk('write', [lazy]);
    run1.processShow('a', 's', { run: () => {}, shared: {}, setShared: () => {}, allReviews: [], onRow: () => {}, fp });
    run1.save('g');
    t = 4000; // replaying run does not read lazy.json itself
    const run2 = mk('on', []);
    run2.load('g');
    run2.processShow('a', 's', { run: () => {}, shared: {}, setShared: () => {}, allReviews: [], onRow: () => {}, fp });
    assert.equal(run2.counts.replayed, 1);
    run2.save('g');
    fs.writeFileSync(lazy, '2');
    const run3 = mk('on', []);
    run3.load('g');
    assert.match(run3.summary(), /input changed: .*lazy\.json/);
    fs.writeFileSync(lazy, '1');
    t = 7000; // 6s after the entry was first recorded, though saved again at 4s
    const run4 = mk('on', []);
    run4.load('g');
    assert.match(run4.summary(), /older than/);
  } finally { fs.rmSync(dir, RM); fs.rmSync(repoTmp, RM); }
});

// Drive the real cache over a list of show bodies sharing one Set-valued map and one effect handler.
function runShows(cachePath, mode, bodies, { sigs = {}, effects = {} } = {}) {
  const cache = lib.createRowCache({ mode, cachePath, log: () => {}, effects });
  cache.load('g');
  const state = { market: { nyt: new Set() } };
  const rows = [];
  const ran = [];
  const fp = lib.createFingerprintRecorder(new Map());
  for (const [id, body] of Object.entries(bodies)) {
    cache.processShow(id, sigs[id] || `sig-${id}`, {
      run: () => { ran.push(id); body(state, cache); },
      shared: { market: () => state.market },
      setShared: () => { throw new Error('not reassigned'); },
      allReviews: rows,
      onRow: () => {},
      fp,
    });
  }
  cache.save('g');
  return { ran, state, cache };
}

test('a Set value another show added first still replays when that show changes (per-show Set additions)', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    // Run 1: a and b both mark nyt as broadway. b's add finds 'broadway' already there.
    runShows(cachePath, 'write', {
      a: (st) => st.market.nyt.add('broadway'),
      b: (st) => st.market.nyt.add('broadway'),
    });
    // Run 2: a changed and no longer adds it; b replays. A full run would still have it via b.
    const inc = runShows(cachePath, 'on', {
      a: () => {},
      b: (st) => st.market.nyt.add('broadway'),
    }, { sigs: { a: 'sig-a-new' } });
    assert.deepEqual(inc.ran, ['a'], 'b replayed');
    assert.deepEqual([...inc.state.market.nyt], ['broadway']);
    assert.equal(Object.prototype.hasOwnProperty.call(inc.state.market.nyt, 'add'), false, 'add() wrapper removed');
  } finally { fs.rmSync(dir, RM); }
});

test('a recorded side effect (exclusion log, stage event) runs again when its show replays', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    const calls = [];
    const effects = { exclusion: (...args) => calls.push(args) };
    const bodies = { a: (st, cache) => cache.effect('exclusion', ['wrongShow', 'a', 'f.json', { url: 'u' }, null]) };
    runShows(cachePath, 'write', bodies, { effects });
    assert.equal(calls.length, 1);
    const inc = runShows(cachePath, 'on', bodies, { effects });
    assert.deepEqual(inc.ran, [], 'a replayed');
    assert.deepEqual(calls, [['wrongShow', 'a', 'f.json', { url: 'u' }, null], ['wrongShow', 'a', 'f.json', { url: 'u' }, null]]);
  } finally { fs.rmSync(dir, RM); }
});

test('a malformed cache entry is rebuilt, never half-applied', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    runShows(cachePath, 'write', { a: (st) => st.market.nyt.add('x') });
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    delete raw.entries.a.rows;
    fs.writeFileSync(cachePath, JSON.stringify(raw));
    const inc = runShows(cachePath, 'on', { a: (st) => st.market.nyt.add('x') });
    assert.deepEqual(inc.ran, ['a']);
    assert.match(inc.cache.summary(), /1 malformed entry/);
    assert.deepEqual([...inc.state.market.nyt], ['x']);
  } finally { fs.rmSync(dir, RM); }
});

test('a file checked with existsSync appearing, or a listed directory changing, discards the cache', () => {
  const dir = tmp();
  const repoTmp = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..'), 'tmp-row-cache-'));
  try {
    const cachePath = path.join(dir, 'c.json');
    const absent = path.join(repoTmp, 'override.json');
    const listed = path.join(repoTmp, 'listed');
    fs.mkdirSync(listed);
    fs.writeFileSync(path.join(listed, 'one.json'), '{}');
    const tracker = lib.startReadTracking({ env: { REBUILD_ROW_CACHE: 'write' } });
    try { fs.existsSync(absent); fs.readdirSync(listed); } finally { tracker.stop(); }
    lib.createRowCache({ mode: 'write', cachePath, tracker, log: () => {} }).save('g');
    const same = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    same.load('g');
    assert.match(same.summary(), /loaded 0 show/);
    fs.writeFileSync(path.join(listed, 'two.json'), '{}');
    const dirChanged = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    dirChanged.load('g');
    assert.match(dirChanged.summary(), /input changed: .*listed\//);
    fs.rmSync(path.join(listed, 'two.json'));
    fs.writeFileSync(absent, '{}');
    const appeared = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    appeared.load('g');
    assert.match(appeared.summary(), /input changed: .*override\.json/);
  } finally { fs.rmSync(dir, RM); fs.rmSync(repoTmp, RM); }
});

test('save writes through a per-process temp file and leaves none behind', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    runShows(cachePath, 'write', { a: () => {} });
    assert.deepEqual(fs.readdirSync(dir), ['c.json']);
    assert.doesNotMatch(fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts/lib/rebuild-row-cache.js'), 'utf8'), /cachePath \+ '\.tmp'/);
  } finally { fs.rmSync(dir, RM); }
});

test('every rowCacheEffect name the rebuild uses has a handler passed to createRowCache', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts/rebuild-all-reviews.js'), 'utf8');
  const used = [...src.matchAll(/rowCacheEffect\(\s*'([A-Za-z0-9_]+)'/g)].map(m => m[1]);
  assert.ok(used.length >= 1, 'rebuild routes at least the exclusion side effects through the cache');
  const m = src.match(/createRowCache\(\{[\s\S]*?effects:\s*\{([^}]*)\}/);
  assert.ok(m, 'createRowCache is given an effects map');
  const handlers = [...m[1].matchAll(/([A-Za-z0-9_]+)\s*:/g)].map(x => x[1]);
  for (const name of used) assert.ok(handlers.includes(name), `no handler for rowCacheEffect('${name}')`);
});

test('a new review in one show folder, or an appended stage log, keeps the cache (only that show reruns)', () => {
  // Real-data run 3 (BRO-8503): both used to read as "input changed" and discard all 5016 shows.
  const dir = tmp();
  const repoTmp = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..'), 'tmp-row-cache-'));
  const prevLog = process.env.STAGE_LATENCY_LOG;
  try {
    const cachePath = path.join(dir, 'c.json');
    const texts = path.join(repoTmp, 'review-texts');
    const showDir = path.join(texts, 'show-a');
    fs.mkdirSync(showDir, { recursive: true });
    fs.writeFileSync(path.join(showDir, 'one.json'), '{}');
    const stageLog = path.join(repoTmp, 'stage-latency.jsonl');
    fs.writeFileSync(stageLog, '{"a":1}\n');
    process.env.STAGE_LATENCY_LOG = stageLog;
    const tracker = lib.startReadTracking({ reviewTextsDir: texts, env: { REBUILD_ROW_CACHE: 'write' } });
    try { fs.readdirSync(texts); fs.readdirSync(showDir); fs.readFileSync(stageLog); fs.existsSync(stageLog); } finally { tracker.stop(); }
    lib.createRowCache({ mode: 'write', cachePath, tracker, reviewTextsDir: texts, log: () => {} }).save('g');
    fs.writeFileSync(path.join(showDir, 'two.json'), '{}');
    fs.appendFileSync(stageLog, '{"b":2}\n');
    const after = lib.createRowCache({ mode: 'on', cachePath, reviewTextsDir: texts, log: () => {} });
    after.load('g');
    assert.doesNotMatch(after.summary(), /input changed/);
    assert.match(after.summary(), /loaded 0 show/);
  } finally {
    if (prevLog === undefined) delete process.env.STAGE_LATENCY_LOG; else process.env.STAGE_LATENCY_LOG = prevLog;
    fs.rmSync(dir, RM); fs.rmSync(repoTmp, RM);
  }
});

test('env values read by tracked files are stored hashed, never in plain text, and still invalidate', () => {
  const dir = tmp();
  const repoTmp = fs.mkdtempSync(path.join(path.resolve(import.meta.dirname, '..', '..'), 'tmp-row-cache-'));
  const prev = process.env.ROW_CACHE_TEST_SECRET;
  try {
    const cachePath = path.join(dir, 'c.json');
    const src = path.join(repoTmp, 'reader.js');
    fs.writeFileSync(src, 'module.exports = () => process.env.ROW_CACHE_TEST_SECRET;\n');
    process.env.ROW_CACHE_TEST_SECRET = 'sk-test-do-not-store-4f9a';
    const tracker = lib.startReadTracking({ env: { REBUILD_ROW_CACHE: 'write' } });
    try { fs.readFileSync(src); } finally { tracker.stop(); }
    lib.createRowCache({ mode: 'write', cachePath, tracker, log: () => {} }).save('g');
    const text = fs.readFileSync(cachePath, 'utf8');
    assert.ok(text.includes('ROW_CACHE_TEST_SECRET'), 'the name is recorded');
    assert.ok(!text.includes('sk-test-do-not-store-4f9a'), 'the value is not');
    const same = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    same.load('g');
    assert.match(same.summary(), /loaded 0 show/);
    process.env.ROW_CACHE_TEST_SECRET = 'rotated';
    const changed = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    changed.load('g');
    assert.match(changed.summary(), /env changed: ROW_CACHE_TEST_SECRET/);
  } finally {
    if (prev === undefined) delete process.env.ROW_CACHE_TEST_SECRET; else process.env.ROW_CACHE_TEST_SECRET = prev;
    fs.rmSync(dir, RM); fs.rmSync(repoTmp, RM);
  }
});

test('reroute targets (multiProdYearGuard siblings) are linked into the per-show signature', () => {
  // A URL-year reroute checks and writes the sibling production's folder, so the sibling must be in the signature.
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'scripts', 'rebuild-all-reviews.js'), 'utf8');
  const block = src.slice(src.indexOf('const rowCacheLinks = new Map();'), src.indexOf('rowCacheLib.linkedShows('));
  assert.match(block, /Object\.entries\(multiProdYearGuard\)[\s\S]*addLink\(id, sib\.id\)/);
  assert.match(src, /decision\.targetShowId/, 'reroute still picks from the guard');
  assert.ok(src.indexOf('const multiProdYearGuard =') < src.indexOf('const rowCacheLinks = new Map();'), 'guard is built before the links');
});

test('a global key given as parts names the part that changed on a miss', () => {
  const dir = tmp();
  try {
    const cachePath = path.join(dir, 'c.json');
    runOnce(cachePath, 'write', ['a'], { globalKey: { day: '2026-11-30', skip: [] } });
    const same = runOnce(cachePath, 'on', ['a'], { globalKey: { day: '2026-11-30', skip: [] } });
    assert.deepEqual(same.ran, []);
    runOnce(cachePath, 'write', ['a'], { globalKey: { day: '2026-11-30', skip: [] } });
    const next = lib.createRowCache({ mode: 'on', cachePath, log: () => {} });
    next.load({ day: '2026-12-01', skip: [] });
    assert.match(next.summary(), /global key changed: day/);
  } finally { fs.rmSync(dir, RM); }
});

// BRO-8503 (2026-11-30): the global key held every show's id/title/category and the run order, so one
// new or retitled show anywhere discarded all 5,017 saved shows, and production replayed 0 on a warm run.
test('the rebuild global key holds no whole-show-list or run-order part', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts/rebuild-all-reviews.js'), 'utf8');
  const m = src.match(/rowCacheGlobalKey = \{([\s\S]*?)\n  \};/);
  assert.ok(m, 'rowCacheGlobalKey must be an object of named parts');
  assert.doesNotMatch(m[1], /showsData\.shows|showDirs|order:/, 'per-show signatures carry the show list; keep it out of the global key');
  assert.match(src, /for \(const \[id, others\] of foreignShowIdsByDir\) for \(const o of others\) addLink\(id, o\)/, 'a file naming another show must link that show');
});

// Reviewer catch (2026-11-30): the director guard groups by prior-run-sibling baseTitle(), looser than the
// cache's normalized title key, so those groups must be linked or a replayed show misses a new sibling.
test('the rebuild links baseTitle groups (director guard) into the row-cache signatures', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts/rebuild-all-reviews.js'), 'utf8');
  const block = src.slice(src.indexOf('const priorLinks = new Map();'), src.indexOf('const urlPartners = new Map();'));
  assert.match(block, /priorRunBaseTitle\(s\)/);
  assert.match(block, /for \(const ids of baseGroups\.values\(\)\)[^\n]*addLink\(a, b\)/);
  const director = fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts/lib/prior-run-sibling.js'), 'utf8');
  assert.match(director.slice(director.indexOf('function buildMultiProdDirectorGuard')), /const base = baseTitle\(s\);/, 'if the director guard stops grouping by baseTitle, update the row-cache links to match');
});
