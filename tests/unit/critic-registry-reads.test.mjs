/**
 * critic-registry-reads.test.mjs (BRO-8543).
 *
 * audit-critic-outlets.js rewrites data/critic-registry.json on every rebuild (a new
 * _meta.lastUpdated, new counts for critics who gained a review). The row cache used
 * to hash that file whole, so the rewrite threw away every cached show (prod run
 * 46380711511: restored, replayed 0, "input changed: data/critic-registry.json").
 * These tests pin the replacement: the file is read untracked and each show's
 * registry lookups are recorded and re-checked, like the cross-show fingerprints.
 * Real modules only (CLAUDE.md rule 15).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const reads = require('../../scripts/lib/critic-registry-reads.js');
const rowCache = require('../../scripts/lib/rebuild-row-cache.js');
const { loadCriticRegistry } = require('../../scripts/lib/review-normalization.js');
const ROOT = path.resolve(import.meta.dirname, '../..');
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };

const registry = (over = {}) => ({
  _meta: { lastUpdated: '2026-11-30T00:00:00Z', totalCritics: 3 },
  critics: {
    'ann-critic': { displayName: 'Ann Critic', primaryOutlet: 'nyt', knownOutlets: ['nyt'], totalReviews: 40, outletCounts: { nyt: 40 }, isFreelancer: false },
    'bob-critic': { displayName: 'Bob Critic', primaryOutlet: 'vulture', knownOutlets: ['vulture'], totalReviews: 12, outletCounts: { vulture: 12 }, isFreelancer: false },
    'cy-critic': { displayName: 'Cy Critic', primaryOutlet: 'variety', knownOutlets: ['variety'], totalReviews: 7, outletCounts: { variety: 7 }, isFreelancer: true },
    ...over,
  },
});

test('the registry is never in the row-cache file manifest (the whole-file hash must not come back)', () => {
  const env = { REBUILD_ROW_CACHE: 'write' };
  reads.clearRegistryCache();
  const t = rowCache.startReadTracking({ env });
  try {
    const reg = loadCriticRegistry();
    // every reader path the rebuild uses
    void reg.critics['ann-critic'];
    Object.keys(reg.critics);
    require('../../scripts/lib/review-guards.js')._resetCriticRegistryCache();
    require('../../scripts/lib/content-quality.js').resolveSingleCriticOutletByline('nyt');
    require('../../scripts/lib/critic-display-name.js');
    reads.criticAffiliation('ann-critic');
  } finally { t.stop(); }
  const reg = path.join(ROOT, 'data', 'critic-registry.json');
  assert.ok(!t.readPaths.has(reg), 'critic-registry.json was whole-file tracked again');
  // A stray direct read is still tracked: the safe default for a reader not routed through the module.
  const t2 = rowCache.startReadTracking({ env });
  try { try { fs.readFileSync(reg, 'utf8'); } catch {} } finally { t2.stop(); }
  assert.ok(t2.readPaths.has(reg), 'a direct read must still be hashed whole');
});

test('a rewritten _meta and an unrelated critic keep a show replayable; a changed used critic does not', () => {
  reads._internal.setRaw(registry());
  reads.begin();
  const view = reads.criticsView();
  assert.equal(view['ann-critic'].primaryOutlet, 'nyt');
  assert.equal(reads.criticAffiliation('bob-critic').primaryOutlet, 'vulture');
  assert.equal(view['nobody'], undefined);
  const lookups = reads.end();
  assert.deepEqual(lookups.map(l => l.slice(0, 2)), [['present', ''], ['critic', 'ann-critic'], ['critic-affiliation', 'bob-critic'], ['critic', 'nobody']]);

  // audit rewrite: new stamp, Cy gained reviews, Bob's count changed (affiliation lookup ignores counts)
  const r2 = registry({ 'cy-critic': { ...registry().critics['cy-critic'], totalReviews: 9, outletCounts: { variety: 9 } } });
  r2._meta.lastUpdated = '2026-11-30T04:00:00Z';
  r2.critics['bob-critic'] = { ...r2.critics['bob-critic'], totalReviews: 13, outletCounts: { vulture: 13 } };
  reads._internal.setRaw(r2);
  assert.equal(reads.matches(lookups), true);

  // Ann's counts change: the whole entry was read, so the show rebuilds
  const r3 = registry({ 'ann-critic': { ...registry().critics['ann-critic'], totalReviews: 41, outletCounts: { nyt: 41 } } });
  reads._internal.setRaw(r3);
  assert.equal(reads.matches(lookups), false);
  // Bob moves outlet: the affiliation answer changed
  reads._internal.setRaw(registry({ 'bob-critic': { ...registry().critics['bob-critic'], knownOutlets: ['vulture', 'nyt'] } }));
  assert.equal(reads.matches(lookups), false);
  // a critic the show looked up and did not find now exists
  reads._internal.setRaw(registry({ nobody: { displayName: 'No Body', knownOutlets: [] } }));
  assert.equal(reads.matches(lookups), false);
  reads.clearRegistryCache();
});

test('iteration records one whole-map dependency, not one per critic; unknown kinds fail closed', () => {
  reads._internal.setRaw(registry());
  reads.begin();
  Object.entries(reads.criticsView());
  const lookups = reads.end();
  assert.deepEqual(lookups.map(l => l[0]), ['present', 'all']);
  assert.equal(reads.matches(lookups), true);
  reads._internal.setRaw(registry({ 'dee-critic': { displayName: 'Dee' } }));
  assert.equal(reads.matches(lookups), false);
  assert.equal(reads.matches([['no-such-kind', 'x', 'sig']]), false);
  assert.throws(() => { reads.criticsView()['ann-critic'] = {}; }, /read-only/);
  reads.clearRegistryCache();
});

test('the row cache replays a show while its registry answers hold and rebuilds it when one changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-cache-reg-'));
  const cachePath = path.join(dir, 'c.json');
  const runOnce = (mode) => {
    const cache = rowCache.createRowCache({ mode, cachePath, log: () => {} });
    cache.load('g');
    const ran = [];
    const rows = [];
    const fp = rowCache.createFingerprintRecorder(new Map());
    for (const id of ['a', 'b']) {
      cache.processShow(id, `sig-${id}`, {
        run: () => { ran.push(id); const c = reads.criticsView()[id === 'a' ? 'ann-critic' : 'bob-critic']; rows.push({ id, outlet: c.primaryOutlet, n: c.totalReviews }); },
        shared: {}, setShared: () => {}, allReviews: rows, onRow: () => {}, fp,
      });
    }
    cache.save('g');
    return { ran, rows, cache };
  };
  try {
    reads._internal.setRaw(registry());
    assert.deepEqual(runOnce('write').ran, ['a', 'b']);
    const r2 = registry({ 'bob-critic': { ...registry().critics['bob-critic'], totalReviews: 13 } });
    r2._meta.lastUpdated = 'later';
    reads._internal.setRaw(r2);
    const inc = runOnce('on');
    assert.deepEqual(inc.ran, ['b']);
    assert.match(inc.cache.summary(), /replayed 1, rebuilt 1 \(1 critic registry answer changed\)/);
    assert.deepEqual(inc.rows, [{ id: 'a', outlet: 'nyt', n: 40 }, { id: 'b', outlet: 'vulture', n: 13 }]);
  } finally { reads.clearRegistryCache(); fs.rmSync(dir, RM); }
});

test('crossShowTitles global part: null in dry run, a title-list hash when the check is live', () => {
  const t = new Map([['x', { title: 'Hamilton' }], ['y', { title: 'Wicked' }]]);
  assert.equal(rowCache.crossShowTitlesPart(true, t), null);
  const a = rowCache.crossShowTitlesPart(false, t);
  assert.equal(a, rowCache.crossShowTitlesPart(false, new Map([['y', { title: 'Wicked' }], ['x', { title: 'Hamilton' }]])));
  assert.notEqual(a, rowCache.crossShowTitlesPart(false, new Map([['x', { title: 'Hamilton' }], ['y', { title: 'Wicked!' }]])));
  const src = fs.readFileSync(path.join(ROOT, 'scripts/rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /crossShowTitles: rowCacheLib\.crossShowTitlesPart\(CROSS_SHOW_DRY_RUN,/, 'the rebuild global key must carry the live cross-show title list');
});

// Class guard: a module that parses the registry itself would be whole-file hashed again
// (safe, but the cache would stop replaying). Rebuild-path readers go through critic-registry-reads.js.
test('no rebuild-path module reads critic-registry.json except through critic-registry-reads', () => {
  const ALLOW = new Set([
    'critic-registry-reads.js',
    'review-file-writer.js', // BSC_CRITIC_REGISTRY_PATH test override only; default path uses the view
    // registry tooling, never in the rebuild loop:
    'merge-critic-registry.js', 'core-data-merge-registry.js', 'scoring-delta-data-inputs.js',
  ]);
  const dir = path.join(ROOT, 'scripts/lib');
  const offenders = [];
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js')).map(f => path.join(dir, f));
  files.push(path.join(ROOT, 'scripts/rebuild-all-reviews.js'));
  for (const f of files) {
    if (ALLOW.has(path.basename(f))) continue;
    const code = fs.readFileSync(f, 'utf8').split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    if (/['"`][^'"`\n]*critic-registry\.json['"`]/.test(code) && /readFileSync|require\(/.test(code)) {
      // only a quoted path used as a read target counts; list entries in file-name tables are allowed below
      if (/path\.join\([^)]*critic-registry\.json|['"`][./]*\.\.\/[^'"`]*critic-registry\.json/.test(code)) offenders.push(path.relative(ROOT, f));
    }
  }
  assert.deepEqual(offenders, []);
});

test('a show recorded while the registry was missing does not replay once it returns (ship-check: fail-open)', () => {
  reads._internal.setRaw(null);
  reads.begin();
  assert.equal(reads.trackedRegistry(), null);
  const lookups = reads.end();
  assert.ok(lookups.some(l => l[0] === 'present'), 'every show records whether the registry was there');
  assert.equal(reads.matches(lookups), true, 'still missing: same answer');
  reads._internal.setRaw(registry());
  assert.equal(reads.matches(lookups), false, 'registry appeared: the show must rebuild');
});

test('affiliationView and criticsView expose real descriptors (Object.assign / spread see entries)', () => {
  reads._internal.setRaw(registry());
  const aff = { ...reads.affiliationView() };
  assert.equal(aff['ann-critic'].primaryOutlet, 'nyt');
  assert.equal('totalReviews' in aff['ann-critic'], false, 'affiliation view carries no counts');
  const full = { ...reads.criticsView() };
  assert.equal(full['bob-critic'].totalReviews, 12);
});
