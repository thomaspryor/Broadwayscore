/**
 * BRO-10023: The Stage's writers often never print the show's title in the body. The collector kept those
 * reviews (the reader model had confirmed the show), then the weekly flag backfill re-flagged them for the
 * missing title, so 17 finished UK tour reviews never reached the scorer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateShowMentionGuard } = require('../../scripts/lib/review-guards.js');
const { contentHash } = require('../../scripts/lib/content-verifier.js');

const show = {
  id: 'the-full-monty-uk-tour-regional-2023', title: 'The Full Monty', venue: 'Everyman Theatre, Cheltenham (UK Tour)',
  openingDate: '2023-09-14', closingDate: '2024-05-04', cast: [], creativeTeam: [{ name: 'Michael Gyngell', role: 'Director' }],
};
const body = 'Michael Gyngell directs with a light touch and the ensemble finds real warmth in the steelworkers. '.repeat(40);
const verdict = (text = body, over = {}) => ({
  isValid: true, confidence: 'high', wrongArticle: false, wrongProduction: false, isFilmTv: false,
  articleType: 'review', verifiedBy: 'llm:claude-haiku', contentHash: contentHash(text), ...over,
});
const noTitle = { valid: false, confidence: 'high', reason: 'title missing' };
const act = (review, text = body, s = show) => evaluateShowMentionGuard(review, text, 600, noTitle, s).action;
const review = (over = {}, cv = {}) => ({ publishDate: '2024-04-15', contentVerification: verdict(body, cv), ...over });

test('a review the reader model confirmed is kept even though the body never prints the title', () => {
  assert.equal(act(review()), 'skip');
  assert.equal(act(review({}, { isValid: undefined })), 'skip', 'some providers omit isValid when nothing is wrong');
});

test('every part of the evidence is needed', () => {
  assert.equal(act({ publishDate: '2024-04-15' }), 'null-text', 'no verdict');
  for (const cv of [{ isValid: false }, { wrongArticle: true }, { wrongArticle: undefined }, { wrongProduction: true },
    { wrongProduction: undefined }, { isFilmTv: true }, { confidence: 'medium' }, { articleType: 'preview' },
    { verifiedBy: 'heuristic' }, { verifiedBy: undefined }, { contentHash: undefined }, { contentHash: 'other' }]) {
    assert.equal(act(review({}, cv)), 'null-text', JSON.stringify(cv));
  }
  for (const over of [{ wrongShow: true }, { wrongProduction: true }, { publishDate: '2019-04-15' }, { publishDate: null }]) {
    assert.equal(act(review(over)), 'null-text', JSON.stringify(over));
  }
});

test('a junk page is not vouched for by an everyday word from the title', () => {
  const junk = 'Sign up for our newsletter, but one of her favourite things is just for you today. '.repeat(40);
  for (const title of ['Just for One Day', 'But Not for Love', 'Her']) {
    const s = { ...show, title, creativeTeam: [], venue: 'Old Vic' };
    assert.equal(act({ publishDate: '2024-04-15', contentVerification: verdict(junk) }, junk, s), 'null-text', title);
  }
});

test('a venue word, or a name found only past the opening the verdict covers, is not evidence', () => {
  const elsewhere = 'Theatre Royal company members share the full experience on this street stage tonight. '.repeat(40);
  const s = { ...show, venue: 'Theatre Royal Haymarket' };
  const r = { publishDate: '2024-04-15', contentVerification: verdict(elsewhere) };
  assert.equal(act(r, elsewhere, s), 'null-text');
  assert.equal(act(r, `${elsewhere} Michael Gyngell directs.`, s), 'null-text');
});

test('the weekly backfill clears a wrong flag and leaves an unconfirmed one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'show-mention-'));
  const repo = path.resolve(import.meta.dirname, '../..');
  const dir = path.join(root, 'texts', show.id);
  fs.mkdirSync(dir, { recursive: true });
  const showsFile = path.join(root, 'shows.json');
  fs.writeFileSync(showsFile, JSON.stringify({ shows: [show] }));
  const base = { showId: show.id, outletId: 'thestage', criticName: 'Paul Vale', showNotMentioned: true, fullText: body };
  fs.writeFileSync(path.join(dir, 'thestage--paul-vale.json'), JSON.stringify({ ...base, ...review() }));
  fs.writeFileSync(path.join(dir, 'thestage--no-verdict.json'), JSON.stringify({ ...base, publishDate: '2024-04-15', fullText: `Other. ${body}` }));
  execFileSync('node', [path.join(repo, 'scripts/backfill-review-flags.js'), `--show=${show.id}`], {
    env: { ...process.env, REVIEW_TEXTS_DIR: path.join(root, 'texts'), SHOWS_JSON_PATH: showsFile }, stdio: 'pipe',
  });
  const flag = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).showNotMentioned;
  assert.ok(!flag('thestage--paul-vale.json'));
  assert.equal(flag('thestage--no-verdict.json'), true);
  fs.rmSync(root, { recursive: true, force: true });
});
