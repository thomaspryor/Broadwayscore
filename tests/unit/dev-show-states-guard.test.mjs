/**
 * BRO-9787: the "unusual show states" test page (/dev/show-states and the
 * made-up /show/dev-state-* shows) must never reach the live site.
 *
 * Three layers, each tested here:
 *  1. page.dev.tsx routes exist only when NODE_ENV is 'development'
 *     (next.config.js pageExtensions via scripts/lib/dev-only-routes.js).
 *  2. The fixtures load only inside a literal NODE_ENV === 'development'
 *     branch, which the production build drops.
 *  3. postbuild runs scripts/lib/dev-only-routes.js, which fails the build if
 *     the route or the fixture marker appears anywhere in .next.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '../..');
const lib = require(path.join(ROOT, 'scripts/lib/dev-only-routes.js'));
const { makeTmpDir } = require(path.join(ROOT, 'scripts/lib/tmpdir-for-tests.js'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('page.dev.tsx is a route only under next dev', () => {
  assert.ok(lib.pageExtensionsFor('development').includes('dev.tsx'));
  for (const env of ['production', 'test', undefined, '']) {
    const exts = lib.pageExtensionsFor(env);
    assert.ok(!exts.some(e => e.startsWith('dev.')), `NODE_ENV=${env} must not build dev pages`);
    assert.deepEqual(exts, ['tsx', 'ts', 'jsx', 'js'], 'production keeps Next default extensions');
  }
  assert.match(read('next.config.js'), /pageExtensions:\s*require\('\.\/scripts\/lib\/dev-only-routes'\)\.pageExtensionsFor\(process\.env\.NODE_ENV\)/);
});

test('dev-only route folders hold only page.dev.* files, never a plain page.tsx', () => {
  for (const route of lib.DEV_ONLY_ROUTES) {
    const dir = path.join(ROOT, 'src/app', route);
    assert.ok(fs.existsSync(dir), `${route} exists`);
    const files = fs.readdirSync(dir);
    assert.ok(files.includes('page.dev.tsx'), `${route}/page.dev.tsx`);
    for (const f of files) {
      assert.ok(/\.dev\.(tsx|ts)$/.test(f), `${route}/${f} would be built in production; name it *.dev.tsx`);
    }
  }
});

test('fixtures load only inside the NODE_ENV === development branch', () => {
  const src = read('src/lib/show-render.ts');
  const branch = src.match(/if \(process\.env\.NODE_ENV === 'development' && slug\.startsWith\('dev-state-'\)\) \{\n\s*const \{ devStateRender \} = await import\('@\/lib\/dev-show-states\/render'\);\n\s*const devRender = devStateRender\(slug\);\n\s*if \(devRender\) return devRender;/);
  assert.ok(branch, 'show-render.ts keeps the literal NODE_ENV branch with a dynamic import inside it');
  assert.equal((src.match(/dev-show-states/g) || []).length, 1, 'show-render.ts mentions the fixtures only in that branch');
  // No other built file may import the fixtures (only the dev page and the module itself).
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|jsx?|mjs)$/.test(e.name)) {
        const rel = path.relative(ROOT, p);
        if (rel.startsWith('src/lib/dev-show-states/') || /\.dev\.tsx?$/.test(rel) || rel === 'src/lib/show-render.ts') continue;
        if (/dev-show-states/.test(fs.readFileSync(p, 'utf8'))) offenders.push(rel);
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  assert.deepEqual(offenders, [], 'only page.dev.tsx files may import src/lib/dev-show-states');
});

test('leak marker matches between the fixtures and the build check', () => {
  assert.ok(read('src/lib/dev-show-states/states.ts').includes(`DEV_SHOW_STATES_MARKER = '${lib.DEV_SHOW_STATES_MARKER}'`));
  assert.match(read('src/lib/dev-show-states/states.ts'), /devFixture: DEV_SHOW_STATES_MARKER/, 'marker sits in a field every state uses');
});

test('next.config excludes the fixture folder from function file tracing', () => {
  assert.match(read('next.config.js'), /outputFileTracingExcludes: \{\n\s*'\*\*\/\*': \[[\s\S]*?'src\/lib\/dev-show-states\/\*\*'/);
});

test('postbuild fails the build on a leak (check runs first, not swallowed by || true)', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.postbuild, /^node scripts\/lib\/dev-only-routes\.js --require-build && /);
});

function fakeNext({ markerInChunk = false, routeInManifest = false, routeDir = false, traced = false } = {}) {
  const dir = makeTmpDir(after, 'dev-only-routes-');
  fs.mkdirSync(path.join(dir, 'server/app/show'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'static/chunks'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server/app/show/page.js'), `export const x = ${JSON.stringify(markerInChunk ? lib.DEV_SHOW_STATES_MARKER : 'clean')};`);
  fs.writeFileSync(path.join(dir, 'static/chunks/main.js'), 'console.log(1)');
  fs.writeFileSync(path.join(dir, 'app-path-routes-manifest.json'), JSON.stringify({ '/show/[slug]/page': '/show/[slug]', ...(routeInManifest ? { '/dev/show-states/page': '/dev/show-states' } : {}) }));
  fs.writeFileSync(path.join(dir, 'server/app/show/page.js.nft.json'), JSON.stringify({ version: 1, files: ['../../../src/lib/show-render.ts', ...(traced ? ['../../../src/lib/dev-show-states/render.ts'] : [])] }));
  if (routeDir) fs.mkdirSync(path.join(dir, 'server/app/dev/show-states'), { recursive: true });
  return dir;
}

test('build check: clean build passes, each kind of leak fails (red then green)', () => {
  assert.deepEqual(lib.findDevOnlyLeaks(fakeNext()).leaks, []);
  assert.equal(lib.findDevOnlyLeaks(fakeNext({ markerInChunk: true })).leaks.length, 1);
  assert.equal(lib.findDevOnlyLeaks(fakeNext({ routeInManifest: true })).leaks.length, 1);
  assert.equal(lib.findDevOnlyLeaks(fakeNext({ routeDir: true })).leaks.length, 1);
  assert.equal(lib.findDevOnlyLeaks(fakeNext({ traced: true })).leaks.length, 1, 'fixture source traced into a function');
});

test('build check CLI exits 1 on a leak and 0 on a clean build', () => {
  const cli = path.join(ROOT, 'scripts/lib/dev-only-routes.js');
  execFileSync(process.execPath, [cli, `--next-dir=${fakeNext()}`], { stdio: 'pipe' });
  assert.throws(() => execFileSync(process.execPath, [cli, `--next-dir=${fakeNext({ markerInChunk: true })}`], { stdio: 'pipe' }), /status 1|Command failed/);
  // --require-build: a missing or empty build fails instead of passing silently.
  const missing = path.join(os.tmpdir(), `no-next-${process.pid}-${Date.now()}`);
  execFileSync(process.execPath, [cli, `--next-dir=${missing}`], { stdio: 'pipe' });
  assert.throws(() => execFileSync(process.execPath, [cli, `--next-dir=${missing}`, '--require-build'], { stdio: 'pipe' }), /Command failed/);
  const empty = makeTmpDir(after, 'empty-next-');
  assert.throws(() => execFileSync(process.execPath, [cli, `--next-dir=${empty}`, '--require-build'], { stdio: 'pipe' }), /Command failed/);
  // Kill switch: a leak warns instead of failing.
  execFileSync(process.execPath, [cli, `--next-dir=${fakeNext({ markerInChunk: true })}`], { stdio: 'pipe', env: { ...process.env, DEV_ONLY_ROUTES_CHECK_ADVISORY: '1' } });
});
