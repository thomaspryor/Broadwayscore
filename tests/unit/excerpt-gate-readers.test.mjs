/**
 * BRO-10129: once each round-up quote lives in its own field, a reader that
 * names only dtliExcerpt/showScoreExcerpt treats a West End quote as absent.
 * These are the readers that exclude, delete or merge-then-delete on that.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'zzz-scratch-bro-10129', title: 'Scratch Show', category: 'west-end' }]));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { AGGREGATOR_EXCERPT_FIELDS } = require('../../scripts/lib/aggregator-excerpt-labels');
const { EXCERPT_FIELDS } = require('../../scripts/lib/excerpt-fields');
const QUOTE = 'A thrilling, moving revival with a superb cast and a clear sense of purpose from the first scene to the last, '
  + 'staged with real invention and played with a warmth that carries the whole evening to its close.';
const eachField = (fn) => { for (const f of AGGREGATOR_EXCERPT_FIELDS) fn(f); };

test('a scored paywalled row keeps its not_a_review override whichever listing quoted it', () => {
  const { hasIndependentExcerptScore } = require('../../scripts/lib/review-guards');
  const row = { rejectionReason: 'not_a_review', aggregatorStars: '4/5' };
  eachField((f) => assert.equal(hasIndependentExcerptScore({ ...row, [f]: QUOTE }), true, f));
  assert.equal(hasIndependentExcerptScore({ ...row, metaExcerpt: QUOTE }), false, 'the page standfirst is no independent evidence');
  assert.equal(hasIndependentExcerptScore({ ...row, theStageExcerpt: 'Too short.' }), false);
  assert.equal(hasIndependentExcerptScore({ ...row, theStageExcerpt: QUOTE, wrongShow: true }), false);
});

test('a wrongShow file with any listing quote is not deleted', () => {
  const { shouldDeleteWrongShowBlocker } = require('../../scripts/lib/wrong-show-blocker-cleanup');
  eachField((f) => assert.equal(shouldDeleteWrongShowBlocker({ wrongShow: true, [f]: QUOTE }, false), false, f));
  assert.equal(shouldDeleteWrongShowBlocker({ wrongShow: true }, false), true);
  // A url that names another show proves the flag right: the sweep's quote does not save that junk (BRO-7204).
  // bwwExcerpt and showScoreExcerpt have always kept a file, so nothing becomes newly deletable.
  eachField((f) => assert.equal(shouldDeleteWrongShowBlocker({ wrongShow: true, [f]: QUOTE }, false, () => true),
    !['bwwExcerpt', 'showScoreExcerpt'].includes(f), f));
  assert.equal(shouldDeleteWrongShowBlocker({ wrongShow: true, theStageExcerpt: QUOTE, assignedScore: 80 }, false, () => true), false);
});

test('a listing quote is review-shaped evidence', () => {
  const { hasReviewShapedEvidence, isConfirmedNonReviewFile } = require('../../scripts/lib/flagged-miss-basis');
  const row = { isNonReview: true, rejectionReason: 'not_a_review',
    contentVerification: { isValid: false, confidence: 'high', articleType: 'feature', articleTypeConfidence: 'high' } };
  assert.equal(isConfirmedNonReviewFile(row), true);
  eachField((f) => {
    assert.equal(hasReviewShapedEvidence({ [f]: QUOTE }), true, f);
    assert.equal(isConfirmedNonReviewFile({ ...row, [f]: QUOTE }), false, f);
  });
  assert.equal(hasReviewShapedEvidence({ theStageExcerpt: 'null' }), false);
});

test('the empty-unknown guard lets a row with any listing quote through', () => {
  const { createOrMergeReviewFile } = require('../../scripts/lib/review-file-writer');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10129-'));
  const showId = 'zzz-scratch-bro-10129';
  const write = (fields) => createOrMergeReviewFile(showId, { outlet: 'The Guardian', outletId: 'guardian', criticName: 'Unknown', url: null, source: 'westendtheatre', fields },
    { dryRun: true, reviewTextsDir: dir, knownShowIds: new Set([showId]) });
  try {
    assert.match(write({}).reason, /^empty-unknown/);
    eachField((f) => assert.doesNotMatch(String(write({ [f]: QUOTE }).reason || ''), /^empty-unknown/, f));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a merge that drops the other copy carries every listing quote over', () => {
  const { mergeReviews } = require('../../scripts/lib/review-normalization');
  const { fillMissingExcerpts } = require('../../scripts/lib/aggregator-excerpt-labels');
  const base = { showId: 's', outletId: 'guardian', criticName: 'A Critic', url: null };
  eachField((f) => {
    assert.equal(mergeReviews({ ...base }, { ...base, [f]: 'Bold &amp; bright.' })[f], 'Bold & bright.', f);
    assert.equal(mergeReviews({ ...base, [f]: 'kept' }, { ...base, [f]: 'other' })[f], 'kept', f);
    assert.equal(fillMissingExcerpts({}, { [f]: QUOTE })[f], QUOTE, f);
  });
});

test('the rebuild mirror keeps a wrong-author row that has any quote', () => {
  const { classifyRebuildExclusion } = require('../../scripts/lib/llm-scoring-parity');
  const show = { id: 'hamlet-west-end-2026', title: 'Hamlet', category: 'west-end' };
  const row = { showId: show.id, outletId: 'guardian', criticName: 'A Critic', url: 'https://www.theguardian.com/stage/2026/jan/05/hamlet-review', fullTextWrongAuthor: true, fullText: 'Text by someone else.' };
  assert.equal(classifyRebuildExclusion(row, show), 'fullTextWrongAuthor_noExcerpt');
  eachField((f) => assert.equal(classifyRebuildExclusion({ ...row, [f]: QUOTE }, show), '', f));
});

test('a local listing quote keeps a regional row, a New York round-up quote alone does not', () => {
  const { isNycRoundupExcerptOnLocalShow } = require('../../scripts/lib/regional-roundup-excerpt-guard');
  const show = { category: 'regional' };
  const row = { url: null, source: 'nyc-theatre', nycTheatreExcerpt: QUOTE };
  assert.equal(isNycRoundupExcerptOnLocalShow(row, show), true);
  assert.equal(isNycRoundupExcerptOnLocalShow({ url: null, nysrExcerpt: QUOTE }, show), true);
  eachField((f) => { if (f !== 'nycTheatreExcerpt') assert.equal(isNycRoundupExcerptOnLocalShow({ ...row, [f]: QUOTE }, show), false, f); });
});

test('an unknown-critic stub with any listing quote is not contentless', () => {
  const { isContentless } = require('../../scripts/triage-unknown-critic-stubs');
  eachField((f) => assert.equal(isContentless({ criticName: 'Unknown', [f]: QUOTE }), false, f));
  assert.equal(isContentless({ criticName: 'Unknown' }), true);
});

test('the scorer is shown every excerpt field, and never an empty excerpt header', () => {
  process.env.TS_NODE_PROJECT = path.join(ROOT, 'scripts', 'tsconfig.json');
  require('ts-node/register');
  const { buildScoringInput, combineExcerpts } = require('../../scripts/llm-scoring/input-builder');
  const review = {
    showId: 'hamlet-west-end-2026', showTitle: 'Hamlet', category: 'west-end', venue: 'Lyric Theatre', outletId: 'guardian', outlet: 'The Guardian',
    criticName: 'A Critic', textQuality: 'truncated', publishDate: '2026-01-05',
    fullText: 'This Hamlet is a brilliant triumph, a must-see. Hamlet returns to the Lyric in a staging that begins on a bare platform under cold light. '.repeat(12) + 'Continue reading with a subscription and the',
  };
  for (const f of EXCERPT_FIELDS) {
    const input = buildScoringInput({ ...review, [f]: QUOTE });
    assert.equal(input.textQuality, 'truncated', f);
    assert.ok(input.context.includes(`excerpt: "${QUOTE}"`), f);
    assert.ok(!input.context.includes(`${f} excerpt:`), `${f} has no readable label in input-builder.ts`);
  }
  eachField((f) => assert.equal(combineExcerpts({ ...review, [f]: QUOTE }), QUOTE, f));
  assert.equal(combineExcerpts({ ...review, theStageExcerpt: QUOTE, dtliExcerpt: QUOTE }), QUOTE);
});

test('a quote whose source has no field is reported, not dropped in silence', () => {
  const { droppedQuoteWarning } = require('../../scripts/lib/aggregator-excerpt-labels');
  const row = { showId: 'hamlet-west-end-2026', outletId: 'guardian', excerpt: QUOTE };
  assert.match(droppedQuoteWarning({ ...row, source: 'web-search' }), /^Quote dropped: hamlet-west-end-2026 guardian source "web-search"/);
  assert.match(droppedQuoteWarning(row), /source "none"/);
  assert.equal(droppedQuoteWarning({ ...row, source: 'theatre-reviews-roundup' }), null);
  assert.equal(droppedQuoteWarning({ ...row, excerpt: '', source: 'web-search' }), null);
  // An importer that files curated rows by hand must print it (gather-reviews drops search snippets on purpose).
  const importers = sources(path.join(ROOT, 'scripts')).map((p) => fs.readFileSync(p, 'utf8')).filter((s) => s.includes('excerptFieldsFor({ source'));
  assert.ok(importers.length > 0);
  for (const s of importers) assert.match(s, /const dropped = droppedQuoteWarning\(.*\);\s+if \(dropped\) console\.warn\(dropped\);/);
});

// Class guard: a script may name dtliExcerpt/showScoreExcerpt only if it is listed here with a reason.
// Anything that excludes, deletes or merges must use getAggregatorExcerpts()/fillMissingExcerpts() instead.
// Names carry no folder or extension, so the push-path coverage audit does not read them as tested sources.
const NAMED_READERS = {
  'defines the lists': ['aggregator-excerpt-labels', 'excerpt-fields', 'excerpt-validation', 'input-builder'],
  'writes or reads its own source only': ['extract-dtli-reviews', 'dtli-sources-merge', 'scrape-dtli', 'discovery', 're-extract-aggregator-reviews',
    'merge-aggregator-excerpts', 'merge-showscore-excerpts', 'merge-showscore-urls', 'rejected-show-score-excerpt', 'aggregator-outlet-byline-audit'],
  'spreads the whole row first, so no field is lost': ['extract-stagedoor-reviews'],
  'reads the other fields too': ['classifier-prompts', 'rebuild-all-reviews', 'find-duplicate-reviews', 'clean-review-entities', 'propose-mid-quotation-pullquote-fixes',
    'explain-silent-gaps', 'audit-pull-quotes'],
  'knows the two fields the deleted web-search step filled with a made-up sentence': ['legacy-web-search'],
  'keeps the two fields that always saved a file, then reads the whole list': ['wrong-show-blocker-cleanup'],
  'New York runs only': ['import-date-piles'],
  'could queue paid rescores if widened': ['flag-rescore-needed', 'mark-excerpt-scores'],
  'keeps a row where it is when it finds no text': ['migrate-reroute-backlog'],
  'looks for scores in text, never removes a row': ['backfill-original-scores', 'extract-embedded-grades', 'recover-explicit-ratings'],
  'report or alarm only': ['audit-bro79-ensemble-rejections', 'audit-content-quality', 'audit-cross-attribution-by-critic', 'audit-pre2005-reviews', 'audit-reroute-backlog',
    'audit-review-content', 'audit-review-duplicates', 'audit-truncated-reviews', 'audit-wrong-production-reviews', 'build-master-review-list', 'build-sqlite',
    'classify-review-quality', 'collection-coverage-dashboard', 'comprehensive-score-audit', 'diagnostic-p0-score-audit', 'find-scrapable-reviews', 'fix-default-scores',
    'generate-scoring-audit', 'cv-wrongproduction-unhandled.check', 'slug-mismatch.check', 'sweep-shipped-source', 'wp-classifier-parity'],
  'repairs broken JSON or is a one-time experiment': ['fix-corrupted-json', 'comprehensive-experiment', 'model-comparison-experiment', 'test-metadata-reset'],
};
const NAMED = /(?:\.|["'])(?:showScore|dtli)Excerpt\b(?!["']?\s*=[^=])/;
const namesOldField = (text) => text.split('\n').some((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l) && NAMED.test(l));
function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'one-off' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.(c?js|mjs|ts)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

test('no unlisted script decides on dtliExcerpt or showScoreExcerpt by name', () => {
  const found = sources(path.join(ROOT, 'scripts')).filter((f) => namesOldField(fs.readFileSync(f, 'utf8'))).map((f) => path.basename(f).replace(/\.\w+$/, '')).sort();
  assert.deepEqual(found, Object.values(NAMED_READERS).flat().sort(),
    'use getAggregatorExcerpts() from aggregator-excerpt-labels, or list the script here with a reason; remove a listed script that no longer matches');
});
test('the guard sees the shapes that were missed', () => {
  assert.ok(namesOldField('return hasValue(d.originalScore) || hasValue(d.showScoreExcerpt);'));
  assert.ok(namesOldField("const F = ['fullText', 'dtliExcerpt'];"));
  assert.ok(!namesOldField('// reads d.showScoreExcerpt'));
  assert.ok(!namesOldField('review.showScoreExcerpt = excerpt;'));
});
