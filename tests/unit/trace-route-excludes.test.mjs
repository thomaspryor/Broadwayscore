// BRO-8155: the routes that read data/reviews.json with their own fs call stay in a
// Vercel function of their own (maxDuration), and the post-build check recognises
// compiled reads. BRO-9804 removed the trace excludes this file used to test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { READER_MAX_DURATION, REVIEWS_JSON_FS_READERS, listAppRoutes } = require('../../scripts/lib/trace-route-excludes.js');
const { READS_FILE } = require('../../scripts/lib/check-trace-runtime-reads.js');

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
