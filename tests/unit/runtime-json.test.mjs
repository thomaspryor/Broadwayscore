// BRO-9804: big data files are read from disk by server code, never compiled into
// it. A cold server spent ~5 s parsing reviews.json as JavaScript.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { READERS_FILE, RUNTIME_JSON, RuntimeJsonReaders, RuntimeJsonResolver, compactAscii, runtimeCopyFor, standInFor, swappedFiles, writeRuntimeCopies } = require('../../scripts/lib/runtime-json');
const { readsFileRegex, oversizedChunks, MAX_CHUNK_MB, untracedCopies } = require('../../scripts/lib/check-trace-runtime-reads.js');
// Read as text: loading the config writes and reads live data.
const nextConfig = readFileSync(join(ROOT, 'next.config.js'), 'utf8');

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-json-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'data'));
  return dir;
}

test('each stand-in returns its own data file as parsed JSON, read from its runtime copy', (t) => {
  const dir = scratch(t);
  for (const f of RUNTIME_JSON) {
    const doc = { file: f, text: 'Noël “quoted” \u2028 \u0080 \uffff 🎭 \\u00e9 \\\\', 'clé': [1.5, null, ''] };
    writeFileSync(join(dir, f), JSON.stringify(doc, null, 2));
    writeRuntimeCopies([f], dir);
    const out = execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(standInFor(f))})))`], { cwd: dir, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), doc);
  }
});

test('a runtime copy is ASCII, so V8 keeps it at one byte per character', () => {
  assert.match(compactAscii('{ "a": "Noël 🎭 \u2028" }'), /^[\x00-\x7f]*$/);
});

test('a stand-in is not mistaken for a read of the original file', () => {
  for (const f of RUNTIME_JSON) assert.equal(readsFileRegex(f).test(readFileSync(standInFor(f), 'utf8').replace(/^\/\/.*$/gm, '')), false, f);
});

test('an import of a listed file compiles to its stand-in, others stay inlined', async (t) => {
  const dir = `${scratch(t)}-link`; // a symlinked checkout, like macOS /var
  symlinkSync(dir.slice(0, -5), dir);
  t.after(() => rmSync(dir));
  mkdirSync(join(dir, 'public', 'data'), { recursive: true });
  const imported = ['data/reviews.json', 'data/grosses.json', 'public/data/shows.json']; // fixtures in the temp dir
  for (const f of imported) writeFileSync(join(dir, f), JSON.stringify({ inlined: f }));
  writeFileSync(join(dir, 'entry.js'), `module.exports = [${imported.map((f) => `require('./${f}')`).join(', ')}];`);
  writeFileSync(join(dir, 'other.js'), 'module.exports = 1;');
  const { webpack } = require('next/dist/compiled/webpack/webpack');
  // Next's trace plugin, reduced: a trace per entry that misses the copy (as it does for a layout's imports).
  const emitTraces = { apply: (compiler) => compiler.hooks.thisCompilation.tap('traces', (c) => {
    c.hooks.processAssets.tap({ name: 'traces', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_SUMMARIZE }, () => {
      for (const name of c.entries.keys()) c.emitAsset(`${name}.js.nft.json`, new compiler.webpack.sources.RawSource(JSON.stringify({ version: 1, files: ['own.js'] })));
    });
  }) };
  await new Promise((resolve, reject) => {
    webpack({
      mode: 'development', devtool: false, target: 'node', context: dir, entry: { 'app/reader/page': join(dir, 'entry.js'), 'app/other/page': join(dir, 'other.js') }, output: { path: join(dir, 'out'), filename: '[name].js' },
      plugins: [emitTraces, new RuntimeJsonReaders(dir)],
      resolve: { plugins: [new RuntimeJsonResolver(RUNTIME_JSON, dir)] },
    }, (err, stats) => (err || stats.hasErrors() ? reject(err || new Error(stats.toString())) : resolve()));
  });
  const out = readFileSync(join(dir, 'out', 'app', 'reader', 'page.js'), 'utf8');
  assert.match(out, /'data', 'runtime', 'reviews\.min\.json'/);
  assert.doesNotMatch(out, /inlined\W+data\/reviews/);
  assert.match(out, /inlined\W+data\/grosses/);
  assert.match(out, /inlined\W+public\/data\/shows/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'out', READERS_FILE), 'utf8')), { 'app/reader/page': ['data/runtime/reviews.min.json'], 'app/other/page': [] });
  const traced = (r) => JSON.parse(readFileSync(join(dir, 'out', 'app', r, 'page.js.nft.json'), 'utf8')).files;
  assert.deepEqual(traced('reader'), ['own.js', '../../../data/runtime/reviews.min.json']);
  assert.deepEqual(traced('other'), ['own.js']);
});

test('a symlinked data file stays compiled in (its target would not ship)', (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'real.json'), '{}');
  symlinkSync(join(dir, 'real.json'), join(dir, 'data', 'reviews.json'));
  writeFileSync(join(dir, 'data', 'shows.json'), '{}');
  mkdirSync(join(dir, 'linked'));
  symlinkSync(join(dir, 'data'), join(dir, 'linked', 'data'));
  assert.deepEqual(swappedFiles(join(dir, 'linked')), []);
  writeRuntimeCopies(swappedFiles(join(dir, 'linked')), join(dir, 'linked'));
  assert.equal(readdirSync(join(dir, 'data')).includes('runtime'), false);
  assert.equal(swappedFiles(dir).includes('data/reviews.json'), false);
  assert.ok(swappedFiles(dir).includes('data/shows.json'));
});

test('next.config.js swaps in the Node server production build only', () => {
  assert.match(nextConfig, /webpack\(config, \{ dev, isServer, nextRuntime \}\) \{\s*if \(!dev && isServer && nextRuntime === 'nodejs'\) swapRuntimeJson\(config\);/);
});

test('no trace exclude drops a file the server reads from disk', () => {
  const picomatch = require('next/dist/compiled/picomatch');
  const block = nextConfig.match(/outputFileTracingExcludes: \{\n([\s\S]*?)\n {2}\},/)[1].replace(/^\s*\/\/.*$/gm, '');
  const globs = [...block.matchAll(/'([^']+)',/g)].map((m) => m[1]);
  assert.ok(globs.includes('data/audit/**'));
  for (const g of globs) for (const f of RUNTIME_JSON.flatMap((x) => [x, runtimeCopyFor(x)])) assert.equal(picomatch(g, { dot: true, contains: true })(f), false, `${g} drops ${f}`);
});

test('src imports these files by default import or require only (named imports would break)', () => {
  const names = RUNTIME_JSON.map((f) => f.replace('data/', '').replace('.', '\\.')).join('|');
  const bad = new RegExp(`import\\s*(\\{|\\*)[^;]*from\\s*['"][^'"]*data/(${names})['"]`);
  const offenders = readdirSync(join(ROOT, 'src'), { recursive: true })
    .filter((f) => /\.(ts|tsx|js)$/.test(f))
    .filter((f) => bad.test(readFileSync(join(ROOT, 'src', f), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the post-build check fails the one route missing its copy, and an oversized chunk', (t) => {
  const dir = scratch(t);
  const server = join(dir, '.next', 'server');
  mkdirSync(join(server, 'chunks'), { recursive: true });
  assert.equal(untracedCopies(server, dir), null);
  const copy = 'data/runtime/reviews.min.json';
  writeFileSync(join(server, READERS_FILE), JSON.stringify({ a: [copy], b: [copy], c: [], noTrace: [copy] }));
  writeFileSync(join(server, 'a.js.nft.json'), JSON.stringify({ files: [`../../${copy}`] }));
  for (const r of ['b', 'c']) writeFileSync(join(server, `${r}.js.nft.json`), JSON.stringify({ files: [] }));
  assert.deepEqual(untracedCopies(server, dir), [{ entry: 'b', missing: [copy] }, { entry: 'noTrace', missing: [copy] }]);
  assert.deepEqual(oversizedChunks(server), []);
  writeFileSync(join(server, 'chunks', 'big.js'), Buffer.alloc((MAX_CHUNK_MB + 1) * 1e6));
  assert.deepEqual(oversizedChunks(server).map((c) => c.file), ['big.js']);
});
