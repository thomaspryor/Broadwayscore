// BRO-8155: the routes that read data/reviews.json with their own fs call stay in a
// Vercel function of their own (maxDuration), and the post-build check recognises
// compiled reads. BRO-9804 removed the trace excludes this file used to test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname, relative } from 'node:path';
import { readFileSync, readdirSync, existsSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { READER_MAX_DURATION, REVIEWS_JSON_FS_READERS, listAppRoutes } = require('../../scripts/lib/trace-route-excludes.js');
const { READS_FILE, doubleShipped } = require('../../scripts/lib/check-trace-runtime-reads.js');

const appDir = join(ROOT, 'src', 'app');
const routes = listAppRoutes(appDir);

test('every declared fs-reader is still a route', () => {
  for (const r of REVIEWS_JSON_FS_READERS) assert.ok(routes.includes(r), `reader ${r} is not an app route any more: update REVIEWS_JSON_FS_READERS`);
});

test('the post-build reader regex matches compiled path.join forms', () => {
  assert.ok(READS_FILE.test('e.join(__dirname,"..","..","data","reviews.json")'));
  assert.ok(READS_FILE.test("path.join(process.cwd(),'data','reviews.json')"));
  assert.ok(READS_FILE.test("path.join(process.cwd(), 'data/reviews.json')"));
  assert.ok(READS_FILE.test("process.cwd() + '/data/reviews.json'"));
  assert.ok(READS_FILE.test("path.join(dataDir, 'reviews.json')"));
  assert.ok(READS_FILE.test('let a="reviews.json";c.readFileSync(b.join(d,a))'));
  assert.equal(READS_FILE.test('let m=["shows.json","reviews.json"]'), false); // a list of names is no read
  assert.equal(READS_FILE.test('url:`/show/${a.slug}/reviews.json`'), false);
});

test('reader routes alone declare the isolating maxDuration', () => {
  const re = /export const maxDuration = (\d+)/;
  for (const r of REVIEWS_JSON_FS_READERS) {
    const m = readFileSync(join(appDir, r, 'route.ts'), 'utf8').match(re);
    assert.ok(m && Number(m[1]) === READER_MAX_DURATION, `${r} must export maxDuration = ${READER_MAX_DURATION}`);
  }
  const readers = new Set(REVIEWS_JSON_FS_READERS);
  for (const r of routes) {
    if (readers.has(r)) continue;
    const dir = join(appDir, r);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue; // metadata routes are files
    for (const f of readdirSync(dir).filter((n) => /^(route|page)\.(ts|tsx)$/.test(n))) {
      const m = readFileSync(join(appDir, r, f), 'utf8').match(re);
      assert.ok(!m || Number(m[1]) !== READER_MAX_DURATION, `${r} shares the reader maxDuration ${READER_MAX_DURATION}: it would be packed with the reviews.json readers`);
    }
  }
});

test('a tree without src/app yields no routes instead of throwing', () => {
  assert.deepEqual(listAppRoutes(join(ROOT, 'no-such-dir', 'app')), []);
});

// 2026-12-27 (BRO-10023): api/health/drift shipped data/reviews.json beside its runtime copy, reached
// 181 MB as data grew, and every deploy failed for hours.
test('the post-build check names an undeclared route that ships reviews.json twice', () => {
  const root = mkdtempSync(join(tmpdir(), 'trace-double-'));
  try {
    const server = join(root, '.next', 'server');
    const write = (route, files) => {
      const dir = join(server, 'app', route);
      mkdirSync(dir, { recursive: true });
      const nft = join(dir, 'route.js.nft.json');
      writeFileSync(nft, JSON.stringify({ files: files.map((f) => relative(dir, join(root, f))) }));
      return nft;
    };
    const both = ['data/reviews.json', 'data/runtime/reviews.min.json'];
    const nfts = [write('api/health/drift', both), write('api/admin/lock-score', both), write('api/ok', [both[1]])];
    assert.deepEqual(doubleShipped(nfts, server, root, ['/api/admin/lock-score']), [join('app', 'api/health/drift', 'route.js.nft.json')]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the drift page imports its data, loads a helper with no local requires, and keeps its own function', () => {
  const drift = readFileSync(join(appDir, 'api/health/drift/route.ts'), 'utf8');
  assert.match(drift, /import reviewsData from '[./]+data\/reviews\.json'/);
  assert.match(drift, /nodeRequire\('[./]+scripts\/lib\/review-count-stages'\)/);
  assert.equal((drift.match(/nodeRequire\(/g) || []).length, 1);
  assert.doesNotMatch(readFileSync(join(ROOT, 'scripts/lib/review-count-stages.js'), 'utf8'), /require\(\s*['"]\./);
  const users = execFileSync('grep', ['-rlE', '--include=*.ts', '--include=*.tsx', 'export const maxDuration = 45\\b', appDir], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(users, [join(appDir, 'api/health/drift/route.ts')], 'another route shares the drift page maxDuration, so Vercel would pack them together');
});
