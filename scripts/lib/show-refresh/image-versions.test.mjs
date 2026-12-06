// LIVE-DATA-LANE: writes and reads data/site-image-versions.json, the gitignored images map
// generated from tracked public/images (scripts/lib/site-image-versions.js), to prove the
// show-refresh publisher versions show art like the build (BRO-8056). The publisher's own
// runtime guard (loadVersionedImagePath throws on a stale map) still fails CI publishes.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import tmpLib from '../tmpdir-for-tests.js';
const tmp = (t) => tmpLib.makeTmpDir(t, 'show-refresh-image-versions-');

// BRO-8056 (2026-12-06): the publisher never wrote the gitignored images map, so
// in CI every changed show's image paths came back unversioned, imagesSig never
// matched the build, and 2 days of publishes carried 0 shows (all images-changed).
// Subprocesses: versioned-image-path reads the map once per process.
test('loadVersionedImagePath writes the images map first, so show art is versioned like the build', () => {
  const root = path.resolve(import.meta.dirname, '..', '..', '..');
  const prog = `const { loadVersionedImagePath } = require('./scripts/lib/show-refresh/compute-show-states');
    const { buildSiteImageVersions } = require('./scripts/lib/site-image-versions');
    const v = buildSiteImageVersions(require('path').join(process.cwd(), 'public'));
    const p = Object.keys(v).find((k) => k.startsWith('/images/shows/') && v[k] !== k);
    process.stdout.write(JSON.stringify({ p, got: loadVersionedImagePath()(p), want: v[p] }));`;
  const out = JSON.parse(execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), '-e', prog], { cwd: root, encoding: 'utf8' }));
  assert.ok(out.p, 'no show image under public/images to probe');
  assert.match(out.got, /\?v=[0-9a-f]+$/);
  assert.equal(out.got, out.want);
});

test('loadVersionedImagePath throws when versioned-image-path was loaded before the map existed', (t) => {
  const root = path.resolve(import.meta.dirname, '..', '..', '..');
  const dir = tmp(t); // no data/ here: the module loads an empty map
  const prog = `process.chdir(${JSON.stringify(dir)}); require('./src/lib/versioned-image-path'.replace('.', ${JSON.stringify(root)})); process.chdir(${JSON.stringify(root)});
    const { loadVersionedImagePath } = require('./scripts/lib/show-refresh/compute-show-states');
    try { loadVersionedImagePath(); process.stdout.write('no-throw'); } catch (e) { process.stdout.write(String(e.message)); }`;
  const out = execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), '-e', prog], { cwd: root, encoding: 'utf8' });
  assert.match(out, /versioned-image-path loaded before .+ was written/);
});
