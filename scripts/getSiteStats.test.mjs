/**
 * BRO-9809: the page-frame numbers (getSiteStats, market menu) are worked out at
 * prebuild and compiled into the build, and can never be stale.
 * Card VERIFY: node --test scripts/getSiteStats.test.mjs
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SNAPSHOT_FILE, MAX_INLINE_BYTES, envNames, inlineSnapshot, readFreshSnapshot } = require('./lib/site-shell/snapshot.js');
const { writeSnapshot } = require('./lib/site-shell/write-snapshot.js');
const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const VALUES = { siteStats: { scoredShows: 1, totalReviews: 2 }, navShowMarkets: {}, marketStatsByDay: {} };
const REVIEWS = { _meta: { lastUpdated: '2026-12-01T00:00:00Z', totalReviews: 1 }, reviews: [{ showId: 'a', assignedScore: 70 }] };

/** A fake checkout with a snapshot of it. */
function checkout(t, values = VALUES) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'site-shell-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data/reviews.json'), JSON.stringify(REVIEWS));
  fs.writeFileSync(path.join(root, 'score.js'), 'rules v1');
  const env = { NEXT_PUBLIC_FEATURES: 'westEnd' };
  writeSnapshot({ inputs: { files: ['data/reviews.json', 'score.js', 'data/optional.json'], env: ['NEXT_PUBLIC_FEATURES'] }, values }, { root, env });
  return { root, env };
}

describe('freshness of the prebuild snapshot', () => {
  test('an untouched checkout uses it', (t) => {
    const c = checkout(t);
    assert.deepEqual(JSON.parse(inlineSnapshot({ production: true, ...c })), VALUES);
  });

  test('reviews.json rebuilt with the same lastUpdated and count is caught', (t) => {
    const c = checkout(t);
    const changed = { ...REVIEWS, reviews: [{ showId: 'b', assignedScore: 71 }] };
    assert.deepEqual(changed._meta, REVIEWS._meta);
    assert.equal(changed.reviews.length, REVIEWS.reviews.length);
    fs.writeFileSync(path.join(c.root, 'data/reviews.json'), JSON.stringify(changed)); // test-data-write-guard-allow: c.root is the mkdtemp checkout() fixture
    assert.match(readFreshSnapshot(c).reason, /changed since prebuild/);
    assert.equal(inlineSnapshot({ production: true, ...c }), '');
  });

  test('changed code, a changed flag, a file that appears or goes: all caught', (t) => {
    const c = checkout(t);
    const stale = (opts = c) => assert.equal(readFreshSnapshot(opts).json, null);
    stale({ ...c, env: { NEXT_PUBLIC_FEATURES: 'westEnd,offBroadway' } });
    stale({ ...c, env: {} });
    fs.writeFileSync(path.join(c.root, 'data/optional.json'), '{}'); // test-data-write-guard-allow: c.root is the mkdtemp checkout() fixture
    stale();
    fs.rmSync(path.join(c.root, 'data/optional.json'));
    assert.ok(readFreshSnapshot(c).json, 'back to the original state');
    fs.writeFileSync(path.join(c.root, 'score.js'), 'rules v2');
    stale();
    fs.rmSync(path.join(c.root, 'score.js'));
    stale();
  });

  test('a new file in a folder the scoring lists is caught', (t) => {
    const c = checkout(t);
    fs.mkdirSync(path.join(c.root, 'data/lists'));
    writeSnapshot({ inputs: { files: ['data/lists/'], env: [] }, values: VALUES }, c);
    assert.ok(readFreshSnapshot(c).json);
    fs.writeFileSync(path.join(c.root, 'data/lists/new.json'), '{}'); // test-data-write-guard-allow: c.root is the mkdtemp checkout() fixture
    assert.equal(readFreshSnapshot(c).json, null);
  });

  test('missing, broken or oversized snapshots and next dev compute live', (t) => {
    const c = checkout(t);
    assert.equal(inlineSnapshot({ production: false, ...c }), '');
    fs.writeFileSync(path.join(c.root, SNAPSHOT_FILE), '{"version":');
    assert.equal(readFreshSnapshot(c).json, null);
    fs.rmSync(path.join(c.root, SNAPSHOT_FILE));
    assert.equal(readFreshSnapshot(c).reason, 'no snapshot');
    const big = checkout(t, { ...VALUES, navShowMarkets: { x: 'y'.repeat(MAX_INLINE_BYTES) } });
    assert.match(readFreshSnapshot(big).reason, /over/);
  });

  test('env var names are found in code, minus the ones the build sets', () => {
    assert.deepEqual(envNames("process.env.NEXT_PUBLIC_FEATURES; env['OTHER_FLAG']; process.env.NODE_ENV; process.env.NEXT_PUBLIC_BUILD_DATE"), ['NEXT_PUBLIC_FEATURES', 'OTHER_FLAG']);
  });
});

