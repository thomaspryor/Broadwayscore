// BRO-10259: a URL respelling must not erase the article already stored at the write boundary.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-article-write-'));
const registryFile = path.join(dir, 'outlets.json');
fs.writeFileSync(registryFile, JSON.stringify({ outlets: {
  variety: { name: 'Variety', domain: 'variety.com' },
  nytimes: { name: 'The New York Times', domain: 'nytimes.com', domainAliases: ['theater.nytimes.com'] },
} }));
const showsFile = path.join(dir, 'shows.json');
fs.writeFileSync(showsFile, JSON.stringify({ shows: [] }));
const aliasesFile = path.join(dir, 'critic-aliases.json');
fs.writeFileSync(aliasesFile, '{}');
const previousShowsPath = process.env.SHOWS_JSON_PATH;
process.env.SHOWS_JSON_PATH = showsFile;

// The production comparators read their registry lazily. Supply a small fixture and fail on any
// other corpus read so these guards cannot depend on live review data or changing show metadata.
const readFileSync = fs.readFileSync;
const unexpectedReads = [];
fs.readFileSync = function(file, ...args) {
  const absolute = typeof file === 'string' ? path.resolve(file) : '';
  if (absolute === path.join(root, 'data/outlet-registry.json')) {
    return readFileSync.call(this, registryFile, ...args);
  }
  if (absolute === path.join(root, 'data/auto-critic-aliases.json')) {
    return readFileSync.call(this, aliasesFile, ...args);
  }
  if (absolute.startsWith(path.join(root, 'data') + path.sep)) {
    unexpectedReads.push(absolute);
    throw new Error(`Unexpected live-data read: ${absolute}`);
  }
  return readFileSync.call(this, file, ...args);
};

const { applyUrlChangeInvariant, updateFileUrlWithInvariant } = require('../../scripts/lib/url-change-invariant.js');
const { safeWriteReview } = require('../../scripts/lib/review-write-guard.js');
const { holdsBodyForSameArticle } = require('../../scripts/lib/review-normalization.js');

after(() => {
  fs.readFileSync = readFileSync;
  if (previousShowsPath === undefined) delete process.env.SHOWS_JSON_PATH;
  else process.env.SHOWS_JSON_PATH = previousShowsPath;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  assert.deepEqual(unexpectedReads, [], 'all production data reads must use fixtures');
});

