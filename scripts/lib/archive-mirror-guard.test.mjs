import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { archiveMirrorForeignCritic, isArchiveMirrorUrl } = require('./archive-mirror-guard.js');

const REG = {
  jasonraize: { domain: 'jasonraize.net', defaultCritic: 'Nelson Pressley' },
  'hollywood-reporter': { domain: 'hollywoodreporter.com', defaultCritic: 'Frank Scheck' },
};
const URL_ = 'http://www.jasonraize.net/pr_tlk_spt112197.html';

test('a foreign critic on the mirror outlet is refused', () => {
  const r = archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Frank Scheck', url: URL_ }, REG);
  assert.equal(r.refuse, true);
});

test("the mirror's registry default critic is a reprint too (refused)", () => {
  assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Nelson Pressley', url: URL_ }, REG).refuse, true);
});

test('the real outlet with a mirror URL is kept', () => {
  assert.equal(archiveMirrorForeignCritic({ outletId: 'hollywood-reporter', criticName: 'Frank Scheck', url: URL_ }, REG).refuse, false);
});

test('mirror outlet with a non-mirror URL is kept', () => {
  assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Frank Scheck', url: 'https://example.com/a' }, REG).refuse, false);
});

test('placeholder bylines are refused too (no default-critic promotion bypass)', () => {
  for (const c of ['', 'Unknown', undefined]) {
    assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: c, url: URL_ }, REG).refuse, true);
  }
});

test('a Wayback snapshot of the mirror is still the mirror', () => {
  const w = 'https://web.archive.org/web/20190611211054/http://www.jasonraize.net:80/pr_tlk_spt112197.html';
  assert.equal(isArchiveMirrorUrl(w), true);
  assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Frank Scheck', url: w }, REG).refuse, true);
  assert.equal(isArchiveMirrorUrl('https://web.archive.org/web/2019/http://example.com/a'), false);
});

test('bad input never throws', () => {
  assert.equal(archiveMirrorForeignCritic(null, REG).refuse, false);
  assert.equal(isArchiveMirrorUrl('not a url'), false);
});

test('createReviewFile calls the guard (class guard: fails if the wiring is reverted)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'gather-reviews.js'), 'utf8');
  assert.match(src, /archiveMirrorForeignCritic\(reviewData/);
});

test('real registry: jasonraize is the mirror outlet', () => {
  const p = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'outlet-registry.json');
  const reg = JSON.parse(fs.readFileSync(p, 'utf8')).outlets;
  assert.equal(archiveMirrorForeignCritic({ outletId: 'jasonraize', criticName: 'Michael Sommers', url: URL_ }, reg).refuse, true);
});

test('createOrMergeReviewFile refuses a mirror reprint and writes nothing', () => {
  const os = require('node:os');
  const { createOrMergeReviewFile } = require('./review-file-writer.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-guard-'));
  const r = createOrMergeReviewFile('the-lion-king-1997', {
    outletId: 'jasonraize', outlet: 'jasonraize', criticName: 'Frank Scheck', url: URL_,
    fields: { source: 'show-score-playwright' },
  }, { reviewTextsDir: dir, dryRun: false });
  assert.equal(r.action, 'skipped');
  assert.equal(r.reason, 'archive-mirror-reprint');
  assert.equal(r.durable, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});
