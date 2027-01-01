/**
 * BRO-10461: older NYT Critic's Picks had no badge (reader report #1272).
 * Run: node --test scripts/lib/nyt-pick-backfill.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { heldPickEvidence, findHeldPicks } = require('./nyt-pick-backfill.js');

const A = 'https://www.nytimes.com/2023/10/10/theater/merrily-we-roll-along-review.html';
const B = 'https://www.nytimes.com/2023/10/10/theater/other-article.html';
const rev = (o) => ({ outletId: 'nytimes', url: A, showScoreExcerpt: 'CRITIC’S PICK: “quote”', ...o });
const run = (reviews, pickUrls = []) => findHeldPicks({ shows: [{ showId: 's', reviews }], pickUrls });

test('a label that opens an aggregator excerpt is evidence', () => {
  for (const t of ['CRITIC’S PICK "Hip-Hop"', "CRITIC'S PICK\n\"On my", '"CRITIC’S PICK...And', "*CRITIC'S PICK* As the", '"NYTimes Critic\'s Pick! The', 'CRITICâ\u0080\u0099S PICK "x']) {
    assert.equal(heldPickEvidence({ bwwExcerpt: t }), 'bwwExcerpt', t);
  }
});

test('a later mention, other labels, full text and an old designation are not evidence', () => {
  assert.equal(heldPickEvidence({ bwwExcerpt: "The Times named the show a critic's pick in 2019" }), null);
  assert.equal(heldPickEvidence({ showScoreExcerpt: "Critic's Notebook: a look back" }), null);
  assert.equal(heldPickEvidence({ fullText: 'CRITIC’S PICK', designation: 'Critics_Pick' }), null);
  assert.equal(heldPickEvidence(null), null);
});

test('adds the canonical URL once, whatever the review age, and skips picks on file', () => {
  assert.deepEqual(run([rev({ url: A + '?smid=x', publishDate: '2009-04-15' }), rev()]).picks, [A]);
  assert.deepEqual(run([rev()], [A]).picks, []);
});

test('skips flagged reviews, other outlets and non-NYT links', () => {
  assert.deepEqual(run([rev({ wrongProduction: true })]).picks, []);
  assert.deepEqual(run([rev({ outletId: 'variety' })]).picks, []);
  assert.deepEqual(run([rev({ url: 'https://example.com/a/review.html' }), rev({ url: null })]).picks, []);
});

test('a label on two NYT articles of one show adds neither and reports it', () => {
  const r = run([rev(), rev({ url: B })]);
  assert.deepEqual(r.picks, []);
  assert.deepEqual(r.ambiguous, [{ showId: 's', urls: [A, B] }]);
});

test('http and theater.nytimes.com links count, and are kept as stored', () => {
  const h = A.replace('https:', 'http:');
  const t = 'http://theater.nytimes.com/2011/03/25/theater/reviews/the-book-of-mormon.html';
  assert.deepEqual(run([rev({ url: h })]).picks, [h]);
  assert.deepEqual(run([rev({ url: t })]).picks, [t]);
  const both = run([rev(), rev({ url: h })]);
  assert.deepEqual(both.ambiguous, []);
  assert.deepEqual(both.picks, [h, A]);
});

test('a link with no date and no .html never enters the list', () => {
  assert.deepEqual(run([rev({ url: 'https://www.nytimes.com/theater/stereophonic-review-david-adjmi-will-butler' })]).picks, []);
});

test('a URL marked not a pick is never added back', () => {
  const r = findHeldPicks({ shows: [{ showId: 's', reviews: [rev()] }], pickUrls: [], excluded: [A] });
  assert.deepEqual(r.picks, []);
});

test('--held-only reads review-texts and writes the pick, with no network', () => {
  const root = mkdtempSync(join(tmpdir(), 'nyt-held-'));
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  mkdirSync(join(root, 'data/review-texts/s'), { recursive: true });
  cpSync(join(repo, 'scripts'), join(root, 'scripts'), { recursive: true, filter: f => !/node_modules/.test(f) });
  writeFileSync(join(root, 'data/review-texts/s/nytimes--a.json'), JSON.stringify(rev()));
  const file = join(root, 'data/nyt-critics-picks.json');
  writeFileSync(file, JSON.stringify({ _meta: { lastUpdated: 'x', count: 1 }, urls: [B] }));
  try {
    execFileSync(process.execPath, [join(root, 'scripts/refresh-nyt-critics-picks.js'), '--held-only'], { env: { PATH: process.env.PATH } });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { _meta: { lastUpdated: 'x', count: 2 }, urls: [A, B] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('main() runs the held-label pass', () => {
  const { heldLabelPass } = require('../refresh-nyt-critics-picks.js');
  assert.deepEqual(heldLabelPass([], { list: () => [{ showId: 's', reviews: [rev()] }] }), [A]);
  assert.deepEqual(heldLabelPass([], { list: () => { throw new Error('ENOENT'); } }), []);
  const src = readFileSync(new URL('../refresh-nyt-critics-picks.js', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('async function main()'), src.indexOf('function listNytReviews'));
  assert.match(main, /heldLabelPass\(urls[\s\S]*mergePicks\(urls, held\)/);
});
