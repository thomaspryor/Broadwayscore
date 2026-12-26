/**
 * BRO-9472: Critics' Take must not quote raw scores, and must not reach the app
 * before the show has a Critic Score. Owner report Dec 16 2026, That Tap Dance
 * Show: 2 positive reviews, score TBD, take said "both reviews score it 74/100,
 * suggesting the production falls short".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { mentionsRawScore, NO_SCORE_NUMBERS_RULE } = require('../../scripts/lib/critics-take-text.js');
const { formatReviewExcerpts } = require('../../scripts/lib/critic-consensus-refusal.js');
const { shouldRegenerate } = require('../../scripts/lib/critic-consensus-inputs.js');
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

// The six stored takes that quoted numbers on Dec 16 2026, plus clean ones.
const BAD = [
  "but both reviews score it 74/100, suggesting the production falls short",
  'Mixed reviews greet this Scarborough Aladdin, averaging around 70/100.',
  'Critics largely praise this Burns Night charmer (avg 73/100), with strong marks',
  'but most score it 80/100, a resonant',
  'earns strong marks (78-84/100), with critics praising lively direction',
  'Critics rave about Broadway Magic Hour, with scores of 90-95/100.',
  'Critics average 72 for this revival.',
  'Critics rave, with scores of 90-95 across the board.',
  'Most critics rate it 4 out of 5, a 4.5-star outing.',
];
const GOOD = [
  'Critics praise the talented tap dancers and a rich journey through 300 years of tap history.',
  'A 1970s-set revival with a cast of 12 that critics find charming, if slight.',
  'Critics call it the best show of 2026, with a 90-minute running time that flies by.',
  'Scores of dancers fill the stage in this lively revue.',
  'Scores of 90 dancers fill the stage.',
  '4 out of 5 critics praise it, and 9 out of 10 reviewers love the score.',
  'It scored 12 Tony nominations, averaging 150 minutes with intermission.',
  'The two stars of the show shine, as do the 3 stars of its ensemble.',
  'Critics rate the revival highly; one reviewer saw it on 10/5.',
];

test('mentionsRawScore catches every stored take that quoted numbers', () => {
  for (const t of BAD) assert.equal(mentionsRawScore(t), true, t);
});

test('mentionsRawScore leaves ordinary numbers in prose alone', () => {
  for (const t of GOOD) assert.equal(mentionsRawScore(t), false, t);
});

test('the prompt excerpts carry a verdict word, never a number out of 100', () => {
  const out = formatReviewExcerpts([{ outlet: 'Off Off Online', critic: 'A', score: 74, text: 'Lovely.' }]);
  assert.doesNotMatch(out, /\/100/);
  assert.match(out, /verdict: Positive/);
});

test('a stored take that quotes raw scores is regenerated', () => {
  const r = shouldRegenerate({ text: BAD[0], reviewCount: 2, fullTextCount: 2, meanScore: 74 }, [
    { score: 74, hasFullText: true }, { score: 74, hasFullText: true },
  ]);
  assert.equal(r.should, true);
  assert.match(r.reason, /raw scores/);
});

test('every Critics\' Take prompt carries the no-numbers rule', () => {
  const gen = read('scripts/generate-critic-consensus.js');
  assert.match(gen, /\$\{NO_SCORE_NUMBERS_RULE\}/);
  assert.match(gen, /mentionsRawScore\(consensus\)/, 'fresh replies must be checked');
  assert.ok(NO_SCORE_NUMBERS_RULE.length > 20);
});

test('the app export only sends a take once the show has a Critic Score (web rule)', () => {
  const mobile = read('scripts/generate-mobile-show-details.js');
  assert.match(mobile, /getCriticsTakeDisplayMode\(true, slimCs != null/);
});