const OLD = 'https://variety.com/2025/theater/reviews/hamilton-review-1236571652/';
const RESPELLED = OLD.replace('/theater/', '/legit/');
const OTHER = RESPELLED.replace('1236571652', '1236999999');
const BODY = 'This fictional production brings its characters to life through precise acting and inventive staging. '.repeat(20);
function record(extra = {}) {
  return {
    url: OLD, outletId: 'variety', criticName: 'Fixture Critic',
    fullText: BODY, contentTier: 'complete', textStatus: 'complete',
    textWordCount: BODY.trim().split(/\s+/).length, textFetchedAt: '2025-08-07T12:00:00Z',
    publishDate: '2025-08-06', firstSeenAt: '2025-08-06T12:00:00Z',
    llmScore: { score: 80, confidence: 'high' },
    ...extra,
  };
}
let sequence = 0;
function writeFixture(data) {
  const showDir = path.join(dir, `fixture-${++sequence}`);
  fs.mkdirSync(showDir);
  const file = path.join(showDir, 'variety--fixture-critic.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

for (const contentTier of ['complete', 'truncated', undefined]) {
  test(`shared invariant preserves ${contentTier || 'unclassified'} stored body and its metadata`, () => {
    const existing = record({ contentTier });
    const merged = structuredClone({ ...existing, url: RESPELLED });
    const expected = structuredClone(merged);
    assert.equal(holdsBodyForSameArticle(existing, RESPELLED), true);
    assert.deepEqual(applyUrlChangeInvariant(existing, merged), { changed: false, cleared: [] });
    assert.deepEqual(merged, expected, 'no score/date clear, refetch request or clear breadcrumb');
  });
}

for (const [label, oldUrl, nextUrl] of [
  ['Variety section', OLD, RESPELLED],
  ['Variety reverse section', RESPELLED, OLD],
  ['Variety headline', OLD, RESPELLED.replace('hamilton-review-', 'new-headline-')],
  ['registered host alias', 'https://theater.nytimes.com/2013/04/01/theater/fixture-review.html', 'https://www.nytimes.com/2013/04/01/theater/fixture-review.html'],
]) {
  test(`safeWriteReview preserves body on ${label} respelling, including sparse writes`, () => {
    for (const sparse of [false, true]) {
      const existing = record({ url: oldUrl, outletId: label === 'registered host alias' ? 'nytimes' : 'variety' });
      const file = writeFixture(existing);
      const incoming = sparse ? { url: nextUrl } : { ...structuredClone(existing), url: nextUrl };
      const result = safeWriteReview(file, incoming);
      assert.equal(result.wrote, true);
      const written = read(file);
      assert.equal(written.url, nextUrl);
      for (const field of ['fullText', 'contentTier', 'textStatus', 'textWordCount', 'textFetchedAt', 'publishDate', 'firstSeenAt', 'llmScore']) {
        assert.deepEqual(written[field], existing[field], `${field}, sparse=${sparse}`);
      }
      assert.equal(written._urlChangedClear, undefined);
      assert.equal(written.needsRefetch, undefined);
      assert.equal(written.urlCorrectedFrom, undefined);
    }
  });
}

test('raw URL writer uses the same protection', () => {
  const existing = record();
  const file = writeFixture(existing);
  const result = updateFileUrlWithInvariant(file, RESPELLED);
  assert.ok(result);
  const written = read(file);
  assert.equal(written.url, RESPELLED);
  assert.equal(written.fullText, BODY);
  assert.deepEqual(written.llmScore, existing.llmScore);
  assert.equal(written.firstSeenAt, existing.firstSeenAt);
  assert.equal(written._urlChangedClear, undefined);
});

for (const [label, extra] of [
  ['wrong production', { wrongProduction: true }],
  ['wrong show', { wrongShow: true }],
  ['duplicate', { duplicateOf: 'variety--other-critic.json' }],
  ['stub', { contentTier: 'stub' }],
  ['excerpt', { contentTier: 'excerpt' }],
  ['invalid', { contentTier: 'invalid' }],
  ['short body', { fullText: 'A short excerpt.' }],
  ['missing body', { fullText: null }],
]) {
  test(`respelling still clears untrusted state: ${label}`, () => {
    const existing = record(extra);
    const merged = structuredClone({ ...existing, url: RESPELLED });
    assert.equal(holdsBodyForSameArticle(existing, RESPELLED), false);
    const result = applyUrlChangeInvariant(existing, merged);
    assert.equal(result.changed, true);
    assert.equal(merged.fullText, undefined);
    assert.equal(merged.llmScore, undefined);
    assert.equal(merged.needsRefetch, true);
    assert.ok(merged._urlChangedClear.cleared.includes('llmScore'));
  });
}

for (const [label, nextUrl] of [
  ['different article id', OTHER],
  ['different identity query', `${RESPELLED}?id=2`],
  ['different host', RESPELLED.replace('variety.com', 'example.org')],
]) {
  test(`real URL change still clears the old body: ${label}`, () => {
    const existing = record();
    const file = writeFixture(existing);
    assert.equal(safeWriteReview(file, { ...existing, url: nextUrl }).wrote, true);
    const written = read(file);
    assert.equal(written.url, nextUrl);
    assert.equal(written.fullText, undefined);
    assert.equal(written.llmScore, undefined);
    assert.equal(written.needsRefetch, true);
    assert.ok(written._urlChangedClear.cleared.includes('fullText'));
  });
}

test('an explicit forced clear still wins for the same article', () => {
  const existing = record();
  const merged = { ...existing, url: RESPELLED };
  const result = applyUrlChangeInvariant(existing, merged, { force: true });
  assert.equal(result.changed, true);
  assert.equal(merged.fullText, undefined);
  assert.equal(merged.llmScore, undefined);
  assert.equal(merged.needsRefetch, true);
});
