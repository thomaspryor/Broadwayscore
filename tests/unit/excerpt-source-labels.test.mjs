/**
 * BRO-10129: gather-reviews stored every round-up quote as DTLI and Show Score
 * text. Each source may fill only its own excerpt field, and the readers that
 * only knew the old fields must still see the quote where it now lives.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([{ id: 'zzz-scratch-bro-10129', title: 'Scratch Show', category: 'west-end' }]));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { EXCERPT_FIELDS } = require('../../scripts/lib/excerpt-fields');
const { excerptFieldsFor, excerptFieldForSource, getAggregatorExcerpts } = require('../../scripts/lib/aggregator-excerpt-labels');

const filled = (d) => EXCERPT_FIELDS.filter((f) => d[f]);
const QUOTE = 'A thrilling, moving revival with a superb cast and a clear sense of purpose from the first scene to the last.';

test('each source fills only its own excerpt field', () => {
  for (const [source, field] of [
    ['westendtheatre', 'westEndTheatreExcerpt'], ['theatre-reviews', 'theatreReviewsExcerpt'],
    ['thestage-roundup', 'theStageExcerpt'], ['lbo-roundup', 'lboRoundupExcerpt'], ['lbo-individual', 'lboRoundupExcerpt'],
    ['bww-roundup-url-assign', 'bwwExcerpt'], ['dtli-domain-supplement', 'dtliExcerpt'],
    ['show-score-playwright', 'showScoreExcerpt'], ['playbill-verdict', 'playbillVerdictExcerpt'],
    ['stagedoor', 'stagedoorExcerpt'], ['nyc-theatre', 'nycTheatreExcerpt'],
  ]) assert.deepEqual(filled(excerptFieldsFor({ source, excerpt: QUOTE })), [field], source);
});

test('search and unknown sources fill nothing from the bare excerpt', () => {
  for (const source of ['serp-discovery', 'serp-discovery-per-critic', 'site-search', 'omc-discovery', 'web-search', undefined]) {
    assert.deepEqual(filled(excerptFieldsFor({ source, excerpt: 'snippet' })), [], String(source));
  }
});

test('fields set by name are kept, and the three original keys always exist', () => {
  const out = excerptFieldsFor({ source: 'westendtheatre', excerpt: 'wet', showScoreExcerpt: 'ss' }, (t) => t && t.toUpperCase());
  assert.deepEqual(out, { dtliExcerpt: null, bwwExcerpt: null, showScoreExcerpt: 'SS', westEndTheatreExcerpt: 'WET' });
});

// The real writer, in its own process so REVIEW_TEXTS_DIR points at a scratch folder.
test('createReviewFile stores a West End quote in its own field only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro-10129-'));
  try {
    // An empty critic registry stands in for the live one (untracked core data).
    const script = `const fs = require('fs'); const read = fs.readFileSync;
      fs.readFileSync = (p, ...a) => (String(p).endsWith('critic-registry.json') ? '{"critics":{}}' : read(p, ...a));
      const { createReviewFile } = require('./scripts/gather-reviews.js');
      createReviewFile('zzz-scratch-bro-10129', ${JSON.stringify({
    outlet: 'The Guardian', criticName: 'Michael Billington', source: 'westendtheatre', excerpt: QUOTE,
    url: 'https://www.theguardian.com/stage/2026/jan/05/zzz-scratch-review',
  })}, { allowWestEnd: true });`;
    execFileSync(process.execPath, ['-e', script], { cwd: ROOT, env: { ...process.env, REVIEW_TEXTS_DIR: dir }, stdio: 'pipe' });
    const showDir = path.join(dir, 'zzz-scratch-bro-10129');
    const files = fs.readdirSync(showDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1);
    const row = JSON.parse(fs.readFileSync(path.join(showDir, files[0]), 'utf8'));
    assert.deepEqual(filled(row), ['westEndTheatreExcerpt']);
    assert.equal(row.westEndTheatreExcerpt, QUOTE);
    assert.equal(row.contentTier, 'excerpt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Class guard 1: a source that pushes a bare excerpt must have a field, or its quote is lost.
test('every row pushed with a bare excerpt comes from a source with its own field', () => {
  let rows = 0;
  for (const file of ['scripts/gather-reviews.js', 'scripts/opening-night-poller.js']) {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/\bexcerpt: (?:r|review|lboReview)\.\w+|\bexcerpt: excerpt\b/.test(line)) return;
      const srcLine = lines.slice(i, i + 15).find((l) => /\bsource: /.test(l));
      const names = srcLine ? [...srcLine.slice(srcLine.indexOf('source: ')).split(', ')[0].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
      for (const s of names) {
        rows++;
        assert.ok(excerptFieldForSource(s), `${file}:${i + 1} source '${s}' has no field in scripts/lib/aggregator-excerpt-labels.js`);
      }
    });
  }
  assert.ok(rows >= 10, `scan found only ${rows} rows, so it no longer matches the code`);
});

// Class guard 2: a generic excerpt may be filed as Show Score text only by a Show Score importer.
const GENERIC_SHOW_SCORE = /showScoreExcerpt['"]?\s*[:=](?!=)\s*[^/]*\b(?:excerpt|quote|snippet)\b/;
// Files whose input is Show Score's own page or archive, plus the opening-night lane's aggregator context.
const SHOW_SCORE_IMPORTERS = /\/(?:[\w-]*show-?score[\w-]*|merge-aggregator-excerpts|trust-model)\.js$/;
function scripts(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'one-off' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scripts(p, out);
    else if (/\.(c?js|mjs|ts)$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}
test('no other script files a generic excerpt as Show Score text', () => {
  const offenders = scripts(path.join(ROOT, 'scripts')).flatMap((f) => {
    const rel = path.relative(ROOT, f);
    if (SHOW_SCORE_IMPORTERS.test(rel)) return [];
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    return lines.flatMap((l, i) => {
      if (!GENERIC_SHOW_SCORE.test(l)) return [];
      // gather-reviews' own Show Score extractor names its source in the same row
      return lines.slice(i, i + 5).some((x) => /source: 'show-score/.test(x)) ? [] : [`${rel}:${i + 1}`];
    });
  });
  assert.deepEqual(offenders, [], 'use excerptFieldsFor() from scripts/lib/aggregator-excerpt-labels.js');
});
test('the scan catches the original bug line', () => {
  assert.match("    showScoreExcerpt: cleanText(reviewData.showScoreExcerpt || (reviewData.source !== 'serp-discovery' ? reviewData.excerpt : null)) || null", GENERIC_SHOW_SCORE);
  assert.match('        showScoreExcerpt: excerpt || null,', GENERIC_SHOW_SCORE);
  assert.doesNotMatch('            showScoreExcerpt: null,', GENERIC_SHOW_SCORE);
});

test('a page standfirst is not an aggregator excerpt', () => {
  assert.deepEqual(getAggregatorExcerpts({ metaExcerpt: 'standfirst', theStageExcerpt: 'quote' }), ['quote']);
  const { getBestText } = require('../../scripts/lib/cross-outlet-group');
  assert.equal(getBestText({ metaExcerpt: 'standfirst' }).source, 'none');
  assert.equal(getBestText({ westEndTheatreExcerpt: 'quote' }).source, 'excerpts');
  assert.equal(getBestText(null).source, 'none');
});

test('a West End listing clears a stale homepage flag, a page standfirst does not', () => {
  const { isStaleGenericHomepageWrongShow } = require('../../scripts/lib/review-guards');
  const row = { wrongShow: true, wrongShowReason: 'Generic homepage URL', url: 'https://www.theguardian.com/stage/2026/jan/05/hamlet-review' };
  const show = { id: 'hamlet-west-end-2026', title: 'Hamlet' };
  assert.equal(isStaleGenericHomepageWrongShow({ ...row, westEndTheatreExcerpt: QUOTE }, show), true);
  assert.equal(isStaleGenericHomepageWrongShow({ ...row, westEndTheatreExcerpt: 'Too short.' }, show), false);
  assert.equal(isStaleGenericHomepageWrongShow({ ...row, metaExcerpt: QUOTE }, show), false);
});

test('the wrong-production prompt and the replacement keep the West End quote', () => {
  const { buildWrongProductionUserPrompt } = require('../../scripts/lib/classifier-prompts');
  const prompt = buildWrongProductionUserPrompt({ show: { title: 'Hamlet' }, result: {}, reviewData: { theStageExcerpt: QUOTE }, revivals: [] });
  assert.ok(prompt.includes('A thrilling, moving revival'));
  const { computeReplacementPreserve } = require('../../scripts/lib/wrongprod-replacement-preserve');
  assert.deepEqual(computeReplacementPreserve({ westEndTheatreExcerpt: QUOTE, metaExcerpt: 'old page' }), { westEndTheatreExcerpt: QUOTE });
});

test('the scorer is shown a West End quote beside a truncated page', () => {
  process.env.TS_NODE_PROJECT = path.join(ROOT, 'scripts', 'tsconfig.json');
  require('ts-node/register');
  const { buildScoringInput } = require('../../scripts/llm-scoring/input-builder');
  const input = buildScoringInput({
    showId: 'hamlet-west-end-2026', showTitle: 'Hamlet', category: 'west-end', venue: 'Lyric Theatre', outletId: 'guardian', outlet: 'The Guardian',
    criticName: 'A Critic', textQuality: 'truncated', publishDate: '2026-01-05', westEndTheatreExcerpt: QUOTE,
    fullText: 'This Hamlet is a brilliant triumph, a must-see. Hamlet returns to the Lyric in a staging that begins on a bare platform under cold light. '.repeat(12) + 'Continue reading with a subscription and the',
  });
  assert.equal(input.textQuality, 'truncated');
  assert.ok(input.context.includes(`West End Theatre excerpt: "${QUOTE}"`), input.context);
});