/** Runs a script against the real src/lib/site-shell.ts and returns what it logs as JSON. */
function runTs(code, env = {}) {
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', code], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, SITE_SHELL_SNAPSHOT: '', ...env }, maxBuffer: 1 << 26,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim().split('\n').pop());
}
const LOADED = "Object.keys(require.cache).some(f => f.endsWith('src/lib/data-core.ts'))";

describe('src/lib/site-shell.ts', () => {
  test('with a snapshot it never loads data-core, so no show is scored', () => {
    const today = Date.now();
    const days = [0, 1].map((i) => new Date(today + i * 86400000).toISOString().slice(0, 10));
    const snap = { siteStats: { scoredShows: 7, totalReviews: 9 }, navShowMarkets: { s: 'west-end' }, marketStatsByDay: Object.fromEntries(days.map((d) => [d, { day: 'any' }])) };
    const out = runTs(`const s = require('./src/lib/site-shell');
      const got = { siteStats: s.getSiteStats(), nav: s.getNavShowMarkets(), market: s.getMarketStats() };
      console.log(JSON.stringify({ ...got, loaded: ${LOADED} }))`, { SITE_SHELL_SNAPSHOT: JSON.stringify(snap) });
    assert.deepEqual(out, { siteStats: snap.siteStats, nav: snap.navShowMarkets, market: { day: 'any' }, loaded: false });
  });

  test('without one, or past its last day, it asks data-core, with today for the menu counts', () => {
    // data-core is stubbed: this file must not read live data (scripts/live-data-lane.js).
    const code = `const file = require.resolve('./src/lib/data-core');
      require.cache[file] = Object.assign(new module.constructor(file), { filename: file, loaded: true, exports: {
        getSiteStats: () => 'live stats', getNavShowMarkets: () => 'live nav', getMarketStats: (day) => 'live menu ' + day } });
      const s = require('./src/lib/site-shell');
      console.log(JSON.stringify([s.getSiteStats(), s.getNavShowMarkets(), s.getMarketStats()]))`;
    const today = () => new Date().toISOString().slice(0, 10);
    const before = today();
    const [stats, nav, menu] = runTs(code);
    assert.deepEqual([stats, nav], ['live stats', 'live nav']);
    assert.ok([`live menu ${before}`, `live menu ${today()}`].includes(menu));
    const old = { siteStats: { scoredShows: 7, totalReviews: 9 }, navShowMarkets: {}, marketStatsByDay: { '2020-01-01': { stale: true } } };
    assert.match(runTs(code, { SITE_SHELL_SNAPSHOT: JSON.stringify(old) })[2], /^live menu/);
  });
});

describe('wiring', () => {
  test('no layout file loads data-core or scores shows itself', () => {
    const layouts = fs.globSync('src/app/**/{layout,template}.tsx', { cwd: ROOT });
    assert.ok(layouts.length > 1);
    for (const f of layouts) assert.doesNotMatch(read(f), /data-core/, `${f}: put page-frame data in src/lib/site-shell.ts`);
    assert.match(read('src/app/layout.tsx'), /from '@\/lib\/site-shell'/);
    assert.doesNotMatch(read('src/lib/site-shell.ts'), /^import (?!type)/m, 'site-shell must stay free of eager imports');
  });

  test('no browser code imports it (it would pull data-core into the page)', () => {
    const users = fs.globSync('src/**/*.{ts,tsx}', { cwd: ROOT }).filter((f) => /lib\/site-shell['"]|\.\/site-shell['"]/.test(read(f)));
    assert.ok(users.length >= 6);
    for (const f of users) assert.doesNotMatch(read(f), /^\s*['"]use client['"]/, f);
  });

  test('the build inlines the snapshot, and every prebuild path writes it after the data is final', () => {
    assert.match(read('next.config.js'), /SITE_SHELL_SNAPSHOT: siteShellSnapshot/);
    const sh = read('scripts/prebuild.sh');
    const manifest = sh.match(/^ *build_show_refresh_manifest$/gm);
    const snapshots = sh.match(/^ *build_show_refresh_manifest\n *build_site_shell_snapshot$/gm);
    assert.equal(manifest.length, 3);
    assert.equal(snapshots?.length, manifest.length);
  });
});
